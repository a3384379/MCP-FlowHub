import type { McpServer, ReadResourceResult } from "@modelcontextprotocol/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION, result, projectRoot } from "../../contracts/src/index.js";

export const SIDEBAR_TOOL = "project_help_search";
export const SIDEBAR_RESOURCE_URI = `ui://flowhub/management-${VERSION}.html`;
const mimeType = "text/html;profile=mcp-app";
const logo = ["assets/logo.svg", "plugins/flowhub/assets/logo.svg"].flatMap(path => {
  try {
    const source = readFileSync(join(projectRoot, path), "base64");
    return [{ src: "data:image/svg+xml;base64," + source, mimeType: "image/svg+xml" }];
  } catch {
    return [];
  }
}).slice(0, 1);
export const sidebarIcons = logo;
export const sidebarToolMetadata = {
  ui: { resourceUri: SIDEBAR_RESOURCE_URI },
  "openai/ui": { entrypoints: [{ type: "global" }] },
};

// The sidebar opens its tool with {}. Existing help searches retain their query.
export function sidebarInputSchema(search: Record<string, unknown>) {
  return {
    ...search,
    required: [],
    anyOf: [{ maxProperties: 0 }, { required: ["query"] }],
  };
}

export function sidebarOpened(workflows: { items: unknown[]; hasMore: boolean }, workspaceUrl?: string) {
  return { ...result({ opened: true }), _meta: {
    "flowhub/workflows": workflows,
    ...(workspaceUrl && { "flowhub/workspace-url": workspaceUrl }),
  } };
}

export function registerSidebarResource(
  server: McpServer,
  readSidebar: (signal: AbortSignal) => ReadResourceResult | Promise<ReadResourceResult>,
) {
  server.registerResource("flowhub-management", SIDEBAR_RESOURCE_URI, {
    title: "FlowHub",
    mimeType,
  }, (_uri, context) => readSidebar(context.mcpReq.signal));
}

export function renderSidebarResource(origin?: string, issue?: { code: string; message: string }): ReadResourceResult {
  if (origin && !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error("Expected a loopback workspace origin.");
  let script = "";
  try {
    script = readFileSync(join(projectRoot, "web-dist/mcp-app/sidebar.js"), "utf8")
      .replace(/<\/script/gi, "<\\/script");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const diagnostic = issue ? escape(`${issue.code} · ${issue.message}`) : "";
  const text = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FlowHub</title></head>
<body data-workspace="${origin ? origin + "/" : ""}" data-connection-error="${diagnostic}" data-version="${VERSION}">
<main><h1>FlowHub</h1>${origin
    ? `<a href="${origin}/" target="_blank" rel="noopener noreferrer">在浏览器打开完整管理页</a>`
    : `<p role="status">${diagnostic || "FlowHub 后台暂不可用。"}</p>`}</main>
${script ? "<script>" + script + "</script>" : ""}</body></html>`;
  return {
    contents: [{
      uri: SIDEBAR_RESOURCE_URI,
      mimeType,
      text,
      _meta: { ui: { prefersBorder: false }, "openai/ui": { availableDisplayModes: ["fullscreen"] } },
    }],
  };
}
