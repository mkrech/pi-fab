// Backlog: tickets as Markdown files in the repo, as Matt Pocock's /to-tickets skill writes them for
// the local tracker: .scratch/<feature>/issues/<NN>-<slug>.md, one ticket per file, numbered in
// dependency order. Each file has a "# NN: Title" heading, a "Blocked by:" line and a "Status:"
// line (bold or plain), and acceptance criteria as task-list items.
//
// The board only reads them. A ticket is open until its Status says it is done; it is blocked while
// a ticket it names under "Blocked by" is open. Tickets the main checkout has not committed are
// marked: runs work in worktrees and see only committed files.

import { execFile } from "node:child_process";
import type { RunState } from "../engine/types.ts";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const BACKLOG_DIR = ".scratch";
/** Workflow (graph name) that s on a ticket preselects; its ticket field gets the ticket's path */
export const TICKET_WORKFLOW = "ImplementTicket";
/** Larger files are not tickets (or not ones the board should parse every few seconds) */
const MAX_TICKET_BYTES = 256 * 1024;
const REFRESH_MS = 2000;

/** Status strings of the skills' triage roles and of /wayfinder */
export const DONE_STATUSES: ReadonlySet<string> = new Set(["resolved", "done", "closed", "wontfix"]);

export type TicketState =
  /** ready-for-agent and nothing blocks it */
  | "ready"
  /** a ticket it depends on is still open */
  | "blocked"
  /** ready-for-human, needs-info, needs-triage, claimed or another status: not for an agent now */
  | "waiting";

export interface Ticket {
  /** "<feature>/<NN>", unique in the repo */
  id: string;
  feature: string;
  /** Number as written in the file name, e.g. "03" */
  number: string;
  title: string;
  /** Status as written, lowercase, e.g. "ready-for-agent"; "" if the file has none */
  status: string;
  /** Numbers of the tickets it depends on, resolved from numbers or titles */
  blockedBy: string[];
  /** Blockers that are still open (numbers) */
  openBlockers: string[];
  state: TicketState;
  criteria: { done: number; total: number };
  /** Path relative to the repo */
  path: string;
  /** Full text (Markdown) */
  text: string;
  /** Not committed in the main checkout (new or changed) */
  uncommitted: boolean;
  /** Problems while reading it, e.g. an unknown blocker */
  warnings: string[];
}

/** What one file says, before blockers are resolved against the other tickets */
export interface ParsedTicket {
  number: string;
  title: string;
  status: string;
  /** The parts of the Blocked by line, unresolved ("01", "Setup CLI", …); [] for none */
  blockedByRaw: string[];
  criteria: { done: number; total: number };
}

/** Value of a "Key: value" line, also written **Key:** value or **Key**: value; undefined if absent */
function field(text: string, key: string): string | undefined {
  const re = new RegExp(`^[ \\t>*_-]*\\**${key}\\**[ \\t]*:\\**[ \\t]*(.*)$`, "im");
  const m = re.exec(text);
  return m ? m[1]!.replace(/\*\*|__/g, "").trim() : undefined;
}

/** Parse one ticket file. `fileNumber` is the NN of the file name, which wins over the heading's */
export function parseTicket(text: string, fileNumber: string, fallbackTitle: string): ParsedTicket {
  const heading = /^#[ \t]+(.+)$/m.exec(text)?.[1]?.trim() ?? "";
  const title = heading.replace(/^#?\d+[ \t]*[:.)–-][ \t]*/, "").trim() || fallbackTitle;
  const status = (field(text, "Status") ?? "").split(/[\s,;]+/)[0]!.toLowerCase().replace(/[`*]/g, "");

  const blockedLine = field(text, "Blocked by") ?? "";
  const blockedByRaw = /^(none|nothing|-|–|n\/a)\b/i.test(blockedLine) || blockedLine === ""
    ? []
    : blockedLine
        .replace(/\(.*?\)/g, "")
        .split(/\s*(?:,|;|\band\b|&|\+)\s*/i)
        .map((p) => p.trim().replace(/^#/, ""))
        .filter(Boolean);

  const done = (text.match(/^[ \t]*[-*+][ \t]+\[[xX]\]/gm) ?? []).length;
  const open = (text.match(/^[ \t]*[-*+][ \t]+\[ \]/gm) ?? []).length;
  return { number: fileNumber, title, status, blockedByRaw, criteria: { done, total: done + open } };
}

/** Normalised ticket number: "3", "03", "#03" → "03" style of the feature (two digits at least) */
function normNumber(n: string): string {
  const digits = n.replace(/^0+(?=\d)/, "");
  return digits.padStart(2, "0");
}

/**
 * Resolve blockers within each feature and derive the state. A blocker is a number ("02", "#2",
 * "02: Title") or a title; one that matches no ticket is reported as a warning and blocks.
 */
export function resolveTickets(
  files: { feature: string; parsed: ParsedTicket; path: string; text: string; uncommitted: boolean; warnings?: string[] }[],
): Ticket[] {
  const byFeature = new Map<string, typeof files>();
  for (const f of files) byFeature.set(f.feature, [...(byFeature.get(f.feature) ?? []), f]);

  const tickets: Ticket[] = [];
  for (const [feature, list] of byFeature) {
    const byNumber = new Map(list.map((f) => [normNumber(f.parsed.number), f]));
    for (const f of list) {
      const warnings = [...(f.warnings ?? [])];
      const blockedBy: string[] = [];
      for (const raw of f.parsed.blockedByRaw) {
        const num = /^(\d{1,4})\b/.exec(raw)?.[1];
        let target = num ? byNumber.get(normNumber(num)) : undefined;
        if (!target) {
          const name = raw.replace(/^\d+[ \t]*[:.)–-]?[ \t]*/, "").toLowerCase();
          if (name) target = list.find((o) => o !== f && o.parsed.title.toLowerCase() === name);
        }
        if (target) blockedBy.push(normNumber(target.parsed.number));
        else {
          warnings.push(`unknown blocker "${raw}"`);
          blockedBy.push(raw);
        }
      }
      const openBlockers = blockedBy.filter((n) => {
        const t = byNumber.get(n);
        return !t || !DONE_STATUSES.has(t.parsed.status);
      });
      const state: TicketState = openBlockers.length > 0 ? "blocked" : f.parsed.status === "ready-for-agent" ? "ready" : "waiting";
      if (!f.parsed.status) warnings.push("no Status line");
      tickets.push({
        id: `${feature}/${normNumber(f.parsed.number)}`,
        feature,
        number: normNumber(f.parsed.number),
        title: f.parsed.title,
        status: f.parsed.status,
        blockedBy,
        openBlockers,
        state,
        criteria: f.parsed.criteria,
        path: f.path,
        text: f.text,
        uncommitted: f.uncommitted,
        warnings,
      });
    }
  }
  return tickets;
}

/**
 * The run working on a ticket: one not yet merged whose ticket field is the ticket's path. The
 * newest one if there are several (a discarded run leaves the board, so it no longer counts).
 */
export function runForTicket(ticket: Ticket, runs: readonly RunState[]): RunState | undefined {
  return runs.filter((r) => !r.merged && r.inputs.ticket === ticket.path).sort((a, b) => b.createdAt - a.createdAt)[0];
}

/** Why s cannot start a run for this ticket (undefined: it can) */
export function ticketStartBlocker(ticket: Ticket, runs: readonly RunState[]): string | undefined {
  const run = runForTicket(ticket, runs);
  if (run) return `Ticket ${ticket.number} already has run ${run.id} (${run.status}); discard it with d to start again`;
  if (ticket.uncommitted) return `Ticket ${ticket.number} is not committed: runs see only committed files. Commit ${ticket.path} first`;
  if (ticket.state === "blocked") return `Ticket ${ticket.number} is blocked by ${ticket.openBlockers.join(", ")}: merge those first`;
  if (ticket.state === "waiting") return `Ticket ${ticket.number} is ${ticket.status || "without a Status"}, not ready-for-agent`;
  return undefined;
}

/** Open tickets in board order: ready first, then waiting, then blocked; within that by feature and number */
export function openTickets(tickets: readonly Ticket[]): Ticket[] {
  const rank: Record<TicketState, number> = { ready: 0, waiting: 1, blocked: 2 };
  return tickets
    .filter((t) => !DONE_STATUSES.has(t.status))
    .sort((a, b) => rank[a.state] - rank[b.state] || a.feature.localeCompare(b.feature) || a.number.localeCompare(b.number));
}

/** Ticket files under <repo>/.scratch/<feature>/issues/ (NN-slug.md) */
export function ticketFiles(repo: string): { feature: string; number: string; slug: string; path: string }[] {
  const root = join(repo, BACKLOG_DIR);
  if (!existsSync(root)) return [];
  const out: { feature: string; number: string; slug: string; path: string }[] = [];
  for (const feature of safeReaddir(root)) {
    const issues = join(root, feature, "issues");
    for (const file of safeReaddir(issues)) {
      const m = /^(\d{1,4})[-_ ]?(.*)\.md$/i.exec(file);
      if (!m) continue;
      out.push({ feature, number: m[1]!, slug: m[2]!, path: join(issues, file) });
    }
  }
  return out;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => !f.startsWith("."));
  } catch {
    return [];
  }
}

/** Paths under .scratch that are new or changed in the main checkout (git status), relative to the repo */
function uncommittedPaths(repo: string): Promise<Set<string>> {
  return new Promise((resolve) => {
    execFile("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", BACKLOG_DIR], { cwd: repo }, (err, stdout) => {
      if (err) return resolve(new Set());
      const paths = new Set<string>();
      const entries = stdout.split("\0");
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        if (e.length < 4) continue;
        paths.add(e.slice(3));
        // renames carry the old path as the next entry
        if (e[0] === "R" || e[0] === "C") i++;
      }
      resolve(paths);
    });
  });
}

/** Read every ticket of a repo now. `noGit` (demo): everything counts as committed */
export async function loadTickets(repo: string, options: { noGit?: boolean } = {}): Promise<Ticket[]> {
  const dirty = options.noGit ? new Set<string>() : await uncommittedPaths(repo);
  const files = ticketFiles(repo).flatMap((f) => {
    const path = relative(repo, f.path);
    try {
      if (statSync(f.path).size > MAX_TICKET_BYTES) {
        return [{ feature: f.feature, parsed: parseTicket("", f.number, f.slug), path, text: "", uncommitted: dirty.has(path), warnings: ["file too large"] }];
      }
      const text = readFileSync(f.path, "utf8");
      return [{ feature: f.feature, parsed: parseTicket(text, f.number, f.slug.replace(/[-_]/g, " ")), path, text, uncommitted: dirty.has(path) }];
    } catch {
      return [];
    }
  });
  return resolveTickets(files);
}

/** The backlog of one repo, read again at most every REFRESH_MS when the board asks for it */
export class Backlog {
  private readonly repo: string;
  private readonly noGit: boolean;
  private current: Ticket[] = [];
  private loadedAt = 0;
  private loading: Promise<void> | undefined;

  constructor(repo: string, options: { noGit?: boolean } = {}) {
    this.repo = repo;
    this.noGit = options.noGit ?? false;
  }

  /** All tickets read so far, done ones included */
  all(): Ticket[] {
    return this.current;
  }

  /** Open tickets in board order */
  open(): Ticket[] {
    return openTickets(this.current);
  }

  get(id: string): Ticket | undefined {
    return this.current.find((t) => t.id === id);
  }

  /** Read again if the last read is older than REFRESH_MS; onChange after a read that changed something */
  refreshIfStale(onChange?: () => void): void {
    if (this.loading || Date.now() - this.loadedAt < REFRESH_MS) return;
    void this.refresh().then((changed) => {
      if (changed) onChange?.();
    });
  }

  /** Read now; true if the tickets changed */
  async refresh(): Promise<boolean> {
    if (this.loading) {
      await this.loading;
      return false;
    }
    let changed = false;
    this.loading = (async () => {
      try {
        const next = await loadTickets(this.repo, { noGit: this.noGit });
        changed = JSON.stringify(next) !== JSON.stringify(this.current);
        this.current = next;
      } finally {
        this.loadedAt = Date.now();
      }
    })();
    try {
      await this.loading;
    } finally {
      this.loading = undefined;
    }
    return changed;
  }
}
