import {
  mkdir,
  realpath,
  readFile,
  writeFile,
  open,
  link,
  unlink,
  chmod,
  lstat,
  stat,
  mkdtemp,
  rename,
  rm,
} from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes, createHash, createHmac, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function defaultDataDir(): string {
  return process.platform === "win32"
    ? join(process.env.LOCALAPPDATA ?? homedir(), "MCP-FlowHub")
    : join(
        process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"),
        "mcp-flowhub",
      );
}

export async function prepareDataDir(dir: string): Promise<string> {
  await mkdir(resolve(dir), { recursive: true, mode: 0o700 });
  const root = await realpath(resolve(dir));
  await chmod(root, 0o700);
  return root;
}

function locked(): Error {
  return new Error("DAEMON_ALREADY_RUNNING: Data directory is locked by a live or unverifiable owner.");
}

const invalidLock = () => new Error(
  "DAEMON_LOCK_UNVERIFIED: Lock record cannot be verified. Stop FlowHub and its launchers and confirm the data directory is unused before preserving and moving the lock file.",
);
const processBirthFormat = /^(?:linux:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:\d+|darwin:[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}|win32:[1-9]\d{0,18})$/;
const lockIdFormat = /^[a-f0-9]{32}$/;

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function statIfPresent(path: string) {
  return lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

function pendingLockPath(path: string, id: string): string {
  return `${path}.pending-${id}`;
}

async function readLock(path: string, allowPending = false) {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size > 1024n || before.nlink > (allowPending ? 2n : 1n))
    throw invalidLock();
  const contents = await readFile(path, "utf8");
  let pid: unknown, createdAt: unknown, id: unknown, processBirth: unknown;
  try {
    ({ pid, createdAt, id, processBirth } = JSON.parse(contents));
  } catch {
    throw invalidLock();
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
      typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
      (processBirth !== undefined && (typeof processBirth !== "string" || !processBirthFormat.test(processBirth))))
    throw invalidLock();
  // A crash after publication can leave both names for the same inode. Reject
  // other hard links and recheck the canonical file after inspecting its alias.
  const pending = allowPending && before.nlink === 2n && typeof id === "string" && lockIdFormat.test(id)
    ? pendingLockPath(path, id) : undefined;
  const alias = pending ? await statIfPresent(pending) : undefined;
  const info = await lstat(path, { bigint: true });
  if (!sameFile(info, before) || info.size !== before.size || info.mtimeNs !== before.mtimeNs)
    throw locked();
  if (info.nlink === 1n) return { info, contents, pid, processBirth, pending: undefined };
  if (info.nlink === 2n && alias?.isFile() && sameFile(info, alias))
    return { info, contents, pid, processBirth, pending };
  throw invalidLock();
}

function readLockIfPresent(path: string, allowPending = false) {
  return readLock(path, allowPending).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

async function readProcessBirth(pid: number): Promise<string | undefined> {
  try {
    let birth: string | undefined;
    if (process.platform === "linux") {
      const [bootId, stat] = await Promise.all([
        readFile("/proc/sys/kernel/random/boot_id", "utf8"),
        readFile(`/proc/${pid}/stat`, "utf8"),
      ]);
      // Field 22 is measured in ticks since boot. The comm field can contain
      // spaces and parentheses, so locate its closing parenthesis first.
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      birth = `linux:${bootId.trim()}:${start}`;
    } else if (process.platform === "darwin") {
      const { stdout } = await exec("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        env: { LC_ALL: "C", TZ: "UTC0" }, timeout: 2500, maxBuffer: 4096,
      });
      birth = `darwin:${stdout.trim()}`;
    } else if (process.platform === "win32") {
      const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const command = "$ErrorActionPreference = 'Stop'; " +
        `$owner = [System.Diagnostics.Process]::GetProcessById(${pid}); ` +
        "$owner.StartTime.ToUniversalTime().ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)";
      const execution = exec(powershell, ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", command], {
        windowsHide: true, timeout: 2500, maxBuffer: 4096,
      });
      execution.child.stdin?.end();
      birth = `win32:${(await execution).stdout.trim()}`;
    }
    return birth && processBirthFormat.test(birth) ? birth : undefined;
  } catch {
    return undefined;
  }
}

let ownProcessBirth: Promise<string | undefined> | undefined;
async function lockRecord(id = randomBytes(16).toString("hex")): Promise<string> {
  return JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString(),
    id,
    processBirth: await (ownProcessBirth ??= readProcessBirth(process.pid)),
  });
}

function pidIsAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  return false;
}

async function requireDeparted({ pid, processBirth }: { pid: number; processBirth: string | undefined }): Promise<void> {
  if (processBirth && !processBirth.startsWith(`${process.platform}:`)) throw invalidLock();
  if (pidIsAbsent(pid)) return;
  if (processBirth) {
    const currentBirth = await readProcessBirth(pid);
    if (currentBirth ? currentBirth !== processBirth : pidIsAbsent(pid)) return;
  }
  throw locked();
}

async function claimRecovery(path: string, contents: string) {
  const hash = createHash("sha256").update(contents).digest("hex").slice(0, 24);
  const root = path + ".reclaim-" + hash;
  const staging = await mkdtemp(join(dirname(path), ".reclaim-"));
  let claim = root;
  try {
    // Rename publishes the complete owner record. A nonempty directory
    // cannot replace another nonempty claim on Unix or Windows.
    await writeFile(join(staging, "owner.json"), await lockRecord(), { mode: 0o600, flush: true });
    for (;;) {
      try {
        await rename(staging, claim);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(code ?? "")) throw error;
        const info = await lstat(claim).catch((statError: NodeJS.ErrnoException) => {
          if (statError.code === "ENOENT") throw locked();
          throw statError;
        });
        if (!info.isDirectory()) throw invalidLock();
        const owner = await readLockIfPresent(join(claim, "owner.json"));
        if (!owner) throw locked();
        await requireDeparted(owner);
        // Leave the departed owner's claim in place so observers of this
        // generation all contend for the same next slot.
        claim = join(claim, "next");
      }
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return async (retireGeneration: boolean) => {
    // Hide the claim atomically before deleting its contents. After the old
    // daemon lock is gone, all claims for its generation can be retired.
    try {
      await rename(retireGeneration ? root : claim, staging);
    } catch {
      return;
    }
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  };
}

async function publishLock(source: string, path: string): Promise<boolean> {
  try {
    await link(source, path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV")
      throw new Error("DAEMON_LOCK_UNSUPPORTED: Use a local data directory on a file system that supports hard links.", { cause: error });
    throw error;
  }
}

async function removePending(path: string, owner: BigIntStats): Promise<void> {
  const info = await statIfPresent(path);
  if (info?.isFile() && sameFile(info, owner)) await unlink(path);
}

async function recoverAndPublishLock(source: string, path: string) {
  const observed = await readLockIfPresent(path, true);
  if (observed) await requireDeparted(observed);
  const release = observed && await claimRecovery(path, observed.contents);
  let retired = false;
  try {
    if (observed) {
      // Recheck the original owner after claiming recovery, then read the
      // path again to catch replacements during the OS process inspection.
      await requireDeparted(observed);
      const current = await readLockIfPresent(path, true);
      if (current) {
        if (!sameFile(current.info, observed.info) || current.contents !== observed.contents) throw locked();
        if (current.pending) await removePending(current.pending, current.info);
        await unlink(path);
      }
      retired = true;
    }
    if (!await publishLock(source, path)) throw locked();
  } finally {
    await release?.(retired);
  }
}

export async function acquireLock(dir: string): Promise<() => Promise<void>> {
  const path = join(dir, "daemon.lock");
  const id = randomBytes(16).toString("hex");
  const source = pendingLockPath(path, id);
  const contents = await lockRecord(id);
  const staged = await open(source, "wx", 0o600);
  let owner: BigIntStats | undefined;
  try {
    try {
      owner = await staged.stat({ bigint: true });
      await staged.writeFile(contents);
      await staged.sync();
    } finally {
      await staged.close();
    }
    // link creates the final name only if absent. Its contents are already
    // complete and the staged file is on the same filesystem.
    if (!await publishLock(source, path)) await recoverAndPublishLock(source, path);
  } finally {
    if (owner) await removePending(source, owner).catch(() => {});
  }
  let released: Promise<void> | undefined;
  return () => released ??= (async () => {
    const current = await statIfPresent(path);
    if (!current?.isFile() || !sameFile(current, owner)) return;
    const saved = await readLockIfPresent(path, true);
    if (!saved || !sameFile(saved.info, owner) || saved.contents !== contents) return;
    await removePending(source, owner);
    await unlink(path);
  })();
}

export async function loadOrCreateToken(dir: string): Promise<string> {
  const path = join(dir, "execution-token");
  if (!await statIfPresent(path)) {
    const staged = path + ".pending-" + randomBytes(16).toString("hex");
    try {
      await writeFile(staged, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600, flush: true });
      await publishLock(staged, path);
    } finally {
      await rm(staged, { force: true }).catch(() => {});
    }
  }
  const token = (await readSmallLocalFile(path, 1024))?.trim();
  if (token === undefined || !/^[a-f0-9]{64}$/.test(token))
    throw new Error(
      "TOKEN_FILE_INVALID: expected a generated local execution token.",
    );
  await chmod(path, 0o600);
  return token;
}
export function tokenMatches(
  authorization: string | undefined,
  token: string,
): boolean {
  if (!authorization?.startsWith("Bearer ")) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(authorization.slice(7)), digest(token));
}

export function bootAuthorizationToken(token: string, bootId: string): string {
  return createHmac("sha256", token).update("flowhub-daemon-boot:" + bootId).digest("hex");
}

async function readSmallLocalFile(path: string, limit: number, followSymlink = false): Promise<string | undefined> {
  // Custom token references may point through a symlink to a regular file.
  if (!(await (followSymlink ? stat(path) : lstat(path))).isFile()) return;
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (followSymlink ? 0 : constants.O_NOFOLLOW ?? 0);
  const file = await open(path, flags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) return;
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) return;
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await file.close();
  }
}

async function readDaemonRecord(path: string): Promise<Record<string, unknown> | undefined> {
  const contents = await readSmallLocalFile(path, 1024);
  if (!contents) return;
  const data: unknown = JSON.parse(contents);
  if (data && typeof data === "object" && !Array.isArray(data))
    return data as Record<string, unknown>;
}

/** Cheap liveness hint for an already authenticated connection. Fresh connections still verify daemon health. */
export async function readLiveDaemonIdentity(dir: string) {
  try {
    const [endpoint, lock] = await Promise.all([
      readDaemonRecord(join(dir, "endpoint.json")),
      readDaemonRecord(join(dir, "daemon.lock")),
    ]);
    if (!endpoint || endpoint.pid !== lock?.pid) return;
    const { pid, port, bootId } = endpoint;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff ||
        typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535 ||
        typeof bootId !== "string" || !bootId) return;
    process.kill(pid, 0);
    return { generation: bootId, origin: `http://127.0.0.1:${port}` };
  } catch {
    // Missing, replaced or unreadable records force full lifecycle verification.
  }
}

async function readLocalEndpoint(dir: string) {
  try {
    const endpoint = await readDaemonRecord(join(dir, "endpoint.json"));
    const port = endpoint?.port;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new Error("invalid endpoint");
    const bootId = typeof endpoint?.bootId === "string" ? endpoint.bootId : undefined;
    return { origin: new URL(`http://127.0.0.1:${port}/`), bootId };
  } catch {
    throw new Error(
      "DAEMON_UNAVAILABLE: run flowhub serve first, using the same --data-dir.",
    );
  }
}

export async function readLocalOrigin(dir: string): Promise<URL> {
  return (await readLocalEndpoint(dir)).origin;
}

export async function readEndpoint(
  dir: string,
  tokenFile?: string,
  expected?: { generation: string; origin: string },
): Promise<{ url: string; token: string }> {
  const { origin, bootId } = await readLocalEndpoint(dir);
  if (expected && (origin.origin !== expected.origin || bootId !== expected.generation))
    throw new Error("DAEMON_ENDPOINT_CHANGED: the configured endpoint changed during connection.");
  try {
    const token = (await readSmallLocalFile(tokenFile ?? join(dir, "execution-token"), 1024, tokenFile !== undefined))?.trim();
    if (token === undefined || !/^[a-f0-9]{64}$/.test(token)) throw new Error("invalid token");
    return { url: new URL("mcp", origin).href, token };
  } catch {
    throw new Error(
      "DAEMON_UNAVAILABLE: run flowhub serve first, using the same --data-dir.",
    );
  }
}
