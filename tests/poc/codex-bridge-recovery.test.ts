import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createLocalHttp } from "../../apps/daemon/src/http.js";
import { EXECUTION_TOOL_NAMES, TOOL_NAMES, result } from "../../packages/contracts/src/index.js";
import { createClient } from "../../packages/mcp-connectors/src/index.js";
import { createHubServer } from "../../packages/mcp-server/src/index.js";
import {
  renderSidebarResource,
  sidebarOpened,
  SIDEBAR_RESOURCE_URI,
  SIDEBAR_TOOL,
} from "../../packages/mcp-server/src/codex-sidebar.js";

const token = "b".repeat(64);
const bridgeModule = new URL("../../apps/mcp-bridge/src/index.js", import.meta.url).href;

async function bridge(t: TestContext, restricted = false) {
  const folder = await mkdtemp(join(tmpdir(), "flowhub-bridge-test-"));
  const control = join(folder, "lifecycle");
  const probes = join(folder, "probes");
  const tokenFile = join(folder, restricted ? "restricted-token" : "execution-token");
  const client = createClient("modern", "flowhub-bridge-recovery-test");
  t.after(async () => {
    await client.close();
    await rm(folder, { recursive: true, force: true });
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--input-type=module", "--eval", `
      import { appendFile, readFile } from "node:fs/promises";
      import { startBridge } from ${JSON.stringify(bridgeModule)};
      const [folder, control, probes, tokenFile] = process.argv.slice(1);
      await startBridge(folder, tokenFile, true, {
        prepareDaemon: async () => {
          await appendFile(probes, "probe\\n");
          const options = JSON.parse(await readFile(control, "utf8"));
          if (options.error) throw new Error(options.error);
          return options;
        },
      });
    `, folder, control, probes, ...(restricted ? [tokenFile] : [])],
    stderr: "pipe",
  });
  return { folder, control, probes, tokenFile, client, transport };
}

async function daemon(t: TestContext, options: { restricted?: boolean; dropMutation?: boolean; generation?: string } = {}) {
  const calls: string[] = [];
  let requests = 0;
  let toolLists = 0;
  let origin = "";
  const app = createLocalHttp((_subject, sidebar) =>
    createHubServer(async name => {
      calls.push(name);
      if (sidebar && name === SIDEBAR_TOOL) return sidebarOpened({ items: [], hasMore: false });
      return result({ origin });
    }, options.restricted ? EXECUTION_TOOL_NAMES : TOOL_NAMES,
    sidebar ? { readSidebar: () => renderSidebarResource(origin) } : {}),
  options.restricted ? "a".repeat(64) : token,
  options.restricted ? header => header === "Bearer " + token ? "restricted" : undefined : undefined,
  options.generation ?? "current");
  app.addHook("onRequest", async () => { requests++; });
  app.addHook("preHandler", async (request, reply) => {
    const body = request.body as { method?: string; params?: { name?: string } } | undefined;
    if (body?.method === "tools/list") toolLists++;
    if (options.dropMutation && body?.method === "tools/call" && body.params?.name === "workflow_draft_create") {
      calls.push(body.params.name);
      reply.hijack();
      request.raw.socket.destroy();
    }
  });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  return { origin, calls, requests: () => requests, toolLists: () => toolLists };
}

function endpoint(folder: string, origin: string, bootId = "current") {
  return writeFile(join(folder, "endpoint.json"), JSON.stringify({ port: Number(new URL(origin).port), bootId }));
}

function resourceText(resource: { uri: string; text?: unknown }) {
  assert.ok(typeof resource.text === "string");
  return resource.text;
}

function toolError(response: CallToolResult, code: string) {
  assert.equal(response.isError, true);
  const { error } = response.structuredContent as { error: { code: string; message: string } };
  assert.equal(error.code, code);
  return error.message;
}

test("personal STDIO registers offline and recovers in the same session", async t => {
  const b = await bridge(t);
  await b.client.connect(b.transport, { timeout: 3000 });
  assert.deepEqual((await b.client.listTools()).tools.map(tool => tool.name).sort(), [...TOOL_NAMES].sort());
  assert.equal((await b.client.listResources()).resources[0]?.uri, SIDEBAR_RESOURCE_URI);
  await assert.rejects(access(b.probes), { code: "ENOENT" });

  await writeFile(b.control, JSON.stringify({ error: "PORT_IN_USE: synthetic-private-detail" }));
  const offline = await b.client.readResource({ uri: SIDEBAR_RESOURCE_URI });
  const html = resourceText(offline.contents[0]!);
  assert.match(html, /data-connection-error="PORT_IN_USE/);
  assert.match(html, /data-workspace=""/);
  assert.doesNotMatch(html, /synthetic-private-detail/);
  const initial = await b.client.callTool({ name: "workflow_search", arguments: { query: "test" } });
  assert.match(toolError(initial, "PORT_IN_USE"), /port is occupied/);

  const live = await daemon(t);
  await endpoint(b.folder, live.origin);
  await writeFile(b.tokenFile, token);
  await writeFile(b.control, JSON.stringify({ generation: "current", origin: live.origin }));
  const reopened = await b.client.callTool({ name: SIDEBAR_TOOL, arguments: {} });
  assert.deepEqual(reopened.structuredContent, { opened: true });
  assert.equal(reopened._meta?.["flowhub/workspace-url"], live.origin + "/");
  const healthy = await b.client.readResource({ uri: SIDEBAR_RESOURCE_URI });
  assert.ok(resourceText(healthy.contents[0]!).includes(`data-workspace="${live.origin}/"`));
  assert.equal(live.toolLists(), 1);
});

test("changed generation shares one refresh, mismatched endpoints and authentication fail closed", async t => {
  const b = await bridge(t);
  const first = await daemon(t, { generation: "first" }), second = await daemon(t, { generation: "second" });
  const call = () => b.client.callTool({ name: "workflow_search", arguments: { query: "test" } });
  await b.client.connect(b.transport);
  await writeFile(b.tokenFile, token);
  await endpoint(b.folder, first.origin, "first");
  await writeFile(b.control, JSON.stringify({ generation: "first", origin: first.origin }));
  assert.deepEqual((await call()).structuredContent, { origin: first.origin });

  await writeFile(b.control, JSON.stringify({ generation: "second", origin: second.origin }));
  const firstRequestCount = first.requests();
  toolError(await call(), "DAEMON_ENDPOINT_CHANGED");
  assert.equal(first.requests(), firstRequestCount);
  assert.equal(second.requests(), 0);

  await endpoint(b.folder, second.origin, "second");
  await writeFile(b.tokenFile, "c".repeat(64));
  toolError(await call(), "AUTH_REQUIRED");
  assert.deepEqual(second.calls, []);
  await writeFile(b.tokenFile, token);

  const requests = await Promise.all([call(), call(), call()]);
  assert.deepEqual(requests.map(response => response.structuredContent),
    Array.from({ length: 3 }, () => ({ origin: second.origin })));
  assert.deepEqual(second.calls, Array.from({ length: 3 }, () => "workflow_search"));
  assert.equal(second.toolLists(), 1);
  assert.equal(first.toolLists(), 1);
});


test("the authenticated transport rejects a new daemon at the already verified port", async t => {
  const b = await bridge(t);
  const replacement = await daemon(t, { generation: "replacement" });
  await b.client.connect(b.transport);
  await writeFile(b.tokenFile, token);
  await endpoint(b.folder, replacement.origin, "verified");
  await writeFile(b.control, JSON.stringify({ generation: "verified", origin: replacement.origin }));
  const search = () => b.client.callTool({ name: "workflow_search", arguments: { query: "test" } });
  toolError(await search(), "DAEMON_ENDPOINT_CHANGED");
  assert.deepEqual(replacement.calls, []);
  await endpoint(b.folder, replacement.origin, "replacement");
  await writeFile(b.control, JSON.stringify({ generation: "replacement", origin: replacement.origin }));
  assert.deepEqual((await search()).structuredContent, { origin: replacement.origin });
});

test("a lost mutation response is never dispatched again, and the next call reconnects", async t => {
  const b = await bridge(t);
  const live = await daemon(t, { dropMutation: true });
  await b.client.connect(b.transport);
  await writeFile(b.tokenFile, token);
  await endpoint(b.folder, live.origin);
  await writeFile(b.control, JSON.stringify({ generation: "current", origin: live.origin }));

  const response = await b.client.callTool({ name: "workflow_draft_create", arguments: {
    name: "Synthetic", environment: "test", mode: "auto", template: "blank", idempotencyKey: "synthetic-mutation",
  } });
  assert.match(toolError(response, "DAEMON_UNAVAILABLE"), /Verify the operation's status/);
  assert.deepEqual(live.calls, ["workflow_draft_create"]);
  const search = await b.client.callTool({ name: "workflow_search", arguments: { query: "test" } });
  assert.deepEqual(search.structuredContent, { origin: live.origin });
  assert.deepEqual(live.calls, ["workflow_draft_create", "workflow_search"]);
  assert.equal(live.toolLists(), 2);
});

test("a token-file bridge keeps the eager authenticated execution surface", async t => {
  const b = await bridge(t, true);
  const live = await daemon(t, { restricted: true });
  await writeFile(b.tokenFile, token);
  await endpoint(b.folder, live.origin);
  await b.client.connect(b.transport, { timeout: 3000 });
  assert.deepEqual((await b.client.listTools()).tools.map(tool => tool.name).sort(), [...EXECUTION_TOOL_NAMES].sort());
  const search = await b.client.callTool({ name: "workflow_search", arguments: { query: "test" } });
  assert.deepEqual(search.structuredContent, { origin: live.origin });
  await assert.rejects(readFile(b.probes), { code: "ENOENT" });
});
