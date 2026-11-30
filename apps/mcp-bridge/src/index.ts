import {
  Client,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { setTimeout as delay } from "node:timers/promises";
import { createHubServer } from "../../../packages/mcp-server/src/index.js";
import {
  SIDEBAR_RESOURCE_URI,
  SIDEBAR_TOOL,
  renderSidebarResource,
} from "../../../packages/mcp-server/src/codex-sidebar.js";
import {
  MODERN_PROTOCOL,
  VERSION,
  failure,
  TOOL_NAMES,
  type ToolName,
} from "../../../packages/contracts/src/index.js";
import { bootAuthorizationToken, readEndpoint } from "../../daemon/src/local-config.js";

type DaemonIdentity = { generation: string; origin: string };
export type SidebarLifecycle = {
  prepareDaemon: () => Promise<DaemonIdentity>;
};

const unavailable = "DAEMON_UNAVAILABLE: run flowhub serve first, using the same --data-dir.";
const incompatible = "DAEMON_MCP_INCOMPATIBLE: the daemon does not expose the personal Codex tools and sidebar.";
const diagnostics = {
  DAEMON_UNAVAILABLE: "Check that the configured FlowHub service is running.",
  DAEMON_ALREADY_RUNNING: "Another FlowHub service owns the data directory.",
  DAEMON_LOCK_UNVERIFIED: "FlowHub could not verify the data directory lock owner. Check the daemon's status.",
  DAEMON_LOCK_UNSUPPORTED: "FlowHub could not verify lock ownership on this system or filesystem.",
  DAEMON_VERSION_MISMATCH: "The active FlowHub service belongs to a different build. Stop it before opening this plugin.",
  DAEMON_STARTUP_TIMEOUT: "FlowHub did not become ready. Check the service with flowhub-plugin status.",
  DAEMON_ENDPOINT_CHANGED: "The configured endpoint changed during connection. Check the service and retry.",
  DAEMON_MCP_INCOMPATIBLE: "The daemon does not expose the personal Codex tools and sidebar. Check the installed version.",
  PORT_IN_USE: "The service port is occupied. Check the configured FlowHub instance.",
  TOKEN_FILE_INVALID: "FlowHub could not read its generated local execution token.",
  MIGRATION_MISMATCH: "The database schema is incompatible with this FlowHub build.",
  RESTORE_INCOMPLETE: "A restore was interrupted. Keep the restore files and check the last verified backup.",
  EACCES: "The operating system denied access to the FlowHub runtime or data directory.",
  EPERM: "The operating system denied a FlowHub startup operation.",
  ENOSPC: "The FlowHub workspace volume is out of space.",
  EROFS: "The FlowHub workspace volume is read-only.",
  EMFILE: "The FlowHub process could not open another file or connection.",
  ENFILE: "The operating system could not open another file or connection.",
  ENOENT: "A FlowHub program or workspace file is missing.",
  EIO: "The operating system reported an I/O failure.",
  EBUSY: "A FlowHub file or resource is busy.",
  EADDRINUSE: "The service port is occupied.",
  SQLITE_BUSY: "The FlowHub database is busy.",
  SQLITE_LOCKED: "The FlowHub database is locked.",
  SQLITE_READONLY: "The FlowHub database is read-only.",
  SQLITE_FULL: "The FlowHub database volume has no free space.",
  SQLITE_CANTOPEN: "FlowHub could not open its database.",
  SQLITE_IOERR: "The FlowHub database reported a storage error.",
  SQLITE_CORRUPT: "The FlowHub database failed a storage integrity check.",
  SQLITE_NOTADB: "FlowHub could not read its workspace file as a database.",
  STARTUP_FAILED: "Check the runtime version, data-directory permissions and the local service.",
};

function diagnostic(error: unknown, dispatched = false) {
  if (error instanceof SdkHttpError && error.status === 412)
    return { code: "DAEMON_ENDPOINT_CHANGED", message: diagnostics.DAEMON_ENDPOINT_CHANGED };
  if (error instanceof UnauthorizedError ||
      (error instanceof SdkHttpError && [401, 403].includes(error.status))) {
    return { code: "AUTH_REQUIRED", message: "The daemon rejected the local MCP identity." };
  }
  const code = error instanceof Error ? error.message.split(":", 1)[0] : undefined;
  if (code && Object.hasOwn(diagnostics, code)) {
    return { code, message: diagnostics[code as keyof typeof diagnostics] };
  }
  return {
    code: "DAEMON_UNAVAILABLE",
    message: dispatched
      ? "No daemon response was received. Verify the operation's status before retrying."
      : diagnostics.DAEMON_UNAVAILABLE,
  };
}

function hasSidebar(tools: Tool[]) {
  const sidebar = tools.find(tool => tool.name === SIDEBAR_TOOL);
  const ui = sidebar?._meta?.ui as { resourceUri?: string } | undefined;
  return ui?.resourceUri === SIDEBAR_RESOURCE_URI;
}

async function connect(
  dataDir: string, tokenFile: string | undefined, requestSidebar: boolean, expected?: DaemonIdentity,
) {
  const { url, token } = await readEndpoint(dataDir, tokenFile, expected);
  const target = new URL(url);
  const credential = expected ? bootAuthorizationToken(token, expected.generation) : token;
  let endpointWasChanged = false;
  const client = new Client(
    { name: "flowhub-stdio-bridge", version: VERSION },
    {
      versionNegotiation: { mode: { pin: MODERN_PROTOCOL } },
    },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(target, {
        fetch: async (input, init) => {
          const response = await fetch(input, { ...init, redirect: "error" });
          if (response.status === 412) endpointWasChanged = true;
          return response;
        },
        requestInit: {
          headers: {
            Authorization: `Bearer ${credential}`,
            ...(requestSidebar ? { "X-FlowHub-Codex-Sidebar": "1" } : {}),
            ...(expected ? { "X-FlowHub-Expected-Boot": expected.generation } : {}),
          },
          redirect: "error",
        },
      }),
      { timeout: 5000 },
    );
    const { tools } = await client.listTools(undefined, { timeout: 5000 });
    if (expected && (!TOOL_NAMES.every(name => tools.some(tool => tool.name === name)) || !hasSidebar(tools)))
      throw new Error(incompatible);
    return { client, tools, origin: target.origin, generation: expected?.generation, inFlight: 0, retired: false };
  } catch (error) {
    await client.close().catch(() => {});
    if (expected && endpointWasChanged) throw new Error("DAEMON_ENDPOINT_CHANGED: the daemon restarted during connection.");
    if (expected) throw error;
    // A non-launching bridge must authenticate before presenting its tool set.
    throw new Error(unavailable);
  }
}

type Upstream = Awaited<ReturnType<typeof connect>>;

/** The optional Codex launcher supplies the lifecycle. This bridge only connects and forwards. */
export async function startBridge(
  dataDir: string, tokenFile?: string, codexSidebar = false, lifecycle?: SidebarLifecycle,
) {
  const requestSidebar = codexSidebar && !tokenFile;
  const personal = requestSidebar ? lifecycle : undefined;
  const eager = personal ? undefined : await connect(dataDir, tokenFile, requestSidebar);
  let upstream = eager;
  let refreshing: Promise<Upstream> | undefined;
  let closing: Promise<void> | undefined;

  function retire(connection: Upstream) {
    connection.retired = true;
    if (!connection.inFlight) void connection.client.close().catch(() => {});
  }

  async function ready() {
    if (closing) throw new Error(unavailable);
    if (!personal) return eager!;
    return refreshing ??= (async () => {
      const expected = await personal.prepareDaemon();
      if (closing) throw new Error(unavailable);
      if (upstream?.generation === expected.generation && upstream.origin === expected.origin)
        return upstream;
      const next = await connect(dataDir, undefined, true, expected);
      if (closing) {
        retire(next);
        throw new Error(unavailable);
      }
      if (upstream) retire(upstream);
      upstream = next;
      return next;
    })().finally(() => { refreshing = undefined; });
  }

  async function forward<T>(call: (target: Upstream) => Promise<T>) {
    const target = await ready();
    if (closing) throw new Error(unavailable);
    target.inFlight++;
    try {
      return await call(target);
    } catch (error) {
      if (personal && target === upstream) {
        upstream = undefined;
        retire(target);
      }
      throw error;
    } finally {
      if (--target.inFlight === 0 && target.retired)
        void target.client.close().catch(() => {});
    }
  }

  const advertised: readonly ToolName[] = eager
    ? TOOL_NAMES.filter(name => eager.tools.some(tool => tool.name === name))
    : TOOL_NAMES;
  const sidebarAvailable = requestSidebar && (personal || (eager && hasSidebar(eager.tools)));
  const handle = serveStdio(
    () =>
      createHubServer(async (name, args) => {
        let dispatched = false;
        try {
          return await forward(async ({ client, origin }) => {
            dispatched = true;
            const result = (await client.callTool(
              { name, arguments: args },
              { timeout: 10000 },
            )) as CallToolResult;
            const content = result.structuredContent as { opened?: boolean } | undefined;
            if (personal && name === SIDEBAR_TOOL && content?.opened === true) {
              return { ...result, _meta: { ...result._meta, "flowhub/workspace-url": origin + "/" } };
            }
            return result;
          });
        } catch (error) {
          const issue = diagnostic(error, dispatched);
          return failure(issue.code, issue.message);
        }
      }, advertised, sidebarAvailable ? {
        readSidebar: async () => {
          const read = forward(({ client }) =>
            client.readResource({ uri: SIDEBAR_RESOURCE_URI }, { timeout: 5000 })).catch(error => {
            if (!personal) throw error;
            return renderSidebarResource(undefined, diagnostic(error));
          });
          if (!personal) return read;
          return Promise.race([
            read,
            delay(500, undefined, { ref: false }).then(() => renderSidebarResource(undefined, {
              code: "DAEMON_STARTING", message: "FlowHub is connecting. You can retry in this workspace.",
            })),
          ]);
        },
      } : {}),
    {
      legacy: "serve",
      onerror: () =>
        process.stderr.write("MCP_PROTOCOL_ERROR: invalid STDIO exchange.\n"),
    },
  );
  const stdinEnd = () => { void close(); };
  const close = () => closing ??= (async () => {
    process.stdin.removeListener("end", stdinEnd);
    await handle.close();
    await refreshing?.catch(() => {});
    await upstream?.client.close().catch(() => {});
  })();
  process.stdin.once("end", stdinEnd);
  return { close };
}
