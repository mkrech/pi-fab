// Executes a workflow graph: one node after another, edge selection as in Fabro.
// The executors do the actual work (pi over RPC, shell, git); the runner takes care of
// ordering, context, visit counters, retries, human gates and cancellation.

import { randomUUID } from "node:crypto";
import { buildGate, matchOption } from "../workflow/human.ts";
import { type Workflow, type WorkflowEdge, type WorkflowNode, bool, graphAttrs, int, outgoing, parseDuration, startNode, str } from "../workflow/model.ts";
import { type Outcome, type RoutingDirective, extractDirective } from "../workflow/routing.ts";
import { type StageOutcome, retryTarget, selectNext } from "../workflow/select.ts";
import { evaluateCondition } from "../workflow/condition.ts";
import { innermostHouse, isDeliverySubflow } from "../workflow/subflow.ts";
import { parseStylesheet, resolveStyle } from "../workflow/stylesheet.ts";
import { type TemplateScope, pythonQuote, render, shellQuote } from "../workflow/template.ts";
import { describePiResources, piResourceArgs, resolvePiResources } from "../workflow/pi-resources.ts";
import { budgetStatus, buildDelta, buildPreamble, routingContract } from "./preamble.ts";
import type {
  Executors,
  LlmSession,
  LogEntry,
  PendingQuestion,
  QuestionAnswer,
  RunState,
  RunStats,
  StageRecord,
  UiRequest,
  UiResponse,
} from "./types.ts";
import { ModelError, PHASES, type Phase } from "./types.ts";
import { DELIVERY_KEY, DELIVERY_NODE_KEY, UPDATE_BASE_KEY, UPDATE_NODE_KEY, inDelivery, inUpdate, prUrlOf } from "./state.ts";

export interface RunnerOptions {
  onChange?: (state: RunState) => void;
  onLog?: (entry: LogEntry) => void;
  vars?: Record<string, string>;
  /** Clock (for tests); default Date.now */
  now?: () => number;
  /** Check interval for budget_steer in ms (for tests); default 5000 */
  budgetTickMs?: number;
  /**
   * Deliver a finished run as a PR/MR (key p): start at the delivery node of the workflow
   * (Workflow.delivery, see loadRunWorkflow) instead of resuming or starting.
   */
  deliver?: boolean;
  /**
   * Bring a finished run up to date with its base branch (key u): start at the update node
   * (Workflow.update, see loadRunWorkflow) instead of resuming or starting.
   */
  update?: boolean;
  /**
   * Does the run have changes a pull/merge request would contain? pull_request=true skips runs
   * without, as Fabro does (pr-create.sh refuses them too). Without this option: assumed yes.
   */
  hasChanges?: () => Promise<boolean>;
}

/** Default for manager.max_cycles: stages a sub-workflow may run per visit (as in Fabro) */
const DEFAULT_MAX_CYCLES = 1000;

/** Context keys of a sub-workflow (engine-managed, hidden from preambles via internal.*) */
const subKey = (houseId: string, key: "active" | "inputs" | "goal" | "cycles" | "result" | "since") => `internal.subflow.${houseId}.${key}`;

interface SubflowResult {
  status: Outcome;
  reason: string;
}

/** Shared thread without thread_id: one per run, or per sub-workflow for its nodes */
const runThread = (node: WorkflowNode) => (node.scope ? `${node.scope.at(-1)}/__run__` : "__run__");

const RETRY_PRESETS: Record<string, number> = { none: 1, standard: 5, aggressive: 5, linear: 3, patient: 3 };
const MAX_CONTEXT_OUTPUT = 20_000;

/** Net runtime of a run (also for display, without a runner) */
export function elapsedOf(state: RunState, now: number): number {
  return (state.activeMs ?? 0) + (state.activeSince !== undefined && state.finishedAt === undefined ? Math.max(0, now - state.activeSince) : 0);
}

/** Remaining budget in ms, undefined without a budget */
export function remainingOf(state: RunState, now: number): number | undefined {
  return state.budgetMs === undefined ? undefined : Math.max(0, state.budgetMs - elapsedOf(state, now));
}

/** First line of the form "FAIL: …", "ERROR: …" or "Fehler: …" without the prefix, at most 200 characters */
export function failLine(output: string): string | undefined {
  for (const line of output.split("\n")) {
    const m = /^\s*(?:FAIL|ERROR|Fehler):\s*(\S.*)$/.exec(line);
    if (m) return m[1]!.trim().slice(0, 200);
  }
  return undefined;
}

class CancelledError extends Error {
  constructor() {
    super("Run cancelled");
    this.name = "CancelledError";
  }
}

interface NodeResult {
  outcome: StageOutcome;
  summary?: string;
  context?: Record<string, unknown>;
  model?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class WorkflowRunner {
  readonly state: RunState;
  private readonly workflow: Workflow;
  private readonly executors: Executors;
  private readonly options: RunnerOptions;
  private readonly threads = new Map<string, LlmSession>();
  /** Rendered stylesheets of sub-workflows with placeholders, by house node */
  private readonly childSheets = new Map<string, ReturnType<typeof parseStylesheet>>();
  private readonly sessionStats = new Map<LlmSession | string, RunStats>();
  private activeSession: LlmSession | undefined;
  private commandAbort: AbortController | undefined;
  private pendingAnswer: Deferred<QuestionAnswer> | undefined;
  private cancelled = false;
  private stylesheet: ReturnType<typeof parseStylesheet> = [];
  private incoming: WorkflowEdge | undefined;
  private budgetTimer: NodeJS.Timeout | undefined;
  private budgetSteered = false;

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  constructor(workflow: Workflow, state: RunState, executors: Executors, options: RunnerOptions = {}) {
    this.workflow = workflow;
    this.state = state;
    this.executors = executors;
    this.options = options;
    // An interrupted or cancelled run with a current node is resumed
    this.resuming = !options.deliver && !options.update && (state.status === "interrupted" || state.status === "cancelled") && state.currentNode !== undefined;
  }

  /** Is this runner resuming an interrupted run? */
  readonly resuming: boolean;

  // ---------------------------------------------------------------- External control

  /** Answer to the open question (human gate or extension dialog) */
  answer(questionId: string, answer: QuestionAnswer): boolean {
    if (!this.state.pending || this.state.pending.id !== questionId || !this.pendingAnswer) return false;
    const d = this.pendingAnswer;
    this.pendingAnswer = undefined;
    d.resolve(answer);
    return true;
  }

  async steer(text: string): Promise<boolean> {
    if (!this.activeSession) return false;
    this.log({ kind: "user", text: `steer › ${text}` });
    await this.activeSession.steer(text);
    return true;
  }

  async followUp(text: string): Promise<boolean> {
    if (!this.activeSession) return false;
    this.log({ kind: "user", text: `follow-up › ${text}` });
    await this.activeSession.followUp(text);
    return true;
  }

  canSteer(): boolean {
    return this.activeSession !== undefined;
  }

  /** Soft stop: finish the current version, then end (condition internal.stop_requested) */
  requestStop(): void {
    if (this.state.stopRequested) return;
    this.state.stopRequested = true;
    this.updateBudgetContext();
    this.log({ kind: "info", text: "Stop requested: ending after the current version" });
    if (bool(this.workflow.attrs, "budget_steer") && this.activeSession) {
      void this.activeSession.steer("Stop requested: finish the current version cleanly and do not start anything new.").catch(() => {});
    }
    this.changed();
  }

  /** Set or change the time budget; undefined removes the budget */
  setBudget(ms: number | undefined): void {
    if (ms === undefined) delete this.state.budgetMs;
    else this.state.budgetMs = ms;
    this.budgetSteered = false;
    this.updateBudgetContext();
    this.log({ kind: "info", text: ms === undefined ? "Time budget removed" : `Time budget set to ${Math.round(ms / 60_000)} min` });
    this.changed();
  }

  /** Net runtime in ms (excluding pauses between interruption and resume) */
  elapsedMs(): number {
    return elapsedOf(this.state, this.now());
  }

  async cancel(): Promise<void> {
    if (this.cancelled) return;
    this.cancelled = true;
    this.commandAbort?.abort();
    if (this.pendingAnswer) {
      const d = this.pendingAnswer;
      this.pendingAnswer = undefined;
      d.reject(new CancelledError());
    }
    await this.activeSession?.abort().catch(() => {});
  }

  // ---------------------------------------------------------------- Execution

  async run(): Promise<RunState> {
    try {
      this.prepare();
      let currentId = this.state.currentNode ?? startNode(this.workflow)?.id;
      if (!currentId) throw new Error("Workflow has no start node");
      if (this.options.deliver) {
        currentId = this.prepareDelivery("manual");
      } else if (this.options.update) {
        currentId = this.prepareUpdate();
      } else if (this.resuming) {
        if (!this.workflow.nodes.has(currentId)) throw new Error(`Cannot resume: node "${currentId}" no longer exists in the workflow`);
        this.prepareResume(currentId);
      }

      while (true) {
        if (this.cancelled) throw new CancelledError();
        const node = this.workflow.nodes.get(currentId);
        if (!node) throw new Error(`Node "${currentId}" does not exist`);

        // max_visits on the house node limits the child's runs: checked before the child starts again
        // (the house node itself is entered only when the child ends)
        if (node.type === "start" && node.scope) {
          const house = this.workflow.nodes.get(innermostHouse(node)!)!;
          const over = this.visitLimitError(house, (this.state.visits[house.id] ?? 0) + 1);
          if (over) {
            currentId = this.failEnclosingChild(house, undefined, new Error(over));
            continue;
          }
        }

        if (node.type === "stack.manager_loop") {
          const sub = this.workflow.subflows?.get(node.id);
          // Reached from the parent (edge, retry target, gate default): start the child.
          // A pending result (e.g. the child could not even start) ends it instead.
          if (sub && this.state.context[subKey(node.id, "active")] !== true && this.state.context[subKey(node.id, "result")] === undefined) {
            currentId = sub.entry;
            continue;
          }
          // Child finished normally: its goal gates must be met, as at the exit of a workflow
          if (sub && this.state.context[subKey(node.id, "result")] === undefined) {
            const unmet = this.unmetGoalGate(node.id);
            if (unmet) {
              const target = retryTarget(this.workflow, unmet);
              // only a target inside this child continues it; anything else would loop or leave the child.
              // The child's start is no retry either: it would begin the child afresh, again and again.
              if (target && target.startsWith(`${node.id}/`) && target !== sub.entry) {
                this.log({ kind: "info", text: `Goal gate ${unmet} not met, continuing at ${target}` });
                currentId = target;
                this.incoming = undefined;
                continue;
              }
              this.setSubflowResult(node.id, { status: "failed", reason: `goal gate "${unmet}" not met` });
            }
          }
        }

        if (node.type === "exit") {
          const unmet = this.unmetGoalGate();
          if (unmet) {
            const target = retryTarget(this.workflow, unmet);
            // a retry target at the exit (or none) cannot meet the gate
            if (!target || this.workflow.nodes.get(target)?.type === "exit") throw new Error(`Goal gate "${unmet}" not met`);
            this.log({ kind: "info", text: `Goal gate ${unmet} not met, continuing at ${target}` });
            currentId = target;
            this.incoming = undefined;
            continue;
          }
          if (await this.autoDelivery()) {
            currentId = this.prepareDelivery("auto");
            continue;
          }
          this.enterNode(node);
          const stage = this.beginStage(node);
          this.finishStage(stage, "succeeded");
          this.finish("succeeded");
          return this.state;
        }

        let stage: StageRecord | undefined;
        let result: NodeResult;
        try {
          this.enterNode(node);
          stage = this.beginStage(node);
          result = await this.executeWithRetries(node, stage);
        } catch (err) {
          currentId = this.failEnclosingChild(node, stage, err);
          continue;
        }

        // The child could not start (e.g. inputs.NAME with an unknown context key): the house node fails
        if (node.type === "start" && node.scope && result.outcome.status === "failed") {
          const house = innermostHouse(node)!;
          stage.next = house;
          this.finishStage(stage, "failed");
          this.setSubflowResult(house, { status: "failed", reason: result.outcome.failureReason ?? "sub-workflow could not start" });
          currentId = house;
          this.incoming = undefined;
          continue;
        }

        const updates = result.context ?? {};
        Object.assign(this.state.context, updates);
        if (bool(node.attrs, "version") && (result.outcome.status === "succeeded" || result.outcome.status === "partially_succeeded")) {
          if (result.summary !== undefined) stage.summary = result.summary;
          await this.publishVersion(node, stage);
          result.summary = stage.summary;
        }
        this.updateBudgetContext();
        // A failed delivery ends the run; it never falls back to the workflow's retry targets
        if (node.id === this.workflow.delivery && result.outcome.status === "failed") {
          if (result.summary !== undefined) stage.summary = result.summary;
          throw new Error(`Delivery as PR/MR failed${result.outcome.failureReason ? `: ${result.outcome.failureReason}` : ""}`);
        }
        // Neither does a failed update: the worktree keeps its state for a look by hand
        if (node.id === this.workflow.update && result.outcome.status === "failed") {
          if (result.summary !== undefined) stage.summary = result.summary;
          throw new Error(`Update with ${this.state.baseBranch} failed${result.outcome.failureReason ? `: ${result.outcome.failureReason}` : ""}`);
        }
        const selection = selectNext(this.workflow, node.id, result.outcome, this.state.context);
        if (node.type !== "conditional") {
          this.state.context.outcome = selection.status;
          if (result.outcome.preferredLabel !== undefined) this.state.context.preferred_label = result.outcome.preferredLabel;
          else delete this.state.context.preferred_label;
        }
        stage.route = selection.reason;
        if (result.summary !== undefined) stage.summary = result.summary;
        if (result.model !== undefined) stage.model = result.model;
        if (selection.next) stage.next = selection.next;
        this.finishStage(stage, selection.status);

        if (!selection.next) {
          // In a delivery as PR/MR (attached or the workflow's own, e.g. forge-pr): the stage and
          // what went wrong, without the graph jargon ("no edge for failed") on either level
          const why = selection.status !== "failed"
            ? `No matching edge from "${node.id}" (${selection.reason})`
            : this.deliveryHouseOf(node.id)
              ? `${node.id}: ${result.summary || result.outcome.failureReason || "failed"}`
              : this.isDeliveryHouse(node.id)
                ? `Delivery as PR/MR failed: ${result.outcome.failureReason || "failed"}`
                : `"${node.id}" failed${result.outcome.failureReason ? `: ${result.outcome.failureReason}` : ""} (${selection.reason})`;
          // Inside a sub-workflow the house node fails and the parent's edges decide
          const house = innermostHouse(node);
          if (!house) throw new Error(why);
          stage.next = house;
          this.setSubflowResult(house, { status: "failed", reason: why });
          currentId = house;
          this.incoming = undefined;
          continue;
        }
        this.incoming = selection.edge;
        currentId = selection.next;

        // manager.max_cycles and manager.stop_condition of the enclosing sub-workflows
        const forced = this.checkSubflowLimits(node, selection.next);
        if (forced) {
          currentId = forced;
          this.incoming = undefined;
        }
      }
    } catch (err) {
      if (err instanceof CancelledError || this.cancelled) {
        this.markRunningStage("cancelled");
        this.finish("cancelled");
      } else {
        this.markRunningStage("failed", (err as Error).message);
        this.state.error = (err as Error).message;
        this.finish("failed");
      }
      return this.state;
    } finally {
      await this.closeAllSessions();
    }
  }

  private prepare(): void {
    const scope = this.templateScope(false);
    const sheet = str(this.workflow.attrs, "model_stylesheet");
    if (sheet) this.stylesheet = parseStylesheet(render(sheet, scope));
    this.state.context["graph.goal"] = this.state.goal;
    this.state.context["internal.run_id"] = this.state.id;
    this.state.context["internal.work_dir"] = this.state.worktree;
    this.state.threads ??= {};
    this.state.versions ??= [];
    this.state.activeMs ??= 0;
    this.state.activeSince = this.now();
    // not when resuming in the delivery or update, which run without the budget (see prepareDelivery)
    if (this.state.budgetMs === undefined && !inDelivery(this.state) && !inUpdate(this.state)) {
      const budget = parseDuration(str(this.workflow.attrs, "budget"));
      if (budget !== undefined) this.state.budgetMs = budget;
    }
    this.updateBudgetContext();
    if (this.state.budgetMs !== undefined && bool(this.workflow.attrs, "budget_steer")) {
      this.budgetTimer = setInterval(() => this.budgetTick(), this.options.budgetTickMs ?? 5000);
      this.budgetTimer.unref?.();
    }
    if (this.resuming) {
      this.state.resumes = (this.state.resumes ?? 0) + 1;
      delete this.state.error;
      delete this.state.finishedAt;
      delete this.state.pending;
    }
    this.state.status = "running";
    this.changed();
  }

  /** House node of the delivery as PR/MR that nodeId is a stage of, if any */
  private deliveryHouseOf(nodeId: string): string | undefined {
    for (const sub of this.workflow.subflows?.values() ?? []) {
      if (this.isDeliveryHouse(sub.houseId) && nodeId.startsWith(`${sub.houseId}/`)) return sub.houseId;
    }
    return undefined;
  }

  /** Is nodeId the house node of a delivery as PR/MR (attached or the workflow's own)? */
  private isDeliveryHouse(nodeId: string): boolean {
    // the attached one counts whatever its file is called or marked
    if (nodeId === this.workflow.delivery) return true;
    const sub = this.workflow.subflows?.get(nodeId);
    return sub !== undefined && isDeliverySubflow(sub);
  }

  /**
   * pull_request=true: at the exit, continue with the delivery once, unless the run got there
   * over a failed stage or already has a PR/MR.
   */
  private async autoDelivery(): Promise<boolean> {
    if (!bool(this.workflow.attrs, "pull_request") || !this.workflow.delivery) return false;
    if (this.state.context[DELIVERY_KEY] !== undefined || prUrlOf(this.state)) return false;
    const skip = (why: string) => {
      this.log({ kind: "info", text: `pull_request=true: not delivered, ${why}` });
      return false;
    };
    // the workflow delivers itself (e.g. forge-pr after its push gate): "Keep local" there must stay local
    const own = [...(this.workflow.subflows?.values() ?? [])].find(
      (s) => s.houseId !== this.workflow.delivery && !s.houseId.startsWith(`${this.workflow.delivery}/`) && isDeliverySubflow(s),
    );
    if (own) return skip(`the workflow has its own delivery (${own.houseId})`);
    if ((this.state.versions?.length ?? 0) > 0) return skip("runs with versions are merged with m");
    const last = this.state.history.at(-1);
    if (last?.status === "failed") return skip(`the run reached the exit after the failed stage ${last.nodeId}`);
    if (this.options.hasChanges) {
      try {
        if (!(await this.options.hasChanges())) return skip(`the run has no changes against ${this.state.baseBranch}`);
      } catch (err) {
        // undecided: deliver; pr-create.sh refuses an empty branch anyway
        this.log({ kind: "info", text: `pull_request=true: could not check for changes (${(err as Error).message}), delivering` });
      }
    }
    return true;
  }

  /**
   * Start the update sub-workflow afresh (also after a failed update); returns the node to go to.
   * Like a delivery it runs without the run's budget and soft stop, and resets the visits of its
   * node and of the exit.
   */
  private prepareUpdate(): string {
    const house = this.workflow.update;
    if (!house) throw new Error("This run cannot be updated: lib/update.fabro is missing or invalid");
    for (const key of Object.keys(this.state.context)) {
      if (key.startsWith(`internal.subflow.${house}.`)) delete this.state.context[key];
    }
    this.state.context[UPDATE_NODE_KEY] = house;
    this.state.context[UPDATE_BASE_KEY] = this.state.baseBranch;
    delete this.state.visits[house];
    const exit = [...this.workflow.nodes.values()].find((n) => n.type === "exit" && !n.scope);
    if (exit) delete this.state.visits[exit.id];
    delete this.state.stopRequested;
    delete this.state.budgetMs;
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    this.budgetTimer = undefined;
    this.updateBudgetContext();
    delete this.state.error;
    delete this.state.finishedAt;
    delete this.state.pending;
    this.incoming = undefined;
    this.log({ kind: "info", text: `Updating with ${this.state.baseBranch}` });
    this.changed();
    return house;
  }

  /** Start the delivery sub-workflow afresh (also after a failed delivery); returns the node to go to */
  private prepareDelivery(how: "auto" | "manual"): string {
    const house = this.workflow.delivery;
    if (!house) throw new Error("This run cannot be delivered as a PR/MR: lib/deliver-pr.fabro is missing or invalid");
    for (const key of Object.keys(this.state.context)) {
      if (key.startsWith(`internal.subflow.${house}.`)) delete this.state.context[key];
    }
    this.state.context[DELIVERY_KEY] = how;
    this.state.context[DELIVERY_NODE_KEY] = house;
    // each delivery counts on its own: neither the delivery node nor the exit, which a finished
    // run has visited already, may run into max_node_visits of the graph
    delete this.state.visits[house];
    const exit = [...this.workflow.nodes.values()].find((n) => n.type === "exit" && !n.scope);
    if (exit) delete this.state.visits[exit.id];
    // the run's time budget and soft stop belong to its work, not to the delivery
    delete this.state.stopRequested;
    delete this.state.budgetMs;
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    this.budgetTimer = undefined;
    this.updateBudgetContext();
    delete this.state.error;
    delete this.state.finishedAt;
    delete this.state.pending;
    this.incoming = undefined;
    this.log({ kind: "info", text: how === "auto" ? "pull_request=true: delivering as PR/MR" : "Delivering as PR/MR" });
    this.changed();
    return house;
  }

  /**
   * Preparation for resuming: the interrupted node is executed again, its visit does not count
   * twice. The incoming edge (for fidelity/thread_id) is reconstructed from the history.
   */
  private prepareResume(nodeId: string): void {
    const visits = this.state.visits[nodeId] ?? 0;
    if (visits > 0) this.state.visits[nodeId] = visits - 1;
    const previous = [...this.state.history].reverse().find((s) => s.next === nodeId);
    if (previous) this.incoming = outgoing(this.workflow, previous.nodeId).find((e) => e.to === nodeId);

    // If a thread points at the cancelled stage, reset it to the stage before: the delta block
    // then repeats what has happened since (pi may lose a cancelled message)
    const lastIndex = this.state.history.length - 1;
    for (const [key, info] of Object.entries(this.state.threads ?? {})) {
      if (info.lastIndex !== lastIndex) continue;
      let before = -1;
      for (let i = lastIndex - 1; i >= 0; i--) {
        const n = this.workflow.nodes.get(this.state.history[i]!.nodeId);
        if (n && this.threadKeyOf(n) === key) {
          before = i;
          break;
        }
      }
      info.lastIndex = before;
    }
    this.log({ kind: "info", text: `⟲ resumed at ${nodeId}` });
  }

  /** Thread of a node without edge overrides (for the history) */
  private threadKeyOf(node: WorkflowNode): string | undefined {
    if (node.type !== "agent") return undefined;
    const graph = graphAttrs(this.workflow, node);
    const fidelity = str(node.attrs, "fidelity") ?? str(graph, "default_fidelity") ?? "compact";
    if (fidelity !== "full") return undefined;
    return str(node.attrs, "thread_id") ?? str(graph, "default_thread") ?? runThread(node);
  }

  /** Template scope; nodes of sub-workflows see the inputs mapped by their house nodes */
  private templateScope(withGoal = true, node?: WorkflowNode): TemplateScope {
    let inputs = this.state.inputs;
    for (const house of node?.scope ?? []) {
      const mapped = this.state.context[subKey(house, "inputs")];
      if (mapped && typeof mapped === "object") inputs = { ...inputs, ...(mapped as Record<string, string>) };
    }
    const house = node?.scope?.at(-1);
    const childGoal = house ? this.state.context[subKey(house, "goal")] : undefined;
    return {
      ...(withGoal ? { goal: typeof childGoal === "string" ? childGoal : this.state.goal } : {}),
      inputs,
      vars: this.options.vars ?? {},
    };
  }

  // ---------------------------------------------------------------- Sub-workflows

  /** Start node of a child: render the house node's inputs.NAME and mark the child active */
  private enterSubflow(node: WorkflowNode): NodeResult {
    const houseId = innermostHouse(node)!;
    const house = this.workflow.nodes.get(houseId);
    const sub = this.workflow.subflows?.get(houseId);
    const ctx = this.state.context;
    ctx[subKey(houseId, "active")] = true;
    ctx[subKey(houseId, "cycles")] = 0;
    ctx[subKey(houseId, "since")] = this.state.history.length - 1;
    delete ctx[subKey(houseId, "result")];
    this.resetChild(houseId, node.id);
    const scope = { ...this.templateScope(true, house), context: ctx };
    const inputs: Record<string, string> = {};
    for (const [key, template] of Object.entries(sub?.inputs ?? {})) inputs[key] = render(template, scope);
    ctx[subKey(houseId, "inputs")] = inputs;
    if (sub?.goal !== undefined) ctx[subKey(houseId, "goal")] = render(sub.goal, this.templateScope(false, node));
    else delete ctx[subKey(houseId, "goal")];
    const shown = Object.entries(inputs).map(([k, v]) => `${k}=${v.length > 60 ? `${v.slice(0, 57)}…` : v}`).join(", ");
    this.log({ kind: "info", text: `↳ sub-workflow ${sub?.name ?? houseId} (${houseId})${shown ? `: ${shown}` : ""}` });
    return { outcome: { status: "succeeded" }, summary: sub?.name ?? houseId };
  }

  /**
   * Every start of a child begins fresh, as a separate child engine would: visit counters, thread
   * sessions and nested children of the previous run of this child are reset (the history stays).
   */
  private resetChild(houseId: string, startId: string): void {
    const prefix = `${houseId}/`;
    for (const id of Object.keys(this.state.visits)) {
      if (id.startsWith(prefix) && id !== startId) delete this.state.visits[id];
    }
    for (const [key, session] of [...this.threads]) {
      if (!key.startsWith(prefix)) continue;
      this.threads.delete(key);
      void session.close().catch(() => {});
    }
    for (const key of Object.keys(this.state.threads ?? {})) {
      if (key.startsWith(prefix)) delete this.state.threads![key];
    }
    for (const key of Object.keys(this.state.context)) {
      if (key.startsWith(`internal.subflow.${prefix}`)) delete this.state.context[key];
    }
    this.childSheets.delete(houseId);
  }

  /** House node after its child: outcome of the child (normal end, failure, stop condition, limit) */
  private finishSubflow(node: WorkflowNode): NodeResult {
    const ctx = this.state.context;
    const forced = ctx[subKey(node.id, "result")] as SubflowResult | undefined;
    delete ctx[subKey(node.id, "result")];
    ctx[subKey(node.id, "active")] = false;
    const name = this.workflow.subflows?.get(node.id)?.name ?? node.id;
    if (!forced) {
      // The child reached its exit: like a run, it fails if it got there over a failed stage
      // (e.g. implement-plan: toolchain -> exit without .board/check.sh)
      const last = [...this.state.history].reverse().find((st) => st.nodeId.startsWith(`${node.id}/`));
      if (last?.status === "failed") {
        const reason = `ended after failed ${last.nodeId}${last.summary ? `: ${last.summary}` : ""}`;
        return { outcome: { status: "failed", failureReason: reason }, summary: `${name} ✗ ${reason}` };
      }
      return { outcome: { status: "succeeded" }, summary: `${name} ✓` };
    }
    return {
      outcome: { status: forced.status, ...(forced.status === "failed" ? { failureReason: forced.reason } : {}) },
      summary: forced.status === "failed" ? `${name} ✗ ${forced.reason}` : `${name} · ${forced.reason}`,
    };
  }

  private setSubflowResult(houseId: string, result: SubflowResult): void {
    this.state.context[subKey(houseId, "result")] = result;
    // nested children of this house end with it
    for (const key of Object.keys(this.state.context)) {
      if (key.startsWith(`internal.subflow.${houseId}/`) && key.endsWith(".active")) this.state.context[key] = false;
    }
  }

  /** Counts stages of the enclosing children; returns the house node to jump to, if a limit or stop condition applies */
  private checkSubflowLimits(node: WorkflowNode, next: string): string | undefined {
    for (const houseId of node.scope ?? []) {
      if (next === houseId || node.type === "start") continue; // the child ends anyway; its start is no work
      const sub = this.workflow.subflows?.get(houseId);
      if (!sub) continue;
      const cycles = Number(this.state.context[subKey(houseId, "cycles")] ?? 0) + 1;
      this.state.context[subKey(houseId, "cycles")] = cycles;
      const max = sub.maxCycles ?? DEFAULT_MAX_CYCLES;
      if (cycles >= max) {
        this.log({ kind: "error", text: `${houseId}: manager.max_cycles ${max} reached, the sub-workflow is stopped` });
        this.setSubflowResult(houseId, { status: "failed", reason: `manager.max_cycles ${max} reached` });
        return houseId;
      }
      if (sub.stopCondition) {
        const outcome = this.state.context.outcome;
        const preferred = this.state.context.preferred_label;
        const met = evaluateCondition(sub.stopCondition, {
          ...(typeof outcome === "string" ? { outcome } : {}),
          ...(typeof preferred === "string" ? { preferred_label: preferred } : {}),
          context: this.state.context,
        });
        if (met) {
          this.log({ kind: "info", text: `${houseId}: manager.stop_condition met, the sub-workflow is stopped` });
          this.setSubflowResult(houseId, { status: "succeeded", reason: "stop condition met" });
          return houseId;
        }
      }
    }
    return undefined;
  }

  /**
   * Errors of a node inside a sub-workflow (e.g. a visit limit) fail the enclosing child, not the run:
   * returns that child's house node. A house node is a node of the child around it (or of the top level),
   * so its own errors, e.g. its max_visits, belong to that child. Errors at the top level end the run.
   */
  private failEnclosingChild(node: WorkflowNode, stage: StageRecord | undefined, err: unknown): string {
    const house = innermostHouse(node);
    if (err instanceof CancelledError || err instanceof ModelError || this.cancelled || !house) throw err;
    const message = (err as Error).message;
    if (stage) {
      stage.error = message;
      stage.next = house;
      this.finishStage(stage, "failed");
    }
    this.log({ kind: "error", text: `${node.id}: ${message}` });
    this.setSubflowResult(house, { status: "failed", reason: message });
    this.incoming = undefined;
    return house;
  }

  /** Error text if entering `node` for the `visits`-th time exceeds its visit limit */
  private visitLimitError(node: WorkflowNode, visits: number): string | undefined {
    // The start of a child counts the child's runs; their limit is max_visits on the house node
    const limit = node.type === "start" && node.scope ? 0 : (int(node.attrs, "max_visits") ?? int(graphAttrs(this.workflow, node), "max_node_visits") ?? 0);
    if (limit <= 0 || visits <= limit) return undefined;
    const source = int(node.attrs, "max_visits") !== undefined ? "node" : "graph";
    return `Node "${node.id}" visited ${visits - 1}× (${source} limit ${limit}); the run is stuck in a loop`;
  }

  private enterNode(node: WorkflowNode): void {
    const visits = (this.state.visits[node.id] ?? 0) + 1;
    const over = this.visitLimitError(node, visits);
    if (over) throw new Error(over);
    this.state.visits[node.id] = visits;
    this.state.currentNode = node.id;
    this.state.currentType = node.type;
    const phase = str(node.attrs, "phase");
    if (phase !== undefined && PHASES.has(phase)) this.state.currentPhase = phase as Phase;
    else delete this.state.currentPhase;
    this.state.context.current_node = node.id;
    this.state.context["internal.node_visit_count"] = visits;
    this.updateBudgetContext();
    // Verify phase: explicitly via phase="verify", otherwise from the first command node
    if (this.state.currentPhase ? this.state.currentPhase === "verify" : node.type === "command") this.state.verifyStarted = true;
  }

  private beginStage(node: WorkflowNode): StageRecord {
    const stage: StageRecord = {
      nodeId: node.id,
      type: node.type,
      label: node.label,
      visit: this.state.visits[node.id] ?? 1,
      status: "running",
      startedAt: Date.now(),
    };
    this.state.history.push(stage);
    this.changed();
    return stage;
  }

  private finishStage(stage: StageRecord, status: StageRecord["status"]): void {
    stage.status = status;
    stage.endedAt = Date.now();
    this.changed();
  }

  private markRunningStage(status: StageRecord["status"], error?: string): void {
    const stage = this.state.history.at(-1);
    if (stage && (stage.status === "running" || stage.status === "waiting")) {
      stage.status = status;
      stage.endedAt = Date.now();
      if (error) stage.error = error;
    }
    delete this.state.pending;
  }

  /** Update budget, version and stop values in the context (for conditions) */
  private updateBudgetContext(): void {
    const ctx = this.state.context;
    const elapsed = this.elapsedMs();
    ctx["internal.elapsed_min"] = Math.round((elapsed / 60_000) * 10) / 10;
    const remaining = remainingOf(this.state, this.now());
    if (remaining === undefined) {
      delete ctx["internal.remaining_min"];
      ctx["internal.budget_exhausted"] = false;
    } else {
      ctx["internal.remaining_min"] = Math.round((remaining / 60_000) * 10) / 10;
      ctx["internal.budget_exhausted"] = remaining === 0;
    }
    ctx["internal.stop_requested"] = this.state.stopRequested === true;
    ctx["internal.version_count"] = this.state.versions?.length ?? 0;
  }

  /** budget_steer: notify once when the budget runs out during an LLM stage */
  private budgetTick(): void {
    this.updateBudgetContext();
    if (this.budgetSteered || !this.activeSession) return;
    if (remainingOf(this.state, this.now()) !== 0) return;
    this.budgetSteered = true;
    this.log({ kind: "info", text: "Time budget used up, notifying the agent" });
    void this.activeSession.steer("The time budget is used up. Finish the current work cleanly in a runnable state and do not start anything new.").catch(() => {});
  }

  /**
   * Publish a version (node with version=true after success): commit changes and
   * tag HEAD as run/<id>/v<n>. No tag is created if nothing changed since the last version.
   */
  private async publishVersion(node: WorkflowNode, stage: StageRecord): Promise<void> {
    if (!this.executors.tag || !this.executors.head) {
      this.log({ kind: "info", text: `${node.id}: versions are not tagged without git` });
      return;
    }
    const versions = (this.state.versions ??= []);
    const n = versions.length + 1;
    try {
      await this.executors.checkpoint?.(this.state.worktree, `pi-board(${this.state.id}): v${n}`);
      const head = await this.executors.head(this.state.worktree);
      const last = versions.at(-1);
      if (last && last.commit === head) {
        this.log({ kind: "info", text: `No change since v${last.n}, no new version` });
        return;
      }
      const tag = `run/${this.state.id}/v${n}`;
      const commit = await this.executors.tag(this.state.worktree, tag, `${this.state.title} – v${n} (${this.state.workflowName}, ${node.id})`);
      versions.push({ n, tag, commit, nodeId: node.id, at: this.now(), elapsedMs: this.elapsedMs() });
      this.state.context.version = n;
      stage.summary = stage.summary ? `${stage.summary} · v${n}` : `v${n}`;
      this.log({ kind: "info", text: `★ Version v${n} published (${tag}, ${commit.slice(0, 7)})` });
    } catch (err) {
      this.log({ kind: "error", text: `Version v${n} could not be tagged: ${(err as Error).message}` });
    }
  }

  private finish(status: RunState["status"]): void {
    if (this.budgetTimer) clearInterval(this.budgetTimer);
    this.budgetTimer = undefined;
    this.state.activeMs = this.elapsedMs();
    delete this.state.activeSince;
    this.state.status = status;
    this.state.finishedAt = Date.now();
    delete this.state.pending;
    this.changed();
  }

  /** Unmet goal gate of the top level or of one sub-workflow (house node ID) */
  private unmetGoalGate(houseId?: string): string | undefined {
    for (const node of this.workflow.nodes.values()) {
      if (!bool(node.attrs, "goal_gate") || innermostHouse(node) !== houseId) continue;
      // in a child only its current run counts, not earlier runs of the same child
      const since = houseId ? Number(this.state.context[subKey(houseId, "since")] ?? 0) : 0;
      const last = this.state.history.slice(since).reverse().find((s) => s.nodeId === node.id);
      if (!last || (last.status !== "succeeded" && last.status !== "partially_succeeded")) return node.id;
    }
    return undefined;
  }

  private maxAttempts(node: WorkflowNode): number {
    const preset = str(node.attrs, "retry_policy");
    if (preset && RETRY_PRESETS[preset] !== undefined) return RETRY_PRESETS[preset]!;
    const retries = int(node.attrs, "max_retries") ?? int(graphAttrs(this.workflow, node), "default_max_retries") ?? 0;
    return Math.max(0, retries) + 1;
  }

  /** Retries a node only on execution errors (process crashed etc.), not on outcome=failed */
  private async executeWithRetries(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const attempts = this.maxAttempts(node);
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      stage.attempts = attempt;
      try {
        return await this.executeNode(node, stage);
      } catch (err) {
        if (err instanceof CancelledError || this.cancelled) throw new CancelledError();
        lastError = err as Error;
        this.log({ kind: "error", text: `${node.id}: ${lastError.message}${attempt < attempts ? " – retrying" : ""}` });
        if (attempt < attempts) await new Promise((r) => setTimeout(r, Math.min(5000, 500 * 2 ** (attempt - 1))));
      }
    }
    // A failing model call would fail every following agent stage the same way: stop the run
    // with the real cause instead of routing on until a visit limit hides it.
    if (lastError instanceof ModelError) throw lastError;
    const status: Outcome = bool(node.attrs, "allow_partial") ? "partially_succeeded" : "failed";
    stage.error = lastError?.message;
    return { outcome: { status, failureReason: lastError?.message ?? "unknown error" }, summary: "error" };
  }

  private async executeNode(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    switch (node.type) {
      case "start":
        if (node.scope) return this.enterSubflow(node);
        return { outcome: { status: "succeeded" } };
      case "stack.manager_loop":
        return this.finishSubflow(node);
      case "conditional": {
        // Fabro interpretation: conditions on the diamond see the outcome of the previous stage.
        const prev = this.state.context.outcome;
        const preferred = this.state.context.preferred_label;
        return {
          outcome: {
            status: (typeof prev === "string" ? prev : "succeeded") as Outcome,
            ...(typeof preferred === "string" ? { preferredLabel: preferred } : {}),
          },
        };
      }
      case "command":
        return this.executeCommand(node);
      case "human":
        return this.executeHuman(node, stage);
      case "agent":
      case "prompt":
        return this.executeLlm(node, stage);
      default:
        throw new Error(`Node type "${node.type}" is not supported`);
    }
  }

  // ---------------------------------------------------------------- Command

  private async executeCommand(node: WorkflowNode): Promise<NodeResult> {
    const language = str(node.attrs, "language") === "python" ? "python" : "shell";
    const script = render(str(node.attrs, "script") ?? "", this.templateScope(true, node), language === "python" ? pythonQuote : shellQuote);
    this.log({ kind: "command", text: `$ ${script}` });
    this.commandAbort = new AbortController();
    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const result = await this.executors.runCommand({
      cwd: this.state.worktree,
      script,
      language,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      env: this.runEnv(),
      signal: this.commandAbort.signal,
      onOutput: (chunk) => this.log({ kind: "command", text: chunk, append: true }),
    });
    this.commandAbort = undefined;
    if (this.cancelled) throw new CancelledError();

    const output = result.output.length > MAX_CONTEXT_OUTPUT ? result.output.slice(-MAX_CONTEXT_OUTPUT) : result.output;
    const context: Record<string, unknown> = { "command.output": output, last_stage: node.id };
    await this.checkpoint(node);

    if (result.timedOut) {
      return { outcome: { status: "failed", failureReason: "Timeout" }, summary: "Timeout", context };
    }
    if (result.exitCode !== 0) {
      // A line "FAIL: …" (or "ERROR:", "Fehler:") in the output says more than the exit code
      const failText = failLine(result.output);
      const reason = failText ? `exit ${result.exitCode}: ${failText}` : `exit ${result.exitCode}`;
      const outcome: StageOutcome = { status: "failed", failureReason: reason };
      // A routing command may say where its failure should go, e.g. ci-wait.sh marks a red CI with
      // preferred_next_label "ci_red" so that only real CI failures reach fix_ci, not a logged-out
      // gh or a timeout. The exit code decides the outcome: it stays failed whatever the JSON says.
      if (str(node.attrs, "output_schema") === "routing") {
        const { directive } = extractDirective(result.output);
        if (directive) {
          Object.assign(context, directive.context_updates ?? {});
          if (directive.preferred_next_label) outcome.preferredLabel = directive.preferred_next_label;
          if (directive.suggested_next_ids) outcome.suggestedNextIds = directive.suggested_next_ids;
        }
      }
      return { outcome, summary: failText ?? `exit ${result.exitCode}`, context };
    }
    if (str(node.attrs, "output_schema") === "routing") {
      const { directive, error } = extractDirective(result.output);
      if (error || !directive) {
        return { outcome: { status: "failed", failureReason: error ?? "no routing directive in the output" }, summary: "routing missing", context };
      }
      Object.assign(context, directive.context_updates ?? {});
      return { outcome: this.outcomeFromDirective(directive), summary: "exit 0", context };
    }
    return { outcome: { status: "succeeded" }, summary: "exit 0", context };
  }

  // ---------------------------------------------------------------- Human gate

  private async executeHuman(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const gate = buildGate(this.workflow, node.id);
    const lastLlm = [...this.state.history].reverse().find((s) => s !== stage && (s.type === "agent" || s.type === "prompt"));
    const lastCmd = [...this.state.history].reverse().find((s) => s !== stage && s.type !== "human");
    let details: string | undefined;
    let detailsFormat: PendingQuestion["detailsFormat"];
    if (lastCmd?.type === "command") {
      details = String(this.state.context["command.output"] ?? "");
      detailsFormat = "text";
    } else if (lastLlm) {
      details = String(this.state.context[`response.${lastLlm.nodeId}`] ?? "");
      detailsFormat = "markdown";
    }

    const question: PendingQuestion = {
      id: randomUUID(),
      kind: "gate",
      nodeId: node.id,
      title: gate.question,
      options: gate.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text, value: o.label })),
      freeform: gate.freeformTo !== undefined,
      createdAt: Date.now(),
      ...(details ? { details, ...(detailsFormat ? { detailsFormat } : {}) } : {}),
    };

    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    const answer = await this.ask(question, stage, timeoutMs);
    const ctx: Record<string, unknown> = {};
    const prefix = `human.gate.${node.id}`;
    ctx[`${prefix}.question`] = gate.question;

    if (answer === "timeout") {
      const fallback = str(node.attrs, "human.default_choice");
      if (fallback) {
        ctx["human.gate.selected"] = "timeout";
        return { outcome: { status: "succeeded", suggestedNextIds: [fallback] }, summary: `Timeout → ${fallback}`, context: ctx };
      }
      return { outcome: { status: "failed", failureReason: "No answer (timeout)" }, summary: "Timeout", context: ctx };
    }
    if (answer.cancelled) {
      return { outcome: { status: "failed", failureReason: "Gate cancelled" }, summary: "cancelled", context: ctx };
    }

    const note = answer.text?.trim();
    const option = answer.value !== undefined
      ? gate.options.find((o) => o.label === answer.value)
      : note ? matchOption(gate, note) : undefined;

    if (option) {
      ctx["human.gate.selected"] = option.key ?? option.text;
      ctx["human.gate.label"] = option.label;
      ctx[`${prefix}.label`] = option.label;
      ctx[`${prefix}.answer`] = option.label;
      if (note && answer.value !== undefined) {
        ctx["human.gate.text"] = note;
        ctx[`${prefix}.answer`] = `${option.label}: ${note}`;
      }
      return {
        outcome: { status: "succeeded", preferredLabel: option.label },
        summary: note && answer.value !== undefined ? `${option.label} – "${note}"` : option.label,
        context: ctx,
      };
    }
    if (note && gate.freeformTo) {
      ctx["human.gate.selected"] = "freeform";
      ctx["human.gate.text"] = note;
      ctx[`${prefix}.answer`] = note;
      return { outcome: { status: "succeeded", suggestedNextIds: [gate.freeformTo] }, summary: `"${note}"`, context: ctx };
    }
    return { outcome: { status: "failed", failureReason: "Answer matches no option" }, summary: "invalid answer", context: ctx };
  }

  private async ask(question: PendingQuestion, stage: StageRecord, timeoutMs?: number): Promise<QuestionAnswer | "timeout"> {
    if (this.cancelled) throw new CancelledError();
    const d = deferred<QuestionAnswer>();
    this.pendingAnswer = d;
    this.state.pending = question;
    this.state.status = "waiting";
    const prevStatus = stage.status;
    stage.status = "waiting";
    this.changed();
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = timeoutMs
        ? new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), timeoutMs);
          })
        : undefined;
      return await (timeout ? Promise.race([d.promise, timeout]) : d.promise);
    } finally {
      if (timer) clearTimeout(timer);
      if (this.pendingAnswer === d) this.pendingAnswer = undefined;
      if (this.state.pending?.id === question.id) delete this.state.pending;
      if (!this.cancelled) {
        this.state.status = "running";
        stage.status = prevStatus === "waiting" ? "running" : prevStatus;
      }
      this.changed();
    }
  }

  /** Dialogs from pi extensions (select/confirm/input/editor) show up as a question on the board */
  private async handleUiRequest(nodeId: string, stage: StageRecord, request: UiRequest): Promise<UiResponse> {
    const question: PendingQuestion = {
      id: randomUUID(),
      kind: "extension",
      nodeId,
      title: request.title,
      ...(request.message ? { message: request.message } : {}),
      ...(request.prefill ? { details: request.prefill } : {}),
      options:
        request.method === "select"
          ? (request.options ?? []).map((o) => ({ text: o, value: o }))
          : request.method === "confirm"
            ? [{ key: "Y", text: "Yes", value: "yes" }, { key: "N", text: "No", value: "no" }]
            : [],
      freeform: request.method === "input" || request.method === "editor",
      method: request.method,
      createdAt: Date.now(),
    };
    try {
      const answer = await this.ask(question, stage);
      if (answer === "timeout" || answer.cancelled) return { cancelled: true };
      if (request.method === "confirm") return { confirmed: answer.value === "yes" || answer.confirmed === true };
      if (request.method === "select") return answer.value !== undefined ? { value: answer.value } : { cancelled: true };
      return { value: answer.text ?? "" };
    } catch {
      return { cancelled: true };
    }
  }

  // ---------------------------------------------------------------- LLM (agent / prompt)

  private resolveModel(node: WorkflowNode): { model?: string; provider?: string; thinking?: string } {
    // Child nodes use only their own graph's stylesheet (static ones were applied at load time), never the parent's
    const childSheet = this.childSheet(node);
    const style = node.scope
      ? (childSheet ? resolveStyle(childSheet, { id: node.localId ?? node.id, shape: node.shape, classes: node.classes }) : {})
      : resolveStyle(this.stylesheet, { id: node.id, shape: node.shape, classes: node.classes });
    const model = str(node.attrs, "model") ?? style.model;
    const provider = str(node.attrs, "provider") ?? style.provider;
    const effort = str(node.attrs, "reasoning_effort") ?? style.reasoning_effort;
    return {
      ...(model ? { model } : {}),
      ...(provider ? { provider } : {}),
      ...(effort ? { thinking: effort } : {}),
    };
  }

  /** Stylesheet with placeholders of the node's own sub-workflow, rendered with the child's inputs */
  private childSheet(node: WorkflowNode): ReturnType<typeof parseStylesheet> | undefined {
    const houseId = innermostHouse(node);
    const source = houseId ? this.workflow.subflows?.get(houseId)?.stylesheet : undefined;
    if (!houseId || !source) return undefined;
    let sheet = this.childSheets.get(houseId);
    if (!sheet) {
      try {
        sheet = parseStylesheet(render(source, this.templateScope(false, node)));
      } catch (err) {
        this.log({ kind: "error", text: `${houseId}: stylesheet of the sub-workflow ignored: ${(err as Error).message}` });
        sheet = [];
      }
      this.childSheets.set(houseId, sheet);
    }
    return sheet;
  }

  private async executeLlm(node: WorkflowNode, stage: StageRecord): Promise<NodeResult> {
    const kind = node.type === "prompt" ? "prompt" : "agent";
    const graph = graphAttrs(this.workflow, node);
    const fidelity = this.incoming?.fidelity ?? str(node.attrs, "fidelity") ?? str(graph, "default_fidelity") ?? "compact";
    const threadId = this.incoming?.threadId ?? str(node.attrs, "thread_id") ?? str(graph, "default_thread");
    // fidelity=full continues the session; without thread_id that is the shared run thread.
    // Prompt nodes always run in a separate session without tools.
    const threadKey = kind === "agent" && fidelity === "full" ? (threadId ?? runThread(node)) : undefined;
    const modelInfo = this.resolveModel(node);
    const resources = resolvePiResources(node.attrs, graph);
    const resourceArgs = piResourceArgs(resources);
    this.state.context["internal.fidelity"] = fidelity;
    if (threadKey) this.state.context["internal.thread_id"] = threadKey;

    const existing = threadKey ? this.threads.get(threadKey) : undefined;
    const saved = threadKey ? this.state.threads?.[threadKey] : undefined;
    const stageIndex = this.state.history.indexOf(stage);

    // After a restart: reopen the saved thread session
    const resumeFile = !existing && saved?.sessionFile ? saved.sessionFile : undefined;
    const session = existing ?? (await this.executors.openSession({
      runId: this.state.id,
      nodeId: node.id,
      kind,
      cwd: this.state.worktree,
      ...modelInfo,
      ...(resourceArgs.length > 0 ? { resourceArgs } : {}),
      ...(resumeFile ? { resumeSessionFile: resumeFile } : {}),
      env: this.runEnv(),
      sessionName: `pi-board · ${this.state.title} · ${threadKey ?? node.id}`,
      onLog: (entry) => this.log(entry),
      onStats: (stats) => this.updateStats(threadKey ?? `${node.id}#${stage.visit}`, stats),
      onUiRequest: (request) => this.handleUiRequest(this.state.currentNode ?? node.id, this.state.history.at(-1) ?? stage, request),
    }));
    const continued = existing !== undefined || (resumeFile !== undefined && session.resumed === true);
    if (resumeFile) {
      this.log({ kind: "info", text: continued ? `Session of thread ${threadKey} resumed` : `Session of thread ${threadKey} not found, new session with summary` });
    }
    if (threadKey && !existing) {
      this.threads.set(threadKey, session);
      this.state.threads ??= {};
      this.state.threads[threadKey] = {
        ...(session.sessionFile ? { sessionFile: session.sessionFile } : {}),
        lastIndex: saved?.lastIndex ?? stageIndex,
      };
    }

    let promptText = render(str(node.attrs, "prompt") ?? "", this.templateScope(true, node));
    const usesVersions = [...this.workflow.nodes.values()].some((n) => bool(n.attrs, "version"));
    const status = budgetStatus(this.state, this.elapsedMs(), usesVersions);
    const head: string[] = [];
    if (!continued) {
      // new session; after a lost thread session, as in Fabro, with a detailed summary
      const house = innermostHouse(node);
      const subGoal = house ? this.state.context[subKey(house, "goal")] : undefined;
      const sub = house && typeof subGoal === "string" ? { name: this.workflow.subflows?.get(house)?.name ?? house, goal: subGoal } : undefined;
      head.push(buildPreamble(this.state, resumeFile ? "summary:high" : fidelity, sub));
    } else {
      // everything since this thread's last stage (also across a restart)
      const delta = buildDelta(this.state, (saved?.lastIndex ?? stageIndex) + 1, stageIndex);
      if (delta) head.push(delta);
    }
    if (status) head.push(status);
    promptText = `${head.length ? `${head.join("\n\n")}\n\n---\n\n` : ""}## Task: ${node.label}\n${promptText}`;
    if (threadKey && this.state.threads?.[threadKey]) this.state.threads[threadKey]!.lastIndex = stageIndex;
    const wantsRouting = str(node.attrs, "output_schema") === "routing";
    if (wantsRouting) {
      const edges = outgoing(this.workflow, node.id);
      promptText += `\n\n${routingContract(edges.map((e) => e.label).filter((l): l is string => !!l), [...new Set(edges.map((e) => e.to))])}`;
    }

    this.activeSession = session;
    if (modelInfo.model) this.state.model = modelInfo.model;
    // In a thread, the resources of the node that opened the session apply
    const resourceText = existing ? "" : describePiResources(resources);
    this.log({
      kind: "info",
      text: `▶ ${node.id} (${kind}${modelInfo.model ? ` · ${modelInfo.model}` : ""}${threadKey ? ` · thread ${threadKey}` : ""}${resourceText ? ` · ${resourceText}` : ""})`,
    });
    const timeoutMs = parseDuration(str(node.attrs, "timeout"));
    let timedOut = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          this.log({ kind: "error", text: `${node.id}: timeout after ${str(node.attrs, "timeout")}, cancelling pi` });
          void session.abort();
        }, timeoutMs)
      : undefined;
    try {
      let result = await session.prompt(promptText);
      if (timedOut) {
        return { outcome: { status: "failed", failureReason: "Timeout" }, summary: "Timeout", context: { last_stage: node.id } };
      }
      if (result.aborted || this.cancelled) throw new CancelledError();

      let { directive, error } = extractDirective(result.text);
      const retries = Math.max(0, int(node.attrs, "output_retries") ?? 2);
      for (let k = 0; wantsRouting && (!directive || error) && k < retries; k++) {
        this.log({ kind: "info", text: `Routing JSON missing or invalid${error ? ` (${error})` : ""}, correction ${k + 1}/${retries}` });
        result = await session.prompt(
          `Your response contains no valid routing JSON${error ? ` (${error})` : ""}. Reply now with only the JSON object.`,
        );
        if (result.aborted || this.cancelled) throw new CancelledError();
        ({ directive, error } = extractDirective(result.text));
      }

      const context: Record<string, unknown> = {
        last_stage: node.id,
        last_response: result.text.slice(0, 200),
        [`response.${node.id}`]: result.text,
      };
      if (kind === "agent") await this.checkpoint(node);

      if (wantsRouting && (!directive || error)) {
        return {
          outcome: { status: "failed", failureReason: error ?? "no routing directive" },
          summary: "routing missing",
          context,
          ...(modelInfo.model ? { model: modelInfo.model } : {}),
        };
      }
      Object.assign(context, directive?.context_updates ?? {});
      const outcome = directive ? this.outcomeFromDirective(directive) : { status: "succeeded" as Outcome };
      const summaryParts = [outcome.status !== "succeeded" ? outcome.status : "", outcome.preferredLabel ?? ""].filter(Boolean);
      return {
        outcome,
        ...(summaryParts.length ? { summary: summaryParts.join(" · ") } : {}),
        context,
        ...(modelInfo.model ? { model: modelInfo.model } : {}),
      };
    } finally {
      if (timer) clearTimeout(timer);
      this.activeSession = undefined;
      if (!threadKey) await session.close().catch(() => {});
    }
  }

  private outcomeFromDirective(directive: RoutingDirective): StageOutcome {
    return {
      status: directive.outcome ?? "succeeded",
      ...(directive.preferred_next_label ? { preferredLabel: directive.preferred_next_label } : {}),
      ...(directive.suggested_next_ids ? { suggestedNextIds: directive.suggested_next_ids } : {}),
      ...(directive.failure_reason ? { failureReason: directive.failure_reason } : {}),
    };
  }

  // ---------------------------------------------------------------- Helpers

  /** Environment for commands and pi: run, title, branch and base branch (e.g. for git diff "$PI_BOARD_BASE_BRANCH"...HEAD) */
  private runEnv(): Record<string, string> {
    return {
      PI_BOARD_RUN_ID: this.state.id,
      PI_BOARD_TITLE: this.state.title,
      PI_BOARD_BRANCH: this.state.branch,
      PI_BOARD_BASE_BRANCH: this.state.baseBranch,
    };
  }

  private async checkpoint(node: WorkflowNode): Promise<void> {
    if (!this.executors.checkpoint) return;
    try {
      const committed = await this.executors.checkpoint(this.state.worktree, `pi-board(${this.state.id}): ${node.id} #${this.state.visits[node.id] ?? 1}`);
      if (committed) this.log({ kind: "info", text: `Checkpoint committed after ${node.id}` });
    } catch (err) {
      this.log({ kind: "error", text: `Checkpoint failed: ${(err as Error).message}` });
    }
  }

  private updateStats(key: string, stats: RunStats): void {
    this.sessionStats.set(key, stats);
    let tokens = 0;
    let cost = 0;
    for (const s of this.sessionStats.values()) {
      tokens += s.tokens;
      cost += s.cost;
    }
    this.state.stats = { tokens, cost };
    this.changed();
  }

  private async closeAllSessions(): Promise<void> {
    const sessions = [...this.threads.values()];
    this.threads.clear();
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
  }

  private log(entry: Omit<LogEntry, "t" | "nodeId">): void {
    this.options.onLog?.({ t: Date.now(), nodeId: this.state.currentNode ?? "", ...entry });
  }

  private changed(): void {
    this.state.updatedAt = Date.now();
    this.options.onChange?.(this.state);
  }
}
