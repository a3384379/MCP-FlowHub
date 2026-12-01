import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import {
  projectRoot,
  type ToolName,
  type Arguments,
} from "../../contracts/src/index.js";
import {
  ensure,
  HubError,
  id,
  now,
  hash,
  stable,
  clone,
  validate,
  mappings,
  resolveValue,
  condition,
  set,
  get,
  pointersOverlap,
  REPORT_HEADINGS,
  terminalRunStates as terminal,
  type Json,
  type Workflow,
  type Node,
} from "../../contracts/src/domain.js";
import type { Repository } from "../../persistence/src/repository.js";
import type { Vault } from "../../security/src/index.js";
import type { Connectors } from "../../mcp-connectors/src/registry.js";
import { validateWorkflow, validateWorkflowDocument } from "./validate.js";
import { queryScopes } from "./query-scope.js";
import { schemaAt } from "./mapping-schema.js";
import { MCP_RAW_RESULT } from "../../mcp-connectors/src/results.js";
import { validateReportEvidence } from "./report-verification.js";
import { legacyReportHtml, renderReportHtml, reportRenderer } from "./report-html.js";
import { businessSummary, classifyBusinessOutput } from "./business-verification.js";
import { businessStateLabel } from "../../contracts/src/business-verification.js";
import { workflowRequirements } from "../../contracts/src/workflow-requirements.js";
import { freezePluginTask, pluginOutput, validatePluginInputs } from "./host-plugin.js";
import { unselectedBranchNodes } from "./branch-paths.js";

type ExecutionFault = {
  status: "degraded";
  code: "EXECUTION_STORAGE_UNAVAILABLE" | "EXECUTION_INTERNAL_ERROR";
  sqliteCode?: string;
  since: string;
};
const MAX_ACTIVE_RUNS = 100;

export class Engine {
  private busy = new Set<string>();
  private pending = new Set<string>();
  private stopped = false;
  private inFlight = new Map<string, Promise<void>>();
  private databaseOwners = new Map<string, string>();
  private databaseWaiters = new Map<string, string[]>();
  private checkpointTimers = new Map<string, { checkpointId: string; timer: NodeJS.Timeout }>();
  private executionFault?: ExecutionFault;
  constructor(
    public repo: Repository,
    public vault: Vault,
    public connectors: Connectors,
    private readonly simulationOnly = false,
    private readonly onExecutionFailure?: (code: string) => void,
  ) {}
  get executionHealth(): { status: "ready" } | ExecutionFault {
    return this.executionFault ? { ...this.executionFault } : { status: "ready" };
  }
  private pauseExecution(error: unknown) {
    if (this.executionFault) return;
    const sqlite = error instanceof Database.SqliteError;
    this.executionFault = {
      status: "degraded",
      code: sqlite ? "EXECUTION_STORAGE_UNAVAILABLE" : "EXECUTION_INTERNAL_ERROR",
      ...(sqlite && /^SQLITE_[A-Z0-9_]{1,48}$/.test(error.code) ? { sqliteCode: error.code } : {}),
      since: now(),
    };
    this.pending.clear();
    this.databaseOwners.clear();
    this.databaseWaiters.clear();
    this.clearCheckpointTimers();
    try { void Promise.resolve(this.onExecutionFailure?.(this.executionFault.code)).catch(() => {}); }
    catch { /* An operational log failure must not interrupt fault containment. */ }
  }
  private assertExecutionReady() {
    ensure(!this.stopped, "ENGINE_STOPPED", "Daemon stopped workflow execution.", 503);
    if (this.executionFault) throw new HubError(
      this.executionFault.code,
      "Workflow execution is paused. Restore service health and restart FlowHub.",
      503,
    );
  }
  private writeExecution<T>(write: () => T): T {
    this.assertExecutionReady();
    try {
      return write();
    } catch (error) {
      if (error instanceof Database.SqliteError) {
        this.pauseExecution(error);
        this.assertExecutionReady();
      }
      throw error;
    }
  }
  private executionCommand(owner: string, operation: string, args: Arguments, command: () => Json) {
    let isNew = false;
    const response = this.writeExecution(() => this.repo.command(owner, operation, String(args.idempotencyKey), args, () => {
      isNew = true;
      return command();
    }));
    return { response, isNew };
  }
  async seed() {
    if (this.repo.get("settings", "seeded")) return;
    const existingConnection = this.repo.get("connections", "synthetic");
    ensure(
      !existingConnection || existingConnection.synthetic === true,
      "SEED_CONFLICT",
      "The built-in synthetic connection ID is already in use.",
    );
    const conn = await this.connectors.discover(
      existingConnection ?? {
        id: "synthetic",
        name: "FlowHub 合成 MCP",
        transport: "stdio",
        synthetic: true,
        protocolEra: "modern",
        revision: 1,
        disabled: false,
        tools: [],
      },
    );
    const fixture = JSON.parse(
      readFileSync(
        resolve(projectRoot, "examples/bindings.example.json"),
        "utf8",
      ),
    );
    // No SQLite transaction is held across external discovery. All seed records
    // and the completion marker commit together; legacy partial seeds resume
    // without replacing existing bindings, drafts or immutable versions.
    this.repo.tx(() => {
      if (this.repo.get("settings", "seeded")) return;
      this.repo.put("connections", conn.id, conn, existingConnection?.revision);
      for (const original of fixture.bindings) {
        const binding = {
          id: original.bindingRef,
          name: original.displayName,
          connectionId: conn.id,
          connectionRevision: conn.revision,
          environment: original.environment,
          allowedTools: original.allowedTools,
          lockedArguments: original.lockedArguments,
          allowedQueryTemplates: original.allowedQueryTemplates,
          simulationOnly: true,
          validationStatus: "MOCK_VERIFIED",
          revision: 1,
          maxRows: 100,
          timeoutSeconds: 30,
          verification: {
            synthetic: true,
            at: now(),
            scope: "Built-in synthetic protocol server only",
          },
        };
        const existing = this.repo.get("bindings", original.bindingRef);
        if (existing) {
          ensure(
            [
              "connectionId",
              "environment",
              "allowedTools",
              "lockedArguments",
              "allowedQueryTemplates",
              "simulationOnly",
            ].every(
              (key) => hash(existing[key]) === hash((binding as Json)[key]),
            ) && !existing.revoked &&
              ["MOCK_VERIFIED", "UNVERIFIED"].includes(existing.validationStatus),
            "SEED_CONFLICT",
            "An existing record conflicts with a built-in synthetic binding.",
          );
          if (existing.validationStatus === "UNVERIFIED") {
            ensure(conn.synthetic === true && conn.catalogSafetyVersion === 1 &&
              existing.verification === null && existing.connectionRevision < conn.revision,
              "SEED_CONFLICT", "An unverified synthetic binding requires an isolated legacy catalog.");
            // The connector quarantined an old catalog before seed recovery.
            // A freshly screened built-in Mock can re-establish only this exact
            // fixture scope. Keep user limits/names and immutable versions.
            this.repo.put("bindings", existing.id, {
              ...existing,
              connectionRevision: conn.revision,
              validationStatus: "MOCK_VERIFIED",
              verification: binding.verification,
              revision: existing.revision + 1,
            }, existing.revision);
          }
        } else this.repo.insert("bindings", original.bindingRef, binding);
      }
      for (const environment of ["production", "staging"]) {
        const w: Workflow = JSON.parse(
          readFileSync(
            resolve(projectRoot, "examples/incident-" + environment + ".json"),
            "utf8",
          ),
        );
        w.description =
          "纯合成演示：固定环境日志 → Agent 分析 → 只读核对 → 报告。不会连接企业系统。";
        w.tags.push("排查", "日志", "报告");
        for (const n of w.nodes)
          if (n.type === "mcp_tool")
            n.config.toolSchemaHash = conn.tools.find(
              (t: Json) => t.name === n.config.toolName,
            ).schemaHash;
        const existing = this.repo.get("workflows", w.workflowId),
          version = this.repo.get("versions", w.workflowId + "@" + w.version);
        if (existing?.deletedAt) continue;
        // An interrupted old seed may already contain an immutable legacy
        // workflow. Preserve it for explicit copy migration instead of replacing it.
        if (existing?.draft?.nodes?.some((node: Node) => node.type === "approval") ||
          version?.snapshot?.workflow?.nodes?.some((node: Node) => node.type === "approval")) continue;
        ensure(
          !version || hash(version.snapshot.workflow) === hash(w),
          "SEED_CONFLICT",
          "An existing immutable version conflicts with a built-in workflow.",
        );
        if (!existing) this.saveDraft(w, undefined, {});
        if (!version) {
          ensure(
            !existing || hash(existing.draft) === hash(w),
            "SEED_CONFLICT",
            "An existing draft conflicts with an incomplete built-in workflow.",
          );
          this.publish(w.workflowId);
        } else if (existing && !existing.defaultVersion) {
          this.repo.put(
            "workflows",
            w.workflowId,
            {
              ...existing,
              defaultVersion: version.version,
              revision: existing.revision + 1,
            },
            existing.revision,
          );
        }
      }
      this.repo.put("settings", "seeded", { version: 1, at: now() });
    });
  }
  recover() {
    if (this.stopped || this.executionFault) return;
    for (const run of this.repo.activeRuns()) {
      if (run.state === "WAITING_APPROVAL" || run.snapshot?.workflow?.nodes?.some((node: Node) => node.type === "approval")) {
        // Never resume an old snapshot under changed execution semantics.
        this.repo.tx(() => {
          if (run.dispatch) {
            const attempt = this.repo.get("attempts", run.dispatch);
            if (attempt?.state === "DISPATCHED") this.repo.put("attempts", attempt.id,
              { ...attempt, state: "OUTCOME_UNKNOWN", errorCode: "LEGACY_WORKFLOW_RETIRED", finishedAt: now() });
          }
          run.state = run.dispatch ? "OUTCOME_UNKNOWN" : "CANCELLED";
          run.steps[run.current] = run.state;
          run.errorCode = "LEGACY_WORKFLOW_RETIRED";
          delete run.checkpoint;
          this.save(run, "LEGACY_WORKFLOW_RETIRED", run.current, { errorCode: run.errorCode, phase: "before_node" });
        });
        continue;
      }
      if (this.expireCheckpoint(run)) continue;
      if (run.dispatch) {
        this.repo.tx(() => {
          const attempt = this.repo.get("attempts", run.dispatch);
          if (attempt?.runId === run.id && attempt.nodeId === run.current && attempt.state === "DISPATCHED")
            this.repo.put("attempts", attempt.id, {
              ...attempt, state: "OUTCOME_UNKNOWN", errorCode: "OUTCOME_UNKNOWN", finishedAt: now(),
            });
          run.state = "OUTCOME_UNKNOWN";
          run.errorCode = "OUTCOME_UNKNOWN";
          run.steps[run.current] = "OUTCOME_UNKNOWN";
          run.revision++;
          this.repo.put("runs", run.id, run);
          this.repo.event(run.id, "OUTCOME_UNKNOWN", {
            nodeId: run.current, errorCode: run.errorCode, phase: "tool_call",
            reason: "Interrupted after dispatch; no exactly-once assumption.",
          });
        });
      } else if (run.state === "RUNNING" || run.state === "QUEUED")
        this.schedule(run.id);
      else if (run.state === "WAITING_AGENT" && run.checkpoint)
        this.watchCheckpoint(run);
    }
  }
  saveDraft(w: Workflow, expected: number | undefined, layout: Json) {
    validateWorkflowDocument(w);
    const old = this.repo.get("workflows", w.workflowId);
    ensure(!old?.deletedAt,"WORKFLOW_NOT_AVAILABLE","工作流已删除，不能保存或重新导入相同 ID。",404);
    ensure(
      old ? expected === old.revision : expected === undefined,
      "REVISION_CONFLICT",
      "Draft changed. Reload before saving.",
      409,
    );
    const next = {
      id: w.workflowId,
      name: w.name,
      description: w.description,
      environment: w.environment,
      tags: w.tags,
      draft: clone(w),
      layout,
      revision: (old?.revision ?? 0) + 1,
      defaultVersion: old?.defaultVersion ?? null,
      enabled: old?.enabled ?? true,
      createdAt: old?.createdAt ?? now(),
      updatedAt: now(),
    };
    this.repo.put("workflows", w.workflowId, next, old?.revision);
    return next;
  }
  validateDraft(w: Workflow, capabilities?: Json[], pluginTasks?: Record<string, Json>) {
    validateWorkflowDocument(w);
    const hostInputs = new Map<string, Json>();
    for (const node of w.nodes.filter(node => node.config.kind === "host_plugin")) {
      ensure(w.mode === "guided", "HOST_CAPABILITY_UNAVAILABLE", "Installed plugin tasks require a guided workflow.");
      ensure(node.config.profile !== "flowtest_lite" || w.environment === "test",
        "ENVIRONMENT_OVERRIDE_DENIED", "FlowTest-Lite tasks require the test environment.");
      if (pluginTasks) ensure(Object.hasOwn(pluginTasks, node.id),
        "HOST_CAPABILITY_UNAVAILABLE", "The published plugin task is missing.");
      else freezePluginTask(this.repo, node);
    }
    for (const n of w.nodes) if (w.schemaVersion === "flowhub.workflow/v2" && n.config.kind === "host_tool") {
      const ref = n.config.capabilityRef;
      const cap = ref && (capabilities ? capabilities.find((item:Json)=>item&&item.capabilityId===ref.capabilityId&&(item.capabilityRevision??item.revision)===ref.revision)
        : this.repo.get("capability_revisions", ref.capabilityId + "@" + ref.revision));
      ensure(cap && cap.kind === "mcp_tool" && cap.executor === "codex_host" && cap.inputSchema && cap.outputSchema,
        "HOST_CAPABILITY_UNAVAILABLE", "Host tool requires a frozen discovered input/output contract.");
      ensure(hash(n.config.outputSchema) === hash(cap.outputSchema), "HOST_CONTRACT_MISMATCH", "Host node output schema must match the discovered capability revision.");
      if (n.config.requireHostReceipt) hostInputs.set(n.id, cap.inputSchema);
    }
    return validateWorkflow(w, this.repo.all("bindings"), this.repo.all("connections"), hostInputs);
  }
  publish(
    workflowId: string,
    expectedRevision?: number,
    changeNote = "",
    expectedBindingRevisions?: Record<string, number>,
    reviewedTests?: Json,
  ) {
    return this.repo.tx(() => {
      const wf = this.repo.get("workflows", workflowId);
      ensure(wf && !wf.deletedAt, "NOT_FOUND", "Workflow missing or deleted.", 404);
      ensure(expectedRevision === undefined || wf.revision === expectedRevision,
        "REVISION_CONFLICT", "Draft changed before publication.", 409);
      if (expectedBindingRevisions !== undefined) {
        const bindingIds = [
          ...new Set(Object.values(wf.draft.bindings).map(String)),
        ];
        ensure(
          expectedBindingRevisions &&
            typeof expectedBindingRevisions === "object" &&
            !Array.isArray(expectedBindingRevisions) &&
            Object.keys(expectedBindingRevisions).length === bindingIds.length &&
            bindingIds.every(
              (bindingId) =>
                Object.hasOwn(expectedBindingRevisions, bindingId) &&
                expectedBindingRevisions[bindingId] ===
                  this.repo.get("bindings", bindingId)?.revision,
            ),
          "REVISION_CONFLICT",
          "Bindings changed before publication; review the candidate again.",
          409,
        );
      }
      this.validateDraft(wf.draft);
      const bindingSnapshot = Object.values(wf.draft.bindings).map((ref) =>
        clone(this.repo.get("bindings", String(ref))),
      );
      const pluginTasks = Object.fromEntries(
        wf.draft.nodes.filter((node: Node) => node.config.kind === "host_plugin")
          .map((node: Node) => [node.id, freezePluginTask(this.repo, node)]),
      );
      const snapshot = {
        workflow: clone(wf.draft),
        bindings: bindingSnapshot,
        ...(Object.keys(pluginTasks).length ? { pluginTasks } : {}),
        ...(wf.draft.schemaVersion === "flowhub.workflow/v2" ? { capabilities: wf.draft.nodes.flatMap((n: Node) => {
          const ref=n.config.capabilityRef;
          if (!ref) return [];
          const cap = this.repo.get("capability_revisions", ref.capabilityId + "@" + ref.revision);
          ensure(cap && cap.capabilityId === ref.capabilityId && (cap.capabilityRevision ?? cap.revision) === ref.revision,
            "CAPABILITY_STALE", "The exact capability revision is unavailable.", 409);
          return [clone(cap)];
        }) } : {}),
        policyVersion: 1,
        ...(this.simulationOnly ? { simulationOnly: true } : {}),
        reportContract: REPORT_HEADINGS,
        ...(reviewedTests ? { validationEvidence: { draftRevision: wf.revision, structure: "SUCCEEDED", ...reviewedTests } } : {}),
      };
      const version = {
        id: workflowId + "@" + wf.draft.version,
        workflowId,
        version: wf.draft.version,
        snapshot,
        contentHash: "sha256:" + hash(snapshot),
        publishedAt: now(),
        publishedBy: "admin",
        changeNote: changeNote,
      };
      this.repo.insert("versions", version.id, version);
      this.repo.put(
        "workflows",
        workflowId,
        { ...wf, defaultVersion: version.version, revision: wf.revision + 1 },
        wf.revision,
      );
      this.repo.audit("admin", "publish", version.id);
      return version;
    });
  }
  private version(workflowId: string, version?: string) {
    const wf = this.repo.get("workflows", workflowId);
    ensure(
      wf && !wf.deletedAt && wf.enabled,
      "WORKFLOW_NOT_AVAILABLE",
      "Workflow unavailable.",
      404,
    );
    const v = this.repo.get(
      "versions",
      workflowId + "@" + (version ?? wf.defaultVersion),
    );
    ensure(v, "VERSION_MISMATCH", "Exact published version unavailable.", 409);
    ensure(!v.snapshot.workflow.nodes.some((node: Node) => node.type === "approval"),
      "LEGACY_WORKFLOW_RETIRED", "Create and publish a migrated workflow copy before starting this legacy version.", 409);
    return v;
  }
  private allowed(workflowId: string, owner: string) {
    if (owner === "execution") return true;
    const c = this.repo.get("clients", owner);
    return !!c && !c.revoked && c.workflowAllowlist.includes(workflowId);
  }
  search(args: Arguments, owner = "execution") {
    const query = String(args.query).toLocaleLowerCase(),
      filterHash = hash({
        query,
        environment: args.environment ?? null,
        tags: args.tags ?? [],
        owner,
      });
    const keywords = [
      ...new Set([
        ...(query.match(/[a-z0-9_-]+/g) ?? []),
        ...[
          "生产",
          "试运行",
          "排查",
          "支付",
          "数据库",
          "日志",
          "报告",
          "订单",
          "异常",
          "核对",
        ].filter((word) => query.includes(word)),
      ]),
    ];
    let offset = 0;
    if (args.cursor) {
      const cursor = this.repo.get("settings", "cursor:" + String(args.cursor));
      ensure(
        cursor &&
          cursor.filterHash === filterHash &&
          cursor.expires > Date.now(),
        "INPUT_INVALID",
        "Cursor expired or belongs to another search.",
      );
      offset = cursor.offset;
    }
    const ranked = this.repo
      .all("workflows")
      .filter((w) => !w.deletedAt && w.enabled && w.defaultVersion && this.allowed(w.id, owner) &&
        !this.repo.get("versions", w.id + "@" + w.defaultVersion)?.snapshot.workflow.nodes.some((node: Node) => node.type === "approval"))
      .map((w) => {
        const v = this.version(w.id),
          flow = v.snapshot.workflow;
        let score = 0;
        const matchedBy = [];
        if (
          flow.workflowId.toLowerCase() === query ||
          flow.name.toLowerCase() === query
        ) {
          score += 100;
          matchedBy.push("exact");
        }
        if (
          [
            flow.workflowId,
            flow.name,
            flow.description,
            ...flow.tags,
            ...flow.nodes.map((node: Node) => node.title),
          ].some((x: string) => x.toLowerCase().includes(query))
        ) {
          score += 10;
          matchedBy.push("keyword");
        }
        const text = [
          flow.workflowId,
          flow.name,
          flow.description,
          ...flow.tags,
          ...flow.nodes.map((node: Node) => node.title),
        ]
          .join(" ")
          .toLowerCase();
        for (const word of keywords)
          if (text.includes(word)) {
            score += word === "生产" || word === "试运行" ? 5 : 1;
            matchedBy.push("keyword:" + word);
          }
        if (args.environment === flow.environment) {
          score += 5;
          matchedBy.push("environment");
        }
        return { flow, v, score, matchedBy };
      })
      .filter(
        (x) =>
          x.score > 0 &&
          (!args.environment || x.flow.environment === args.environment) &&
          (!args.tags ||
            (args.tags as string[]).every((tag) => x.flow.tags.includes(tag))),
      )
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.flow.workflowId.localeCompare(b.flow.workflowId),
      );
    const limit = Number(args.limit ?? 10),
      page = ranked.slice(offset, offset + limit);
    let nextCursor = null;
    if (offset + limit < ranked.length) {
      nextCursor = randomBytes(24).toString("hex");
      this.repo.put("settings", "cursor:" + nextCursor, {
        filterHash,
        offset: offset + limit,
        expires: Date.now() + 300000,
      });
    }
    return {
      needsEnvironmentConfirmation:
        !args.environment &&
        !query.includes("生产") &&
        !query.includes("试运行") &&
        new Set(page.map((item) => item.flow.environment)).size > 1,
      items: page.map(({ flow, v, matchedBy }) => {
        const demoOnly = this.demoOnly(v.snapshot);
        return {
          workflowId: flow.workflowId,
          name: flow.name,
          version: v.version,
          environment: flow.environment,
          mode: flow.mode,
          tags: flow.tags,
          requires: flow.inputSchema.required,
          matchedBy,
          demoOnly,
          validationStatus: demoOnly ? "MOCK_VERIFIED"
            : v.snapshot.bindings.length ? "BINDING_VERIFIED" : "UNVERIFIED",
        };
      }),
      nextCursor,
    };
  }
  private demoOnly(snapshot: Json) {
    return snapshot.simulationOnly === true ||
      (snapshot.bindings.length > 0 && snapshot.bindings.every((binding: Json) => binding.simulationOnly === true));
  }
  private bindingsReady(snapshot: Json) {
    for (const b of snapshot.bindings) {
      const current = this.repo.get("bindings", b.id),
        c = this.repo.get("connections", b.connectionId);
      ensure(
        current &&
          current.validationStatus !== "REVOKED" &&
          current.revision === b.revision &&
          c &&
          !c.disabled &&
          c.revision === b.connectionRevision,
        "BINDING_REVOKED",
        "Binding or connection changed/revoked.",
      );
      ensure(
        c.verifiedSdk && Date.parse(c.verifiedAt) + 86400000 > Date.now(),
        "PROTOCOL_REVERIFY_REQUIRED",
        "Revalidate downstream connection.",
      );
      if (!b.simulationOnly)
        ensure(
          !this.vault.locked,
          "CREDENTIAL_LOCKED",
          "Unlock vault before real calls.",
          423,
        );
    }
  }
  start(args: Arguments, owner = "execution") {
    const { response, isNew } = this.acceptRun(args, owner);
    if (isNew) this.schedule(response.runId);
    return response;
  }
  private acceptRun(args: Arguments, owner: string, retryOfRunId?: string) {
    return this.executionCommand(
      owner,
      "start",
      args,
      () => {
        ensure(
          this.allowed(String(args.workflowId), owner),
          "WORKFLOW_NOT_AVAILABLE",
          "Workflow unavailable.",
          404,
        );
        const v = this.version(String(args.workflowId), String(args.version)),
          w: Workflow = v.snapshot.workflow;
        this.validateDraft(w,w.schemaVersion==="flowhub.workflow/v2"?v.snapshot.capabilities??[]:undefined, v.snapshot.pluginTasks ?? {});
        this.bindingsReady(v.snapshot);
        ensure(
          args.mode === w.mode,
          "MODE_NOT_SUPPORTED",
          "Requested mode differs from published version.",
        );
        validate(w.inputSchema, args.inputs);
        const inputs = args.inputs as Json;
        const dateTimeRange = w.inputSchema.properties?.from?.type === "string" &&
          w.inputSchema.properties.from.format === "date-time" &&
          w.inputSchema.properties?.to?.type === "string" &&
          w.inputSchema.properties.to.format === "date-time";
        if (dateTimeRange && (Object.hasOwn(inputs, "from") || Object.hasOwn(inputs, "to")))
          ensure(
            Number.isFinite(Date.parse(inputs.from)) &&
              Number.isFinite(Date.parse(inputs.to)) &&
              Date.parse(inputs.to) >= Date.parse(inputs.from) &&
              Date.parse(inputs.to) - Date.parse(inputs.from) <= 86400000,
            "INPUT_INVALID",
            "Time window must be ordered and at most 24 hours.",
          );
        ensure(
          !w.nodes.some((n) => n.type === "agent_task") || !this.vault.locked,
          "CREDENTIAL_LOCKED",
          "Unlock vault to deliver encrypted checkpoints.",
          423,
        );
        if (this.repo.activeRunCount() >= MAX_ACTIVE_RUNS) {
          for (const active of this.repo.activeRuns()) this.expireCheckpoint(active);
          ensure(this.repo.activeRunCount() < MAX_ACTIVE_RUNS, "BUDGET_EXCEEDED", "Too many active runs.");
        }
        const run = {
          id: id("run"),
          owner,
          workflowId: w.workflowId,
          version: w.version,
          environment: w.environment,
          snapshot: clone(v.snapshot),
          snapshotHash: v.contentHash,
          inputs: clone(inputs),
          outputs: {},
          steps: Object.fromEntries(w.nodes.map((n) => [n.id, "PENDING"])),
          state: "QUEUED",
          revision: 1,
          current: w.nodes.find((n) => n.type === "input")!.id,
          createdAt: now(),
          updatedAt: now(),
          activeMs: 0,
          toolCalls: 0,
          nodeExecutions: 0,
          agentCheckpoints: 0,
          totalBytes: 0,
          retryOfRunId: retryOfRunId ?? null,
        };
        this.repo.insert("runs", run.id, run);
        this.repo.event(run.id, "RUN_CREATED", {
          workflowId: w.workflowId,
          environment: w.environment,
        });
        if (retryOfRunId) this.repo.audit("admin", "review", retryOfRunId);
        return {
          runId: run.id,
          workflowId: w.workflowId,
          version: w.version,
          state: run.state,
          revision: run.revision,
          snapshotHash: run.snapshotHash,
          pollAfterMs: 500,
        };
      },
    );
  }
  private owned(runId: string, owner: string) {
    const r = this.repo.get("runs", runId);
    ensure(
      r && r.owner === owner,
      "WORKFLOW_NOT_AVAILABLE",
      "Run unavailable.",
      404,
    );
    return r;
  }
  private expireCheckpoint(run: Json) {
    const checkpoint = run.checkpoint;
    if (this.stopped || this.executionFault || !checkpoint || checkpoint.expiresAt > Date.now() || terminal.has(run.state)) return false;
    this.writeExecution(() => this.repo.tx(() => {
      if (checkpoint.hostClaim) {
        this.failHostCall(run, checkpoint, "OUTCOME_UNKNOWN");
      } else {
        run.state = run.steps[checkpoint.nodeId] = "FAILED";
        run.errorCode = "CHECKPOINT_EXPIRED";
        delete run.checkpoint;
        this.save(run, "CHECKPOINT_EXPIRED", checkpoint.nodeId, { errorCode: run.errorCode, phase: "wait_for_host" });
      }
    }));
    return true;
  }
  private clearCheckpointTimer(runId: string, checkpointId?: string) {
    const entry = this.checkpointTimers.get(runId);
    if (!entry || (checkpointId !== undefined && entry.checkpointId !== checkpointId)) return;
    clearTimeout(entry.timer);
    this.checkpointTimers.delete(runId);
  }
  private clearCheckpointTimers() {
    for (const { timer } of this.checkpointTimers.values()) clearTimeout(timer);
    this.checkpointTimers.clear();
  }
  private watchCheckpoint(run: Json) {
    const runId = run.id as string, checkpointId = run.checkpoint.id as string;
    this.clearCheckpointTimer(runId);
    const timer = setTimeout(() => {
      this.checkpointTimers.delete(runId);
      if (this.stopped || this.executionFault) return;
      try {
        const latest = this.repo.get("runs", runId);
        if (latest?.state === "WAITING_AGENT" && latest.checkpoint?.id === checkpointId && !this.expireCheckpoint(latest))
          this.watchCheckpoint(latest);
      } catch (error) {
        this.pauseExecution(error);
      }
    }, Math.min(86400000, Math.max(1, run.checkpoint.expiresAt - Date.now()))).unref();
    this.checkpointTimers.set(runId, { checkpointId, timer });
  }
  private runStatus(runId: string, owner: string, view: "full" | "checkpoint") {
    const r = this.checkRunAccess(runId, owner);
    const artifacts = this.repo.artifactsForRun(r.id, "summary");
    const legacyOutputs = Object.values(r.operationalOutputs ?? {});
    const outputsAvailable = legacyOutputs.every(envelope => this.vault.canDecrypt(envelope));
    let checkpoint;
    if (r.checkpoint && !this.executionFault) {
      const { delivery, tokenHash, argumentsDelivery, hostClaim, inputs, resolvedArguments: legacyArguments, ...info } = r.checkpoint;
      const hostTool = info.kind === "host_tool";
      const tokenAvailable = this.vault.canDecrypt(delivery);
      const argumentsAvailable = argumentsDelivery ? this.vault.canDecrypt(argumentsDelivery) : tokenAvailable;
      const resolvedArguments = hostTool && argumentsAvailable
        ? this.hostArguments(r, { id: info.id, argumentsDelivery, resolvedArguments: legacyArguments })
        : undefined;
      checkpoint = {
        ...info,
        ...(tokenAvailable ? { token: this.vault.decrypt(delivery, r.id + ":" + info.id) } : {}),
        ...(!this.vault.locked && (!tokenAvailable || !argumentsAvailable || !outputsAvailable)
          ? { legacyDataUnavailable: true } : {}),
        ...(hostClaim ? { claimedAt: hostClaim.claimedAt } : {}),
        ...(hostTool ? {
          inputs: view === "full" ? resolvedArguments ?? (argumentsAvailable ? inputs : undefined) : undefined,
          resolvedArguments,
        } : legacyOutputs.length ? {
          inputs: outputsAvailable ? mappings(
            r.snapshot.workflow.nodes.find((node: Node) => node.id === info.nodeId)?.config.inputMappings,
            r.inputs, this.operationalOutputs(r)) : undefined,
        } : { inputs }),
        availableEvidence: artifacts,
        ...(view === "full" || info.kind === "host_skill" ? { nodeOutcomes: r.steps } : {}),
      };
    }
    const summary = {
      runId: r.id,
      workflowId: r.workflowId,
      workflowName: r.snapshot?.workflow?.name,
      version: r.version,
      environment: r.environment,
      snapshotHash: r.snapshotHash,
      state: r.state,
      revision: r.revision,
      currentNode: r.current,
      checkpoint,
      artifacts,
      businessVerification: businessSummary(r),
      reportArchived: r.reportArchived === true || artifacts.some(a => a.verification?.formatValidated === true),
      validationEvidence: r.snapshot?.validationEvidence,
      hostResultReceived: Object.values(r.nodeExecutors ?? {}).includes("codex_host") || Object.values(r.hostReported ?? {}).some((receipt: Json) => !receipt.errorCode),
      syntheticExecution: r.snapshot?.simulationOnly === true ||
        r.snapshot?.bindings?.some((binding: Json) => binding.simulationOnly === true) === true,
      waitingReason: r.errorCode ?? null,
      ...(this.executionFault ? { execution: this.executionHealth } : {}),
      vaultLocked: this.vault.locked,
      createdAt: r.createdAt,
    };
    return { run: r, summary, outputsAvailable };
  }
  checkRunAccess(runId: string, owner = "execution") {
    const run = this.owned(runId, owner);
    try {
      this.expireCheckpoint(run);
    } catch (error) {
      if (!(error instanceof HubError) || error.code !== this.executionFault?.code) throw error;
      // The expiry transaction may have mutated its in-memory copy before rolling back.
      return this.owned(runId, owner);
    }
    return run;
  }
  status(runId: string, owner = "execution", after = 0, limit = 50, includeTrace = false) {
    const { run: r, summary, outputsAvailable } = this.runStatus(runId, owner, "full");
    const attemptsByNode = new Map<string, { durationMs: number; errorCode?: string }>();
    for (const attempt of this.repo.attemptsForRun(r.id)) {
      const elapsed = attempt.finishedAt ? Math.max(0, Date.parse(attempt.finishedAt) - Date.parse(attempt.createdAt)) : 0;
      attemptsByNode.set(attempt.nodeId, {
        durationMs: (attemptsByNode.get(attempt.nodeId)?.durationMs ?? 0) + elapsed,
        errorCode: attempt.errorCode,
      });
    }
    const outputs = outputsAvailable ? this.operationalOutputs(r) : undefined;
    const workflow: Workflow | undefined = r.snapshot?.workflow;
    return {
      ...summary,
      steps: r.steps,
      events: this.repo.events(r.id, after, limit),
      inputs: r.inputs,
      outputs,
      ...(includeTrace && Array.isArray(workflow?.edges) && Array.isArray(workflow.nodes) ? {
        traceBranches: workflow.nodes.flatMap(node => {
          const selection = outputs?.[node.id];
          if (node.type !== "condition" || typeof selection !== "boolean") return [];
          const selectedPort = selection ? "true" : "false";
          return [{
            nodeId: node.id, selectedPort,
            skippedNodeIds: unselectedBranchNodes(workflow.edges, node.id, selectedPort)
              .filter(id => r.steps?.[id] === "SKIPPED"),
          }];
        }),
      } : {}),
      outputAvailability: outputsAvailable ? "AVAILABLE" : "VAULT_LOCKED",
      nodeDetails: (r.snapshot?.workflow?.nodes ?? []).map((node: Node) => {
        const attempts = attemptsByNode.get(node.id);
        let arguments_;
        if (!r.resultsExpiredAt && node.type === "mcp_tool" && r.steps?.[node.id] !== "PENDING" && r.steps?.[node.id] !== "SKIPPED") {
          try { arguments_ = this.resolveArguments(r, node); } catch { /* Historical raw data may need vault unlock. */ }
        }
        const binding = node.type === "mcp_tool" && r.snapshot.bindings?.find(
          (item: Json) => item.id === r.snapshot.workflow.bindings[node.config.bindingKey],
        );
        const receipt = r.hostReported?.[node.id];
        return { nodeId: node.id, title: node.title, toolName: node.config.toolName ?? receipt?.toolName,
          executor: r.nodeExecutors?.[node.id] ?? receipt?.executor ?? (node.type === "mcp_tool" ? "hub_direct" : undefined),
          source: binding ? { name: binding.name, synthetic: binding.simulationOnly === true }
            : receipt,
          arguments: arguments_,
          durationMs: attempts?.durationMs ?? 0,
          errorCode: attempts?.errorCode ?? receipt?.errorCode };
      }),
      retryOfRunId: r.retryOfRunId,
    };
  }
  private hostArguments(run: Json, checkpoint: Json) {
    return checkpoint.argumentsDelivery
      ? JSON.parse(this.vault.decrypt(checkpoint.argumentsDelivery, run.id + ":arguments:" + checkpoint.id))
      : checkpoint.resolvedArguments;
  }
  private recordHostReceipt(run: Json, checkpoint: Json, submission?: Json, errorCode?: string, artifactId?: string) {
    const origin = submission ? "codex_host" : "flowhub";
    const verification = !submission ? "engine_recorded"
      : run.snapshot.simulationOnly ? "synthetic_fixture" : "host_reported";
    const receipt = {
      executor: "codex_host", origin, verification, checkpointId: checkpoint.id, nodeId: checkpoint.nodeId,
      ...(checkpoint.capabilityRef ? { capabilityRef: checkpoint.capabilityRef } : {}),
      ...(checkpoint.capability?.name ? { toolName: checkpoint.capability.name } : {}),
      ...(checkpoint.pluginTask ? {
        pluginRef: checkpoint.pluginTask.pluginRef,
        pluginName: checkpoint.pluginTask.name,
        taskHash: checkpoint.taskHash,
        ...(submission?.calls ? { tools: submission.calls.map((call: Json) => ({ server: call.server, tool: call.tool })) } : {}),
      } : {}),
      ...(checkpoint.argumentsHash ? { argumentsHash: checkpoint.argumentsHash } : {}),
      ...(submission?.toolCallId ? { toolCallId: submission.toolCallId } : {}),
      ...(submission?.evidenceRefs?.length ? { evidenceRefs: submission.evidenceRefs } : {}),
      ...(artifactId ? { artifactId } : {}),
      ...(checkpoint.hostClaim ? { claimedAt: checkpoint.hostClaim.claimedAt } : {}),
      ...(errorCode ? { errorCode, phase: "host_dispatch" } : {}),
      receivedAt: now(),
    };
    run.hostReported ??= {};
    run.hostReported[checkpoint.nodeId] = receipt;
    const event = checkpoint.pluginTask ? "HOST_PLUGIN" : "HOST_TOOL";
    this.repo.event(run.id, event + (errorCode ? "_FAILED" : "_REPORTED"), receipt);
    return receipt;
  }
  private failHostCall(run: Json, checkpoint: Json, code: string, submission?: Json) {
    if (submission) this.validateEvidenceRefs(run, submission.evidenceRefs);
    const artifact = submission?.errorMessage
      ? this.storeArtifact(run, checkpoint.nodeId, JSON.stringify({
        code,
        message: this.vault.protectDiagnostic(submission.errorMessage),
      }), "application/json", { contentStored: true, executor: "codex_host",
        verification: run.snapshot.simulationOnly ? "synthetic_fixture" : "host_reported" })
      : undefined;
    const receipt = this.recordHostReceipt(run, checkpoint, submission, code, artifact?.id);
    const state = code === "OUTCOME_UNKNOWN" ? "OUTCOME_UNKNOWN"
      : code === "HOST_CONTRACT_MISMATCH" ? "FAILED" : "BLOCKED";
    if (state === "OUTCOME_UNKNOWN") run.toolCalls++;
    run.state = run.steps[checkpoint.nodeId] = state;
    run.errorCode = code;
    delete run.checkpoint;
    run.revision++;
    run.updatedAt = now();
    this.repo.put("runs", run.id, run);
    return { runId: run.id, state, acceptedRevision: run.revision, receipt };
  }
  private deliverHostClaim(run: Json, checkpointId: string, revision: number, legacyClaimId?: string) {
    const checkpoint = run.checkpoint;
    ensure(run.state === "WAITING_AGENT" && run.revision === revision &&
      checkpoint?.id === checkpointId && checkpoint.hostClaim,
      "CHECKPOINT_CLAIM_INACTIVE", "This claim no longer authorizes a tool dispatch.", 409);
    ensure(!this.expireCheckpoint(run), "CHECKPOINT_EXPIRED", "The host claim expired.", 409);
    ensure(!this.vault.locked, "CREDENTIAL_LOCKED", "Unlock vault to deliver the host claim.", 423);
    this.bindingsReady(run.snapshot);
    const claim = checkpoint.hostClaim;
    const claimId = claim.delivery
      ? this.vault.decrypt(claim.delivery, run.id + ":claim:" + checkpoint.id)
      : legacyClaimId;
    ensure(typeof claimId === "string" && claim.hash === hash(claimId),
      "CHECKPOINT_CLAIM_INACTIVE", "This claim no longer authorizes a tool dispatch.", 409);
    return claimId;
  }
  advance(args: Arguments, owner = "execution", claimId?:string) {
    this.assertExecutionReady();
    const run = this.owned(String(args.runId), owner);
    ensure(this.allowed(run.workflowId, owner), "WORKFLOW_NOT_AVAILABLE", "Run unavailable.", 404);
    const expired = run.checkpoint?.id === args.checkpointId && this.expireCheckpoint(run);
    const { response, isNew } = this.executionCommand(
      owner,
      "advance",
      args,
      () => {
        ensure(!expired, "CHECKPOINT_EXPIRED", "Checkpoint expired or invalid.", 409);
        const r = this.owned(String(args.runId), owner),
          cp = r.checkpoint;
        ensure(
          r.state === "WAITING_AGENT" && cp,
          "REVISION_CONFLICT",
          "No active Agent checkpoint.",
          409,
        );
        const claim=this.repo.get("settings","checkpoint-claim:"+r.id+":"+cp.id);
        ensure(!claim||claim.expiresAt<Date.now()||claim.claimId===claimId,"CHECKPOINT_CLAIMED","Another executor is consuming this checkpoint.",409);
        ensure(
          r.revision === args.expectedRevision && cp.expectedRevision === args.expectedRevision &&
            cp.id === args.checkpointId && cp.nodeId === r.current,
          "REVISION_CONFLICT",
          "Stale checkpoint/revision.",
          409,
        );
        ensure(
          cp.expiresAt > Date.now() &&
            cp.tokenHash === hash(String(args.checkpointToken)),
          "CHECKPOINT_EXPIRED",
          "Checkpoint expired or invalid.",
          409,
        );
        ensure(
          !this.vault.locked,
          "CREDENTIAL_LOCKED",
          "Unlock vault to advance.",
          423,
        );
        const n: Node = r.snapshot.workflow.nodes.find(
            (n: Node) => n.id === r.current,
          ),
          submission = args.submission as Json;
        const pluginTask = cp.pluginTask;
        const pluginSubmission = ["host_plugin_result", "host_plugin_failure"].includes(submission.type);
        const hostSubmission = pluginSubmission || ["host_tool_claim", "host_tool_result", "host_tool_failure"].includes(submission.type);
        if (!cp.hostClaim || submission.type === "host_tool_claim") this.bindingsReady(r.snapshot);
        if (hostSubmission || cp.requireHostReceipt || cp.hostClaim) {
          const correctKind = pluginTask
            ? (pluginSubmission || submission.type === "host_tool_claim")
            : n.config.kind === "host_tool" && cp.argumentsHash && !pluginSubmission;
          ensure(correctKind && hostSubmission && !claimId,
            "HOST_RECEIPT_REQUIRED", "Submit a structured receipt for the current Codex checkpoint.", 409);
          if (submission.type === "host_tool_claim") {
            ensure(!cp.hostClaim, "CHECKPOINT_CLAIMED", "This host checkpoint is already claimed.", 409);
            const minimumCalls = pluginTask?.profile === "flowtest_lite" ? 2 : 1;
            ensure(r.toolCalls + minimumCalls <= r.snapshot.workflow.budgets.maxToolCalls,
              "BUDGET_EXCEEDED", "Tool call budget exhausted before the host claim.");
            if (pluginTask) ensure(hash(freezePluginTask(this.repo, n)) === hash(pluginTask),
              "HOST_CONTRACT_MISMATCH", "The installed plugin or tool catalog changed since publication.", 409);
            const hostClaimId = id("claim");
            cp.hostClaim = {
              hash: hash(hostClaimId),
              delivery: this.vault.encrypt(hostClaimId, r.id + ":claim:" + cp.id),
              claimedAt: now(),
            };
            cp.expectedRevision = ++r.revision;
            r.updatedAt = now();
            this.repo.put("runs", r.id, r);
            this.repo.event(r.id, pluginTask ? "HOST_PLUGIN_CLAIMED" : "HOST_TOOL_CLAIMED", {
              nodeId: n.id, checkpointId: cp.id, ...(pluginTask ? { taskHash: cp.taskHash } : { argumentsHash: cp.argumentsHash }),
            });
            return { runId: r.id, state: r.state, acceptedRevision: r.revision, claimCheckpointId: cp.id };
          }
          ensure(cp.hostClaim?.hash === hash(submission.claimId),
            "CHECKPOINT_CLAIMED", "The receipt must provide the active claim ID.", 409);
          const matches = pluginTask
            ? submission.pluginId === pluginTask.pluginRef.pluginId &&
              submission.pluginRevision === pluginTask.pluginRef.revision && submission.taskHash === cp.taskHash
            : submission.capabilityId === cp.capabilityRef.capabilityId &&
              submission.capabilityRevision === cp.capabilityRef.revision && submission.argumentsHash === cp.argumentsHash;
          ensure(matches,
            "HOST_RECEIPT_MISMATCH", "Receipt identity, revision or argument digest differs from the checkpoint.", 409);
          if (submission.type === "host_tool_failure" || submission.type === "host_plugin_failure")
            return this.failHostCall(r, cp, submission.code, submission);
        }
        let payload: Json;
        if (pluginTask) {
          ensure(Array.isArray(submission.calls) && submission.calls.length > 0 && submission.calls.length <= 32 &&
            r.toolCalls + submission.calls.length <= r.snapshot.workflow.budgets.maxToolCalls,
          "BUDGET_EXCEEDED", "The plugin receipt exceeds the tool call budget.", 409);
          payload = pluginOutput(pluginTask, cp.inputs, submission.calls);
          validate(n.config.outputSchema, payload, "HOST_RECEIPT_SCHEMA_INVALID");
        } else if (submission.type === "host_skill_unavailable") {
          ensure(
            n.config.kind === "host_skill" &&
              n.config.fallbackTemplateRef === "incident-markdown/v1" &&
              submission.useDeclaredFallback === true,
            "HOST_SKILL_UNAVAILABLE",
            "No explicitly selected declared fallback.",
          );
          payload = {
            reportMarkdown: this.renderReport(r, n),
            evidenceRefs: this.evidenceIds(r.id),
          };
        } else {
          payload = this.validateQueryScope(r, n, submission.payload);
          if (n.config.kind === "host_tool") {
            validate(this.hostCapability(r.snapshot, n).outputSchema, payload,
              hostSubmission ? "HOST_RECEIPT_SCHEMA_INVALID" : undefined);
            if (n.config.receiptScopeMappings) {
              const resolved = this.hostArguments(r, cp);
              for (const [outputPointer, inputPointer] of Object.entries(n.config.receiptScopeMappings))
                ensure(stable(get(payload, outputPointer)) === stable(get(resolved, String(inputPointer))),
                  "SCOPE_OVERRIDE_DENIED", "Host result differs from the pinned request scope at " + outputPointer);
            }
          } else validate(n.config.outputSchema, payload);
        }
        if (hostSubmission) {
          this.validateEvidenceRefs(r, submission.evidenceRefs);
          r.toolCalls += pluginTask ? submission.calls.length : 1;
        } else this.validateEvidence(r, payload);
        this.storeOutput(r, n.id, payload);
        const business = this.recordBusinessOutput(r, n, payload);
        if (hostSubmission && business?.rowCount !== undefined)
          ensure(business.rowCount <= r.snapshot.workflow.budgets.maxRows, "BUDGET_EXCEEDED",
            "The receipt's declared row count exceeds the workflow budget.");
        r.nodeExecutors ??= {};
        r.nodeExecutors[n.id] = submission.type === "host_skill_unavailable" ? "hub_template"
          : claimId ? "assistant_local" : "codex_host";
        if (n.config.kind === "host_tool" || pluginTask) {
          const evidence = hostSubmission ? this.storeArtifact(
            r, n.id, JSON.stringify(pluginTask ? submission.calls : payload), "application/json", {
              contentStored: true, executor: "codex_host",
              verification: r.snapshot.simulationOnly ? "synthetic_fixture" : "host_reported",
            },
          ) : undefined;
          this.recordHostReceipt(r, cp, submission, undefined, evidence?.id);
        }
        if (n.config.kind === "host_skill")
          this.storeReport(
            r,
            n,
            payload,
            submission.type === "agent_result" ? "host_reported" : "not_used",
          );
        r.steps[n.id] = "SUCCEEDED";
        delete r.checkpoint;
        r.current = this.next(r, n.id);
        r.state = "RUNNING";
        r.revision++;
        r.updatedAt = now();
        this.repo.put("runs", r.id, r);
        this.repo.event(r.id, "AGENT_RESULT_ACCEPTED", { nodeId: n.id });
        return { runId: r.id, acceptedRevision: r.revision,
          ...(hostSubmission ? { receipt: r.hostReported[n.id] } : {}) };
      },
    );
    const { claimCheckpointId, claimId: legacyClaimId } = response;
    if (claimCheckpointId || legacyClaimId) {
      ensure(!expired, "CHECKPOINT_EXPIRED", "The host claim expired.", 409);
      const active = this.owned(response.runId, owner);
      const activeClaimId = this.deliverHostClaim(
        active, claimCheckpointId ?? String(args.checkpointId), response.acceptedRevision, legacyClaimId,
      );
      return { runId: response.runId, state: response.state, acceptedRevision: response.acceptedRevision, claimId: activeClaimId };
    }
    if (isNew) {
      this.clearCheckpointTimer(response.runId, String(args.checkpointId));
      if (!response.state) this.schedule(response.runId);
    }
    return response;
  }
  cancel(args: Arguments, owner = "execution") {
    const { response, isNew } = this.executionCommand(
      owner,
      "cancel",
      args,
      () => {
        const r = this.owned(String(args.runId), owner);
        ensure(
          r.revision === args.expectedRevision,
          "REVISION_CONFLICT",
          "Stale run revision.",
          409,
        );
        if (r.checkpoint?.hostClaim) {
          this.failHostCall(r, r.checkpoint, "OUTCOME_UNKNOWN");
          return { runId: r.id, state: r.state, revision: r.revision, inFlight: true };
        }
        if (!terminal.has(r.state)) {
          r.state = r.dispatch ? "CANCEL_REQUESTED" : "CANCELLED";
          if (r.state === "CANCELLED" && r.steps?.[r.current]) r.steps[r.current] = "CANCELLED";
          delete r.preparingNode;
          delete r.checkpoint;
          r.revision++;
          r.updatedAt = now();
          this.repo.put("runs", r.id, r);
          this.repo.event(r.id, "CANCEL_REQUESTED", {
            state: r.state,
            reason: String(args.reason),
          });
        }
        return {
          runId: r.id,
          state: r.state,
          revision: r.revision,
          inFlight: !!r.dispatch,
        };
      },
    );
    if (isNew) {
      if (terminal.has(response.state)) this.clearCheckpointTimer(response.runId);
      if (response.state === "CANCELLED") this.releaseDatabase(response.runId);
    }
    return response;
  }
  resume(runId: string) {
    this.writeExecution(() => {
      const r = this.repo.get("runs", runId);
      ensure(
        r && r.state === "BLOCKED",
        "STATE_INVALID",
        "Only blocked runs can resume.",
      );
      this.bindingsReady(r.snapshot);
      ensure(!this.vault.locked, "CREDENTIAL_LOCKED", "Unlock vault.", 423);
      r.state = "RUNNING";
      delete r.errorCode;
      r.revision++;
      this.repo.put("runs", r.id, r);
    });
    this.schedule(runId);
    return { runId };
  }
  review(runId: string, request: Json) {
    const r = this.writeExecution(() => this.repo.get("runs", runId));
    ensure(
      r &&
        ["OUTCOME_UNKNOWN", "FAILED", "REJECTED", "CANCELLED"].includes(
          r.state,
        ),
      "STATE_INVALID",
      "Review requires a terminal unsuccessful run.",
    );
    ensure(
      typeof request.reason === "string" && request.reason.length > 0,
      "INPUT_INVALID",
      "Review reason required.",
    );
    const args = { runId, reason: request.reason, idempotencyKey: request.idempotencyKey };
    let childCreated = false;
    const { response } = this.executionCommand(r.owner, "review", args, () => {
      // Older daemons journaled review children as starts. Adopt a matching
      // child receipt without creating another run or audit record.
      const { response: accepted, isNew } = this.acceptRun({
        workflowId: r.workflowId,
        version: r.version,
        mode: r.snapshot.workflow.mode,
        inputs: r.inputs,
        idempotencyKey: request.idempotencyKey,
      }, r.owner, r.id);
      ensure(this.repo.get("runs", accepted.runId)?.retryOfRunId === r.id,
        "IDEMPOTENCY_CONFLICT", "Key already used to start another run.", 409);
      childCreated = isNew;
      return accepted;
    });
    if (childCreated) this.schedule(response.runId);
    return response;
  }
  artifactContent(runId: string, artifactId: string, owner: string) {
    this.owned(runId, owner);
    const a = this.repo.get("artifacts", artifactId);
    ensure(
      a && a.runId === runId && a.expiresAt > Date.now(),
      "ARTIFACT_NOT_AVAILABLE",
      "Artifact unavailable.",
      404,
    );
    return a;
  }
  readArtifact(args: Arguments, owner = "execution") {
    const a = this.artifactContent(String(args.runId), String(args.artifactId), owner);
    const bytes = Buffer.from(a.content, "utf8"),
      offset = Number(args.offset ?? 0),
      max = Number(args.maxBytes ?? 65536);
    ensure(
      offset <= bytes.length &&
        (offset === bytes.length || (bytes[offset]! & 192) !== 128),
      "INPUT_INVALID",
      "Offset must be a UTF-8 boundary.",
    );
    let end = Math.min(bytes.length, offset + max);
    while (end < bytes.length && (bytes[end]! & 192) === 128) end--;
    ensure(
      end > offset || offset === bytes.length,
      "INPUT_INVALID",
      "Chunk too small for next UTF-8 character.",
    );
    return {
      artifactId: a.id,
      runId: a.runId,
      mimeType: a.mimeType,
      sha256: a.sha256,
      byteLength: bytes.length,
      content: bytes.subarray(offset, end).toString("utf8"),
      offset,
      nextOffset: end,
      eof: end === bytes.length,
      verification: a.verification,
    };
  }
  private evidenceIds(runId: string) {
    return this.repo.artifactsForRun(runId, "summary", Date.now()).map(a => a.id);
  }
  private validateEvidence(r: Json, payload: Json) {
    const allowed = new Set(this.evidenceIds(r.id));
    const check = (x: Json) => {
      if (!x || typeof x !== "object") return;
      if (x.evidenceRefs) this.validateEvidenceRefs(r, x.evidenceRefs, allowed);
      if (x.kind === "confirmed")
        ensure(
          x.evidenceRefs?.length > 0,
          "ARTIFACT_INVALID",
          "Confirmed finding requires evidence.",
        );
      for (const child of Object.values(x))
        if (typeof child === "object")
          if (Array.isArray(child)) child.forEach(check);
          else check(child);
    };
    check(payload);
  }
  private validateEvidenceRefs(run: Json, refs?: Json, allowed?: Set<string>) {
    if (refs === undefined) return;
    const available = allowed ?? new Set(this.evidenceIds(run.id));
    ensure(Array.isArray(refs) && refs.every((ref: Json) => available.has(ref)),
      "ARTIFACT_INVALID", "Evidence must belong to this run and be available.");
  }
  private canStoreArtifact(r: Json, bytes: number) {
    return bytes <= Math.min(r.snapshot.workflow.budgets.maxOutputBytes, 262144) &&
      r.totalBytes + bytes <= 10485760;
  }
  private storeArtifact(
    r: Json,
    nodeId: string,
    content: string,
    mimeType: string,
    verification: Json = {},
  ) {
    const bytes = Buffer.byteLength(content);
    ensure(
      this.canStoreArtifact(r, bytes),
      "BUDGET_EXCEEDED",
      "Artifact exceeds byte budget.",
    );
    const a = {
      id: id("art"),
      runId: r.id,
      nodeId,
      content,
      mimeType,
      sha256: hash(content),
      byteLength: bytes,
      createdAt: now(),
      expiresAt: Date.now() + 7 * 86400000,
      verification,
    };
    this.repo.insert("artifacts", a.id, a);
    r.totalBytes += bytes;
    r.artifactBytes = (r.artifactBytes ?? r.totalBytes - bytes) + bytes;
    return a;
  }
  private storeOutput(r: Json, nodeId: string, value: Json) {
    const bytes = Buffer.byteLength(JSON.stringify(value));
    ensure(
      bytes <= Math.min(r.snapshot.workflow.budgets.maxOutputBytes, 262144),
      "BUDGET_EXCEEDED",
      "Node output exceeds byte budget.",
    );
    const output = clone(value);
    const protectedOutputs = { ...(r.operationalOutputs ?? {}) };
    delete protectedOutputs[nodeId];
    const outputBytes =
      Object.entries(r.outputs)
        .filter(([key]) => key !== nodeId)
        .reduce(
          (sum, [, output]) => sum + Buffer.byteLength(JSON.stringify(output)),
          0,
        ) + Buffer.byteLength(JSON.stringify(output)) +
      (Object.keys(protectedOutputs).length ? Buffer.byteLength(JSON.stringify(protectedOutputs)) : 0);
    // Output JSON and artifact bytes are separate persisted representations.
    // Each is counted once; end-node references do not create another output.
    const artifactBytes = r.artifactBytes ?? r.totalBytes;
    ensure(
      outputBytes + artifactBytes <= 10485760,
      "BUDGET_EXCEEDED",
      "Stored run outputs and artifacts exceed byte budget.",
    );
    r.outputs[nodeId] = output;
    if (Object.keys(protectedOutputs).length) r.operationalOutputs = protectedOutputs;
    else delete r.operationalOutputs;
    r.outputBytes = outputBytes;
    r.artifactBytes = artifactBytes;
    r.totalBytes = outputBytes + artifactBytes;
  }
  private operationalOutputs(r: Json) {
    const outputs = { ...r.outputs };
    for (const [nodeId, envelope] of Object.entries(r.operationalOutputs ?? {}))
      outputs[nodeId] = JSON.parse(this.vault.decrypt(envelope, r.id + ":output:" + nodeId));
    return outputs;
  }
  private recordBusinessOutput(run: Json, node: Node, value: Json) {
    const rule = node.config.businessVerification;
    if (!rule) return;
    const result = classifyBusinessOutput(rule, value);
    run.businessResults ??= {};
    run.businessResults[node.id] = result;
    return result;
  }
  private validateQueryScope(r: Json, n: Node, submitted: Json) {
    const payload = clone(submitted);
    for (const scope of queryScopes(r.snapshot.workflow, r.snapshot.bindings).filter((scope) => scope.nodeId === n.id)) {
      const expected = resolveValue(scope.source, r.inputs, {});
      let actual: Json;
      try { actual = get(payload, scope.pointer); }
      catch { continue; } // The output schema reports missing required fields.
      ensure(stable(actual) === stable(expected),
        "SCOPE_OVERRIDE_DENIED", "Agent cannot change a declared query input scope.");
    }
    return payload;
  }
  private storeReport(r: Json, n: Node, payload: Json, skillExecution: string) {
    const text = payload.reportMarkdown;
    ensure(
      typeof text === "string" && text.trim().length > 0,
      "ARTIFACT_INVALID",
      "Actual Markdown bytes required.",
    );
    const evidence = this.repo.artifactsForRun(r.id, "content", Date.now());
    const ids = new Set(evidence.map(artifact => artifact.id));
    ensure(
      (payload.evidenceRefs ?? []).every((ref: string) => text.includes(ref)),
      "ARTIFACT_INVALID",
      "Report evidence references must be present in actual bytes.",
    );
    const inline = text.match(/art_[a-f0-9-]+/g) ?? [];
    ensure(
      inline.every((ref: string) => ids.has(ref)),
      "ARTIFACT_INVALID",
      "Report references an unknown artifact.",
    );
    const verification = {
      contentStored: true,
      formatValidated: true,
      evidenceReferencesValidated: true,
      skillExecution,
      factualReview: "not_performed",
      businessVerification: businessSummary(r),
    };
    validateReportEvidence(text, payload.evidenceRefs ?? [], evidence);
    const markdown = this.storeArtifact(
      r,
      n.id,
      text,
      "text/markdown",
      verification,
    );
    const html = renderReportHtml(text);
    // The styled document can be reproduced on demand if its layout would
    // exceed the archive budget for a previously valid report.
    const fits = this.canStoreArtifact(r, Buffer.byteLength(html));
    const formatted = this.storeArtifact(r, n.id, fits ? html : legacyReportHtml(text), "text/html", {
      ...verification,
      sourceMarkdownArtifact: markdown.id,
      ...(fits ? { reportRenderer } : {}),
    });
    r.reportArchived = true;
    this.repo.event(r.id, "REPORT_ARCHIVED", {
      nodeId: n.id, artifactIds: [markdown.id, formatted.id], skillExecution,
    });
  }
  private renderReport(r: Json, n: Node) {
    const input = mappings(n.config.inputMappings, r.inputs, this.operationalOutputs(r)),
      analysis = input.analysis ?? {},
      evidence = this.repo.artifactsForRun(r.id, "summary", Date.now()),
      tools: Node[] = r.snapshot.workflow.nodes.filter(
        (node: Node) => node.type === "mcp_tool" || node.config.kind === "host_tool",
      ),
      databaseNodes = tools.filter((node) => {
        const binding = r.snapshot.bindings.find(
          (b: Json) =>
            b.id === r.snapshot.workflow.bindings[node.config.bindingKey],
        );
        return (
          binding?.allowedQueryTemplates?.length > 0 ||
          node.config.outputSchemaRef ===
            "flowhub://schemas/query-template-result/v1" ||
          (node.config.kind === "host_tool" && node.config.outputSchema?.properties?.rows?.type === "array") ||
          Array.isArray(r.outputs[node.id]?.rows)
        );
      }),
      succeededEvidence = (node: Node) =>
        r.steps[node.id] === "SUCCEEDED"
          ? evidence.filter(
              (a) => a.nodeId === node.id && a.mimeType === "application/json",
            )
          : [],
      logEvidence = tools
        .filter(
          (node) =>
            node.config.outputSchemaRef ===
              "flowhub://schemas/log-search-result/v1" ||
            Array.isArray(r.outputs[node.id]?.logs),
        )
        .flatMap(succeededEvidence),
      databaseEvidence = databaseNodes.flatMap(succeededEvidence);
    const verification = businessSummary(r);
    const verifiedDatabaseNodes = verification.nodes.filter(result =>
      databaseNodes.some(node => node.id === result.nodeId));
    const sections: Record<string, string> = {
      问题摘要:
        [input.question, analysis.summary].filter(Boolean).join("\n\n") ||
        "确定性运行",
      环境与范围:
        "固定环境：" +
        r.environment +
        "；订单：" +
        (input.orderNo ??
          "未映射；运行范围：" + (r.inputs.orderNo ?? "未提供")) +
        "；范围：" +
        (input.from ?? "未映射") +
        " → " +
        (input.to ?? "未映射") +
        "（含时区）。",
      时间线: this.repo
        .events(r.id, 0, 200)
        .map((e) => "- " + e.createdAt + " " + e.type)
        .join("\n"),
      日志证据:
        logEvidence.map((a) => "- " + a.id + " / " + a.sha256).join("\n") ||
        "未取得日志证据。",
      数据库核对: verifiedDatabaseNodes.length && verifiedDatabaseNodes.length === databaseNodes.length
        ? verifiedDatabaseNodes.map(result =>
          "- 节点 " + result.nodeId.replaceAll("art_", "art\\_") + "：" + businessStateLabel(result) +
          (result.branch ? "（条件走 " + result.branch.selectedPort + " 分支）" : "") +
          databaseEvidence.filter(artifact => artifact.nodeId === result.nodeId).map(artifact => "；证据 " + artifact.id).join(""),
        ).join("\n")
        : databaseEvidence.length
        ? "已执行数据库核对；空结果不表示排除问题。\n" +
          databaseEvidence
            .map(
              (a) =>
                "- 节点 " +
                a.nodeId +
                "：SUCCEEDED；证据 " +
                a.id +
                "；返回 " +
                (r.outputs[a.nodeId]?.rows?.length ?? "未知") +
                " 行。",
            )
            .join("\n")
        : "数据库未查询：没有成功执行的数据库核对证据；不能认定正常。" +
          databaseNodes
            .map((node) => "\n- 节点 " + node.id + "：" + r.steps[node.id])
            .join(""),
      判断与置信依据: JSON.stringify(
        analysis.findings ?? [
          {
            kind: "unknown",
            statement: "证据不足，未形成判断。",
            evidenceRefs: [],
          },
        ],
        null,
        2,
      ),
      尚未验证的假设:
        "未经过人工事实复核；截断或未覆盖范围仍有证据缺口。" +
        (r.snapshot.simulationOnly || r.snapshot.bindings.some((b: Json) => b.simulationOnly)
          ? "合成演示不代表实际生产系统结论。"
          : "真实系统结论仍需独立核验。"),
      建议下一步: (
        analysis.nextActions ?? ["人工核验结论与缺失证据，扩大范围前重新授权。"]
      ).join("\n"),
      证据索引:
        evidence
          .map(
            (a) =>
              "- " + a.id + " / " + a.sha256 + " / " + a.byteLength + " bytes",
          )
          .join("\n") || "无证据。",
      运行版本与限制:
        r.workflowId +
        "@" +
        r.version +
        "\n" +
        r.snapshotHash +
        "\nrunId: " +
        r.id +
        "\n业务核验：" + businessStateLabel(verification) +
        verification.nodes.map(result =>
          "\n- " + result.nodeId.replaceAll("art_", "art\\_") + "：" + businessStateLabel(result) +
          (result.branch ? "（条件走 " + result.branch.selectedPort + " 分支）" : "")
        ).join("") +
        "\n未使用宿主 Skill（显式声明模板）；人工事实审查未执行。",
    };
    return (
      "# 问题排查报告\n\n" +
      REPORT_HEADINGS.map((h) => "## " + h + "\n\n" + sections[h]).join("\n\n")
    );
  }
  private resolveArguments(r: Json, n: Node) {
    const b = r.snapshot.bindings.find(
      (b: Json) => b.id === r.snapshot.workflow.bindings[n.config.bindingKey],
    );
    const schema = this.repo.get("connections", b.connectionId)?.tools?.find((tool: Json) => tool.name === n.config.toolName)?.inputSchema;
    const arrayAt = (pointer: string) => {
      const type = schemaAt(schema, pointer).type;
      return Array.isArray(type) ? type.includes("array") : type === "array";
    };
    const args = mappings(n.config.argumentsMappings, r.inputs, this.operationalOutputs(r), arrayAt);
    for (const [key, v] of Object.entries(b.lockedArguments)) set(args, key, v, arrayAt);
    if(n.config.rowLimitArgument) {
      const pointer=n.config.rowLimitArgument,definition=schemaAt(schema,pointer);let requested;
      ensure(!Object.keys(b.lockedArguments).some(locked => pointersOverlap(pointer, locked)),
        "ENVIRONMENT_OVERRIDE_DENIED", "Native row limit overlaps locked resource arguments.");
      try{requested=get(args,pointer);}catch(e){if(!(e instanceof HubError&&e.code==="REFERENCE_MISSING"))throw e;}
      ensure(["integer","number"].includes(definition.type),"LIMIT_UNSUPPORTED","The declared native row-limit argument is not numeric.");
      ensure(requested===undefined||(Number.isSafeInteger(requested)&&requested>0),"INPUT_INVALID","The native row limit must be a positive integer.");
      set(args,pointer,Math.min(requested??Infinity,r.snapshot.workflow.budgets.maxRows,b.maxRows),arrayAt);
    }
    if (b.allowedQueryTemplates.length)
      ensure(
        b.allowedQueryTemplates.includes(args.templateId),
        "TEMPLATE_LOCKED",
        "Template changed.",
      );
    return args;
  }
  private hostCapability(snapshot: Json, n: Node) {
    const ref = n.config.capabilityRef;
    const cap = snapshot.capabilities?.find((c: Json) => c && c.capabilityId === ref?.capabilityId && (c.capabilityRevision ?? c.revision) === ref?.revision);
    ensure(cap?.kind === "mcp_tool" && cap.executor === "codex_host" && cap.inputSchema && cap.outputSchema,
      "HOST_CAPABILITY_UNAVAILABLE", "Frozen host tool contract is unavailable.");
    return cap;
  }
  private next(r: Json, nodeId: string, port = "next") {
    return r.snapshot.workflow.edges.find(
      (e: Json) => e.source === nodeId && e.port === port,
    )?.target;
  }
  private save(r: Json, type: string, nodeId?: string, payload: Json = {}) {
    r.revision++;
    r.updatedAt = now();
    this.repo.tx(() => {
      this.repo.put("runs", r.id, r);
      this.repo.event(r.id, type, { ...payload, ...(nodeId ? { nodeId } : {}) });
    });
  }
  private retryLimit(r: Json, code: string, details: Json) {
    if (r.state !== "RUNNING" || !["TOOL_FAILED", "TOOL_TIMEOUT"].includes(code)) return 0;
    if (code === "TOOL_TIMEOUT" && details?.dispatched !== false && details?.outcomeKnown !== true) return 0;
    const node = r.snapshot.workflow.nodes.find((item: Node) => item.id === r.current);
    if (node?.type !== "mcp_tool") return 0;
    const binding = r.snapshot.bindings.find((item: Json) => item.id === r.snapshot.workflow.bindings[node.config.bindingKey]);
    const connection = binding && this.repo.get("connections", binding.connectionId);
    const safeRead = (binding?.simulationOnly && (connection?.synthetic || connection?.syntheticEvidence)) ||
      binding?.verification?.serverEnforcedReadOnly === true;
    return safeRead ? Math.min(2, r.snapshot.workflow.budgets.maxRetries) : 0;
  }
  private acquireDatabase(r: Json, n: Node) {
    if (r.environment !== "production" || n.type !== "mcp_tool") return true;
    const b = r.snapshot.bindings.find(
      (binding: Json) =>
        binding.id === r.snapshot.workflow.bindings[n.config.bindingKey],
    );
    if (!b.allowedQueryTemplates.length) return true;
    const owner = this.databaseOwners.get(b.connectionId);
    if (!owner || owner === r.id) {
      this.databaseOwners.set(b.connectionId, r.id);
      return true;
    }
    const waiters = this.databaseWaiters.get(b.connectionId) ?? [];
    if (!waiters.includes(r.id)) waiters.push(r.id);
    this.databaseWaiters.set(b.connectionId, waiters);
    r.state = "QUEUED";
    r.steps[n.id] = "READY";
    this.save(r, "DATABASE_QUEUED", n.id);
    return false;
  }
  private releaseDatabase(runId: string) {
    if (this.stopped || this.executionFault) return;
    try {
      for (const [connectionId, owner] of this.databaseOwners) {
        if (owner !== runId) continue;
        this.databaseOwners.delete(connectionId);
        const waiters = this.databaseWaiters.get(connectionId) ?? [];
        let next: string | undefined;
        while ((next = waiters.shift())) {
          const run = this.repo.get("runs", next);
          if (run?.state !== "QUEUED") continue;
          this.databaseOwners.set(connectionId, next);
          this.schedule(next);
          break;
        }
        if (!waiters.length) this.databaseWaiters.delete(connectionId);
      }
    } catch (error) {
      // The run may already be committed, including a cancellation receipt.
      this.pauseExecution(error);
    }
  }
  schedule(runId: string) {
    if (this.stopped || this.executionFault) return;
    this.pending.add(runId);
    queueMicrotask(() => this.drain());
  }
  private drain() {
    if (this.stopped) return;
    for (const runId of this.pending) {
      if (this.executionFault || this.busy.size >= 3) break;
      if (this.busy.has(runId)) continue;
      this.pending.delete(runId);
      this.busy.add(runId);
      this.inFlight.set(runId, this.runScheduled(runId));
    }
  }
  private async runScheduled(runId: string) {
    try {
      await this.execute(runId);
      this.releaseDatabase(runId);
    } catch (error) {
      // Storage and unexpected worker failures leave the last committed run intact.
      // A new daemon will reconcile dispatch markers before scheduling any work.
      this.pauseExecution(error);
    } finally {
      this.busy.delete(runId);
      this.inFlight.delete(runId);
      this.drain();
    }
  }
  private async execute(runId: string) {
    let activeStarted: number | undefined;
    let phase = "before_node";
    try {
      let r = this.repo.get("runs", runId);
      while (!this.stopped && !this.executionFault && r && ["QUEUED", "RUNNING"].includes(r.state)) {
        phase = "before_node";
        const w: Workflow = r.snapshot.workflow,
          n = w.nodes.find((n) => n.id === r.current)!;
        ensure(
          this.allowed(r.workflowId, r.owner),
          "CLIENT_REVOKED",
          "Client execution permission revoked.",
        );
        this.bindingsReady(r.snapshot);
        // A restart can repeat preparation for a node that already consumed an execution slot.
        const continuingPreparation = n?.type === "mcp_tool" && !r.dispatch &&
          (r.preparingNode === n.id || (r.state === "RUNNING" && r.steps[n.id] === "RUNNING"));
        ensure(
          (continuingPreparation || r.nodeExecutions < w.budgets.maxNodeExecutions) &&
            r.activeMs < w.budgets.maxRunSeconds * 1000,
          "BUDGET_EXCEEDED",
          "Run active budget exceeded.",
        );
        ensure(n, "GRAPH_INVALID", "No executable next node.");
        if (continuingPreparation) r.preparingNode = n.id;
        if (!this.acquireDatabase(r, n)) return;
        r.state = "RUNNING";
        if (!continuingPreparation) r.nodeExecutions++;
        if (n.type === "agent_task") {
          phase = "prepare_handoff";
          ensure(
            !this.vault.locked,
            "CREDENTIAL_LOCKED",
            "Unlock vault to create checkpoint.",
            423,
          );
          ensure(
            ++r.agentCheckpoints <= w.budgets.maxAgentCheckpoints,
            "BUDGET_EXCEEDED",
            "Checkpoint budget exceeded.",
          );
          const token = randomBytes(32).toString("hex"),
            cpId = id("cp");
          const hostTool = n.config.kind === "host_tool";
          const pluginTask = n.config.kind === "host_plugin" ? r.snapshot.pluginTasks[n.id] : undefined;
          const capability = n.config.capabilityRef && r.snapshot.capabilities?.find((c: Json) =>
            c && c.capabilityId === n.config.capabilityRef.capabilityId && (c.capabilityRevision ?? c.revision) === n.config.capabilityRef.revision);
          const inputSchema = hostTool ? this.hostCapability(r.snapshot, n).inputSchema : undefined;
          const args = mappings(n.config.inputMappings, r.inputs, this.operationalOutputs(r), inputSchema && ((pointer) => {
            const type = schemaAt(inputSchema, pointer).type;
            return Array.isArray(type) ? type.includes("array") : type === "array";
          }));
          if (hostTool) validate(inputSchema, args);
          if (pluginTask) validatePluginInputs(pluginTask, args);
          r.revision++;
          r.checkpoint = {
            id: cpId,
            nodeId: n.id,
            kind: n.config.kind,
            executorRef:n.config.executorRef,
            instruction: n.config.instructions,
            skillRef: n.config.skillRef,
            ...(capability ? { capabilityRef: n.config.capabilityRef, capability } : {}),
            ...(hostTool ? {
              argumentsHash: hash(args),
              argumentsDelivery: this.vault.encrypt(JSON.stringify(args), r.id + ":arguments:" + cpId),
              requireHostReceipt: n.config.requireHostReceipt === true,
            } : { inputs: args }),
            ...(pluginTask ? {
              pluginTask, taskHash: hash([pluginTask, args, n.config.instructions, n.config.outputSchema]),
              requireHostReceipt: true, remainingToolCalls: Math.min(32, w.budgets.maxToolCalls - r.toolCalls),
            } : {}),
            reportContract: n.config.kind === "host_skill" ? REPORT_HEADINGS : undefined,
            requiredOutputSchema: hostTool ? capability.outputSchema : n.config.outputSchema,
            expiresAt: Date.now() + 86400000,
            expectedRevision: r.revision,
            tokenHash: hash(token),
            delivery: this.vault.encrypt(token, r.id + ":" + cpId),
          };
          r.steps[n.id] = "WAITING_AGENT";
          r.state = "WAITING_AGENT";
          r.updatedAt = now();
          this.repo.tx(() => {
            this.repo.put("runs", r.id, r);
            this.repo.event(r.id, "WAITING_AGENT", { nodeId: n.id });
          });
          this.watchCheckpoint(r);
          return;
        }
        if (n.type === "condition") {
          phase = "evaluate_condition";
          const selected = condition(n.config.expression, r.inputs, this.operationalOutputs(r));
          const selectedPort = selected ? "true" : "false";
          const skippedNodeIds = unselectedBranchNodes(w.edges, n.id, selectedPort)
            .filter(id => r.steps[id] === "PENDING");
          for (const id of skippedNodeIds) {
            r.steps[id] = "SKIPPED";
            if (w.nodes.find(node => node.id === id)?.config.businessVerification) {
              r.businessResults ??= {};
              r.businessResults[id] = { state: "skipped", branch: { conditionNodeId: n.id, selectedPort } };
            }
          }
          this.storeOutput(r, n.id, selected);
          r.steps[n.id] = "SUCCEEDED";
          r.current = this.next(r, n.id, selectedPort);
          this.save(r, "CONDITION_SELECTED", n.id, { selectedPort, skippedNodeIds });
          continue;
        }
        if (n.type === "mcp_tool") {
          phase = "prepare_tool";
          const binding = r.snapshot.bindings.find(
              (b: Json) => b.id === w.bindings[n.config.bindingKey],
            ),
            args = this.resolveArguments(r, n);
          const attempt = {
            id: id("attempt"),
            runId: r.id,
            nodeId: n.id,
            attempt: (r.retryCounts?.[n.id] ?? 0) + 1,
            state: "DISPATCHED",
            inputHash: hash(args),
            createdAt: now(),
          };
          r.preparingNode = n.id;
          r.steps[n.id] = "RUNNING";
          this.repo.tx(() => {
            if (w.schemaVersion === "flowhub.workflow/v2") this.repo.event(r.id, "TOOL_LIMIT_ENFORCEMENT", {
              nodeId: n.id,
              status: n.config.rowLimitArgument ? "native_argument" : "unsupported",
              argumentPointer: n.config.rowLimitArgument ?? null,
              effectiveLimit: n.config.rowLimitArgument ? get(args, n.config.rowLimitArgument) : null,
              postResultRowBudget: Math.min(w.budgets.maxRows, binding.maxRows),
            });
            this.save(r, "TOOL_PREPARING", n.id, { attempt: attempt.attempt });
          });
          const started = Date.now();
          activeStarted = started;
          const timeout = Math.min(
            Math.min(w.budgets.maxToolSeconds, binding.timeoutSeconds) * 1000,
            w.budgets.maxRunSeconds * 1000 - r.activeMs,
          );
          let value: Json;
          try {
            value = await this.connectors.call(binding, n, args, timeout, () =>
              this.writeExecution(() => this.repo.tx(() => {
                const current = this.repo.get("runs", r.id);
                ensure(
                  current?.state === "RUNNING" &&
                    current.current === n.id &&
                    !current.dispatch,
                  "STATE_INVALID",
                  "Run stopped or changed before tool dispatch.",
                );
                ensure(
                  this.allowed(current.workflowId, current.owner),
                  "CLIENT_REVOKED",
                  "Client execution permission revoked.",
                );
                this.bindingsReady(current.snapshot);
                ensure(
                  Date.now() - started < timeout &&
                    current.activeMs + Date.now() - started <
                      w.budgets.maxRunSeconds * 1000 &&
                    current.toolCalls < w.budgets.maxToolCalls,
                  "BUDGET_EXCEEDED",
                  "Execution budget expired before tool dispatch.",
                );
                ensure(
                  hash(this.resolveArguments(current, n)) === attempt.inputHash,
                  "ARGUMENTS_CHANGED",
                  "Resolved arguments changed before tool dispatch.",
                );
                current.toolCalls++;
                delete current.preparingNode;
                current.dispatch = attempt.id;
                this.repo.insert("attempts", attempt.id, attempt);
                this.save(current, "TOOL_DISPATCH", n.id, { attempt: attempt.attempt });
                r = current;
                phase = "tool_call";
              })),
            );
          } catch (error) {
            if (error instanceof Database.SqliteError || error instanceof HubError) throw error;
            throw r.dispatch
              ? new HubError("OUTCOME_UNKNOWN", "Downstream result could not be established.")
              : new HubError("CONNECTION_FAILED", "Could not prepare the downstream MCP call.", 502);
          }
          if (this.executionFault) return;
          phase = "record_result";
          const latest = this.repo.get("runs", r.id);
          r = latest;
          r.activeMs += Date.now() - started;
          activeStarted = undefined;
          // Persist valid results during cancellation or shutdown. The loop
          // stops before starting another node after shutdown.
          ensure(
            !this.vault.locked ||
              (binding.simulationOnly && this.repo.all("secrets").length === 0),
            "CREDENTIAL_LOCKED",
            "Vault locked after dispatch; secure execution cannot continue.",
          );
          ensure(
            (value.rows?.length ?? value.logs?.length ?? 0) <=
              Math.min(w.budgets.maxRows, binding.maxRows),
            "BUDGET_EXCEEDED",
            "Result exceeds row budget.",
          );
          if (n.config.outputSchemaRef) {
            const definition =
              n.config.outputSchemaRef ===
              "flowhub://schemas/log-search-result/v1"
                ? "logSearchResult"
                : n.config.outputSchemaRef ===
                    "flowhub://schemas/query-template-result/v1"
                  ? "queryTemplateResult"
                  : null;
            ensure(
              definition,
              "SCHEMA_INVALID",
              "Unknown output registry schema.",
            );
            validate(
              {
                $ref:
                  "https://flowhub.example.invalid/contracts/" +
                  (binding.simulationOnly
                    ? "mock-results"
                    : "runtime-results") +
                  ".schema.json#/$defs/" +
                  definition,
              },
              value,
              this.simulationOnly || binding.verification?.serverEnforcedReadOnly === true
                ? undefined : "OUTPUT_INVALID",
            );
          }
          this.repo.tx(() => {
            this.storeOutput(r, n.id, value);
            this.recordBusinessOutput(r, n, value);
            if(value[MCP_RAW_RESULT])this.storeArtifact(r,n.id,JSON.stringify(value[MCP_RAW_RESULT]),"application/mcp+json",{contentStored:true,synthetic:binding.simulationOnly});
            this.storeArtifact(
              r,
              n.id,
              JSON.stringify(value, null, 2),
              "application/json",
              {
                contentStored: true,
                synthetic: binding.simulationOnly,
                truncated: value.truncated ?? false,
              },
            );
            this.repo.put("attempts", attempt.id, {
              ...attempt,
              state: "SUCCEEDED",
              finishedAt: now(),
            });
            delete r.dispatch;
            r.steps[n.id] = "SUCCEEDED";
            if (r.state === "CANCEL_REQUESTED") r.state = "CANCELLED";
            else r.current = this.next(r, n.id);
            this.save(r, "TOOL_SUCCEEDED", n.id, { attempt: attempt.attempt, state: r.state });
          });
          this.releaseDatabase(r.id);
          continue;
        }
        phase = "execute_node";
        if (n.type === "input") this.storeOutput(r, n.id, r.inputs);
        if (n.type === "report_template") {
          phase = "archive_report";
          const payload = {
            reportMarkdown: this.renderReport(r, n),
            evidenceRefs: this.evidenceIds(r.id),
          };
          validate(n.config.outputSchema, payload);
          this.repo.tx(() => {
            this.storeOutput(r, n.id, payload);
            this.storeReport(r, n, payload, "not_used");
            r.nodeExecutors ??= {};
            r.nodeExecutors[n.id] = "hub_template";
            r.steps[n.id] = "SUCCEEDED";
            r.current = this.next(r, n.id);
            this.save(r, "NODE_SUCCEEDED", n.id);
          });
          continue;
        }
        r.steps[n.id] = "SUCCEEDED";
        if (n.type === "end") {
          resolveValue(n.config.resultRef, r.inputs, this.operationalOutputs(r));
          for (const node of w.nodes)
            if (r.steps[node.id] === "PENDING") r.steps[node.id] = "SKIPPED";
          r.state = "SUCCEEDED";
          this.save(r, "RUN_SUCCEEDED", n.id);
          return;
        }
        r.current = this.next(r, n.id);
        this.save(r, "NODE_SUCCEEDED", n.id);
      }
    } catch (error) {
      if (this.executionFault) return;
      if (!(error instanceof HubError)) {
        this.pauseExecution(error);
        return;
      }
      const r = this.repo.get("runs", runId);
      if (!r || terminal.has(r.state)) return;
      if (activeStarted !== undefined) r.activeMs += Date.now() - activeStarted;
      if (this.stopped && !r.dispatch) {
        this.repo.put("runs", r.id, r);
        return;
      }
      let backoffMs: number | undefined;
      try {
        backoffMs = this.repo.tx(() => this.recordFailure(r, error, phase));
      } catch (persistenceError) {
        this.pauseExecution(persistenceError);
        return;
      }
      if (backoffMs === undefined) return;
      const started = Date.now();
      await new Promise<void>((resolve) => setTimeout(resolve, backoffMs));
      if (this.executionFault) return;
      const latest = this.repo.get("runs", runId);
      if (latest?.state === "RUNNING" && latest.current === r.current) {
        latest.activeMs += Date.now() - started;
        this.repo.put("runs", latest.id, latest);
        this.schedule(latest.id);
      }
    }
  }
  private recordFailure(r: Json, e: HubError, phase: string): number | undefined {
    r.errorCode = e.code;
    delete r.preparingNode;
    if (e.details?.dispatched === false && r.dispatch) {
      const attempt = this.repo.get("attempts", r.dispatch);
      if (attempt)
        this.repo.put("attempts", attempt.id, {
          ...attempt,
          state: "NOT_DISPATCHED",
          finishedAt: now(),
        });
      delete r.dispatch;
    }
    if (r.dispatch && (["TOOL_FAILED", "INPUT_INVALID", "ENVIRONMENT_MISMATCH"].includes(e.code) ||
      (e.code === "TOOL_TIMEOUT" && e.details?.outcomeKnown === true))) {
      const attempt = this.repo.get("attempts", r.dispatch);
      if (attempt) this.repo.put("attempts", attempt.id, {
        ...attempt, state: "FAILED", errorCode: e.code, finishedAt: now(),
      });
      delete r.dispatch;
    }
    const retryCount = r.retryCounts?.[r.current] ?? 0;
    if (!r.dispatch && retryCount < this.retryLimit(r, e.code, e.details)) {
      const backoffMs = 100 * 2 ** retryCount;
      r.retryCounts = { ...(r.retryCounts ?? {}), [r.current]: retryCount + 1 };
      r.steps[r.current] = "PENDING";
      delete r.errorCode;
      this.save(r, "TOOL_FAILED", r.current, { errorCode: e.code, phase, attempt: retryCount + 1 });
      this.repo.event(r.id, "TOOL_RETRY_SCHEDULED", {
        nodeId: r.current, errorCode: e.code, attempt: retryCount + 2, backoffMs,
      });
      return backoffMs;
    }
    r.state =
      r.state === "CANCEL_REQUESTED" && !r.dispatch
        ? "CANCELLED"
        : r.dispatch && e.code === "CREDENTIAL_LOCKED"
        ? "OUTCOME_UNKNOWN"
        : [
              "CLIENT_REVOKED",
              "CREDENTIAL_LOCKED",
              "AUTH_REQUIRED",
              "BINDING_REVOKED",
              "PROTOCOL_REVERIFY_REQUIRED",
              "TOOL_SCHEMA_DRIFT",
            ].includes(e.code)
          ? "BLOCKED"
          : r.dispatch &&
              ![
                "TOOL_FAILED",
                "INPUT_INVALID",
                "ENVIRONMENT_MISMATCH",
              ].includes(e.code)
            ? "OUTCOME_UNKNOWN"
            : "FAILED";
    if (r.state === "OUTCOME_UNKNOWN" && r.dispatch) {
      const a = this.repo.get("attempts", r.dispatch);
      this.repo.put("attempts", a.id, {
        ...a,
        state: "OUTCOME_UNKNOWN",
        errorCode: e.code,
        finishedAt: now(),
      });
    }
    r.steps[r.current] = r.state === "BLOCKED" ? "PENDING" : r.state;
    this.save(r, "RUN_" + r.state, r.current, { errorCode: e.code, phase });
    return undefined;
  }
  async close() {
    this.stopped = true;
    this.pending.clear();
    this.clearCheckpointTimers();
    await Promise.allSettled(this.inFlight.values());
  }
  handle(name: ToolName, args: Arguments, owner = "execution"): Json {
    if (name === "workflow_search") return this.search(args, owner);
    if (name === "workflow_get") {
      ensure(
        this.allowed(String(args.workflowId), owner),
        "WORKFLOW_NOT_AVAILABLE",
        "Workflow unavailable.",
        404,
      );
      const v = this.version(
          String(args.workflowId),
          args.version ? String(args.version) : undefined,
        ),
        w = v.snapshot.workflow;
      return {
        workflowId: w.workflowId,
        name: w.name,
        version: w.version,
        description: w.description,
        environment: w.environment,
        mode: w.mode,
        inputSchema: w.inputSchema,
        executionRequirements: workflowRequirements(w),
        validationEvidence: v.snapshot.validationEvidence,
        nodes: w.nodes.map((n: Node) => ({
          id: n.id,
          title: n.title,
          type: n.type,
        })),
        reportContract: REPORT_HEADINGS,
        snapshotHash: v.contentHash,
        demoOnly: this.demoOnly(v.snapshot),
      };
    }
    if (name === "workflow_start") return this.start(args, owner);
    if (name === "workflow_advance") return this.advance(args, owner);
    if (name === "workflow_status") {
      if (args.view === "checkpoint") return this.runStatus(String(args.runId), owner, "checkpoint").summary;
      return this.status(
        String(args.runId),
        owner,
        Number(args.afterEventSeq ?? 0),
        Number(args.limit ?? 50),
      );
    }
    if (name === "workflow_cancel") return this.cancel(args, owner);
    return this.readArtifact(args, owner);
  }
}
