import type { Workflow } from "../../contracts/src/domain.js";

export function unselectedBranchNodes(
  edges: Workflow["edges"],
  nodeId: string,
  selectedPort: "true" | "false",
) {
  const targets = new Map<string, string[]>();
  for (const edge of edges) {
    const next = targets.get(edge.source) ?? [];
    next.push(edge.target);
    targets.set(edge.source, next);
  }
  const reachable = (start: string) => {
    const seen = new Set<string>();
    const pending = [start];
    while (pending.length) {
      const target = pending.pop()!;
      if (seen.has(target)) continue;
      seen.add(target);
      pending.push(...(targets.get(target) ?? []));
    }
    return seen;
  };
  const chosen = edges.find(edge => edge.source === nodeId && edge.port === selectedPort);
  const rejected = edges.find(edge =>
    edge.source === nodeId && edge.port === (selectedPort === "true" ? "false" : "true"));
  if (!chosen || !rejected) return [];
  const kept = reachable(chosen.target);
  return [...reachable(rejected.target)].filter(id => !kept.has(id));
}
