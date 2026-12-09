// Context preamble for LLM stages without fidelity="full" (new pi session).
// Fabro distinguishes compact, summary:high|medium|low and truncate. pi-fab v1 builds the same
// compact preamble for all summary levels; truncate contains only the goal and run ID.

import type { RunState } from "./types.ts";

const HIDDEN_PREFIXES = ["internal.", "current", "graph.", "thread.", "response.", "command.output", "last_response"];

function clip(text: string, max: number, fromEnd = false): string {
  if (text.length <= max) return text;
  return fromEnd ? `…${text.slice(text.length - max)}` : `${text.slice(0, max)}…`;
}

function formatValue(value: unknown): string {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return clip(s.replace(/\s+/g, " "), 300);
}

/** sub: name and goal of the sub-workflow the stage belongs to */
export function buildPreamble(state: RunState, fidelity: string, sub?: { name: string; goal: string }): string {
  const lines: string[] = [];
  lines.push(`## Context from the run so far (pi-fab, workflow ${state.workflowName}, run ${state.id})`);
  lines.push(`Goal: ${state.goal}`);
  if (sub) lines.push(`Sub-workflow ${sub.name}, its goal: ${sub.goal}`);
  if (fidelity === "truncate") return lines.join("\n");
  lines.push(`Working directory: separate git worktree on branch ${state.branch} (base: ${state.baseBranch})`);

  const done = state.history.filter((s) => s.status !== "running" && s.status !== "waiting");
  if (done.length > 0) {
    lines.push("", "Stages so far:");
    for (const stage of done) {
      const extra = stage.summary ? ` – ${stage.summary}` : "";
      lines.push(`- ${stage.nodeId} (${stage.type}): ${stage.status}${extra}`);
    }
  }

  const ctx = Object.entries(state.context).filter(([k]) => !HIDDEN_PREFIXES.some((p) => k.startsWith(p)));
  if (ctx.length > 0) {
    lines.push("", "Context:");
    for (const [key, value] of ctx) lines.push(`- ${key}: ${formatValue(value)}`);
  }

  // Last LLM response and last command output, so follow-up stages can build on them
  const lastLlm = [...done].reverse().find((s) => s.type === "agent" || s.type === "prompt");
  const lastResponse = lastLlm ? state.context[`response.${lastLlm.nodeId}`] : undefined;
  if (typeof lastResponse === "string" && lastResponse.trim()) {
    lines.push("", `Last response from ${lastLlm!.nodeId}:`, "```", clip(lastResponse.trim(), 4000), "```");
  }
  const lastCommand = [...done].reverse().find((s) => s.type === "command");
  const commandOutput = state.context["command.output"];
  if (lastCommand && typeof commandOutput === "string" && commandOutput.trim()) {
    lines.push("", `Output of ${lastCommand.nodeId} (${lastCommand.summary ?? lastCommand.status}, tail):`, "```", clip(commandOutput.trim(), 3000, true), "```");
  }
  return lines.join("\n");
}

/**
 * For continued thread sessions (fidelity="full"): what happened since this thread's last stage,
 * e.g. failed checks or answers at a human gate. Without this block a fix node in the thread
 * would know nothing about the output of the command node in between.
 */
export function buildDelta(state: RunState, sinceIndex: number, currentIndex: number): string | undefined {
  const between = state.history.slice(sinceIndex, currentIndex);
  if (between.length === 0) return undefined;
  const lines = ["## New since your last stage"];
  for (const stage of between) {
    const extra = stage.summary ? ` – ${stage.summary}` : "";
    lines.push(`- ${stage.nodeId} (${stage.type}): ${stage.status}${extra}`);
  }
  const lastCommand = [...between].reverse().find((s) => s.type === "command");
  const output = state.context["command.output"];
  if (lastCommand && typeof output === "string" && output.trim()) {
    lines.push("", `Output of ${lastCommand.nodeId} (tail):`, "```", clip(output.trim(), 3000, true), "```");
  }
  const lastOther = [...between].reverse().find((s) => s.type === "agent" || s.type === "prompt");
  const response = lastOther ? state.context[`response.${lastOther.nodeId}`] : undefined;
  if (typeof response === "string" && response.trim()) {
    lines.push("", `Response from ${lastOther!.nodeId}:`, "```", clip(response.trim(), 3000), "```");
  }
  return lines.join("\n");
}

function minutes(ms: number): string {
  const m = ms / 60_000;
  return m >= 10 ? String(Math.round(m)) : m.toFixed(1).replace(/\.0$/, "");
}

/**
 * Time budget, versions and stop request as a short block for every LLM prompt.
 * Undefined if the run has neither a budget nor versions.
 */
export function budgetStatus(state: RunState, elapsedMs: number, usesVersions: boolean): string | undefined {
  const versions = state.versions ?? [];
  if (state.budgetMs === undefined && !usesVersions && !state.stopRequested) return undefined;
  const lines = ["## Delivery status"];
  if (state.budgetMs !== undefined) {
    const remaining = Math.max(0, state.budgetMs - elapsedMs);
    lines.push(`- Time budget: ${minutes(remaining)} of ${minutes(state.budgetMs)} min left`);
    if (remaining === 0) lines.push("- The budget is used up: do not start anything new, only finish the current version cleanly.");
    else if (remaining < 5 * 60_000) lines.push("- Little time left: only take on one small, safe improvement.");
  }
  if (versions.length > 0) {
    const last = versions.at(-1)!;
    lines.push(`- Published versions: ${versions.map((v) => `v${v.n}`).join(", ")} (latest v${last.n}, ${last.commit.slice(0, 7)})`);
  } else if (usesVersions) {
    lines.push("- No version published yet: deliver a small, runnable v1 first.");
  }
  if (state.stopRequested) lines.push("- Stop requested: finish this version, then the run ends.");
  return lines.join("\n");
}

export function routingContract(labels: string[], nodeIds: string[]): string {
  const lines = [
    "## Routing",
    "End your final response with exactly one JSON object (as the last object in the text) with at least one of these fields:",
    '- "outcome": "succeeded" | "failed" | "partially_succeeded" | "skipped"',
    '- "preferred_next_label": label of the desired next edge',
    '- "suggested_next_ids": list of node IDs in order of preference',
    '- "failure_reason": reason when "failed"',
    '- "context_updates": object with values for the run context',
  ];
  if (labels.length > 0) lines.push(`Possible labels: ${labels.map((l) => JSON.stringify(l)).join(", ")}`);
  if (nodeIds.length > 0) lines.push(`Possible next nodes: ${nodeIds.join(", ")}`);
  lines.push('Example: {"outcome": "succeeded", "preferred_next_label": "Approve"}');
  return lines.join("\n");
}
