// Control protocol: a running pi-fab serves its RunManager on a Unix socket, so other programs
// (the pi extension in extension/) can read the board and act on it.
//
// Framing: one JSON object per line, both directions.
//   request   {"id": 1, "method": "list", "params": {...}}
//   response  {"id": 1, "result": ...}  or  {"id": 1, "error": {"message": "..."}}
//   event     {"event": "runs", "runs": [...]}   (after "subscribe", on every change)
//
// The daemon (pi-fab serve) also serves the board itself to its TUI (RemoteBoard): the full run
// states after "subscribe_board" ("board" events), a run's live log after "watch_log" ("log"
// events), and the Board methods in BOARD_CALLS through "call".
//
// Sockets live in one directory for all boards (default ~/.pi-fab/boards, PI_FAB_SOCKET_DIR),
// one per repo, so a client finds every running board by listing it. Directory 0700, socket 0600.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { DONE_STATUSES, runForTicket, type Ticket } from "../board/backlog.ts";
import { columnFor, type Column } from "../board/columns.ts";
import { prUrlOf } from "../engine/state.ts";
import type { LogEntry, PendingQuestion, RunState } from "../engine/types.ts";
import type { ModelCheckState } from "../board/manager.ts";

export const PROTOCOL_VERSION = 2;

/** Longest stage output sent along with a question; the board keeps the full text */
const MAX_DETAILS = 4000;

export function socketDir(): string {
  return process.env.PI_FAB_SOCKET_DIR || join(homedir(), ".pi-fab", "boards");
}

/** Socket of the board for a repo: readable name plus a hash of the full path */
export function socketPath(repo: string, dir = socketDir()): string {
  const name = basename(repo).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 24) || "repo";
  const hash = createHash("sha256").update(repo).digest("hex").slice(0, 10);
  return join(dir, `${name}-${hash}.sock`);
}

export interface BoardInfo {
  protocol: number;
  repo: string;
  repoName: string;
  pid: number;
  startedAt: number;
  demo: boolean;
  /** pi-fab version of the serving process (since protocol 2) */
  version?: string;
  /** Served by a daemon (pi-fab serve) that a TUI connects to, not by a TUI (since protocol 2) */
  daemon?: boolean;
}

/**
 * Names that tell the boards apart, by repo path: the repo name, and for repos with the same name as
 * many parent directories as it takes (work/app, private/app). Demo boards are "demo", "demo 2", …
 * in the order they started. A board's name can change when another board with its name starts.
 */
export function boardLabels(boards: readonly BoardInfo[]): Map<string, string> {
  const labels = new Map<string, string>();
  const demos = boards.filter((b) => b.demo).sort((a, b) => a.startedAt - b.startedAt || a.repo.localeCompare(b.repo));
  demos.forEach((b, i) => labels.set(b.repo, i === 0 ? "demo" : `demo ${i + 1}`));
  const taken = new Set(labels.values());

  const real = boards.filter((b) => !b.demo);
  const segments = new Map(real.map((b) => [b.repo, b.repo.split("/").filter(Boolean)]));
  const depth = new Map(real.map((b) => [b.repo, 1]));
  const label = (b: BoardInfo) => segments.get(b.repo)!.slice(-depth.get(b.repo)!).join("/") || b.repo;
  for (;;) {
    const count = new Map<string, number>();
    for (const b of real) count.set(label(b), (count.get(label(b)) ?? 0) + 1);
    const clashing = real.filter((b) => count.get(label(b))! > 1 || taken.has(label(b)));
    let grew = false;
    for (const b of clashing) {
      if (depth.get(b.repo)! < segments.get(b.repo)!.length) {
        depth.set(b.repo, depth.get(b.repo)! + 1);
        grew = true;
      }
    }
    if (!grew) break;
  }
  for (const b of real) labels.set(b.repo, label(b));
  return labels;
}

/** Does query name this board? Its name (see boardLabels), repo name, full path or the end of the path */
export function matchesBoard(info: BoardInfo, label: string, query: string): boolean {
  const q = query.trim().replace(/\/+$/, "").toLowerCase();
  if (!q) return false;
  const repo = info.repo.toLowerCase();
  return label.toLowerCase() === q || info.repoName.toLowerCase() === q || repo === q || repo.endsWith(`/${q}`);
}

export interface QuestionSummary {
  id: string;
  kind: PendingQuestion["kind"];
  method?: PendingQuestion["method"];
  title: string;
  message?: string;
  /** Output of the previous stage, cut to MAX_DETAILS characters */
  details?: string;
  options: { key?: string; text: string }[];
  /** A free-text answer is accepted (instead of or in addition to the options) */
  freeform: boolean;
  createdAt: number;
}

export interface RunSummary {
  id: string;
  title: string;
  repoName: string;
  workflow: string;
  status: RunState["status"];
  column: Column;
  node?: string;
  question?: QuestionSummary;
  error?: string;
  cost: number;
  tokens: number;
  diff?: { files: number; added: number; removed: number };
  prUrl?: string;
  /** Base branch moved since the run started: commits it lacks and files that would conflict */
  base?: { branch: string; behind: number; conflicts: string[] };
  createdAt: number;
  updatedAt: number;
}

export function summarizeRun(s: RunState): RunSummary {
  const summary: RunSummary = {
    id: s.id,
    title: s.title,
    repoName: s.repoName,
    workflow: s.workflowName,
    status: s.status,
    column: columnFor(s),
    cost: s.stats.cost,
    tokens: s.stats.tokens,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
  if (s.currentNode) summary.node = s.currentNode;
  if (s.error) summary.error = s.error;
  if (s.diff) summary.diff = { ...s.diff };
  const pr = prUrlOf(s);
  if (pr) summary.prUrl = pr;
  if (s.baseStatus && s.baseStatus.behind > 0) summary.base = { branch: s.baseBranch, behind: s.baseStatus.behind, conflicts: [...s.baseStatus.conflicts] };
  const q = s.pending;
  if (q) {
    summary.question = {
      id: q.id,
      kind: q.kind,
      title: q.title,
      options: q.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text })),
      freeform: q.freeform,
      createdAt: q.createdAt,
    };
    if (q.method) summary.question.method = q.method;
    if (q.message) summary.question.message = q.message;
    if (q.details) summary.question.details = q.details.length > MAX_DETAILS ? `${q.details.slice(0, MAX_DETAILS)}\n… (cut)` : q.details;
  }
  return summary;
}

export interface TicketSummary {
  /** "<feature>/<NN>" */
  id: string;
  feature: string;
  number: string;
  title: string;
  status: string;
  state: Ticket["state"];
  /** Open blockers (numbers) */
  blockedBy: string[];
  criteria: { done: number; total: number };
  path: string;
  uncommitted: boolean;
  warnings: string[];
  /** Run working on it, if any */
  run?: { id: string; status: RunState["status"] };
  /** Why it cannot be started now; undefined: it can */
  startBlocker?: string;
  /** Full text, only when asked for one ticket */
  text?: string;
}

export function summarizeTicket(t: Ticket, runs: readonly RunState[], startBlocker: string | undefined, withText = false): TicketSummary {
  const run = runForTicket(t, runs);
  return {
    id: t.id,
    feature: t.feature,
    number: t.number,
    title: t.title,
    status: t.status,
    state: t.state,
    blockedBy: t.openBlockers,
    criteria: { ...t.criteria },
    path: t.path,
    uncommitted: t.uncommitted,
    warnings: [...t.warnings],
    ...(run ? { run: { id: run.id, status: run.status } } : {}),
    ...(startBlocker ? { startBlocker } : {}),
    ...(withText ? { text: t.text } : {}),
  };
}

export { DONE_STATUSES };

export interface StartTicketParams {
  /** Ticket id "<feature>/<NN>", or its path relative to the repo */
  ticket: string;
}

/** A new backlog ticket, as n on the board writes it */
export interface CreateTicketParams {
  title: string;
  /** Feature folder under .scratch; default: the most recently changed one, else "backlog" */
  feature?: string;
  /** "What to build"; the title when missing */
  what?: string;
  /** Acceptance criteria, one per entry */
  criteria?: string[];
  /** Numbers of the tickets of the same feature it depends on */
  blockedBy?: string[];
}

export interface CreateTicketResult {
  ticket: TicketSummary;
  /** Committed in the main checkout; otherwise why not */
  committed: boolean;
  notCommittedReason?: string;
}

export interface AnswerParams {
  run: string;
  /** Option: shortcut key ("A"), text ("Accept") or full label ("[A] Accept"), case-insensitive */
  choice?: string;
  /** Free text, or a note along with the choice */
  text?: string;
  /** Only answer if this is still the open question (guards against answering a newer one) */
  question?: string;
}

export type Request =
  | { id: number; method: "hello"; params?: undefined }
  | { id: number; method: "list"; params?: undefined }
  | { id: number; method: "subscribe"; params?: undefined }
  | { id: number; method: "answer"; params: AnswerParams }
  | { id: number; method: "backlog"; params?: { ticket?: string } }
  | { id: number; method: "start_ticket"; params: StartTicketParams }
  | { id: number; method: "create_ticket"; params: CreateTicketParams };

/** Board methods a TUI may call on the daemon ("call", params {name, args}) */
export const BOARD_CALLS = [
  "checkAllModels",
  "createRun",
  "answer",
  "steer",
  "cancel",
  "requestStop",
  "setBudget",
  "resumable",
  "resumeBlocker",
  "resume",
  "updateBlocker",
  "update",
  "deliverBlocker",
  "deliver",
  "mergeBlocker",
  "needsUpdate",
  "merge",
  "discard",
  "diff",
] as const;
export type BoardCall = (typeof BOARD_CALLS)[number];

/**
 * The board for a TUI: run states that changed since the last event (all of them in the first
 * one after subscribe_board), the ids of all runs in order (runs not listed are gone), the model
 * check and the runs whose agent can be steered right now.
 */
export interface BoardEvent {
  event: "board";
  ids: string[];
  changed: RunState[];
  models: ModelCheckState;
  steerable: string[];
}

/**
 * New log of a watched run: entries from index start on (counted since the run's first entry,
 * dropped ones included) replace what the client has from there; the last one may have grown.
 */
export interface LogEvent {
  event: "log";
  run: string;
  start: number;
  entries: LogEntry[];
}

export type Response = { id: number; result: unknown } | { id: number; error: { message: string } };

export interface RunsEvent {
  event: "runs";
  runs: RunSummary[];
}

/** Splits a byte stream into JSON lines; calls onMessage per complete line */
export function lineReader(onMessage: (msg: unknown) => void, onError: (err: Error) => void): (chunk: Buffer | string) => void {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString();
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (err) {
        onError(err as Error);
      }
    }
  };
}
