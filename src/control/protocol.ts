// Control protocol: a running pi-board serves its RunManager on a Unix socket, so other programs
// (the pi extension in extension/) can read the board and act on it.
//
// Framing: one JSON object per line, both directions.
//   request   {"id": 1, "method": "list", "params": {...}}
//   response  {"id": 1, "result": ...}  or  {"id": 1, "error": {"message": "..."}}
//   event     {"event": "runs", "runs": [...]}   (after "subscribe", on every change)
//
// Sockets live in one directory for all boards (default ~/.pi-board/boards, PI_BOARD_SOCKET_DIR),
// one per repo, so a client finds every running board by listing it. Directory 0700, socket 0600.

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { columnFor, type Column } from "../board/columns.ts";
import { prUrlOf } from "../engine/state.ts";
import type { PendingQuestion, RunState } from "../engine/types.ts";

export const PROTOCOL_VERSION = 1;

/** Longest stage output sent along with a question; the board keeps the full text */
const MAX_DETAILS = 4000;

export function socketDir(): string {
  return process.env.PI_BOARD_SOCKET_DIR || join(homedir(), ".pi-board", "boards");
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
  | { id: number; method: "answer"; params: AnswerParams };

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
