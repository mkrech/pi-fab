import type { Workflow } from "../workflow/model.ts";
import { str } from "../workflow/model.ts";
import { render } from "../workflow/template.ts";
import type { RunState } from "./types.ts";

export interface NewRunOptions {
  id: string;
  title: string;
  workflow: Workflow;
  workflowPath: string;
  repo: string;
  repoName: string;
  worktree: string;
  branch: string;
  baseBranch: string;
  inputs: Record<string, string>;
  vars?: Record<string, string>;
}

/** Render the graph's goal; without a goal attribute the title (the task) is the goal */
export function resolveGoal(workflow: Workflow, title: string, inputs: Record<string, string>, vars: Record<string, string> = {}): string {
  const raw = str(workflow.attrs, "goal");
  if (!raw) return title;
  return render(raw, { inputs, vars });
}

export function createRunState(options: NewRunOptions): RunState {
  const now = Date.now();
  return {
    id: options.id,
    title: options.title,
    workflowPath: options.workflowPath,
    workflowName: options.workflow.name,
    repo: options.repo,
    repoName: options.repoName,
    worktree: options.worktree,
    branch: options.branch,
    baseBranch: options.baseBranch,
    inputs: options.inputs,
    goal: resolveGoal(options.workflow, options.title, options.inputs, options.vars),
    status: "running",
    verifyStarted: false,
    history: [],
    visits: {},
    context: {},
    stats: { tokens: 0, cost: 0 },
    createdAt: now,
    updatedAt: now,
  };
}

/** URL of the pull/merge request a run opened (context key pr_url, set by scripts/forge/pr-create.sh) */
export function prUrlOf(state: RunState): string | undefined {
  const url = state.context.pr_url;
  return typeof url === "string" && url.trim() !== "" ? url.trim() : undefined;
}

/** Context key: how the delivery as PR/MR was started ("auto" by pull_request=true, "manual" by p) */
export const DELIVERY_KEY = "internal.delivery";
/** Context key: house node of the delivery, so a failed delivery can be told apart from a failed run */
export const DELIVERY_NODE_KEY = "internal.delivery_node";

/** Context key: house node of the update with the base branch, so a failed update can be told apart */
export const UPDATE_NODE_KEY = "internal.update_node";
/** Context key: the base branch the update merges in (read by lib/update.fabro as inputs.base) */
export const UPDATE_BASE_KEY = "update_base";

/** Is the run's current node the update node or inside it? */
export function inUpdate(state: RunState): boolean {
  const house = state.context[UPDATE_NODE_KEY];
  const node = state.currentNode;
  return typeof house === "string" && node !== undefined && (node === house || node.startsWith(`${house}/`));
}

/** Is the run's current node the delivery node or inside it? */
export function inDelivery(state: RunState): boolean {
  const house = state.context[DELIVERY_NODE_KEY];
  const node = state.currentNode;
  return typeof house === "string" && node !== undefined && (node === house || node.startsWith(`${house}/`));
}

/** Failed stage right before the final exit, if the run got to the exit that way */
export function failedBeforeExit(state: RunState): string | undefined {
  const last = state.history.at(-1);
  if (last?.type !== "exit") return undefined;
  const before = state.history.at(-2);
  return before?.status === "failed" ? before.nodeId : undefined;
}

/**
 * Why a run cannot be delivered as a pull/merge request (key p), judged from its state alone;
 * undefined if it can. The board additionally checks that the delivery file can be loaded.
 */
export function deliveryStateBlocker(state: RunState): string | undefined {
  if (state.status === "running" || state.status === "waiting") return "The run is still active";
  if ((state.versions?.length ?? 0) > 0) {
    return "Runs with versions are merged with m: a PR/MR would contain the work after the last version, too";
  }
  // a failed delivery can be tried again, also when its request is already open
  if (state.status === "failed" && inDelivery(state)) return undefined;
  const pr = prUrlOf(state);
  if (pr) return `The run was already delivered as a pull/merge request (${pr})`;
  if (state.status === "failed") return "Only successful runs can be delivered (or a failed delivery tried again)";
  if (state.status !== "succeeded") return "Resume the run with r first; only finished runs can be delivered";
  const failed = failedBeforeExit(state);
  if (failed) return `The run reached the exit after the failed stage ${failed}; only runs that succeeded can be delivered`;
  return undefined;
}
