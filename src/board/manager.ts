// RunManager: creates runs (worktree + state), starts the runners, stores the state under
// .board/runs/<id>.json and keeps the live logs for watch.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkflowRunner } from "../engine/runner.ts";
import { DELIVERY_NODE_KEY, UPDATE_NODE_KEY, createRunState, deliveryStateBlocker, inDelivery, inUpdate, prUrlOf } from "../engine/state.ts";
import type { Executors, LogEntry, QuestionAnswer, RunState } from "../engine/types.ts";
import * as gitOps from "../exec/git.ts";
import type { Board } from "./board.ts";
import { type LockInfo, acquireLock } from "./lock.ts";
import { createLocalExecutors } from "../exec/local.ts";
import { DELIVERY_UNAVAILABLE, type LoadResult, UPDATE_UNAVAILABLE, deliveryUnavailableReason, isFile, loadRunWorkflow, loadWorkflowFile, workflowFile } from "../workflow/load.ts";
import { hasErrors } from "../workflow/validate.ts";
import { placeholders } from "../workflow/template.ts";
import { type Workflow, bool, parseDuration, str } from "../workflow/model.ts";
import { type ModelRef, describeModel, modelKey, workflowModels } from "../workflow/models.ts";
import { checkModel } from "../exec/pi-rpc.ts";

export const BOARD_DIR = ".board";
const MAX_LOG = 3000;
const PERSIST_DELAY = 250;

export interface WorkflowInfo {
  path: string;
  name: string;
  /** Example bundled with pi-fab instead of from the repo */
  bundled: boolean;
  load: LoadResult;
  /** Names of the inputs.X placeholders in the graph */
  inputs: string[];
}

export interface ManagedRun {
  state: RunState;
  runner?: WorkflowRunner;
  log: LogEntry[];
  /** Entries dropped from the front of log (MAX_LOG), so log[i] is entry logDropped + i */
  logDropped?: number;
}

export interface ManagerOptions {
  repo: string;
  /** Custom executors (demo, tests); otherwise pi + shell + git */
  executors?: (run: RunState) => Executors;
  /** Without git: no worktree, no merge (demo) */
  noGit?: boolean;
  piCommand?: string;
  /**
   * Directory for the worktrees of new runs (absolute, or relative to the repo). Default: next
   * to the repo. Existing runs keep their worktree.
   */
  worktreeDir?: string;
  /**
   * Checks one model before a run starts (throws with the provider's error). Default: a tiny
   * prompt through pi, but only with the real executors; custom executors (demo, tests) skip it
   * unless they pass their own check.
   */
  checkModel?: (ref: ModelRef, cwd: string) => Promise<void>;
}

/** State of the models the board's workflows use, checked once when the board starts */
export type ModelCheckState =
  | { state: "unchecked" }
  | { state: "checking" }
  | { state: "ok"; models: string[]; at: number }
  | { state: "failed"; failures: { model: string; error: string }[]; at: number };

const HERE = dirname(fileURLToPath(import.meta.url));
// src/board in a checkout, dist/src/board in the built package: the examples are in the package root
export const BUNDLED_WORKFLOWS = [resolve(HERE, "../../examples/workflows"), resolve(HERE, "../../../examples/workflows")]
  .find((dir) => existsSync(dir)) ?? resolve(HERE, "../../examples/workflows");

/** Escape gitignore pattern characters, so a repo name like "app[1]" matches literally */
export function escapeGitignore(name: string): string {
  return name.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`);
}

/** Mark a run as interrupted; a running or waiting stage counts as cancelled */
function markInterrupted(state: RunState): void {
  // End time = last activity; when loading old state not "now", otherwise the duration keeps counting
  const end = state.finishedAt ?? state.updatedAt ?? Date.now();
  // Keep the runtime up to the last activity (crash without a clean end)
  if (state.activeSince !== undefined) {
    state.activeMs = (state.activeMs ?? 0) + Math.max(0, end - state.activeSince);
    delete state.activeSince;
  }
  state.status = "interrupted";
  state.error = "pi-fab was quit while the run was active";
  state.finishedAt = end;
  delete state.pending;
  const last = state.history.at(-1);
  if (last && (last.status === "running" || last.status === "waiting")) {
    last.status = "cancelled";
    last.endedAt ??= end;
  }
}

function shortId(): string {
  return randomBytes(3).toString("hex");
}

/** Update sub-workflow of a board dir: its own workflows/lib/update.dot, otherwise the bundled one */
export function updatePathOf(boardDir: string): string {
  const own = workflowFile(join(boardDir, "workflows", "lib", "update.dot"));
  return isFile(own) ? own : join(BUNDLED_WORKFLOWS, "lib", "update.dot");
}

/** Delivery sub-workflow of a board dir: its own workflows/lib/deliver-pr.dot, otherwise the bundled one */
export function deliveryPathOf(boardDir: string): string {
  const own = workflowFile(join(boardDir, "workflows", "lib", "deliver-pr.dot"));
  return isFile(own) ? own : join(BUNDLED_WORKFLOWS, "lib", "deliver-pr.dot");
}

/** What m merges: for runs with versions the last published version, otherwise the run branch */
export function mergeTargetOf(s: RunState): { ref: string; label: string } {
  const last = s.versions?.at(-1);
  return last ? { ref: last.tag, label: `v${last.n} (${last.tag})` } : { ref: s.branch, label: s.branch };
}

/**
 * The new time budget for a change: absolute ("30m") or relative ("+15m", "-5m"), at least one
 * minute. Throws for a spec that is not a duration.
 */
export function nextBudget(currentMs: number | undefined, spec: string): number {
  const m = /^\s*([+-]?)\s*(.+)$/.exec(spec);
  const amount = m ? parseDuration(m[2]) : undefined;
  if (amount === undefined) throw new Error(`"${spec}" is not a duration (e.g. 30m, +15m, 1h)`);
  const sign = m![1];
  const current = currentMs ?? 0;
  return Math.max(60_000, sign === "+" ? current + amount : sign === "-" ? current - amount : amount);
}

/**
 * The workflows of a board dir (its workflows/, then the bundled ones whose name the repo does
 * not use), each loaded, with the inputs.X its graph asks for.
 */
export function listWorkflowsOf(boardDir: string): WorkflowInfo[] {
  const result: WorkflowInfo[] = [];
  // File names without extension from the repo; examples with the same name are hidden
  const repoNames = new Set<string>();
  const stem = (file: string) => file.replace(/\.(fabro|dot)$/, "");
  const scan = (dir: string, bundled: boolean) => {
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".dot") && !file.endsWith(".fabro")) continue;
      if (bundled && repoNames.has(stem(file))) continue;
      if (!bundled) repoNames.add(stem(file));
      const path = join(dir, file);
      const load = loadWorkflowFile(path);
      const inputs = new Set<string>();
      if (load.workflow) {
        const texts = [str(load.workflow.attrs, "goal") ?? "", str(load.workflow.attrs, "model_stylesheet") ?? ""];
        for (const t of texts) for (const p of placeholders(t)) if (p.startsWith("inputs.")) inputs.add(p.slice(7));
        // Nodes of sub-workflows need only the inputs their house nodes do not map
        const subflows = load.workflow.subflows;
        for (const node of load.workflow.nodes.values()) {
          const mapped = new Set((node.scope ?? []).flatMap((h) => Object.keys(subflows?.get(h)?.inputs ?? {})));
          const own = [str(node.attrs, "prompt") ?? "", str(node.attrs, "script") ?? ""];
          if (node.type === "stack.manager_loop") {
            const sub = subflows?.get(node.id);
            own.push(...Object.values(sub?.inputs ?? {}));
            // the child's goal sees the inputs this house node maps, too
            const ownMapped = new Set([...mapped, ...Object.keys(sub?.inputs ?? {})]);
            for (const p of placeholders(sub?.goal ?? "")) if (p.startsWith("inputs.") && !ownMapped.has(p.slice(7))) inputs.add(p.slice(7));
          }
          for (const t of own) for (const p of placeholders(t)) if (p.startsWith("inputs.") && !mapped.has(p.slice(7))) inputs.add(p.slice(7));
        }
      }
      // the dialog refuses to start a run that promises a PR/MR it cannot open
      if (load.workflow && bool(load.workflow.attrs, "pull_request") && !hasErrors(load.diagnostics)) {
        const why = deliveryUnavailableReason(loadRunWorkflow(path, deliveryPathOf(boardDir), updatePathOf(boardDir)));
        if (why) load.diagnostics.push({ level: "error", message: `pull_request=true, but the delivery as PR/MR is unavailable: ${why}` });
      }
      result.push({ path, name: load.workflow?.name ?? file, bundled, load, inputs: [...inputs] });
    }
  };
  scan(join(boardDir, "workflows"), false);
  scan(BUNDLED_WORKFLOWS, true);
  return result;
}

export class RunManager implements Board {
  readonly repo: string;
  readonly repoName: string;
  private readonly options: ManagerOptions;
  private readonly runs = new Map<string, ManagedRun>();
  /** Result of the model check (checkAllModels); runs are refused only while it says failed */
  private modelState: ModelCheckState = { state: "unchecked" };
  private modelCheck: Promise<ModelCheckState> | undefined;
  /** Tickets whose run is being created right now (createRun awaits the model check) */
  private readonly startingTickets = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly persistTimers = new Map<string, NodeJS.Timeout>();
  private notifyScheduled = false;
  private shuttingDown = false;
  private releaseLock: (() => void) | undefined;

  constructor(options: ManagerOptions) {
    this.options = options;
    this.repo = options.repo;
    this.repoName = basename(options.repo);
  }

  /** Absolute directory for new worktrees, undefined = next to the repo */
  get worktreeDir(): string | undefined {
    const dir = this.options.worktreeDir;
    return dir ? resolve(this.repo, dir) : undefined;
  }

  get boardDir(): string {
    return join(this.repo, BOARD_DIR);
  }

  // ---------------------------------------------------------------- Observing

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    setImmediate(() => {
      this.notifyScheduled = false;
      for (const l of this.listeners) l();
    });
  }

  list(): RunState[] {
    return [...this.runs.values()].map((r) => r.state);
  }

  get(id: string): ManagedRun | undefined {
    return this.runs.get(id);
  }

  /** The log of every run is kept here anyway (see appendLog) */
  watch(_id: string): () => void {
    return () => {};
  }

  // ---------------------------------------------------------------- Lock

  /**
   * Acquire the lock for this repo (throws LockError if another instance is running).
   * Returns the orphaned lock that was taken over, if there was one.
   */
  lock(): LockInfo | undefined {
    if (this.releaseLock) return undefined;
    this.ensureExcludes();
    const { release, tookOver } = acquireLock(this.boardDir);
    this.releaseLock = release;
    return tookOver;
  }

  unlock(): void {
    this.releaseLock?.();
    this.releaseLock = undefined;
  }

  // ---------------------------------------------------------------- Loading and saving

  /** Load saved runs; running ones count as interrupted after a restart */
  loadPersisted(): void {
    const dir = join(this.boardDir, "runs");
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const state = JSON.parse(readFileSync(join(dir, file), "utf8")) as RunState;
        if (state.merged) continue;
        // also repair "interrupted": older state left the last stage on "running"
        if (state.status === "running" || state.status === "waiting" || state.status === "interrupted") markInterrupted(state);
        this.runs.set(state.id, { state, log: [] });
      } catch {
        // skip a broken file
      }
    }
    this.notify();
  }

  private ensureBoardDirs(): void {
    mkdirSync(join(this.boardDir, "runs"), { recursive: true });
    mkdirSync(join(this.boardDir, "sessions"), { recursive: true });
    this.ensureExcludes();
  }

  /** Never commit state, sessions and lock: exclude locally without changing .gitignore */
  private ensureExcludes(): void {
    if (this.options.noGit) return;
    try {
      const exclude = this.excludeFile();
      if (!exclude) return;
      mkdirSync(dirname(exclude), { recursive: true });
      const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      const wanted = ["/.board/runs/", "/.board/sessions/", "/.board/lock", "/.board/lock.takeover", "/.board/daemon.log"];
      // a worktree directory inside the repo must not show up as untracked in the main checkout
      const dir = this.worktreeDir;
      if (dir) {
        const inside = relative(this.repo, dir);
        if (inside === "") wanted.push(`/${escapeGitignore(this.repoName)}-run-*/`); // the repo root itself
        else if (!inside.startsWith("..") && !isAbsolute(inside)) wanted.push(`/${inside.split(sep).map(escapeGitignore).join("/")}/`);
      }
      const missing = wanted.filter((l) => !current.split("\n").includes(l));
      if (missing.length > 0) appendFileSync(exclude, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
    } catch {
      // not critical
    }
  }

  /**
   * The repo's info/exclude. Asked from git instead of assuming <repo>/.git/info/exclude: in a
   * linked worktree or with a separate git dir, .git is a file and the exclude lives elsewhere.
   */
  private excludeFile(): string | undefined {
    try {
      const path = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: this.repo, encoding: "utf8" }).trim();
      return path ? resolve(this.repo, path) : undefined;
    } catch {
      return undefined;
    }
  }

  private schedulePersist(state: RunState): void {
    if (this.shuttingDown || this.persistTimers.has(state.id)) return;
    this.persistTimers.set(
      state.id,
      setTimeout(() => {
        this.persistTimers.delete(state.id);
        this.persistNow(state);
      }, PERSIST_DELAY),
    );
  }

  private persistNow(state: RunState): void {
    try {
      mkdirSync(join(this.boardDir, "runs"), { recursive: true });
      writeFileSync(join(this.boardDir, "runs", `${state.id}.json`), `${JSON.stringify(state, null, 2)}\n`);
    } catch {
      // saving is best effort
    }
  }

  /** Write pending saves immediately (on quit) */
  flush(): void {
    for (const [id, timer] of this.persistTimers) {
      clearTimeout(timer);
      const run = this.runs.get(id);
      if (run) this.persistNow(run.state);
    }
    this.persistTimers.clear();
  }

  // ---------------------------------------------------------------- Workflows

  listWorkflows(): WorkflowInfo[] {
    return listWorkflowsOf(this.boardDir);
  }

  // ---------------------------------------------------------------- Creating and controlling runs

  async createRun(workflowPath: string, title: string, inputs: Record<string, string>): Promise<RunState> {
    // one run per ticket: s refuses a second one, and this catches a second start of the same
    // ticket while the first is still being created (model check, worktree)
    const ticket = inputs.ticket;
    if (ticket) {
      const other = this.list().find((r) => !r.merged && r.inputs.ticket === ticket);
      if (other) throw new Error(`Ticket ${ticket} already has run ${other.id} (${other.status}); discard it with d to start again`);
      if (this.startingTickets.has(ticket)) throw new Error(`A run for ticket ${ticket} is already being started`);
      this.startingTickets.add(ticket);
    }
    try {
      return await this.createRunUnchecked(workflowPath, title, inputs);
    } finally {
      if (ticket) this.startingTickets.delete(ticket);
    }
  }

  private async createRunUnchecked(workflowPath: string, title: string, inputs: Record<string, string>): Promise<RunState> {
    const load = loadRunWorkflow(workflowPath, this.deliveryPath(), this.updatePath());
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) {
      throw new Error(`Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`);
    }
    const workflow = load.workflow;
    // pull_request=true promises a PR/MR: do not start a run that would end without one
    if (bool(workflow.attrs, "pull_request") && !workflow.delivery) {
      throw new Error(`pull_request=true, but the delivery as PR/MR is unavailable: ${deliveryUnavailableReason(load)}`);
    }
    // the models were checked when the board started; only after a failure is a run refused, and
    // the check repeated first, so a renewed login works without restarting the board
    if (this.modelState.state === "failed") {
      const result = await this.checkAllModels();
      if (result.state === "failed") {
        throw new Error(`Model not reachable, run not started. ${result.failures.map((f) => `${f.model}: ${f.error}`).join("; ")} (c checks again)`);
      }
    }
    this.ensureBoardDirs();

    const id = shortId();
    const branch = `run/${id}`;
    let worktree = this.repo;
    let baseBranch = "main";
    if (!this.options.noGit) {
      if (!(await gitOps.hasCommits(this.repo))) throw new Error("The repo has no commit yet; please create an initial commit first");
      baseBranch = await gitOps.currentBranch(this.repo);
      const dir = this.worktreeDir;
      if (dir) {
        if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`The worktree directory is a file, not a directory: ${dir}`);
        mkdirSync(dir, { recursive: true });
      }
      worktree = gitOps.worktreePathFor(this.repo, id, dir);
      await gitOps.createWorktree(this.repo, worktree, branch, baseBranch);
    }

    const state = createRunState({
      id,
      title,
      workflow,
      workflowPath: resolve(workflowPath),
      repo: this.repo,
      repoName: this.repoName,
      worktree,
      branch,
      baseBranch,
      inputs,
    });
    const managed: ManagedRun = { state, log: [] };
    this.runs.set(id, managed);
    this.startRunner(managed, workflow);
    return state;
  }

  /** State of the model check, for the board's header */
  get models(): ModelCheckState {
    return this.modelState;
  }

  /**
   * Check every model the board's workflows use (repo and bundled ones), each once and in
   * parallel: a tiny prompt through pi (see checkModel). The board runs it in the background when
   * it starts and again on c; a run start waits for it only after a failure. Concurrent calls
   * share one check. Without a check function (demo, tests with their own executors) all count ok.
   */
  checkAllModels(): Promise<ModelCheckState> {
    if (this.modelCheck) return this.modelCheck;
    const check = this.options.checkModel
      ?? (this.options.executors ? undefined : (ref: ModelRef, cwd: string) => checkModel({ cwd, ...ref, ...(this.options.piCommand ? { command: this.options.piCommand } : {}) }));
    const run = async (): Promise<ModelCheckState> => {
      const refs = new Map<string, ModelRef>();
      for (const info of this.listWorkflows()) {
        if (!info.load.workflow || hasErrors(info.load.diagnostics)) continue;
        for (const ref of workflowModels(info.load.workflow, { inputs: {}, vars: {} })) refs.set(modelKey(ref), ref);
      }
      const list = [...refs.values()];
      if (!check || list.length === 0) return { state: "ok", models: list.map(describeModel), at: Date.now() };
      this.modelState = { state: "checking" };
      this.notify();
      const results = await Promise.allSettled(list.map((ref) => check(ref, this.repo)));
      const failures = results.flatMap((r, i) => (r.status === "rejected" ? [{ model: describeModel(list[i]!), error: (r.reason as Error).message }] : []));
      return failures.length > 0 ? { state: "failed", failures, at: Date.now() } : { state: "ok", models: list.map(describeModel), at: Date.now() };
    };
    this.modelCheck = run().then(
      (result) => {
        this.modelState = result;
        this.modelCheck = undefined;
        this.notify();
        return result;
      },
      (err: Error) => {
        this.modelState = { state: "failed", failures: [{ model: "?", error: err.message }], at: Date.now() };
        this.modelCheck = undefined;
        this.notify();
        return this.modelState;
      },
    );
    return this.modelCheck;
  }

  /** Can this run be resumed? Otherwise returns the reason */
  resumeBlocker(id: string): string | undefined {
    const run = this.runs.get(id);
    if (!run) return "Run not found";
    const s = run.state;
    if (s.status !== "interrupted" && s.status !== "cancelled") return "Only interrupted or cancelled runs can be resumed";
    if (!s.currentNode) return "The run has not reached a node yet";
    if (!this.options.noGit && !existsSync(s.worktree)) return `The worktree ${s.worktree} no longer exists`;
    if (!existsSync(s.workflowPath)) return `The workflow file ${s.workflowPath} no longer exists`;
    // interrupted in the delivery: it needs the delivery file to continue
    if (inDelivery(s)) {
      const load = loadRunWorkflow(s.workflowPath, this.deliveryPath(), this.updatePath());
      if (load.workflow?.delivery !== s.context[DELIVERY_NODE_KEY]) {
        const why = deliveryUnavailableReason(load) ?? `the delivery node is now ${load.workflow?.delivery}, not ${String(s.context[DELIVERY_NODE_KEY])}`;
        return `The run stopped in its delivery as PR/MR, which cannot continue: ${why}`;
      }
    }
    // interrupted in the update: it needs the update file to continue
    if (inUpdate(s)) {
      const load = loadRunWorkflow(s.workflowPath, this.deliveryPath(), this.updatePath());
      if (load.workflow?.update !== s.context[UPDATE_NODE_KEY]) {
        return `The run stopped in its update with ${s.baseBranch}, which cannot continue: lib/update.dot is missing or changed; use u to start the update again`;
      }
    }
    return undefined;
  }

  /**
   * Resume an interrupted or cancelled run at the current node. The workflow is reloaded,
   * so changes to it apply from here on.
   */
  resume(id: string): void {
    const blocker = this.resumeBlocker(id);
    if (blocker) throw new Error(blocker);
    const run = this.runs.get(id)!;
    const load = loadRunWorkflow(run.state.workflowPath, this.deliveryPath(), this.updatePath());
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) {
      throw new Error(`Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}`);
    }
    this.ensureBoardDirs();
    this.startRunner(run, load.workflow);
  }

  /** Update sub-workflow: the repo's .board/workflows/lib/update.dot, otherwise the bundled one */
  updatePath(): string {
    return updatePathOf(this.boardDir);
  }

  /**
   * Can this run be brought up to date with its base (key u)? Otherwise returns the reason.
   * Finished runs that would be merged locally: succeeded, a failed update (tried again), or a
   * failed delivery before a request was opened.
   */
  updateBlocker(id: string): string | undefined {
    const check = this.checkUpdate(id);
    return "blocker" in check ? check.blocker : undefined;
  }

  /**
   * Bring a finished run up to date with its base branch: runs lib/update.dot (merge in the
   * base, an agent resolves conflicts, checks ⇄ fix, review) in the run's worktree and branch.
   */
  async update(id: string): Promise<void> {
    const check = this.checkUpdate(id);
    if ("blocker" in check) throw new Error(check.blocker);
    // a failed update left its merge in progress: start the next one from the run's last commit
    if (await gitOps.mergeInProgress(check.run.state.worktree)) await gitOps.git(check.run.state.worktree, ["merge", "--abort"]);
    delete check.run.state.baseStatus;
    this.ensureBoardDirs();
    this.startRunner(check.run, check.workflow, { update: true });
  }

  private checkUpdate(id: string): { blocker: string } | { run: ManagedRun; workflow: Workflow } {
    const run = this.runs.get(id);
    if (!run) return { blocker: "Run not found" };
    const s = run.state;
    if (this.options.noGit) return { blocker: "No git in the demo: nothing to update" };
    if (s.status === "running" || s.status === "waiting") return { blocker: "The run is still active" };
    if (prUrlOf(s)) return { blocker: "The run was delivered as a pull/merge request; update it there" };
    if ((s.versions?.length ?? 0) > 0) return { blocker: "Runs with versions merge their last version; updating would mix later work into it" };
    const retry = s.status === "failed" && (inUpdate(s) || inDelivery(s));
    if (s.status !== "succeeded" && !retry) return { blocker: "Only successfully finished runs can be updated (or a failed update tried again)" };
    if (!existsSync(s.worktree)) return { blocker: `The worktree ${s.worktree} no longer exists` };
    if (!existsSync(s.workflowPath)) return { blocker: `The workflow file ${s.workflowPath} no longer exists` };
    const load = loadRunWorkflow(s.workflowPath, this.deliveryPath(), this.updatePath());
    if (!load.workflow || hasErrors(load.diagnostics)) {
      return { blocker: `Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}` };
    }
    if (!load.workflow.update) {
      const note = load.diagnostics.find((d) => d.message.startsWith(UPDATE_UNAVAILABLE));
      return { blocker: note?.message ?? `${UPDATE_UNAVAILABLE}: lib/update.dot not found` };
    }
    return { run, workflow: load.workflow };
  }

  /**
   * Check every finished run that would be merged locally against the base branch: how far
   * behind it is and what would conflict (git merge-tree, nothing is touched). The board calls
   * this after a merge and when it starts; cards show the result.
   */
  async refreshBaseStatus(): Promise<void> {
    if (this.options.noGit) return;
    const finished = [...this.runs.values()].map((r) => r.state).filter((s) => s.status === "succeeded" && !prUrlOf(s) && !s.merged && existsSync(s.worktree));
    await Promise.all(
      finished.map(async (s) => {
        const started = Date.now();
        try {
          const { behind, conflicts } = await gitOps.baseStatus(this.repo, s.baseBranch, s.branch);
          // checks run concurrently (after every merge, when a run finishes): an older one must not
          // overwrite a newer result, nor mark a run that started updating meanwhile
          if (s.status !== "succeeded" || (s.baseStatus && s.baseStatus.checkedAt > started)) return;
          s.baseStatus = { behind, conflicts, checkedAt: started };
        } catch {
          if (s.status === "succeeded") delete s.baseStatus;
        }
      }),
    );
    this.notify();
  }

  /** Delivery sub-workflow: the repo's .board/workflows/lib/deliver-pr.dot, otherwise the bundled one */
  deliveryPath(): string {
    return deliveryPathOf(this.boardDir);
  }

  /** Can this run be delivered as a PR/MR (key p)? Otherwise returns the reason */
  deliverBlocker(id: string): string | undefined {
    const check = this.checkDelivery(id);
    return "blocker" in check ? check.blocker : undefined;
  }

  /**
   * Deliver a finished run as a pull/merge request: runs lib/deliver-pr.dot (push, open the
   * request, wait for CI ⇄ fix CI) in the run's worktree and branch, like pull_request=true would.
   */
  deliver(id: string): void {
    const check = this.checkDelivery(id);
    if ("blocker" in check) throw new Error(check.blocker);
    this.ensureBoardDirs();
    this.startRunner(check.run, check.workflow, { deliver: true });
  }

  /**
   * The rules for p: those of the run state (deliveryStateBlocker, also used by the card), plus
   * what needs files: worktree, workflow, delivery file, and a non-empty diff. A failed delivery
   * is retried from its start (prepareDelivery), so its node may have a different ID by now.
   */
  private checkDelivery(id: string): { blocker: string } | { run: ManagedRun; workflow: Workflow } {
    const run = this.runs.get(id);
    if (!run) return { blocker: "Run not found" };
    const s = run.state;
    const blocker = deliveryStateBlocker(s);
    if (blocker) return { blocker };
    if (!this.options.noGit && !existsSync(s.worktree)) return { blocker: `The worktree ${s.worktree} no longer exists` };
    // asked from git like pull_request=true does (state.diff may be stale); the demo has no git
    const noChanges = `The run has no changes against ${s.baseBranch}: nothing to create a pull/merge request for`;
    if (this.options.noGit) {
      if (s.diff?.files === 0) return { blocker: noChanges };
    } else {
      try {
        if (!gitOps.hasCommittedChangesSync(s.worktree, s.baseBranch)) return { blocker: noChanges };
      } catch {
        // undecided: pr-create.sh refuses an empty branch anyway
      }
    }
    if (!existsSync(s.workflowPath)) return { blocker: `The workflow file ${s.workflowPath} no longer exists` };
    const load = loadRunWorkflow(s.workflowPath, this.deliveryPath(), this.updatePath());
    if (!load.workflow || hasErrors(load.diagnostics)) {
      return { blocker: `Invalid workflow: ${load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ")}` };
    }
    const why = deliveryUnavailableReason(load);
    if (why) return { blocker: `${DELIVERY_UNAVAILABLE}: ${why}` };
    return { run, workflow: load.workflow };
  }

  /** Start the runner for a run and connect it to persistence, diff and log */
  private startRunner(managed: ManagedRun, workflow: Workflow, extra: { deliver?: boolean; update?: boolean } = {}): void {
    const state = managed.state;
    const executors = this.options.executors?.(state) ?? createLocalExecutors({
      sessionDir: join(this.boardDir, "sessions"),
      ...(this.options.piCommand ? { piCommand: this.options.piCommand } : {}),
    });
    let lastHistoryLength = 0;
    const runner = new WorkflowRunner(workflow, state, executors, {
      onChange: (s) => {
        this.schedulePersist(s);
        if (s.history.length !== lastHistoryLength || s.finishedAt) {
          lastHistoryLength = s.history.length;
          void this.refreshDiff(s);
        }
        this.notify();
      },
      onLog: (entry) => this.appendLog(managed, entry),
      // from git, not from state.diff: that is refreshed asynchronously and may be stale at the exit
      ...(this.options.noGit ? {} : { hasChanges: () => gitOps.hasCommittedChanges(state.worktree, state.baseBranch) }),
      ...extra,
    });
    managed.runner = runner;
    this.persistNow(state);
    this.notify();
    void runner.run().then((final) => {
      if (this.shuttingDown) return;
      this.persistNow(final);
      void this.refreshDiff(final);
      // a finished run is checked against its base right away, so its card says whether m merges it
      if (final.status === "succeeded") void this.refreshBaseStatus();
      this.notify();
    });
  }

  /** Interrupted runs that can be resumed (for the prompt on start) */
  resumable(): RunState[] {
    return this.list().filter((s) => s.status === "interrupted" && this.resumeBlocker(s.id) === undefined);
  }

  private appendLog(run: ManagedRun, entry: LogEntry): void {
    const last = run.log.at(-1);
    if (entry.append && last && last.kind === entry.kind && last.nodeId === entry.nodeId) {
      last.text += entry.text;
    } else {
      run.log.push({ ...entry, append: false });
      if (run.log.length > MAX_LOG) {
        const drop = run.log.length - MAX_LOG;
        run.log.splice(0, drop);
        run.logDropped = (run.logDropped ?? 0) + drop;
      }
    }
    this.notify();
  }

  private async refreshDiff(state: RunState): Promise<void> {
    if (this.options.noGit || !existsSync(state.worktree)) return;
    try {
      state.diff = await gitOps.diffStat(state.worktree, state.baseBranch);
      this.notify();
    } catch {
      // worktree may already be removed
    }
  }

  answer(id: string, answer: QuestionAnswer): boolean {
    const run = this.runs.get(id);
    const pending = run?.state.pending;
    if (!run?.runner || !pending) return false;
    return run.runner.answer(pending.id, answer);
  }

  async steer(id: string, text: string, mode: "steer" | "followUp" = "steer"): Promise<boolean> {
    const runner = this.runs.get(id)?.runner;
    if (!runner) return false;
    return mode === "steer" ? runner.steer(text) : runner.followUp(text);
  }

  canSteer(id: string): boolean {
    return this.runs.get(id)?.runner?.canSteer() ?? false;
  }

  async cancel(id: string): Promise<void> {
    await this.runs.get(id)?.runner?.cancel();
  }

  /** Soft stop: stop after the current version */
  requestStop(id: string): boolean {
    const run = this.runs.get(id);
    if (!run?.runner || (run.state.status !== "running" && run.state.status !== "waiting")) return false;
    run.runner.requestStop();
    return true;
  }

  /** Change the time budget: absolute ("30m") or relative ("+15m", "-5m") */
  setBudget(id: string, spec: string): number {
    const run = this.runs.get(id);
    if (!run) throw new Error("Run not found");
    const next = nextBudget(run.state.budgetMs, spec);
    if (run.runner && (run.state.status === "running" || run.state.status === "waiting")) run.runner.setBudget(next);
    else run.state.budgetMs = next;
    this.persistNow(run.state);
    this.notify();
    return next;
  }

  async diff(id: string): Promise<string> {
    const run = this.runs.get(id);
    if (!run) return "";
    if (this.options.noGit) return "(demo: no git)";
    if (!existsSync(run.state.worktree)) return "(worktree no longer exists)";
    return gitOps.diffText(run.state.worktree, run.state.baseBranch);
  }

  /** Merge the run branch into the base branch and remove the worktree along with the branch */
  /**
   * What gets merged: for runs with versions the last published version
   * (later, unpublished work is left out), otherwise the whole run branch.
   */
  mergeTarget(id: string): { ref: string; label: string } | undefined {
    const s = this.runs.get(id)?.state;
    return s ? mergeTargetOf(s) : undefined;
  }

  /**
   * Must the run be brought up to date before m merges it? The base branch moved since the run
   * started, so its checks and review did not see what landed meanwhile; with conflicts, m could
   * not merge it at all. Runs with versions merge their version as it was (no update).
   */
  async needsUpdate(id: string): Promise<{ behind: number; conflicts: string[] } | undefined> {
    const s = this.runs.get(id)?.state;
    if (!s || this.options.noGit || (s.versions?.length ?? 0) > 0 || !existsSync(s.worktree)) return undefined;
    const started = Date.now();
    const status = await gitOps.baseStatus(this.repo, s.baseBranch, s.branch);
    s.baseStatus = { ...status, checkedAt: started };
    this.notify();
    return status.behind > 0 ? status : undefined;
  }

  /** Merge allowed? Successful runs always, finished runs with a published version too */
  mergeBlocker(id: string): string | undefined {
    const s = this.runs.get(id)?.state;
    if (!s) return "Run not found";
    const pr = prUrlOf(s);
    if (pr) return `This run was delivered as a pull/merge request (${pr}); merge it there, then finish the run with d`;
    if (s.status === "succeeded") return undefined;
    // a failed update leaves the run as it was before it: still mergeable after a look, or u again
    if (s.status === "failed" && inUpdate(s)) return undefined;
    if (s.status === "running" || s.status === "waiting") return "The run is still active";
    // the work succeeded, only its delivery failed before a request was opened: merging locally is fine
    if (s.status === "failed" && inDelivery(s)) return undefined;
    if ((s.versions?.length ?? 0) > 0) return undefined;
    return "Only successfully finished runs or runs with a published version can be merged";
  }

  async merge(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run) throw new Error("Run not found");
    const s = run.state;
    const blocker = this.mergeBlocker(id);
    if (blocker) throw new Error(blocker);
    const target = this.mergeTarget(id)!;
    if (!this.options.noGit) {
      // a failed update leaves its merge of the base half done in the worktree: finish or abort it first
      if (existsSync(s.worktree) && (await gitOps.mergeInProgress(s.worktree))) {
        throw new Error(
          `The worktree ${s.worktree} has an unfinished merge of ${s.baseBranch} (the update stopped at conflicts). ` +
            `Resolve and commit it there, or abort it with git merge --abort, then m again; or u to let an agent try again`,
        );
      }
      // without versions the whole branch is merged, so commit pending changes first
      if (!s.versions?.length && existsSync(s.worktree)) await gitOps.commitAll(s.worktree, `pi-fab(${s.id}): final changes`);
      const what = s.versions?.length ? `, ${target.label}` : "";
      await gitOps.mergeRun(this.repo, target.ref, s.baseBranch, `pi-fab: ${s.title} (${s.workflowName}, run ${s.id}${what})`);
      await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true);
    }
    s.merged = true;
    s.closed = "merged";
    this.persistNow(s);
    this.runs.delete(id);
    this.notify();
    // the base moved: the other finished runs are now behind it, maybe in conflict
    void this.refreshBaseStatus();
  }

  /**
   * Discard a run: delete worktree and branch (finished runs only). `delivered`: the same clean-up
   * for a run whose pull/merge request was merged (its ticket is done in the base branch); the
   * request and the pushed branch on the forge are not touched.
   */
  async discard(id: string, as: "discarded" | "delivered" = "discarded"): Promise<void> {
    const run = this.runs.get(id);
    if (!run) return;
    const s = run.state;
    if (s.status === "running" || s.status === "waiting") throw new Error("Cancel active runs first (x)");
    if (!this.options.noGit) {
      await gitOps.removeWorktree(this.repo, s.worktree, s.branch, true);
      await gitOps.deleteTags(this.repo, `run/${s.id}/`).catch(() => []);
    }
    s.merged = true; // no longer shown
    s.closed = as;
    this.persistNow(s);
    this.runs.delete(id);
    this.notify();
  }

  /** On quit: cancel active runs and save them as interrupted */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const timer of this.persistTimers.values()) clearTimeout(timer);
    this.persistTimers.clear();
    const active = [...this.runs.values()].filter((r) => r.state.status === "running" || r.state.status === "waiting");
    await Promise.all(active.map((r) => r.runner?.cancel()));
    for (const r of this.runs.values()) {
      if (active.includes(r)) markInterrupted(r.state);
      this.persistNow(r.state);
    }
    this.unlock();
  }
}
