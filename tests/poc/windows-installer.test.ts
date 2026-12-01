import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import { link, mkdir, mkdtemp, realpath, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { installApplication, uninstallApplication, validateWindowsPaths, assertProcessesStopped, execWithoutInput } =
  await import(pathToFileURL(resolve("installer/windows/install-helper.mjs")).href);
const { verifyPinnedToolchain, peMachine, verifyLoadedNativeModules } =
  await import(pathToFileURL(resolve("scripts/windows-installer.mjs")).href);
const { windowsTestEnvironment } = await import(pathToFileURL(resolve("scripts/windows-test-environment.mjs")).href);
const { taskDefinition, windowsAutostart } = await import(pathToFileURL(resolve("installer/windows/autostart.mjs")).href);
test("offline Windows processes retain OS identity without global tools, credentials or Node injection", () => {
  const environment = windowsTestEnvironment("C:\\isolated\\runtime", {
    SYSTEMROOT: "C:\\Windows", SYSTEMDRIVE: "C:", ComSpec: "C:\\Windows\\System32\\cmd.exe", USERNAME: "synthetic",
    Path: "C:\\global-node;C:\\global-npm", OPENAI_API_KEY: "must-not-propagate", GITHUB_TOKEN: "must-not-propagate",
    NODE_OPTIONS: "--require untrusted", PSModulePath: "untrusted-modules",
  });
  assert.equal(environment.SystemRoot, "C:\\Windows");
  assert.equal(environment.SystemDrive, "C:");
  assert.equal(environment.ComSpec, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(environment.USERNAME, "synthetic");
  assert.equal(environment.PATH, "C:\\isolated\\runtime");
  for (const key of ["OPENAI_API_KEY", "GITHUB_TOKEN", "NODE_OPTIONS", "PSModulePath", "Path"]) assert.equal(environment[key], undefined);
});

test("noninteractive installer probes receive EOF and preserve Unicode output and process failures", async () => {
  const script = "process.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({target:'C:\\\\用户\\\\程序 files\\\\node.exe'})));";
  const result = await execWithoutInput(process.execPath, ["-e", script], { timeout: 5000 });
  assert.deepEqual(JSON.parse(result.stdout), { target: "C:\\用户\\程序 files\\node.exe" });
  await assert.rejects(execWithoutInput(process.execPath, ["-e", "process.stdin.resume();process.stdin.on('end',()=>process.exit(7));"], { timeout: 5000 }), { code: 7 });
});

test("Windows logon task uses the bundled runtime, stable data identity and current-user ownership", async () => {
  const options = { programDir: "C:\\用户\\FlowHub 程序", dataDir: "D:\\同一数据 目录", port: "19222" };
  const task = taskDefinition(options);
  assert.equal(task.node, "C:\\用户\\FlowHub 程序\\runtime\\node.exe");
  assert.equal(task.key, taskDefinition({ ...options, port: "18473", programDir: "C:\\另一安装" }).key);
  assert.match(task.argumentsPrefix, /" serve --data-dir "D:\\同一数据 目录" --port$/);
  assert.throws(() => taskDefinition({ ...options, dataDir: options.programDir + "\\data" }), /independent/);
  for (const port of ["0", "65536", "18473 extra"]) assert.throws(() => taskDefinition({ ...options, port }), /PORT/);
  const simulated = async (executable: string, args: string[], launch: { env: Record<string, string> }) => {
    assert.match(executable, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    assert.ok(!args.includes("Bypass"));
    assert.equal(args.at(-2), "-EncodedCommand");
    assert.match(Buffer.from(args.at(-1)!, "base64").toString("utf16le"), /-LogonType Interactive -RunLevel Limited/);
    assert.equal(launch.env.FLOWHUB_TASK_ACTION, "enable");
    assert.equal(launch.env.FLOWHUB_TASK_PORT, task.port);
    assert.equal(launch.env.FLOWHUB_TASK_ARGUMENTS, task.argumentsPrefix);
    return { stdout: '{"state":"different_installation"}' };
  };
  await assert.rejects(windowsAutostart("enable", options, simulated), /AUTOSTART_CONFLICT/);
  await assert.rejects(windowsAutostart("status", options, async () => {
    throw Object.assign(new Error("scheduler failed"), { stderr: "Access is denied." });
  }), /Access is denied/);
  await assert.rejects(windowsAutostart("status", options, async () => {
    throw Object.assign(new Error("scheduler timed out"), { killed: true, signal: "SIGTERM", stderr: "#< CLIXML" });
  }), /计划任务服务响应超时/);
});

async function put(root: string, name: string, content: string) {
  await mkdir(dirname(join(root, name)), { recursive: true });
  await writeFile(join(root, name), content);
}
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "FlowHub 安装 helper ")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installDir = join(root, "程序 files");
  const dataDir = join(root, "用户 data");
  const payloadDir = join(root, "payload");
  const payloadFiles = ["runtime/node.exe", "obsolete.txt"];
  await put(payloadDir, "runtime/node.exe", "native fixture");
  await put(payloadDir, "obsolete.txt", "old release");
  await put(dataDir, "audit.json", "SYNTHETIC_RETAIN_SENTINEL");
  return { root, installDir, dataDir, payloadDir, payloadFiles, version: "fixture-1", processInspector: async () => [] };
}

test("installer ownership preserves data and extra files across upgrade and uninstall", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  await put(options.installDir, "app/user-note.txt", "EXTRA_APP_SENTINEL");
  await put(options.installDir, "personal.txt", "EXTRA_ROOT_SENTINEL");
  await rm(join(options.payloadDir, "obsolete.txt"));
  await put(options.payloadDir, "runtime/node.exe", "new native fixture");
  await installApplication({ ...options, version: "fixture-2", payloadFiles: ["runtime/node.exe"], consumePayload: true });
  assert.equal(await readFile(join(options.installDir, "app/runtime/node.exe"), "utf8"), "new native fixture");
  await assert.rejects(readFile(join(options.installDir, "app/obsolete.txt")), { code: "ENOENT" });
  await uninstallApplication(options);
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
  assert.equal(await readFile(join(options.installDir, "app/user-note.txt"), "utf8"), "EXTRA_APP_SENTINEL");
  assert.equal(await readFile(join(options.installDir, "personal.txt"), "utf8"), "EXTRA_ROOT_SENTINEL");
  await assert.rejects(readFile(join(options.installDir, "app/runtime/node.exe")), { code: "ENOENT" });
});

for (const oldFileMissing of [false, true]) {
  test(`case-only upgrades preserve the replacement when the old file is ${oldFileMissing ? "missing" : "present"}`, async (t) => {
    const options = await fixture(t);
    await installApplication(options);
    await put(options.installDir, "app/user-note.txt", "USER_FILE");
    if (oldFileMissing) await rm(join(options.installDir, "app/obsolete.txt"));
    await rm(join(options.payloadDir, "obsolete.txt"));
    await put(options.payloadDir, "Obsolete.txt", "new release");
    const upgrade = { ...options, payloadFiles: ["runtime/node.exe", "Obsolete.txt"] };
    const updated = join(options.installDir, "app/Obsolete.txt");

    await installApplication(upgrade);
    assert.equal(await readFile(updated, "utf8"), "new release");
    const entries = await readdir(join(options.installDir, "app"));
    assert.equal(entries.filter(name => name.toLowerCase() === "obsolete.txt").length, 1);
    await uninstallApplication(options);
    await assert.rejects(readFile(updated), { code: "ENOENT" });
    assert.equal(await readFile(join(options.installDir, "app/user-note.txt"), "utf8"), "USER_FILE");
  });
}

test("install refuses unrelated directories, incomplete payloads, and extra-file collisions before replacing files", async (t) => {
  const options = await fixture(t);
  await put(options.installDir, "unrelated.txt", "DO_NOT_TOUCH");
  await assert.rejects(installApplication(options), /INSTALL_DIRECTORY_NOT_EMPTY/);
  assert.equal(await readFile(join(options.installDir, "unrelated.txt"), "utf8"), "DO_NOT_TOUCH");
  await rm(options.installDir, { recursive: true });
  await rm(join(options.payloadDir, "runtime/node.exe"));
  await assert.rejects(installApplication(options), /INSTALL_PAYLOAD_INVALID/);
  await assert.rejects(readdir(options.installDir), { code: "ENOENT" });
  await put(options.payloadDir, "runtime/node.exe", "native fixture");
  await put(options.payloadDir, "unexpected.txt", "NOT_LISTED");
  await assert.rejects(installApplication(options), /INSTALL_PAYLOAD_INVALID/);
  await rm(join(options.payloadDir, "unexpected.txt"));
  await installApplication(options);
  await put(options.installDir, "app/new.txt", "USER_FILE");
  await put(options.payloadDir, "new.txt", "NEW_RELEASE_FILE");
  await assert.rejects(installApplication({ ...options, payloadFiles: [...options.payloadFiles, "new.txt"] }), /INSTALL_FILE_COLLISION/);
  assert.equal(await readFile(join(options.installDir, "app/new.txt"), "utf8"), "USER_FILE");
});

test("fresh installation moves the staged application as a directory and reports actual write milestones", async (t) => {
  const options = await fixture(t);
  const progress: unknown[][] = [];
  await mkdir(join(options.payloadDir, "empty", "nested"), { recursive: true });
  await installApplication({ ...options, consumePayload: true, progress: (...args: unknown[]) => progress.push(args) });
  await assert.rejects(readdir(options.payloadDir), { code: "ENOENT" });
  assert.deepEqual(progress.filter(([phase]) => phase === "Writing program files"), [
    ["Writing program files", 0, 2],
    ["Writing program files", 2, 2],
  ]);
  assert.equal(JSON.parse(await readFile(join(options.installDir, ".flowhub-install.json"), "utf8")).phase, "installed");
  await assert.rejects(readdir(join(options.installDir, "app", "empty")), { code: "ENOENT" });
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("directory transfer works without a progress listener", async (t) => {
  const options = await fixture(t);
  await installApplication({ ...options, consumePayload: true });
  assert.equal(await readFile(join(options.installDir, "app/runtime/node.exe"), "utf8"), "native fixture");
  await assert.rejects(readdir(options.payloadDir), { code: "ENOENT" });
});

test("staging and destination path aliases are refused before writing program files", async (t) => {
  const options = await fixture(t);
  const nestedPayload = join(options.installDir, "temporary");
  await mkdir(nestedPayload, { recursive: true });
  await assert.rejects(installApplication({ ...options, payloadDir: nestedPayload, consumePayload: true }), /INSTALL_PATH_UNSAFE/);
  await assert.rejects(readFile(join(options.installDir, ".flowhub-install.json")), { code: "ENOENT" });
  await rm(nestedPayload, { recursive: true });
  await symlink(options.dataDir, join(options.payloadDir, "linked"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(installApplication({ ...options, consumePayload: true }), /INSTALL_PAYLOAD_INVALID/);
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("a failed write settles its batch and leaves a repairable ownership marker", async (t) => {
  const options = await fixture(t);
  const marker = join(options.installDir, ".flowhub-install.json");
  await assert.rejects(installApplication({ ...options, progress: async (phase: string, completed: number) => {
    if (phase === "Writing program files" && completed === 0)
      await rm(join(options.payloadDir, "obsolete.txt"));
  } }), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(marker, "utf8")).phase, "installing");
  assert.equal(await readFile(join(options.installDir, "app/runtime/node.exe"), "utf8"), "native fixture");
  await put(options.payloadDir, "obsolete.txt", "restored staged file");
  await installApplication(options);
  assert.equal(JSON.parse(await readFile(marker, "utf8")).phase, "installed");
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "restored staged file");
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("upgrade retries sharing violations and skips identical files even when their names are in use", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  const changed = join(options.installDir, "app/obsolete.txt");
  const unchanged = join(options.installDir, "app/runtime/node.exe");
  await put(options.payloadDir, "obsolete.txt", "new release");
  let attempts = 0;
  const rename = fs.rename;
  const patch = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to === unchanged || (to === changed && ++attempts < 3))
      throw Object.assign(new Error("Sharing violation"), { code: "EBUSY" });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await installApplication(options);
    assert.equal(attempts, 3);
    assert.equal(await readFile(changed, "utf8"), "new release");
    assert.equal(await readFile(unchanged, "utf8"), "native fixture");
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("a persistent sharing violation reports the exact file and can resume without removing the destination", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  const changed = join(options.installDir, "app/obsolete.txt");
  const marker = join(options.installDir, ".flowhub-install.json");
  await put(options.payloadDir, "obsolete.txt", "new release");
  let attempts = 0;
  const rename = fs.rename;
  const patch = t.mock.method(fs, "rename", async (from: string, to: string) => {
    if (to === changed) {
      attempts++;
      throw Object.assign(new Error("Sharing violation"), { code: "EBUSY" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(installApplication(options), { code: "EBUSY", managedFile: "app/obsolete.txt" });
    assert.equal(attempts, 6);
    assert.equal(await readFile(changed, "utf8"), "old release");
    assert.equal(JSON.parse(await readFile(marker, "utf8")).phase, "installing");
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
  await installApplication(options);
  assert.equal(await readFile(changed, "utf8"), "new release");
  assert.equal(JSON.parse(await readFile(marker, "utf8")).phase, "installed");
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("uninstall sharing violations leave the runtime, helper and marker available for retry", async (t) => {
  const options = await fixture(t);
  const name = "web-dist/asset.js";
  await put(options.payloadDir, name, "script bytes");
  await installApplication({ ...options, payloadFiles: [...options.payloadFiles, name] });
  await put(options.installDir, "installer-helper.mjs", "uninstall helper");
  await put(options.installDir, "app/user-note.txt", "USER_FILE");
  const runtime = join(options.installDir, "app/runtime/node.exe");
  const helper = join(options.installDir, "installer-helper.mjs");
  const marker = join(options.installDir, ".flowhub-install.json");
  const busy = join(options.installDir, "app", name);
  let attempts = 0;
  const unlink = fs.unlink;
  const patch = t.mock.method(fs, "unlink", async (path: string) => {
    if (path === busy && ++attempts <= 7) throw Object.assign(new Error("Sharing violation"), { code: "EBUSY" });
    return unlink(path);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(uninstallApplication(options), { code: "EBUSY", managedFile: `app/${name}` });
    assert.equal(attempts, 6);
    assert.equal(await readFile(runtime, "utf8"), "native fixture");
    assert.equal(await readFile(helper, "utf8"), "uninstall helper");
    assert.equal(await readFile(busy, "utf8"), "script bytes");
    assert.equal(JSON.parse(await readFile(marker, "utf8")).phase, "installed");

    await uninstallApplication(options);
    assert.equal(attempts, 8);
    for (const file of [runtime, helper, marker, busy]) await assert.rejects(readFile(file), { code: "ENOENT" });
  } finally {
    patch.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(await readFile(join(options.installDir, "app/user-note.txt"), "utf8"), "USER_FILE");
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("native Windows release of a file handle lets the installer finish replacement", { skip: process.platform !== "win32" }, async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  const changed = join(options.installDir, "app/obsolete.txt");
  await put(options.payloadDir, "obsolete.txt", "new release");
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const holder = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $file=[IO.File]::Open($env:FLOWHUB_TEST_FILE,'Open','Read','Read'); try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $file.Dispose() }"],
    { env: { ...process.env, FLOWHUB_TEST_FILE: changed }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: holder.stdout });
  const exited = once(holder, "exit");
  try {
    assert.deepEqual(await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(10_000) }),
      exited,
    ]), ["ready"]);
    const probe = join(options.installDir, "app/probe.tmp");
    await writeFile(probe, "probe");
    await assert.rejects(fs.rename(probe, changed),
      (error: NodeJS.ErrnoException) => ["EBUSY", "EACCES", "EPERM"].includes(error.code ?? ""));
    await rm(probe);
    await installApplication({ ...options, progress: (phase: string, complete: number) => {
      if (phase === "Writing program files" && complete === 0)
        setTimeout(() => holder.stdin.end(), 550).unref();
    } });
    assert.equal(await readFile(changed, "utf8"), "new release");
  } finally {
    holder.stdin.end();
    lines.close();
    const stop = setTimeout(() => holder.kill(), 5000);
    try { await exited; } finally { clearTimeout(stop); }
  }
});

test("daemon locks and process-inspection failures block every destructive installer operation", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  await put(options.dataDir, "daemon.lock", '{"pid":99999999}');
  await assert.rejects(installApplication(options), /INSTALL_DAEMON_LOCKED/);
  await assert.rejects(uninstallApplication(options), /INSTALL_DAEMON_LOCKED/);
  assert.equal(await readFile(join(options.dataDir, "daemon.lock"), "utf8"), '{"pid":99999999}');
  const live = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
  await put(options.dataDir, "daemon.lock", live);
  await assert.rejects(installApplication(options), /INSTALL_DAEMON_LOCKED.*still present/);
  await assert.rejects(uninstallApplication(options), /INSTALL_DAEMON_LOCKED.*still present/);
  assert.equal(await readFile(join(options.dataDir, "daemon.lock"), "utf8"), live);
  await rm(join(options.dataDir, "daemon.lock"));
  await assert.rejects(uninstallApplication({ ...options, processInspector: async () => { throw new Error("CIM failed"); } }), /CIM failed/);
  assert.equal(await readFile(join(options.installDir, "app/runtime/node.exe"), "utf8"), "native fixture");
});

test("installation with a proven stale lock preserves the lock and user data", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  const pid = child.pid!;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  const stale = JSON.stringify({ pid, createdAt: new Date().toISOString() });
  const path = join(options.dataDir, "daemon.lock");
  for (const processBirth of ["win32:000", "linux:00000000-0000-0000-0000-000000000000:1", 1342975595]) {
    await writeFile(path, JSON.stringify({ ...JSON.parse(stale), processBirth }));
    await assert.rejects(installApplication(options), /INSTALL_DAEMON_LOCKED.*owner could not be verified/);
  }
  await writeFile(path, stale);
  await put(options.payloadDir, "obsolete.txt", "new release");
  await assert.rejects(installApplication({ ...options, processInspector: async () => [{ ProcessId: pid }] }), /INSTALL_DAEMON_LOCKED/);
  await assert.rejects(installApplication({ ...options, processInspector: async () => {
    await writeFile(path, JSON.stringify({ pid, createdAt: "1970-01-01T00:00:00.000Z" }));
    return [];
  } }), /INSTALL_DAEMON_LOCKED.*changed/);
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "old release");
  for (const milestone of ["Checking program file destinations", "Writing program files"]) {
    await writeFile(path, stale);
    const replacement = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
    await assert.rejects(installApplication({ ...options, progress: async (phase: string) => {
      if (phase === milestone) await writeFile(path, replacement);
    } }), /INSTALL_DAEMON_LOCKED.*changed/);
    assert.equal(await readFile(path, "utf8"), replacement);
    assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "old release");
  }
  await writeFile(path, stale);
  await installApplication(options);
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "new release");
  assert.equal(await readFile(path, "utf8"), stale);
  await uninstallApplication(options);
  assert.equal(await readFile(path, "utf8"), stale);
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("installer accepts a reused PID only with a distinct, verified Windows process birth", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  const path = join(options.dataDir, "daemon.lock");
  const processBirth = "win32:134297559530000000";
  const id = "b".repeat(32);
  const stale = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), id, processBirth });
  const matching = { ProcessId: process.pid, ProcessBirth: processBirth };
  const reused = { ProcessId: process.pid, ProcessBirth: "win32:134297559530000001" };
  await writeFile(path, stale);
  await put(options.payloadDir, "obsolete.txt", "new release");

  for (const records of [[], [matching], [{ ProcessId: process.pid }], [{ ...matching, ProcessBirth: "win32:000" }], [matching, reused]]) {
    const simulate = { ...options, processInspector: async () => records };
    await assert.rejects(installApplication(simulate), /INSTALL_DAEMON_LOCKED/);
    await assert.rejects(uninstallApplication(simulate), /INSTALL_DAEMON_LOCKED/);
  }
  assert.equal(await readFile(path, "utf8"), stale);
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "old release");

  const reuse = { ...options, processInspector: async (pid: number) => {
    assert.equal(pid, process.pid);
    return [reused];
  } };
  const replacedPath = `${path}.replacement`;
  await writeFile(replacedPath, stale);
  await assert.rejects(installApplication({ ...reuse, progress: async (phase: string, completed: number) => {
    if (phase === "Checking program file destinations" && completed === 0) await rename(replacedPath, path);
  } }), /INSTALL_DAEMON_LOCKED.*changed/);
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "old release");

  const pending = `${path}.pending-${id}`;
  await link(path, pending);
  await installApplication(reuse);
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "new release");
  await uninstallApplication(reuse);
  assert.equal(await readFile(path, "utf8"), stale);
  assert.equal(await readFile(pending, "utf8"), stale);
  assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
});

test("installer identifies the daemon's interrupted publication and preserves both lock names", async (t) => {
  const options = await fixture(t);
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  const id = "a".repeat(32);
  const lock = JSON.stringify({ pid: child.pid, createdAt: new Date().toISOString(), id });
  const path = join(options.dataDir, "daemon.lock");
  const unrelated = join(options.dataDir, "unrelated lock link");
  const pending = `${path}.pending-${id}`;
  await writeFile(path, lock);
  await link(path, unrelated);
  await assert.rejects(installApplication(options), /INSTALL_DAEMON_LOCKED/);
  await rename(unrelated, pending);

  await installApplication(options);
  await uninstallApplication(options);
  for (const name of [path, pending]) assert.equal(await readFile(name, "utf8"), lock);
  assert.equal((await fs.stat(path)).nlink, 2);
});

test("Unicode bridge paths, external Node CLI references and options before serve all block replacement", async (t) => {
  const { installDir } = await fixture(t);
  assert.throws(() => assertProcessesStopped([{ ProcessId: 123, ExecutablePath: join(installDir, "app/runtime/node.exe"), CommandLine: 'node cli.js mcp --stdio' }], installDir, 456), /INSTALL_BUSY/);
  assert.throws(() => assertProcessesStopped([{ ProcessId: 123, ExecutablePath: join(tmpdir(), "external/node.exe"), CommandLine: `node "${join(installDir, "app/dist/apps/daemon/src/cli.js")}" mcp --stdio` }], installDir, 456), /INSTALL_BUSY/);
  assert.throws(() => assertProcessesStopped([{ ProcessId: 123, CommandLine: 'node "C:\\other\\dist\\apps\\daemon\\src\\cli.js" --data-dir "C:\\用户 data" serve' }], installDir, 456), /INSTALL_BUSY/);
  assert.doesNotThrow(() => assertProcessesStopped([{ ProcessId: 123, ExecutablePath: join(installDir, "Uninstall.exe"), CommandLine: `"${join(installDir, "Uninstall.exe")}" /S _?=${installDir}` }], installDir, 456));
});

test("Windows program paths reject drive roots, UNC, reserved names and program/data overlap", () => {
  assert.doesNotThrow(() => validateWindowsPaths("C:\\用户 apps\\FlowHub", "C:\\用户 data\\FlowHub"));
  for (const program of ["C:\\", "\\\\server\\share\\app", "C:\\data", "C:\\data\\app", "C:\\data\\..\\app", "C:\\app.",
    "C:\\other/../app", "C:\\CON", "C:\\app\\COM¹.txt", "C:\\app\\NUL.log"])
    assert.throws(() => validateWindowsPaths(program, "C:\\data"), /INSTALL_PATH_UNSAFE/);
  assert.throws(() => validateWindowsPaths("C:\\parent", "C:\\parent\\data"), /INSTALL_PATH_UNSAFE/);
});

test("uninstall rejects traversal, reserved names and directory-link replacements without deleting data", async (t) => {
  const options = await fixture(t);
  await installApplication(options);
  const marker = join(options.installDir, ".flowhub-install.json");
  const original = await readFile(marker, "utf8");
  const state = JSON.parse(original);
  for (const name of ["../audit.json", "NUL.log", "nested/LPT².bin"]) {
    await writeFile(marker, JSON.stringify({ ...state, payloadFiles: ["obsolete.txt", name] }));
    await assert.rejects(uninstallApplication(options), /INSTALL_OWNER_INVALID/);
    assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "old release");
    assert.equal(await readFile(join(options.dataDir, "audit.json"), "utf8"), "SYNTHETIC_RETAIN_SENTINEL");
  }
  await writeFile(marker, original);
  await mkdir(join(options.installDir, "flowhub.cmd"));
  await assert.rejects(uninstallApplication(options), /INSTALL_OWNER_INVALID/);
  assert.equal(await readFile(join(options.installDir, "app/runtime/node.exe"), "utf8"), "native fixture");
  await rm(join(options.installDir, "flowhub.cmd"), { recursive: true });
  await rm(join(options.installDir, "app/runtime"), { recursive: true });
  await symlink(options.dataDir, join(options.installDir, "app/runtime"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(uninstallApplication(options), /INSTALL_PATH_UNSAFE/);
  assert.equal(await readFile(join(options.installDir, "app/obsolete.txt"), "utf8"), "old release");
});

test("uninstaller does not claim or remove an unowned directory", async (t) => {
  const options = await fixture(t);
  await put(options.installDir, "user.txt", "DO_NOT_TOUCH");
  await assert.rejects(uninstallApplication(options), /INSTALL_OWNER_INVALID/);
  assert.equal(await readFile(join(options.installDir, "user.txt"), "utf8"), "DO_NOT_TOUCH");
});

test("compiler archive hash and native PE headers reject substitutes", async (t) => {
  const { root } = await fixture(t);
  const archive = join(root, "nsis.zip");
  await writeFile(archive, "fixture bytes");
  await assert.rejects(verifyPinnedToolchain(archive, { name: "NSIS", version: "3.11", sha256: "0".repeat(64) }), /NSIS archive SHA-256 mismatch/);
  assert.throws(() => peMachine(Buffer.from("\x7fELF linux payload")), /native Windows PE/);
  const malformed = Buffer.alloc(64);
  malformed.write("MZ");
  malformed.writeUInt32LE(65535, 0x3c);
  assert.throws(() => peMachine(malformed), /Invalid Windows PE header/);
});

test("native verification checks the SQLite binding actually loaded while inventorying unused foreign prebuilds", async (t) => {
  const { root } = await fixture(t);
  const windows = join(root, "node_modules/better-sqlite3/prebuilds/win32-x64.node");
  const linux = join(root, "node_modules/better-sqlite3/prebuilds/linux-x64.node");
  await mkdir(dirname(windows), { recursive: true });
  const pe = Buffer.alloc(128);
  pe.write("MZ");
  pe.writeUInt32LE(64, 0x3c);
  pe.write("PE\0\0", 64, "binary");
  pe.writeUInt16LE(0x8664, 68);
  await writeFile(windows, pe);
  await writeFile(linux, "\x7fELF unused foreign prebuild");
  assert.deepEqual(await verifyLoadedNativeModules(root, [windows]), {
    loaded: ["node_modules/better-sqlite3/prebuilds/win32-x64.node"],
    unused: ["node_modules/better-sqlite3/prebuilds/linux-x64.node"],
  });
  await assert.rejects(verifyLoadedNativeModules(root, [linux]), /native Windows PE/);
  await assert.rejects(verifyLoadedNativeModules(root, [join(root, "external/win32-x64.node")]), /must belong to the verified bundle/);
  const wrongArch = Buffer.from(pe);
  wrongArch.writeUInt16LE(0xaa64, 68);
  await writeFile(windows, wrongArch);
  await assert.rejects(verifyLoadedNativeModules(root, [windows]), /Actually loaded binding must be Windows x64 PE/);
  await assert.rejects(verifyLoadedNativeModules(root, []), /actually loaded native binding paths/);
});

test("Linux invocation cannot generate a Windows installer", { skip: process.platform === "win32" ? "Native Windows build is covered by the actual installer smoke job" : false }, async () => {
  await assert.rejects(promisify(execFile)(process.execPath, ["scripts/windows-installer.mjs"]), (error: Error) => /WINDOWS_BUILD_REQUIRED/.test(error.message));
});
