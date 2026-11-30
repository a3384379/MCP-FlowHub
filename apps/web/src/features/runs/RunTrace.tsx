import { useEffect, useRef, type ReactNode } from "react";
import {
  buildRunTrace, phaseLabels, revealRunItem, runArtifactAnchor, runStepAnchor,
  traceErrorLabel, traceStateLabels, type TraceEvent, type TraceRun,
} from "./run-trace";

const fullTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
  hourCycle: "h23",
});

const eventLabels: Record<string, string> = {
  RUN_CREATED: "创建运行",
  DATABASE_QUEUED: "等待数据库连接",
  TOOL_PREPARING: "准备调用",
  TOOL_DISPATCH: "发起调用",
  TOOL_SUCCEEDED: "工具返回成功",
  TOOL_FAILED: "工具调用失败",
  TOOL_RETRY_SCHEDULED: "安排重试",
  TOOL_LIMIT_ENFORCEMENT: "记录工具限额",
  WAITING_AGENT: "进入接力等待",
  HOST_TOOL_CLAIMED: "宿主认领工具调用",
  HOST_PLUGIN_CLAIMED: "宿主认领插件任务",
  HOST_TOOL_REPORTED: "收到宿主工具回执",
  HOST_PLUGIN_REPORTED: "收到宿主插件回执",
  HOST_TOOL_FAILED: "宿主工具执行异常",
  HOST_PLUGIN_FAILED: "宿主插件执行异常",
  AGENT_RESULT_ACCEPTED: "接力结果已接收",
  CHECKPOINT_EXPIRED: "接力已过期",
  CONDITION_SELECTED: "选择条件分支",
  REPORT_ARCHIVED: "报告已归档",
  NODE_SUCCEEDED: "步骤已完成",
  CANCEL_REQUESTED: "请求取消",
  RUN_SUCCEEDED: "运行完成",
  RUN_FAILED: "运行失败",
  RUN_CANCELLED: "运行已取消",
  RUN_BLOCKED: "运行已阻断",
  RUN_OUTCOME_UNKNOWN: "运行结果未知",
};

const formatMs = (ms: number) => ms < 1000 ? ms + " ms"
  : ms < 60000 ? (ms / 1000).toFixed(2) + " 秒"
  : Math.floor(ms / 60000) + " 分 " + Math.floor(ms % 60000 / 1000) + " 秒";

function EventRows({ events, raw = false }: { events: TraceEvent[]; raw?: boolean }) {
  return <ol className="run-events">
    {events.map(event => {
      const at = Date.parse(event.createdAt ?? "");
      return <li key={event.seq}>
        <div className="run-trace-line">
          <span>
            <code>#{event.seq}</code>{" "}
            {raw ? <code>{event.type ?? "未记录"}</code> : (eventLabels[event.type ?? ""] ?? event.type ?? "事件类型未记录")}
            {raw && event.nodeId && <> · <code>{event.nodeId}</code></>}
          </span>
          <time dateTime={Number.isFinite(at) ? event.createdAt : undefined}>
            {Number.isFinite(at) ? fullTime.format(at) : "时间未记录"}
          </time>
        </div>
        {(event.phase || event.errorCode || event.attempt || event.reason || event.artifactIds?.length ||
          event.artifactId || event.selectedPort || event.state === "CANCELLED") && (
          <small>
            {[
              event.selectedPort && ("选择「" + (event.selectedPort === "true" ? "是" : "否") + "」"),
              !!event.skippedNodeIds?.length && ("跳过 " + event.skippedNodeIds.join("、")),
              event.phase && (phaseLabels[event.phase] ?? event.phase),
              event.errorCode,
              event.attempt && ("第 " + event.attempt + " 次"),
              typeof event.backoffMs === "number" && ("等待 " + formatMs(event.backoffMs)),
              event.reason,
              event.state === "CANCELLED" && "已取消",
              event.artifactId,
              event.artifactIds?.join("、"),
            ].filter(Boolean).join(" · ")}
          </small>
        )}
      </li>;
    })}
  </ol>;
}

export function RunTrace({
  run, checkpoint, actions, renderStepDetails,
}: {
  run: TraceRun;
  checkpoint?: ReactNode;
  actions?: ReactNode;
  renderStepDetails: (nodeId: string) => ReactNode;
}) {
  const trace = buildRunTrace(run);
  const executableOutcome = run.state === "FAILED" || run.state === "BLOCKED" || run.state === "OUTCOME_UNKNOWN";
  const highlighted = executableOutcome || run.state === "WAITING_AGENT" ? trace.current?.id : undefined;
  const rows = useRef(new Map<string, HTMLDetailsElement>());
  useEffect(() => {
    const row = highlighted ? rows.current.get(highlighted) : undefined;
    if (row) row.open = true;
  }, [highlighted, run.state]);

  const completed = trace.steps.filter(step => step.state === "SUCCEEDED").length;
  const skipped = trace.steps.filter(step => step.state === "SKIPPED").length;
  const stepTitles = new Map(trace.steps.map(step => [step.id, step.title]));
  const status = traceStateLabels[run.state] ?? run.state ?? "状态未记录";

  return <section className="panel run-trace" aria-label="执行过程">
    <h2>执行过程</h2>
    <div className="run-trace-context">
      {run.execution?.status === "degraded" && ["QUEUED", "RUNNING", "WAITING_AGENT", "CANCEL_REQUESTED"].includes(run.state) &&
        <p className="run-trace-focus" role="status">
          <strong>后台已暂停执行</strong> · {run.execution.code === "EXECUTION_STORAGE_UNAVAILABLE" ? "工作区无法写入" : "后台执行异常"}。
          此处显示最近保存的状态。请检查后台状态后重启再继续。
        </p>}
      {run.state === "SUCCEEDED" && <p>
        已完成 · {trace.elapsedMs !== undefined ? "用时 " + formatMs(trace.elapsedMs) : "耗时未记录"}
        {trace.steps.length > 0 && " · " + completed + " 个完成，" + skipped + " 个跳过"}
      </p>}
      {run.state === "WAITING_AGENT" && <p className="run-trace-focus">
        <strong>等待接力{trace.current && " · " + trace.current.title}</strong>
        {" · "}{run.hostIdentityLabel ?? "原运行身份"}
        {run.checkpoint?.claimedAt && " · 已认领，等待回执"}
        {typeof run.checkpoint?.expiresAt === "number" && Number.isFinite(run.checkpoint.expiresAt) &&
          " · 截止 " + fullTime.format(run.checkpoint.expiresAt)}
      </p>}
      {executableOutcome && <p className="run-trace-focus" data-state={run.state}>
        <strong>{status}{trace.current && " · " + trace.current.title}</strong>
        {trace.failurePhase && <> · {phaseLabels[trace.failurePhase] ?? trace.failurePhase}</>}
        {trace.failureCode && <> · {traceErrorLabel(trace.failureCode)} <code>{trace.failureCode}</code></>}
        {run.state === "OUTCOME_UNKNOWN" && <> · 请先核对下游结果</>}
        {trace.current && <> · <button className="run-trace-link"
          onClick={() => revealRunItem(runStepAnchor(trace.current!.id))}>定位步骤</button></>}
      </p>}
      {trace.artifactCount > 0 && <button className="run-trace-link" onClick={() => revealRunItem("run-artifacts")}>
        查看 {trace.artifactCount} 个产物
      </button>}
      {checkpoint}
    </div>
    {!trace.steps.length && <p>步骤详情未记录。</p>}
    <ol className="run-trace-steps">
      {trace.steps.map(step => {
        const label = step.state ? traceStateLabels[step.state] ?? step.state : "状态未记录";
        const isCurrent = trace.current?.id === step.id;
        const branchNames = step.branch?.skippedNodeIds?.map(id => stepTitles.get(id) ?? id) ?? [];
        const skill = step.archive?.skillExecution ??
          step.artifacts.find(artifact => artifact.verification?.skillExecution)?.verification?.skillExecution;
        const reports = step.archive?.artifactIds?.length ?? step.artifacts.filter(artifact =>
          artifact.mimeType === "text/markdown" || artifact.mimeType === "text/html").length;
        const failure = isCurrent && executableOutcome ? trace.failureCode
          : step.state !== "SUCCEEDED" ? step.errorCode : undefined;
        const caption = [
          step.branch && ("选择「" + (step.branch.selectedPort === "true" ? "是" : "否") + "」" +
            (branchNames.length > 0 ? " · 跳过「" + branchNames.join("」「") + "」" : "")),
          !step.branch && step.events.some(event => event.type === "CONDITION_SELECTED") && "分支结果未记录",
          step.state === "SKIPPED" && (step.skippedBy
            ? "由「" + (stepTitles.get(step.skippedBy.nodeId) ?? step.skippedBy.nodeId) + "」的「" +
              (step.skippedBy.selectedPort === "true" ? "是" : "否") + "」分支跳过"
            : "跳过原因未记录"),
          skill === "not_used" && "使用模板生成报告",
          skill === "host_reported" && "宿主回报生成报告",
          reports > 0 && "已归档 " + reports + " 个文件",
          (step.durationMs ?? 0) > 0 && "工具步骤耗时 " + formatMs(step.durationMs!),
          step.waitMs !== undefined && "接力等待 " + formatMs(step.waitMs),
        ].filter(Boolean).join(" · ");
        return <li key={step.id}>
          <details id={runStepAnchor(step.id)} className="run-trace-step" data-state={step.state}
            ref={row => { if (row) rows.current.set(step.id, row); else rows.current.delete(step.id); }}>
            <summary>
              <span className="run-trace-line">
                <strong>{step.title}</strong>
                <span className="run-step-status">{label}</span>
                {step.offset !== undefined && <span className="run-step-offset">+{formatMs(step.offset)}</span>}
              </span>
              {caption && <small className="run-step-caption">{caption}</small>}
            </summary>
            <div className="run-step-body">
              {failure && <p className="error">{traceErrorLabel(failure)} <code>{failure}</code></p>}
              {isCurrent && actions}
              {renderStepDetails(step.id)}
              {step.artifacts.length > 0 && <div className="run-step-artifacts">
                <strong>本步骤产物</strong>
                {step.artifacts.map(artifact => <button key={artifact.id} className="run-trace-link"
                  onClick={() => revealRunItem(runArtifactAnchor(artifact.id))}>定位 {artifact.mimeType ?? "附件"}</button>)}
              </div>}
              {step.events.length > 0 && <details className="run-step-events">
                <summary>步骤事件 · {step.events.length} 条</summary>
                <EventRows events={step.events} />
              </details>}
              {!step.events.length && <small>步骤事件未记录。</small>}
            </div>
          </details>
        </li>;
      })}
    </ol>
    {!trace.current && actions}
    <details className="run-original-events">
      <summary>原始事件 · {trace.events.length} 条</summary>
      {trace.events.length > 0 ? <EventRows events={trace.events} raw /> : <p>事件未记录。</p>}
    </details>
  </section>;
}
