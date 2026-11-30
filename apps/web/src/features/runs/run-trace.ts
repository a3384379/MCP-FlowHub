export type TraceEvent = {
  seq: number;
  type?: string;
  nodeId?: string;
  createdAt?: string;
  selectedPort?: "true" | "false";
  skippedNodeIds?: string[];
  artifactIds?: string[];
  artifactId?: string;
  skillExecution?: string;
  errorCode?: string;
  phase?: string;
  reason?: string;
  attempt?: number;
  backoffMs?: number;
  state?: string;
};

type Branch = {
  nodeId: string;
  selectedPort: "true" | "false";
  skippedNodeIds?: string[];
};

type TraceArtifact = {
  id: string;
  nodeId?: string;
  mimeType?: string;
  createdAt?: string;
  verification?: { skillExecution?: string };
};

export type TraceRun = {
  runId: string;
  state: string;
  currentNode?: string;
  createdAt?: string;
  waitingReason?: string | null;
  execution?: { status: "ready" | "degraded"; code?: string };
  hostIdentityLabel?: string;
  checkpoint?: { nodeId?: string; claimedAt?: number; expiresAt?: number };
  steps?: Record<string, string>;
  nodeDetails?: { nodeId: string; title?: string; durationMs?: number; errorCode?: string }[];
  events?: TraceEvent[];
  artifacts?: TraceArtifact[];
  traceBranches?: Branch[];
  businessVerification?: {
    nodes?: { nodeId: string; branch?: { conditionNodeId: string; selectedPort: "true" | "false" } }[];
  };
};

type Step = {
  id: string;
  title: string;
  state?: string;
  durationMs?: number;
  errorCode?: string;
  events: TraceEvent[];
  artifacts: TraceArtifact[];
  branch?: Branch;
  skippedBy?: Branch;
  offset?: number;
  waitMs?: number;
  archive?: TraceEvent;
};

const terminalEvents: Record<string, readonly string[]> = {
  SUCCEEDED: ["RUN_SUCCEEDED"],
  FAILED: ["RUN_FAILED", "CHECKPOINT_EXPIRED", "HOST_TOOL_FAILED", "HOST_PLUGIN_FAILED"],
  OUTCOME_UNKNOWN: ["RUN_OUTCOME_UNKNOWN", "OUTCOME_UNKNOWN", "HOST_TOOL_FAILED", "HOST_PLUGIN_FAILED"],
  CANCELLED: ["RUN_CANCELLED"],
  REJECTED: ["RUN_REJECTED"],
};

export const traceStateLabels: Record<string, string> = {
  QUEUED: "排队中",
  PENDING: "未执行",
  RUNNING: "执行中",
  WAITING_AGENT: "等待接力",
  BLOCKED: "已阻断",
  CANCEL_REQUESTED: "取消中",
  SUCCEEDED: "已完成",
  FAILED: "失败",
  CANCELLED: "已取消",
  OUTCOME_UNKNOWN: "结果未知",
  REJECTED: "已拒绝",
  SKIPPED: "已跳过",
};

export const phaseLabels: Record<string, string> = {
  before_node: "步骤启动前",
  prepare_tool: "准备工具调用",
  tool_call: "等待工具结果",
  record_result: "校验或保存结果",
  prepare_handoff: "准备接力",
  wait_for_host: "等待接力",
  host_dispatch: "宿主执行",
  evaluate_condition: "计算分支",
  archive_report: "归档报告",
  execute_node: "执行步骤",
};

const errorLabels: Record<string, string> = {
  BUDGET_EXCEEDED: "超过执行预算",
  TOOL_TIMEOUT: "工具调用超时",
  TOOL_FAILED: "工具返回失败",
  TOOL_SCHEMA_DRIFT: "工具契约已变更",
  PROTOCOL_REVERIFY_REQUIRED: "需要重新验证协议",
  CREDENTIAL_LOCKED: "凭据库未解锁",
  CLIENT_REVOKED: "宿主执行权限已撤销",
  BINDING_REVOKED: "资源绑定已撤销",
  ENVIRONMENT_MISMATCH: "返回结果与绑定环境不一致",
  CHECKPOINT_EXPIRED: "接力检查点已过期",
  HOST_CONTRACT_MISMATCH: "宿主结果与输出契约不符",
  HOST_CAPABILITY_UNAVAILABLE: "宿主工具不可用",
  ARTIFACT_INVALID: "报告或证据未通过校验",
};

export function traceErrorLabel(code: string) {
  return errorLabels[code] ?? "执行遇到异常";
}

function timestamp(value?: string) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : undefined;
}

function elapsed(from?: number, to?: number) {
  return from !== undefined && to !== undefined && to >= from ? to - from : undefined;
}

export function buildRunTrace(run: TraceRun) {
  const events = [...(Array.isArray(run.events) ? run.events : [])].sort((a, b) => a.seq - b.seq);
  const artifactList = Array.isArray(run.artifacts) ? run.artifacts : [];
  const steps = new Map<string, Step>();
  const states = run.steps ?? {};
  const getStep = (id: string) => {
    let step = steps.get(id);
    if (!step) {
      step = { id, title: id, state: states[id], events: [], artifacts: [] };
      steps.set(id, step);
    }
    return step;
  };
  for (const node of Array.isArray(run.nodeDetails) ? run.nodeDetails : []) {
    const step = getStep(node.nodeId);
    step.title = node.title || step.id;
    step.durationMs = node.durationMs;
    step.errorCode = node.errorCode;
  }
  for (const id of Object.keys(states)) getStep(id);
  for (const event of events) if (event.nodeId) getStep(event.nodeId).events.push(event);
  for (const artifact of artifactList) if (artifact.nodeId) getStep(artifact.nodeId).artifacts.push(artifact);
  const focusId = run.checkpoint?.nodeId ?? run.currentNode;
  const current = focusId ? getStep(focusId) : undefined;
  const closed = terminalEvents[run.state];
  if (current && (!closed || (run.state !== "SUCCEEDED" && current.state !== "SUCCEEDED"))) {
    current.state = run.state;
  }

  const recordedBranches = new Map((run.traceBranches ?? []).map(branch => [branch.nodeId, branch]));
  const historicalBranches = new Map<string, Branch>();
  for (const item of run.businessVerification?.nodes ?? []) {
    if (!item.branch || states[item.nodeId] !== "SKIPPED") continue;
    const { conditionNodeId: nodeId, selectedPort } = item.branch;
    const branch = historicalBranches.get(nodeId) ?? { nodeId, selectedPort, skippedNodeIds: [] };
    branch.skippedNodeIds!.push(item.nodeId);
    historicalBranches.set(nodeId, branch);
  }
  const positions = new Map<string, [number, number]>();
  for (const event of events) {
    if (!event.nodeId) continue;
    if (!positions.has(event.nodeId)) positions.set(event.nodeId, [event.seq, 0]);
    if (event.type !== "CONDITION_SELECTED") continue;
    const nodeId = event.nodeId;
    const branch = event.selectedPort === "true" || event.selectedPort === "false"
      ? { nodeId, selectedPort: event.selectedPort, skippedNodeIds: event.skippedNodeIds }
      : recordedBranches.get(nodeId) ?? historicalBranches.get(nodeId);
    if (!branch) continue;
    steps.get(nodeId)!.branch = { ...branch, skippedNodeIds: [] };
    for (const id of branch.skippedNodeIds ?? []) {
      const step = steps.get(id);
      if (!step || step.state !== "SKIPPED" || step.skippedBy || id === nodeId) continue;
      step.skippedBy = branch;
      positions.set(id, [event.seq, 1]);
      steps.get(nodeId)!.branch!.skippedNodeIds!.push(id);
    }
  }

  const start = timestamp(events.find(event => event.type === "RUN_CREATED")?.createdAt) ?? timestamp(run.createdAt);
  const end = closed && events.findLast(event =>
    closed.includes(event.type ?? "") || (run.state === "CANCELLED" && event.state === "CANCELLED"));
  for (const step of steps.values()) {
    const last = step.events.at(-1);
    const accepted = step.events.findLast(event => event.type === "AGENT_RESULT_ACCEPTED");
    const wait = accepted && step.events.findLast(event => event.type === "WAITING_AGENT" && event.seq < accepted.seq);
    step.waitMs = elapsed(timestamp(wait?.createdAt), timestamp(accepted?.createdAt));
    step.offset = elapsed(start, timestamp(last?.createdAt));
    step.archive = step.events.findLast(event => event.type === "REPORT_ARCHIVED");
    if (!step.errorCode) step.errorCode = step.events.findLast(event => event.errorCode)?.errorCode;
  }
  const ordered = [...steps.values()].sort((a, b) => {
    const [aSeq, aTie] = positions.get(a.id) ?? [Infinity, 0];
    const [bSeq, bTie] = positions.get(b.id) ?? [Infinity, 0];
    return aSeq === bSeq ? aTie - bTie : aSeq - bSeq;
  });
  const failureCode = run.waitingReason ?? current?.errorCode;
  const exception = current?.events.findLast(event => event.errorCode === failureCode);
  return {
    steps: ordered,
    events,
    current,
    failureCode,
    failurePhase: exception?.phase,
    elapsedMs: elapsed(start, timestamp(end?.createdAt)),
    artifactCount: artifactList.length,
  };
}

export const runStepAnchor = (id: string) => "run-step-" + encodeURIComponent(id);
export const runArtifactAnchor = (id: string) => "run-artifact-" + encodeURIComponent(id);

export function revealRunItem(id: string) {
  const element = document.getElementById(id);
  if (!element) return;
  const detail = element instanceof HTMLDetailsElement ? element : undefined;
  if (detail) detail.open = true;
  (detail?.querySelector("summary") ?? element).focus({ preventScroll: true });
  element.scrollIntoView({ block: "nearest" });
}
