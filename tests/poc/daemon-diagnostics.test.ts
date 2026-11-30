import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readDaemonFailure, recordDaemonFailure } from "../../apps/daemon/src/diagnostics.js";

test("daemon diagnostics record only bounded local failure metadata", async t => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub-daemon-diagnostic-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const diagnostic = join(dir, "daemon-last-failure.json");
  recordDaemonFailure(dir, "runtime", Object.assign(new Error("PRIVATE-SYNTHETIC-CONTEXT"), { code: "SQLITE_IOERR_WRITE" }));
  const crash = readDaemonFailure(dir);
  assert.equal(crash?.phase, "runtime");
  assert.equal(crash?.code, "SQLITE_IOERR");
  assert.ok(crash?.at);
  assert.doesNotMatch(await readFile(diagnostic, "utf8"), /PRIVATE-SYNTHETIC-CONTEXT/);
  recordDaemonFailure(dir, "startup", new Error("DAEMON_ALREADY_RUNNING: synthetic loser"));
  assert.deepEqual(readDaemonFailure(dir), crash);
  await writeFile(diagnostic, JSON.stringify({ phase: "runtime", code: "PRIVATE-SYNTHETIC-CONTEXT", at: crash.at }));
  assert.equal(readDaemonFailure(dir), undefined);
});

test("a failed daemon launch persists the actionable code without replacing an invalid token", async t => {
  const dir = await mkdtemp(join(tmpdir(), "flowhub-daemon-startup-failure-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = join(dir, "execution-token");
  await writeFile(token, "PRIVATE-SYNTHETIC-TOKEN");
  await assert.rejects(promisify(execFile)(process.execPath, [
    resolve("dist/apps/daemon/src/cli.js"), "serve", "--data-dir", dir, "--port", "0",
  ], { timeout: 12000 }), (error: unknown) => {
    const stderr = (error as { stderr: string }).stderr;
    assert.match(stderr, /TOKEN_FILE_INVALID/);
    assert.doesNotMatch(stderr, /PRIVATE-SYNTHETIC-TOKEN/);
    return true;
  });
  assert.equal(readDaemonFailure(dir)?.code, "TOKEN_FILE_INVALID");
  assert.equal(await readFile(token, "utf8"), "PRIVATE-SYNTHETIC-TOKEN");
});
