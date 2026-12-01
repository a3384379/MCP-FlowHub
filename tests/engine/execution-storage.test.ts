import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import { startDaemon } from "../../apps/daemon/src/index.js";
import { HubError, terminalRunStates, type Workflow } from "../../packages/contracts/src/domain.js";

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
    const args = {
      runId, checkpointId: status.checkpoint!.id, checkpointToken: status.checkpoint!.token,
      expectedRevision: status.revision, idempotencyKey: "advance-" + runId,
      submission: { type: "agent_result", payload: {
        queryNeeded: true, orderNo: inputs.orderNo,
        reason: "Synthetic database check", evidenceRefs: [status.artifacts[0]!.id],
      } },
    };
    return { args, receipt: engine.advance(args) };
  };
  let cancellation;
  let cancellationArgs;
  try {
    await advance(first.runId);
    await until(() => reachedPreparation ? true : undefined);
    const advanced = await advance(second.runId);
    const queued = await until(() => {
      const status = engine.status(second.runId);
      return status.events.some(event => event.type === "DATABASE_QUEUED") ? status : undefined;
    });
    assert.equal(queued.state, "QUEUED");
    assert.equal(queued.currentNode, "db");
    assert.deepEqual(engine.advance(advanced.args), advanced.receipt);
    await setImmediate();
    assert.equal(engine.status(second.runId).revision, queued.revision);
    assert.deepEqual(engine.status(second.runId).events, queued.events);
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
    assert.equal(engine.status(first.runId).steps.db, "CANCELLED");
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

test("clean shutdown commits an in-flight result and resumes at the next node without replay", async t => {
  const { daemon, start } = await fixture(t);
  const { engine } = daemon;
  const originalCall = engine.connectors.call.bind(engine.connectors);
  let releaseResult!: () => void;
  let obtainedResult!: () => void;
  let releaseApplication!: () => void;
  const gate = new Promise<void>(resolve => { releaseResult = resolve; });
  const resultReady = new Promise<void>(resolve => { obtainedResult = resolve; });
  const applicationGate = new Promise<void>(resolve => { releaseApplication = resolve; });
  const closeApplication = daemon.application.close.bind(daemon.application);
  daemon.application.close = async () => {
    await applicationGate;
    await closeApplication();
  };
  engine.connectors.call = async (...args) => {
    const result = await originalCall(...args);
    obtainedResult();
    await gate;
    return result;
  };
  const { runId } = engine.start(request("clean-shutdown"));
  try {
    await resultReady;
    const closing = daemon.close();
    releaseResult();
    const stored = await until(() => {
      const run = engine.repo.get("runs", runId);
      return run?.steps.log === "SUCCEEDED" ? run : undefined;
    });
    assert.equal(stored.state, "RUNNING");
    assert.equal(stored.steps.log, "SUCCEEDED");
    assert.equal(stored.dispatch, undefined);
    assert.equal(stored.toolCalls, 1);
    assert.equal(engine.repo.attemptsForRun(runId)[0]?.state, "SUCCEEDED");
    assert.equal(engine.repo.events(runId).at(-1)?.type, "TOOL_SUCCEEDED");
    releaseApplication();
    await closing;
  } finally {
    releaseResult();
    releaseApplication();
  }
  const restarted = await start();
  const recovered = await until(() => {
    const status = restarted.engine.status(runId);
    return status.checkpoint ? status : undefined;
  });
  assert.equal(recovered.state, "WAITING_AGENT");
  assert.equal(recovered.steps.log, "SUCCEEDED");
  assert.equal(restarted.engine.repo.attemptsForRun(runId).length, 1);
  assert.equal(recovered.artifacts.length, 1);
});

test("shutdown during tool preparation resumes without consuming the node budget twice", async t => {
  const { daemon, start } = await fixture(t);
  const { engine } = daemon;
  const workflow = structuredClone(engine.repo.get("workflows", "incident-staging").draft) as Workflow;
  workflow.workflowId = "shutdown-preparing";
  workflow.mode = "auto";
  workflow.nodes = workflow.nodes.filter(node => ["input", "log", "end"].includes(node.id));
  workflow.nodes.find(node => node.id === "end")!.config.resultRef = {
    ref: { source: "node", nodeId: "log", pointer: "" },
  };
  workflow.edges = [
    { source: "input", target: "log", port: "next" },
    { source: "log", target: "end", port: "next" },
  ];
  workflow.budgets.maxNodeExecutions = 3;
  engine.saveDraft(workflow, undefined, {});
  engine.publish(workflow.workflowId);

  const call = engine.connectors.call.bind(engine.connectors);
  let signalPreparing!: () => void;
  let release!: () => void;
  const preparing = new Promise<void>(resolve => { signalPreparing = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  engine.connectors.call = async (...args) => {
    signalPreparing();
    await gate;
    return call(...args);
  };
  const { runId } = engine.start({ ...request("shutdown-before-dispatch"), workflowId: workflow.workflowId, mode: workflow.mode });
  try {
    await preparing;
    const stored = engine.repo.get("runs", runId);
    assert.equal(stored.nodeExecutions, 2);
    assert.equal(engine.repo.events(runId).at(-1)?.type, "TOOL_PREPARING");
    assert.deepEqual(engine.repo.attemptsForRun(runId), []);
    // Keep the preparation state in the format written by older daemons.
    delete stored.preparingNode;
    engine.repo.put("runs", runId, stored);
    const closing = daemon.close();
    release();
    await closing;
  } finally {
    release();
  }

  const restarted = await start();
  const recovered = await until(() => {
    const stored = restarted.engine.repo.get("runs", runId);
    return terminalRunStates.has(stored.state) ? stored : undefined;
  });
  assert.equal(recovered.state, "SUCCEEDED");
  assert.equal(recovered.nodeExecutions, 3);
  assert.deepEqual(restarted.engine.repo.attemptsForRun(runId).map(attempt => attempt.state), ["SUCCEEDED"]);
});

test("cancelling a host wait settles its active step and preserves the command receipt", async t => {
  const { daemon } = await fixture(t);
  const { engine } = daemon;
  const { runId } = engine.start(request("cancel-host-wait"));
  const waiting = await until(() => {
    const current = engine.status(runId);
    return current.checkpoint ? current : undefined;
  });
  const args = { runId, expectedRevision: waiting.revision, idempotencyKey: "cancel-active-step", reason: "Synthetic cancellation" };
  const receipt = engine.cancel(args);
  const status = engine.status(runId);
  assert.equal(receipt.state, "CANCELLED");
  assert.equal(receipt.inFlight, false);
  assert.equal(status.steps[waiting.currentNode], "CANCELLED");
  assert.equal(status.steps.log, "SUCCEEDED");
  assert.equal(status.checkpoint, undefined);
  assert.deepEqual(engine.cancel(args), receipt);
  assert.equal(engine.status(runId).revision, receipt.revision);
});

test("expired, abandoned checkpoints cannot exhaust the active-run budget", async t => {
  const { daemon } = await fixture(t);
  const { engine } = daemon;
  const { runId } = engine.start(request("abandoned-source"));
  await until(() => engine.status(runId).checkpoint);
  const stored = engine.repo.get("runs", runId);
  const expiresAt = Date.now() - 1;
  engine.repo.tx(() => {
    for (let i = 0; i < 99; i++) {
      const id = "abandoned-" + i;
      engine.repo.insert("runs", id, {
        ...stored, id, checkpoint: { ...stored.checkpoint, expiresAt },
      });
    }
  });
  assert.equal(engine.repo.activeRunCount(), 100);
  const fresh = engine.start(request("after-abandoned"));
  assert.equal(fresh.state, "QUEUED");
  assert.equal(engine.repo.activeRunCount(), 2);
  assert.equal(engine.repo.get("runs", runId).state, "WAITING_AGENT");
  const abandoned = engine.repo.get("runs", "abandoned-0");
  assert.equal(abandoned.state, "FAILED");
  assert.equal(abandoned.errorCode, "CHECKPOINT_EXPIRED");
  assert.equal(abandoned.checkpoint, undefined);
  assert.equal(engine.repo.events(abandoned.id).at(-1)?.type, "CHECKPOINT_EXPIRED");
});

test("review idempotency pins the original run and records one audit entry across legacy replay", async t => {
  const { daemon } = await fixture(t);
  const { engine } = daemon;
  const cancelled = (key: string) => {
    const run = engine.start(request(key));
    engine.cancel({ runId: run.runId, expectedRevision: run.revision, idempotencyKey: "cancel-" + key });
    return run.runId;
  };
  const first = cancelled("review-source-one"), second = cancelled("review-source-two");
  const review = { reason: "Synthetic review", idempotencyKey: "review-new-run" };
  const auditCount = () => engine.repo.db.prepare(
    "SELECT COUNT(*) FROM audit_events WHERE json_extract(body, '$.action')='review'",
  ).pluck().get();

  assert.throws(() => engine.review(first, { ...review, idempotencyKey: "review-source-one" }), {
    code: "IDEMPOTENCY_CONFLICT",
  });
  assert.equal(auditCount(), 0);
  const created = engine.review(first, review);
  assert.equal(engine.repo.get("runs", created.runId).retryOfRunId, first);
  assert.deepEqual(engine.review(first, review), created);
  assert.throws(() => engine.review(second, review), { code: "IDEMPOTENCY_CONFLICT" });
  assert.throws(() => engine.review(first, { ...review, reason: "Different review" }), { code: "IDEMPOTENCY_CONFLICT" });

  // Reproduce the old schema contents: the audit row and start receipt exist,
  // but review requests were not tracked separately from ordinary starts.
  assert.equal(engine.repo.db.prepare("DELETE FROM commands WHERE operation='review' AND key=?")
    .run(review.idempotencyKey).changes, 1);
  assert.throws(() => engine.review(second, review), { code: "IDEMPOTENCY_CONFLICT" });
  assert.deepEqual(engine.review(first, review), created);
  assert.equal(engine.repo.all("runs").length, 3);
  assert.equal(auditCount(), 1);
});

test("review audit, child run and start receipt roll back together when the review receipt fails", async t => {
  const { daemon, diagnostics } = await fixture(t);
  const { engine } = daemon;
  const original = engine.start(request("review-atomic-source"));
  engine.cancel({ runId: original.runId, expectedRevision: original.revision, idempotencyKey: "review-atomic-cancel" });
  engine.repo.db.exec(`CREATE TRIGGER fail_review_receipt BEFORE INSERT ON commands
    WHEN NEW.operation='review' BEGIN SELECT RAISE(ABORT, 'Synthetic storage failure'); END`);
  const review = { reason: "Synthetic reason", idempotencyKey: "review-atomic-child" };
  assert.throws(() => engine.review(original.runId, review), { code: "EXECUTION_STORAGE_UNAVAILABLE" });
  await setImmediate();
  assert.deepEqual(diagnostics, ["EXECUTION_STORAGE_UNAVAILABLE"]);
  assert.equal(engine.repo.db.prepare("SELECT COUNT(*) FROM commands WHERE key=?").pluck().get(review.idempotencyKey), 0);
  assert.equal(engine.repo.db.prepare("SELECT COUNT(*) FROM audit_events WHERE json_extract(body, '$.action')='review'").pluck().get(), 0);
  assert.equal(engine.repo.all("runs").length, 1);
  assert.equal(engine.repo.all("attempts").length, 0);
});
