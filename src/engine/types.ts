// State of a run and the interface to the executors (pi, shell, git).

import type { Outcome } from "../workflow/routing.ts";

export type RunStatus = "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted";

/** Phase of a node for the board column (node attribute phase, pi-fab extension) */
export type Phase = "plan" | "work" | "verify";
export const PHASES: ReadonlySet<string> = new Set<Phase>(["plan", "work", "verify"]);

export type StageStatus = Outcome | "running" | "waiting" | "cancelled";

export interface StageRecord {
  nodeId: string;
  type: string;
  label: string;
  visit: number;
  status: StageStatus;
  startedAt: number;
  endedAt?: number;
  model?: string;
  /** Short summary for the detail view (e.g. "exit 1", "[A] Accept") */
  summary?: string;
  /** Reason for the edge choice, e.g. "condition outcome=succeeded" */
  route?: string;
  next?: string;
  error?: string;
  attempts?: number;
}

export interface QuestionOption {
  key?: string;
  text: string;
  /** Value returned when selected */
  value: string;
}

export interface PendingQuestion {
  id: string;
  /** gate = human node of the workflow, extension = dialog of a pi extension */
  kind: "gate" | "extension";
  nodeId: string;
  title: string;
  message?: string;
  /** Output of the previous stage that helps with the decision */
  details?: string;
  /** What details is: an agent's response (Markdown) or a command's output (plain text) */
  detailsFormat?: "markdown" | "text";
  options: QuestionOption[];
  freeform: boolean;
  method?: UiRequest["method"];
  createdAt: number;
}

export interface QuestionAnswer {
  /** Selected option (value) */
  value?: string;
  /** Free text or note */
  text?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface RunStats {
  tokens: number;
  cost: number;
}

export interface DiffStat {
  files: number;
  added: number;
  removed: number;
}

export interface RunState {
  id: string;
  title: string;
  workflowPath: string;
  workflowName: string;
  repo: string;
  repoName: string;
  worktree: string;
  branch: string;
  baseBranch: string;
  inputs: Record<string, string>;
  goal: string;
  status: RunStatus;
  currentNode?: string;
  /** Current node type, for the column mapping */
  currentType?: string;
  /** phase attribute of the current node (plan, work, verify), if set */
  currentPhase?: Phase;
  /** true once the first verify node ran: phase="verify", or a command node without phase */
  verifyStarted: boolean;
  history: StageRecord[];
  visits: Record<string, number>;
  context: Record<string, unknown>;
  pending?: PendingQuestion;
  stats: RunStats;
  diff?: DiffStat;
  model?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  /** Off the board: merged with m, discarded with d, or done after its request was merged */
  merged?: boolean;
  /** How the run left the board (older run files only have merged) */
  closed?: "merged" | "discarded" | "delivered";
  /** Thread sessions (thread_id + fidelity=full), so a run can continue after a restart */
  threads?: Record<string, ThreadInfo>;
  /** Number of resumes after interruption or cancellation */
  resumes?: number;
  /** Time budget in ms (graph attribute budget, changeable while running) */
  budgetMs?: number;
  /** Net runtime so far in ms, excluding pauses between interruption and resume */
  activeMs?: number;
  /** Start of the current running phase (not meaningful when persisted, set on start) */
  activeSince?: number;
  /** Soft stop: stop after the current version */
  stopRequested?: boolean;
  /** Published versions (nodes with version=true) */
  versions?: VersionRecord[];
  /**
   * How the run branch stands against its base, checked by the board for finished runs (not
   * persisted meaning: refreshed after every merge): commits of the base it lacks, and the files
   * that would conflict. behind > 0 means m first brings the run up to date (u).
   */
  baseStatus?: { behind: number; conflicts: string[]; checkedAt: number };
}

export interface VersionRecord {
  n: number;
  tag: string;
  commit: string;
  nodeId: string;
  at: number;
  /** Net runtime at publication */
  elapsedMs: number;
}

export interface ThreadInfo {
  /** pi's session file, for `pi --session` */
  sessionFile?: string;
  /** Index in history of this thread's last stage */
  lastIndex: number;
}

export type LogKind = "text" | "thinking" | "tool" | "tool_end" | "info" | "error" | "user" | "command";

export interface LogEntry {
  t: number;
  nodeId: string;
  kind: LogKind;
  text: string;
  /** For text deltas: append to the previous entry of the same kind */
  append?: boolean;
}

export interface UiRequest {
  id: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export interface UiResponse {
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export interface LlmSessionOptions {
  runId: string;
  nodeId: string;
  kind: "agent" | "prompt";
  cwd: string;
  model?: string;
  provider?: string;
  thinking?: string;
  /** Additional pi arguments for extensions, skills and MCP (see workflow/pi-resources.ts) */
  resourceArgs?: string[];
  /** Continue an existing session (after a restart) */
  resumeSessionFile?: string;
  /** Additional environment variables for the pi process (PI_FAB_RUN_ID, PI_FAB_BASE_BRANCH, …) */
  env?: Record<string, string>;
  sessionName: string;
  onLog: (entry: Omit<LogEntry, "t" | "nodeId">) => void;
  onStats: (stats: RunStats) => void;
  onUiRequest: (request: UiRequest) => Promise<UiResponse>;
}

export interface LlmResult {
  text: string;
  aborted: boolean;
}

/**
 * The model call itself failed (auth, quota, unknown model …), not the work of the stage.
 * Routing on_failure does not help here, so the run stops after the node's retries.
 */
export class ModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelError";
  }
}

export interface LlmSession {
  /** File where the agent stores the session (if known) */
  readonly sessionFile?: string;
  /** true if a saved session was actually continued */
  readonly resumed?: boolean;
  prompt(text: string): Promise<LlmResult>;
  steer(text: string): Promise<void>;
  followUp(text: string): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
}

export interface CommandOptions {
  cwd: string;
  script: string;
  language: "shell" | "python";
  timeoutMs?: number;
  /** Additional environment variables (PI_FAB_RUN_ID, PI_FAB_BASE_BRANCH, …) */
  env?: Record<string, string>;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
}

export interface CommandResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
}

export interface Executors {
  openSession(options: LlmSessionOptions): Promise<LlmSession>;
  runCommand(options: CommandOptions): Promise<CommandResult>;
  /** Commit all changes in the worktree; true if something was committed */
  checkpoint?(cwd: string, message: string): Promise<boolean>;
  /** Set an annotated tag on HEAD; returns the commit (SHA) */
  tag?(cwd: string, name: string, message: string): Promise<string>;
  /** Current commit (SHA) in the worktree */
  head?(cwd: string): Promise<string>;
}
