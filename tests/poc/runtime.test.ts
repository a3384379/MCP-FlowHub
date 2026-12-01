import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rename, rm, readFile, stat, access, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";
import Database from "better-sqlite3";
import { startDaemon } from "../../apps/daemon/src/index.js";
import { acquireLock, readEndpoint } from "../../apps/daemon/src/local-config.js";
import { localHttpTransport } from "../../packages/mcp-connectors/src/index.js";

const lockModule = new URL("../../apps/daemon/src/local-config.js", import.meta.url).href;

async function interruptLockPublication(dir: string, boundary: "before-write" | "after-link") {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const [module, dir, boundary] = process.argv.slice(1);
    if (boundary === 'before-write') {
      const open = fs.open;
      fs.open = async (...args) => {
        await open(...args);
        process.exit(75);
      };
    } else {
      const link = fs.link;
      fs.link = async (...args) => {
        await link(...args);
        process.exit(75);
      };
    }
    syncBuiltinESMExports();
    await (await import(module)).acquireLock(dir);
  `, lockModule, dir, boundary], { stdio: "ignore", windowsHide: true });
  assert.deepEqual(await once(child, "exit"), [75, null]);
  return child.pid;
}

test("ENV-02/07: WAL persists across restart in Chinese/space paths; duplicate daemon rejected", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "合成 FlowHub data "));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const first = await startDaemon({ dataDir, port: 0 });
  const id = first.instanceId;
  try {
    assert.equal(first.boots, 1);
    await assert.rejects(
      startDaemon({ dataDir, port: 0 }),
      /DAEMON_ALREADY_RUNNING/,
    );
    const db = new Database(join(dataDir, "flowhub.sqlite"), {
      readonly: true,
    });
    try {
      assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
    } finally {
      db.close();
    }
  } finally {
    await first.close();
  }
  const second = await startDaemon({ dataDir, port: 0 });
  try {
    assert.equal(second.instanceId, id);
    assert.equal(second.boots, 2);
  } finally {
    await second.close();
  }
  await assert.rejects(access(join(dataDir, "endpoint.json")));
  await assert.rejects(access(join(dataDir, "daemon.lock")));
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, "last-listen.json"), "utf8")), { port: second.port });
});

test("stale daemon lock admits only one contender and leaves unverifiable locks intact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub crash lock "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "daemon.lock");
  await writeFile(path, "");
  await assert.rejects(acquireLock(dir), /DAEMON_LOCK_UNVERIFIED: Lock record cannot be verified/);
  assert.equal(await readFile(path, "utf8"), "");
  await writeFile(path, '{"pid":null}');
  await assert.rejects(acquireLock(dir), /DAEMON_LOCK_UNVERIFIED/);
  assert.equal(await readFile(path, "utf8"), '{"pid":null}');

  const departed = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.deepEqual(await once(departed, "exit"), [0, null]);
  assert.throws(() => process.kill(departed.pid!, 0), { code: "ESRCH" });
  await writeFile(path, JSON.stringify({ pid: departed.pid, createdAt: new Date().toISOString() }));
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => acquireLock(dir)));
  const winners = attempts.filter(attempt => attempt.status === "fulfilled");
  try {
    assert.equal(winners.length, 1);
    for (const attempt of attempts)
      if (attempt.status === "rejected") assert.match(String(attempt.reason), /DAEMON_ALREADY_RUNNING/);
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, process.pid);
  } finally {
    await Promise.all(winners.map(winner => winner.value()));
  }
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("a process crash during lock publication leaves no canonical partial record", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub lock publication "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "daemon.lock");
  await interruptLockPublication(dir, "before-write");
  await assert.rejects(access(path), { code: "ENOENT" });
  const [abandoned, ...extra] = await readdir(dir);
  assert.match(abandoned ?? "", /^daemon\.lock\.pending-[a-f0-9]{32}$/);
  assert.equal(extra.length, 0);
  assert.equal(await readFile(join(dir, abandoned!), "utf8"), "");
  await (await acquireLock(dir))();

  const departed = await interruptLockPublication(dir, "after-link");
  const record = JSON.parse(await readFile(path, "utf8"));
  assert.equal(record.pid, departed);
  assert.equal((await stat(path)).nlink, 2);
  const pending = `${path}.pending-${record.id}`;
  const unrelatedLink = join(dir, "unrelated hard link");
  await rename(pending, unrelatedLink);
  await assert.rejects(acquireLock(dir), /DAEMON_LOCK_UNVERIFIED: Lock record cannot be verified/);
  assert.equal((await stat(path)).nlink, 2);
  await rename(unrelatedLink, pending);
  const release = await acquireLock(dir);
  try {
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, process.pid);
    assert.equal((await stat(path)).nlink, 1);
    await assert.rejects(access(pending), { code: "ENOENT" });
  } finally {
    await release();
  }
  assert.deepEqual(await readdir(dir), [abandoned]);
});

test("verified process birth resolves a reused PID while legacy and active owners remain locked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub reused PID "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "daemon.lock");
  const release = await acquireLock(dir);
  const record = JSON.parse(await readFile(path, "utf8"));
  await release();
  const earlierBirth = {
    darwin: "darwin:Thu Jan  1 00:00:00 1970",
    linux: `${String(record.processBirth).split(":").slice(0, 2).join(":")}:0`,
    win32: "win32:116444736000000000",
  }[process.platform as "darwin" | "linux" | "win32"];
  assert.match(record.processBirth, new RegExp(`^${process.platform}:`));
  assert.notEqual(record.processBirth, earlierBirth);
  const oldTime = { ...record, createdAt: "1970-01-01T00:00:00.000Z" };
  for (const owner of [oldTime, { ...oldTime, processBirth: undefined }]) {
    const contents = JSON.stringify(owner);
    await writeFile(path, contents);
    await assert.rejects(acquireLock(dir), /DAEMON_ALREADY_RUNNING/);
    assert.equal(await readFile(path, "utf8"), contents);
  }
  await writeFile(path, JSON.stringify({ ...oldTime, processBirth: earlierBirth }));
  const releaseSuccessor = await acquireLock(dir);
  try {
    const successor = JSON.parse(await readFile(path, "utf8"));
    assert.equal(successor.pid, process.pid);
    assert.equal(successor.processBirth, record.processBirth);
    assert.notEqual(successor.id, record.id);
  } finally {
    await releaseSuccessor();
  }
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("lock release leaves a replacement inode and supports repeated calls", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub replaced lock "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "daemon.lock");
  const release = await acquireLock(dir);
  await rename(path, join(dir, "original lock"));
  const successor = await acquireLock(dir);
  try {
    const contents = await readFile(path, "utf8");
    await Promise.all([release(), release()]);
    assert.equal(await readFile(path, "utf8"), contents);
  } finally {
    await Promise.all([successor(), successor()]);
  }
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("recovery survives a departed recovery owner and respects a live successor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub interrupted recovery "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const departed = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.deepEqual(await once(departed, "exit"), [0, null]);
  assert.throws(() => process.kill(departed.pid!, 0), { code: "ESRCH" });
  const record = (pid: number) => JSON.stringify({ pid, createdAt: new Date().toISOString() });
  const contents = record(departed.pid!);
  const path = join(dir, "daemon.lock");
  await writeFile(path, contents);
  const claim = path + ".reclaim-" + createHash("sha256").update(contents).digest("hex").slice(0, 24);
  const next = join(claim, "next");
  await mkdir(next, { recursive: true });
  await writeFile(join(claim, "owner.json"), contents);
  await writeFile(join(next, "owner.json"), record(process.pid));

  await assert.rejects(acquireLock(dir), /DAEMON_ALREADY_RUNNING/);
  assert.equal(await readFile(path, "utf8"), contents);
  assert.equal(JSON.parse(await readFile(join(next, "owner.json"), "utf8")).pid, process.pid);

  await writeFile(join(next, "owner.json"), contents);
  const release = await acquireLock(dir);
  try {
    assert.equal(JSON.parse(await readFile(path, "utf8")).pid, process.pid);
    assert.deepEqual(await readdir(dir), ["daemon.lock"]);
  } finally {
    await release();
  }
});

test("ENV-03/04: port conflict is actionable; failed startup releases its lock; loopback only", async (t) => {
  const a = await mkdtemp(join(tmpdir(), "flowhub port a "));
  const b = await mkdtemp(join(tmpdir(), "flowhub port b "));
  const first = await startDaemon({ dataDir: a, port: 0 });
  t.after(async () => {
    await first.close();
    await rm(a, { recursive: true, force: true });
    await rm(b, { recursive: true, force: true });
  });
  await assert.rejects(
    startDaemon({ dataDir: b, port: first.port }),
    /PORT_IN_USE/,
  );
  await assert.rejects(access(join(b, "daemon.lock")));
  const health = await fetch(`http://127.0.0.1:${first.port}/api/v1/health`);
  assert.equal(health.status, 200);
  assert.equal(((await health.json()) as { phase: string }).phase, "ALPHA");
});

test("SEC-11/12 S0 subset: bearer auth, DNS rebinding, Origin and management-route denial", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "flowhub security "));
  const daemon = await startDaemon({ dataDir, port: 0 });
  t.after(async () => {
    await daemon.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { url, token } = await readEndpoint(dataDir);
  const call = (headers: Record<string, string>) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: "{}",
    });
  assert.equal((await call({})).status, 401);
  assert.equal((await call({ Authorization: "Bearer wrong" })).status, 401);
  assert.equal(
    (
      await call({
        Authorization: `Bearer ${token}`,
        Origin: "https://evil.invalid",
      })
    ).status,
    403,
  );
  // Node's fetch normalizes Host; use a raw HTTP request to exercise rebinding.
  const hostileHostStatus = await new Promise<number | undefined>(
    (resolve, reject) => {
      const request = httpRequest(
        url,
        {
          method: "POST",
          headers: {
            Host: `evil.invalid:${daemon.port}`,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        },
      );
      request.on("error", reject);
      request.end("{}");
    },
  );
  assert.equal(hostileHostStatus, 403);
  assert.equal(
    (
      await call({
        Authorization: `Bearer ${token}`,
        Origin: `http://127.0.0.1:${daemon.port + 1}`,
      })
    ).status,
    403,
  );
  const approve = await fetch(
    `http://127.0.0.1:${daemon.port}/api/v1/approvals/fake/decision`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: '{"approved":true}',
    },
  );
  assert.equal(approve.status, 404);
  if (process.platform !== "win32") {
    assert.equal(
      (await stat(join(dataDir, "execution-token"))).mode & 0o777,
      0o600,
    );
    assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
  }
  const dbBytes = await readFile(join(dataDir, "flowhub.sqlite"));
  assert.equal(dbBytes.includes(Buffer.from(token)), false);
  assert.throws(
    () => localHttpTransport(new URL("https://example.invalid/mcp"), token),
    /TARGET_DENIED/,
  );
  assert.throws(
    () =>
      localHttpTransport(new URL("http://user:pass@127.0.0.1:100/mcp"), token),
    /TARGET_DENIED/,
  );
});

test("ENV-08: bridge without daemon fails without creating data or polluting stdout", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub absent "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = resolve("dist/apps/daemon/src/cli.js");
  await assert.rejects(
    promisify(execFile)(process.execPath, [
      entry,
      "mcp",
      "--stdio",
      "--data-dir",
      join(dir, "absent"),
    ]),
    (error: unknown) => {
      const e = error as { code: number; stdout: string; stderr: string };
      assert.equal(e.code, 1);
      assert.equal(e.stdout, "");
      assert.match(e.stderr, /DAEMON_UNAVAILABLE.*serve/);
      return true;
    },
  );
  await assert.rejects(access(join(dir, "absent")));
});

test("CLI rejects unknown options, unknown commands and unsafe port inputs", async () => {
  for (const args of [
    ["serve", "--port", "-1"],
    ["serve", "--port", "65536"],
    ["serve", "--host", "0.0.0.0"],
    ["approve"],
  ]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [
        resolve("dist/apps/daemon/src/cli.js"),
        ...args,
      ]),
    );
  }
});

test("CLI invoked through a directory alias actually runs its entry point",async t=>{
  const root=await mkdtemp(join(tmpdir(),"flowhub-cli-alias-")),alias=join(root,"program alias");t.after(()=>rm(root,{recursive:true,force:true}));
  await symlink(resolve("."),alias,process.platform==="win32"?"junction":"dir");
  const {stdout}=await promisify(execFile)(process.execPath,[join(alias,"dist/apps/daemon/src/cli.js"),"--help"]);
  assert.match(stdout,/MCP FlowHub/);assert.match(stdout,/flowhub serve/);
});
