import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const filename = "daemon-last-failure.json";
const phases = ["startup", "execution", "runtime", "shutdown"] as const;
type Phase = typeof phases[number];
const specificCodes = new Set([
  "DAEMON_LOCK_UNVERIFIED", "DAEMON_LOCK_UNSUPPORTED", "TOKEN_FILE_INVALID",
  "PORT_IN_USE", "MIGRATION_MISMATCH", "RESTORE_INCOMPLETE", "EACCES", "EPERM",
  "ENOSPC", "EROFS", "EMFILE", "ENFILE", "ENOENT", "EIO", "EBUSY", "EADDRINUSE",
  "EXECUTION_STORAGE_UNAVAILABLE", "EXECUTION_INTERNAL_ERROR",
  "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_CANTOPEN",
  "SQLITE_FULL", "SQLITE_IOERR", "SQLITE_CORRUPT", "SQLITE_NOTADB",
]);
const fallback: Record<Phase, string> = {
  startup: "STARTUP_FAILED",
  execution: "EXECUTION_INTERNAL_ERROR",
  runtime: "DAEMON_RUNTIME_FAILURE",
  shutdown: "SHUTDOWN_FAILED",
};

function knownCode(error: unknown): string | undefined {
  const value = error as { code?: unknown; message?: unknown } | undefined;
  const messageCode = typeof value?.message === "string" ? value.message.split(":", 1)[0] : undefined;
  for (const code of [typeof error === "string" ? error : value?.code, messageCode]) {
    if (typeof code === "string" && specificCodes.has(code)) return code;
    const sqliteBase = typeof code === "string" && /^SQLITE_[A-Z0-9_]+$/.test(code) ? code.split("_").slice(0, 2).join("_") : "";
    if (specificCodes.has(sqliteBase)) return sqliteBase;
  }
}

export function daemonStartupMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  // These prefixes originate in the launcher, lock, and restore code.
  if (/^(DAEMON_ALREADY_RUNNING|DAEMON_LOCK_UNVERIFIED|DAEMON_LOCK_UNSUPPORTED|PORT_IN_USE|RESTORE_INCOMPLETE|TOKEN_FILE_INVALID):/.test(message))
    return message;
  const code = knownCode(error);
  if (code === "MIGRATION_MISMATCH")
    return "MIGRATION_MISMATCH: The database schema is incompatible with this FlowHub build.";
  return `${code ?? fallback.startup}: check the runtime, data-directory permissions and local storage.`;
}

export function recordDaemonFailure(dataDir: string, phase: Phase, error: unknown) {
  // Losing the election to a live daemon is normal on concurrent launches.
  if (phase === "startup" && error instanceof Error && error.message.startsWith("DAEMON_ALREADY_RUNNING:")) return;
  const target = join(dataDir, filename);
  const staged = target + "." + randomUUID() + ".tmp";
  try {
    const record = { phase, code: knownCode(error) ?? fallback[phase], at: new Date().toISOString() };
    writeFileSync(staged, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(staged, target);
  } catch {
    // The storage failure being diagnosed can also prevent writing this file.
  } finally {
    try { rmSync(staged, { force: true }); } catch { /* Best effort. */ }
  }
}

export function readDaemonFailure(dataDir: string) {
  try {
    const path = join(dataDir, filename);
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024) return;
    const { phase, code, at } = JSON.parse(readFileSync(path, "utf8"));
    if (phases.includes(phase) && (specificCodes.has(code) || code === fallback[phase as Phase]) &&
        typeof at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at))
      return { phase, code, at };
  } catch { /* No readable diagnostic. */ }
}
