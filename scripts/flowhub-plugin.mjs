import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { execFile, fork } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);

async function daemonRecord(dataDir, name) {
  const path = join(dataDir, name);
  if (!(await lstat(path)).isFile()) return;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 1024) return;
    const buffer = Buffer.alloc(1025);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead < buffer.length) return JSON.parse(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function readyDaemon(dataDir, timeout = 400, signal) {
  try {
    signal?.throwIfAborted();
    const { pid, port, bootId } = await daemonRecord(dataDir, "endpoint.json") ?? {};
    const lock = await daemonRecord(dataDir, "daemon.lock");
    if (pid !== lock?.pid || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
        !Number.isInteger(port) || port < 1 || port > 65535) return;
    process.kill(pid, 0);
    const origin = `http://127.0.0.1:${port}`;
    const requestTimeout = AbortSignal.timeout(timeout);
    const response = await fetch(origin + "/api/v1/health", {
      redirect: "error", signal: signal ? AbortSignal.any([requestTimeout, signal]) : requestTimeout,
    });
    if (!response.ok) return;
    const health = await response.json();
    if (health.status === "ok" && ["ALPHA", "RC"].includes(health.phase) && bootId === health.bootId)
      return { version: health.version, buildId: health.buildId, generation: bootId, origin, degraded: health.execution?.status === "degraded" };
  } catch {
    signal?.throwIfAborted();
    // The endpoint may be stale or not yet published by a concurrent startup.
  }
}

async function ensurePluginDaemon(cli, dataDir, build, port, signal) {
  const checkVersion = health => {
    if (health.version !== build.version || health.buildId !== build.id ||
        !/^[a-f0-9-]{36}$/.test(health.generation ?? ""))
      throw new Error("DAEMON_VERSION_MISMATCH: the active FlowHub service belongs to a different build. Stop it before opening this plugin.");
    return { generation: health.generation, origin: health.origin };
  };
  const running = await readyDaemon(dataDir, 400, signal);
  if (running) return checkVersion(running);

  const explicitPort = port !== undefined;
  if (port === undefined) {
    // A crash leaves the current endpoint. A clean shutdown leaves only a port hint.
    for (const name of ["endpoint.json", "last-listen.json"]) {
      const hint = await daemonRecord(dataDir, name).catch(() => undefined);
      if (Number.isInteger(hint?.port) && hint.port > 0 && hint.port <= 65535) {
        port = String(hint.port);
        break;
      }
    }
  }
  // The launcher owns startup. The MCP bridge that follows still only forwards.
  let startupError;
  let retriedAfterUnlock = false;
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const args = ["serve", "--data-dir", dataDir];
    if (port !== undefined) args.push("--port", port);
    const child = fork(cli, args, {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    startupError = undefined;
    const outcome = {};
    child.on("message", message => {
      if (typeof message?.startupError === "string") outcome.error = message.startupError;
    });
    child.on("error", () => { outcome.error ??= "STARTUP_FAILED"; });
    child.on("exit", () => { outcome.error ??= "STARTUP_FAILED"; });
    child.unref();
    try {
      do {
        const ready = await readyDaemon(dataDir, 400, signal);
        if (ready) return checkVersion(ready);
        startupError = outcome.error;
        // An implicit preference may become occupied while this workspace is stopped.
        if (startupError?.startsWith("PORT_IN_USE:") && !explicitPort && port !== "0") {
          port = "0";
          break;
        }
        if (startupError && !startupError.startsWith("DAEMON_ALREADY_RUNNING:"))
          throw new Error(startupError);
        // A contender may have lost to a daemon that was already shutting down.
        if (startupError && !retriedAfterUnlock &&
            !await lstat(join(dataDir, "daemon.lock")).then(() => true, error => error.code !== "ENOENT")) {
          retriedAfterUnlock = true;
          break;
        }
        await delay(100, undefined, { signal });
      } while (performance.now() < deadline);
    } finally {
      if (child.connected) child.disconnect();
    }
  }
  throw new Error(startupError ??
    "DAEMON_STARTUP_TIMEOUT: FlowHub is still unavailable. Retry the connection or check flowhub-plugin status.");
}

function ensureWindowsAutostart() {
  if (process.platform !== "win32")
    throw new Error("PLUGIN_AUTOSTART_PLATFORM: this command uses the Windows Task Scheduler.");
}

async function probePlugin(root, dataDir, tokenFile, build) {
  const load = path => import(pathToFileURL(join(root, path)));
  const [health, { locateCodex }, { inspectMcpConnection }, { windowsAutostart }, { readDaemonFailure }] = await Promise.all([
    readyDaemon(dataDir, 3000), load("dist/packages/host-discovery/src/index.js"),
    load("dist/apps/daemon/src/cli.js"), load("scripts/windows-autostart.mjs"),
    load("dist/apps/daemon/src/diagnostics.js"),
  ]);
  const daemon = health
    ? { origin: health.origin + "/", state: health.degraded ? "degraded" : "healthy", sameBuild: health.version === build.version && health.buildId === build.id }
    : { state: "unavailable" };
  const [plugin, autostart, mcp] = await Promise.all([
    (async () => {
      const codexPath = await locateCodex();
      if (!codexPath) return { state: "codex_not_found" };
      try {
        const { stdout } = await exec(codexPath, ["-c", "features.remote_plugin=false", "plugin", "list"],
          { timeout: 8000, windowsHide: true });
        return { state: stdout.includes("flowhub@flowhub-local") ? "registered" : "not_listed", codexPath };
      } catch (error) {
        return { state: "unverified", codexPath, error: error.code };
      }
    })(),
    windowsAutostart("status", { programDir: root, dataDir })
      .catch(error => ({ state: "unverified", error: error.message })),
    health ? inspectMcpConnection(dataDir, tokenFile, health.generation ? health : undefined)
      .then(info => ({ state: "connected", identity: tokenFile ? "restricted" : "personal", ...info }))
      .catch(() => ({ state: "unverified", code: "MCP_UNAVAILABLE" }))
      : { state: "unverified", code: "DAEMON_UNAVAILABLE" },
  ]);
  return { plugin, daemon, autostart, mcp, lastDaemonFailure: readDaemonFailure(dataDir) ?? null };
}

async function openDashboard(url) {
  const command = {
    darwin: ["/usr/bin/open", [url]],
    linux: ["xdg-open", [url]],
    win32: ["rundll32.exe", ["url.dll,FileProtocolHandler", url]],
  }[process.platform];
  try {
    await exec(command[0], command[1], { timeout: 5000, windowsHide: true });
  } catch {
    throw new Error(
      "PLUGIN_BROWSER_OPEN_FAILED: open the printed URL in a browser.",
    );
  }
}

export function connectionFile(env = process.env) {
  return join(
    resolve(env.CODEX_HOME || join(homedir(), ".codex")),
    "flowhub",
    "connection.json",
  );
}

export function validateConnection(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value.version !== 1 ||
    typeof value.dataDir !== "string" ||
    !isAbsolute(value.dataDir) ||
    (value.tokenFile !== undefined &&
      (typeof value.tokenFile !== "string" || !isAbsolute(value.tokenFile))) ||
    Object.keys(value).some(
      (key) => !["version", "dataDir", "tokenFile"].includes(key),
    )
  ) {
    throw new Error(
      "PLUGIN_CONFIG_INVALID: configure an absolute data directory and optional token-file reference.",
    );
  }
  return value;
}

export async function readConnection(file, fallbackDataDir) {
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT")
      return validateConnection({ version: 1, dataDir: fallbackDataDir });
    throw error;
  }
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) {
    throw new Error(
      "PLUGIN_CONFIG_INVALID: connection settings must be a regular local JSON file.",
    );
  }
  try {
    return validateConnection(JSON.parse(await readFile(file, "utf8")));
  } catch {
    throw new Error(
      "PLUGIN_CONFIG_INVALID: repair the connection settings before connecting.",
    );
  }
}

export async function configure(file, previous, values) {
  if (!values["data-dir"] && !values["token-file"] && !values.personal) {
    throw new Error(
      "PLUGIN_INPUT_INVALID: specify --data-dir, --token-file, or --personal.",
    );
  }
  if (values.personal && values["token-file"]) {
    throw new Error(
      "PLUGIN_INPUT_INVALID: choose a personal identity or a token-file identity.",
    );
  }
  const dataDir = values["data-dir"]
    ? resolve(values["data-dir"])
    : previous.dataDir;
  if (
    dataDir !== previous.dataDir &&
    previous.tokenFile &&
    !values["token-file"] &&
    !values.personal
  ) {
    throw new Error(
      "PLUGIN_IDENTITY_REQUIRED: select the token file for the new data directory, or explicitly use --personal.",
    );
  }
  const next = validateConnection({
    version: 1,
    dataDir,
    ...(!values.personal && (values["token-file"] || previous.tokenFile)
      ? {
          tokenFile: values["token-file"]
            ? resolve(values["token-file"])
            : previous.tokenFile,
        }
      : {}),
  });
  if (next.tokenFile && !(await lstat(next.tokenFile)).isFile()) {
    throw new Error(
      "PLUGIN_TOKEN_FILE_INVALID: choose the local token file generated by FlowHub.",
    );
  }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(file), `.connection-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(next, null, 2) + "\n");
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return next;
}

export async function main(args = process.argv.slice(2)) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      "data-dir": { type: "string" },
      "token-file": { type: "string" },
      personal: { type: "boolean" },
      port: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const command = positionals[0];
  const taskAction = command === "autostart" ? positionals[1] : undefined;
  if (values.help || !command) {
    console.log(
      "FlowHub Codex 插件\n  flowhub-plugin start [--port 18473]\n  flowhub-plugin doctor\n  flowhub-plugin status\n  flowhub-plugin autostart enable|disable|status [--data-dir PATH] [--port 18473]\n  flowhub-plugin open\n  flowhub-plugin ensure [--port 18473]\n  flowhub-plugin url\n  flowhub-plugin configure --data-dir PATH [--token-file PATH | --personal]\n  flowhub-plugin mcp\n\n个人插件在使用 FlowHub 时按需启动后台，也可在独立终端 start。Windows 登录自启由当前用户显式启用。安装方法见 docs/PLUGIN_PACKAGE.md。",
    );
    return;
  }
  if (
    positionals.length !== (command === "autostart" ? 2 : 1) ||
    !["start", "doctor", "status", "autostart", "configure", "mcp", "codex-mcp", "open", "ensure", "url"].includes(command) ||
    (command === "autostart" && !["enable", "disable", "status"].includes(taskAction)) ||
    (command !== "configure" &&
      (values["token-file"] || values.personal || command !== "autostart" && values["data-dir"])) ||
    (command !== "start" && command !== "ensure" && taskAction !== "enable" && values.port !== undefined)
  ) {
    throw new Error("PLUGIN_INPUT_INVALID: use a documented plugin command.");
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const buildInfo = await readFile(join(root, "build-info.json"));
  const build = JSON.parse(buildInfo);
  build.id = createHash("sha256").update(buildInfo).digest("hex");
  if (
    build.os !== process.platform ||
    build.arch !== process.arch ||
    build.node !== process.versions.node
  ) {
    throw new Error(
      "PLUGIN_PLATFORM_MISMATCH: use the offline plugin built for this operating system, architecture and Node runtime.",
    );
  }
  const { defaultDataDir } = await import(
    pathToFileURL(join(root, "dist/apps/daemon/src/local-config.js"))
  );
  const file = connectionFile(),
    connection = await readConnection(file, defaultDataDir());
  const cli = join(root, "dist/apps/daemon/src/cli.js");
  let preparing;
  const prepareDaemon = signal => preparing ??= ensurePluginDaemon(cli, connection.dataDir, build, values.port, signal)
    .finally(() => { preparing = undefined; });
  if (command === "status") {
    console.log(JSON.stringify(await probePlugin(root, connection.dataDir, connection.tokenFile, build), null, 2));
    return;
  }
  if (command === "autostart") {
    ensureWindowsAutostart();
    const { windowsAutostart } = await import("./windows-autostart.mjs");
    console.log(JSON.stringify(await windowsAutostart(taskAction, {
      programDir: root, dataDir: values["data-dir"] ?? connection.dataDir, port: values.port,
    }), null, 2));
    return;
  }
  if ((command === "open" || command === "ensure") && !connection.tokenFile) {
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535))
      throw new Error("CLI_INPUT_INVALID: port must be 0..65535.");
    const { origin } = await prepareDaemon();
    const url = origin + "/";
    console.log(url);
    if (command === "open") await openDashboard(url);
    return;
  }
  if (command === "url" || command === "open" || command === "ensure") {
    if (values.port !== undefined)
      throw new Error("PLUGIN_IDENTITY_REQUIRED: restricted connections use the existing daemon's port.");
    const daemon = await readyDaemon(connection.dataDir, 3000);
    if (!daemon)
      throw new Error(
        "DAEMON_UNAVAILABLE: start the configured FlowHub instance first.",
      );
    const url = daemon.origin + "/";
    console.log(url);
    if (command === "open") await openDashboard(url);
    return;
  }
  if (command === "configure") {
    console.log(
      JSON.stringify(
        {
          connectionFile: file,
          connection: await configure(file, connection, values),
        },
        null,
        2,
      ),
    );
    return;
  }
  const lifecycle = command === "codex-mcp" && !connection.tokenFile
    ? { prepareDaemon }
    : undefined;
  const { main: flowhub } = await import(pathToFileURL(cli));
  const bridge = command === "mcp" || command === "codex-mcp";
  const forwarded = [
    command === "start" ? "serve" : bridge ? "mcp" : command,
    "--data-dir",
    connection.dataDir,
  ];
  if (bridge) forwarded.push("--stdio", "--codex-sidebar");
  if (command === "start" && values.port) forwarded.push("--port", values.port);
  if (command !== "start" && connection.tokenFile)
    forwarded.push("--token-file", connection.tokenFile);
  await flowhub(forwarded, lifecycle);
}

if (
  process.argv[1] &&
  pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url
) {
  main().catch((error) => {
    const message = String(error.message);
    console.error(
      /^(PLUGIN_|DAEMON_|TOKEN_|PORT_|CLI_|RESTORE_INCOMPLETE:|MIGRATION_MISMATCH:|STARTUP_FAILED:|SQLITE_[A-Z_]+:|E(?:ACCES|PERM|NOSPC|ROFS|MFILE|NFILE|NOENT|IO|BUSY|ADDRINUSE):)/.test(message)
        ? message
        : "PLUGIN_STARTUP_FAILED: check the package, connection settings and local service.",
    );
    process.exitCode = 1;
  });
}
