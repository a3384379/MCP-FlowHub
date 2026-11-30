import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import { startDaemon } from "../../apps/daemon/src/index.js";
import { HubError } from "../../packages/contracts/src/domain.js";

const inputs = {
  question: "SYNTHETIC order payment state",
  orderNo: "DEMO-1001",
  from: "2026-10-29T00:00:00Z",
  to: "2026-10-29T00:30:00Z",
};
const request = (key: string) => ({
  workflowId: "incident-staging",
  version: "1.0.0",
  mode: "guided",
  inputs,
  idempotencyKey: key,
});

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "flowhub-execution-storage-"));
  const diagnostics: string[] = [];
  let active: Awaited<ReturnType<typeof startDaemon>> | undefined;
  t.after(async () => {
    try { await active?.close(); }
    finally { await rm(dataDir, { recursive: true, force: true }); }
  });
  const start = async () => {
    active = await startDaemon({ dataDir, port: 0, onExecutionFailure: code => diagnostics.push(code) });
    return active;
  };
  return { daemon: await start(), start, diagnostics };
}

async function until<T>(read: () => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 250; attempt++) {
    const result = read();
    if (result !== undefined) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("Synthetic run did not reach the expected state.");
}

test("SQLite becoming read-only during queue drain leaves the daemon live and pauses execution", async t => {
  const { daemon, diagnostics } = await fixture(t);
  const { engine } = daemon;
  const origin = `http://127.0.0.1:${daemon.port}`;
  const [first, second] = [engine.start(request("first")), engine.start(request("second"))];
  engine.repo.db.pragma("query_only = ON");
  // Crossing an event-loop turn also lets the test runner detect unhandled rejections.
  await setImmediate();
  assert.deepEqual(diagnostics, ["EXECUTION_STORAGE_UNAVAILABLE"]);
  const response = await fetch(origin + "/api/v1/health");
  assert.equal(response.status, 200);
  const health = await response.json();
  assert.equal(health.status, "ok");
  const execution = engine.executionHealth;
  assert.equal(execution.status, "degraded");
  assert.deepEqual(health.execution, {
    status: "degraded", code: "EXECUTION_STORAGE_UNAVAILABLE", sqliteCode: "SQLITE_READONLY",
    since: execution.since,
  });
  const session = await fetch(origin + "/api/v1/auth/local-session", {
    method: "POST",
    headers: { Origin: origin, "X-FlowHub-Local": "1", "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(session.status, 200);
  const cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  const { data: { csrf } } = await session.json();
  for (const accepted of [first, second]) {
    const result = await fetch(origin + "/api/v1/runs/" + accepted.runId, { headers: { Cookie: cookie } });
    assert.equal(result.status, 200);
    const { data } = await result.json();
    assert.equal(data.state, "QUEUED");
    assert.deepEqual(data.events.map((event: { type: string }) => event.type), ["RUN_CREATED"]);
  }
  assert.equal(engine.repo.all("attempts").length, 0);
  engine.repo.db.pragma("query_only = OFF");
  const rejected = await fetch(origin + "/api/v1/runs", {
    method: "POST",
    headers: { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
    body: JSON.stringify(request("third")),
  });
  assert.equal(rejected.status, 503);
  assert.equal((await rejected.json()).error.code, "EXECUTION_STORAGE_UNAVAILABLE");
  assert.throws(() => engine.cancel({ runId: first.runId, expectedRevision: first.revision, idempotencyKey: "cancel" }), {
    code: "EXECUTION_STORAGE_UNAVAILABLE",
  });
  engine.recover();
  await setImmediate();
  assert.equal(engine.repo.all("runs").length, 2);
  assert.equal(engine.repo.all("attempts").length, 0);
});

test("a dispatch journal write failure blocks prepared calls even after storage becomes writable", async t => {
  const { daemon, diagnostics } = await fixture(t);
  const { engine } = daemon;
  const originalCall = engine.connectors.call.bind(engine.connectors);
  let resumeSecond!: () => void;
  const secondGate = new Promise<void>(resolve => { resumeSecond = resolve; });
  const outcomes: Promise<unknown>[] = [];
  let prepared = 0;
  let admitted = 0;
  engine.connectors.call = (binding, node, args, timeout, beforeDispatch, control) => {
    const position = ++prepared;
    const call = (async () => {
      if (position === 2) await secondGate;
      return originalCall(binding, node, args, timeout, () => {
        if (position === 1) engine.repo.db.pragma("query_only = ON");
        beforeDispatch!();
        admitted++;
      }, control);
    })();
    outcomes.push(call);
    return call;
  };
  const runs = [engine.start(request("prepare-first")), engine.start(request("prepare-second"))];
  try {
    for (let attempt = 0; attempt < 250 && diagnostics.length === 0; attempt++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(diagnostics, ["EXECUTION_STORAGE_UNAVAILABLE"]);
    assert.equal(prepared, 2);
    engine.repo.db.pragma("query_only = OFF");
  } finally {
    resumeSecond();
  }
  assert.deepEqual((await Promise.allSettled(outcomes)).map(outcome => outcome.status), ["rejected", "rejected"]);
  assert.equal(admitted, 0);
  assert.equal(engine.repo.all("attempts").length, 0);
  for (const run of runs) {
    assert.equal(engine.repo.get("runs", run.runId).dispatch, undefined);
    assert.equal(engine.repo.events(run.runId).at(-1)?.type, "TOOL_PREPARING");
  }
});

for (const outcome of ["result", "tool failure"] as const) {
  test(`a dispatched ${outcome} with failed persistence is reconciled after restart without replay`, async t => {
    const { daemon, start, diagnostics } = await fixture(t);
    const { engine } = daemon;
    const originalCall = engine.connectors.call.bind(engine.connectors);
    engine.connectors.call = async (...args) => {
      // The original connector persists the dispatch before sending via the MCP SDK.
      const result = await originalCall(...args);
      engine.repo.db.pragma("query_only = ON");
      if (outcome === "tool failure") throw new HubError("TOOL_FAILED", "Synthetic downstream error.");
      return result;
    };
    const accepted = engine.start(request("dispatched"));
    for (let attempt = 0; attempt < 250 && diagnostics.length === 0; attempt++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(diagnostics, ["EXECUTION_STORAGE_UNAVAILABLE"]);
    const before = engine.repo.get("runs", accepted.runId);
    assert.equal(before.state, "RUNNING");
    assert.ok(before.dispatch);
    assert.equal(before.toolCalls, 1);
    assert.equal(engine.repo.get("attempts", before.dispatch).state, "DISPATCHED");
    assert.deepEqual(engine.repo.artifactsForRun(accepted.runId, "summary"), []);
    assert.equal(engine.repo.events(accepted.runId).at(-1)?.type, "TOOL_DISPATCH");
    assert.throws(() => engine.start(request("dispatched")), { code: "EXECUTION_STORAGE_UNAVAILABLE" });
    await daemon.close();

    const restarted = await start();
    assert.deepEqual(restarted.engine.executionHealth, { status: "ready" });
    assert.equal(restarted.engine.start(request("dispatched")).runId, accepted.runId);
    await setImmediate();
    const after = restarted.engine.repo.get("runs", accepted.runId);
    assert.equal(after.state, "OUTCOME_UNKNOWN");
    assert.equal(after.dispatch, before.dispatch);
    assert.equal(after.toolCalls, 1);
    const attempts = restarted.engine.repo.attemptsForRun(accepted.runId);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].state, "OUTCOME_UNKNOWN");
    assert.equal(restarted.engine.repo.events(accepted.runId).at(-1)?.type, "OUTCOME_UNKNOWN");
  });
}

test("unexpected worker errors pause scheduling with a sanitized diagnostic and roll back the state transition", async t => {
  const { daemon, diagnostics } = await fixture(t);
  const { engine } = daemon;
  const event = engine.repo.event.bind(engine.repo);
  engine.repo.event = (runId, type, payload) => {
    if (type === "NODE_SUCCEEDED") throw new Error("SYNTHETIC_PRIVATE_DIAGNOSTIC");
    return event(runId, type, payload);
  };
  const accepted = engine.start(request("internal"));
  await setImmediate();
  assert.deepEqual(diagnostics, ["EXECUTION_INTERNAL_ERROR"]);
  const status = engine.status(accepted.runId);
  assert.equal(status.state, "QUEUED");
  assert.deepEqual(status.events.map(evt => evt.type), ["RUN_CREATED"]);
  assert.equal(JSON.stringify(status.execution).includes("SYNTHETIC_PRIVATE_DIAGNOSTIC"), false);
});

test("a queue handoff read failure preserves the committed cancellation and the next run", async t => {
  const { daemon, start, diagnostics } = await fixture(t);
  const { engine } = daemon;
  const originalCall = engine.connectors.call.bind(engine.connectors);
  let releasePreparation!: () => void;
  const preparation = new Promise<void>(resolve => { releasePreparation = resolve; });
  let reachedPreparation = false;
  engine.connectors.call = async (...args) => {
    if (args[1].id === "db") {
      reachedPreparation = true;
      await preparation;
    }
    return originalCall(...args);
  };
  const first = engine.start({ ...request("queue-first"), workflowId: "incident-production" });
  const second = engine.start({ ...request("queue-second"), workflowId: "incident-production" });
  const advance = async (runId: string) => {
    const status = await until(() => {
      const current = engine.status(runId);
      return current.state === "WAITING_AGENT" ? current : undefined;
    });
    engine.advance({
      runId, checkpointId: status.checkpoint!.id, checkpointToken: status.checkpoint!.token,
      expectedRevision: status.revision, idempotencyKey: "advance-" + runId,
      submission: { type: "agent_result", payload: {
        queryNeeded: true, orderNo: inputs.orderNo,
        reason: "Synthetic database check", evidenceRefs: [status.artifacts[0]!.id],
      } },
    });
  };
  let cancellation;
  let cancellationArgs;
  try {
    await advance(first.runId);
    await until(() => reachedPreparation ? true : undefined);
    await advance(second.runId);
    const queued = await until(() => {
      const status = engine.status(second.runId);
      return status.events.some(event => event.type === "DATABASE_QUEUED") ? status : undefined;
    });
    assert.equal(queued.state, "QUEUED");
    assert.equal(queued.currentNode, "db");
    const read = engine.repo.get.bind(engine.repo);
    let injected = false;
    engine.repo.get = (table, recordId) => {
      if (!injected && table === "runs" && recordId === second.runId) {
        injected = true;
        throw new Database.SqliteError("Synthetic queue handoff fault", "SQLITE_BUSY");
      }
      return read(table, recordId);
    };
    cancellationArgs = {
      runId: first.runId, expectedRevision: engine.status(first.runId).revision,
      reason: "Synthetic cancel", idempotencyKey: "queue-owner-cancel",
    };
    cancellation = engine.cancel(cancellationArgs);
    assert.equal(injected, true);
    assert.equal(cancellation.state, "CANCELLED");
    assert.equal(cancellation.inFlight, false);
    assert.deepEqual(diagnostics, ["EXECUTION_STORAGE_UNAVAILABLE"]);
    assert.equal(engine.status(second.runId).state, "QUEUED");
    assert.equal(engine.repo.attemptsForRun(second.runId).length, 1);
  } finally {
    releasePreparation();
  }
  await daemon.close();

  const restarted = await start();
  assert.deepEqual(restarted.engine.cancel(cancellationArgs), cancellation);
  const recovered = await until(() => {
    const status = restarted.engine.status(second.runId);
    return status.state === "WAITING_AGENT" ? status : undefined;
  });
  assert.equal(recovered.checkpoint?.nodeId, "synthesize");
  assert.equal(restarted.engine.repo.attemptsForRun(first.runId).length, 1);
  assert.equal(restarted.engine.repo.attemptsForRun(second.runId).length, 2);
});

test("the first read of an expired checkpoint preserves its durable state when expiry cannot write", async t => {
  const { daemon, diagnostics } = await fixture(t);
  const { engine } = daemon;
  const { runId } = engine.start(request("expires"));
  const waiting = await until(() => {
    const status = engine.status(runId);
    return status.checkpoint ? status : undefined;
  });
  const stored = engine.repo.get("runs", runId);
  stored.checkpoint.expiresAt = Date.now() - 1;
  engine.repo.put("runs", runId, stored);
  engine.repo.db.pragma("query_only = ON");

  const firstRead = engine.handle("workflow_status", { runId, view: "checkpoint" });
  assert.equal(firstRead.state, "WAITING_AGENT");
  assert.equal(firstRead.revision, waiting.revision);
  assert.equal(firstRead.checkpoint, undefined);
  assert.equal(firstRead.execution.code, "EXECUTION_STORAGE_UNAVAILABLE");
  assert.deepEqual(diagnostics, ["EXECUTION_STORAGE_UNAVAILABLE"]);
  assert.deepEqual(engine.repo.get("runs", runId), stored);
  assert.deepEqual(engine.status(runId).events, waiting.events);
});
