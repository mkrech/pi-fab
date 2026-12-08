// Creating a backlog ticket from the board (key n): a Markdown file in the format of Matt Pocock's
// /to-tickets for the local tracker, at the next free number of its feature, committed on its own
// in the main checkout, since runs see only committed files.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { BACKLOG_DIR, ticketFiles } from "./backlog.ts";

const execFileAsync = promisify(execFile);

/** Feature for tickets when the repo has no ticket folder yet */
export const DEFAULT_FEATURE = "backlog";

export interface NewTicket {
  /** Feature folder under .scratch (created if missing) */
  feature: string;
  title: string;
  /** "What to build"; the title when empty */
  what?: string;
  /** Acceptance criteria, one per entry */
  criteria?: string[];
  /** Numbers of the tickets it depends on ("03", "3") */
  blockedBy?: string[];
}

export interface CreatedTicket {
  /** "<feature>/<NN>" */
  id: string;
  /** Path relative to the repo */
  path: string;
  number: string;
  /** Committed in the main checkout; otherwise why not */
  committed: boolean;
  notCommittedReason?: string;
}

/** A feature folder name: lowercase, letters, digits and hyphens */
export function featureSlug(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || DEFAULT_FEATURE
  );
}

/** File name part from the title: "Power operation (x^y)" → "power-operation-x-y" */
export function titleSlug(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "ticket"
  );
}

/** Split "a; b; c" (or lines) into criteria, without empty ones */
export function splitList(text: string): string[] {
  return text
    .split(/\s*[;\n]\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Numbers from "03, 4 and #5" → ["03", "04", "05"] */
export function parseBlockers(text: string): string[] {
  return [...text.matchAll(/\d{1,4}/g)].map((m) => m[0].replace(/^0+(?=\d)/, "").padStart(2, "0"));
}

/** The next free ticket number of a feature, two digits at least */
export function nextNumber(repo: string, feature: string): string {
  const used = ticketFiles(repo)
    .filter((t) => t.feature === feature)
    .map((t) => Number.parseInt(t.number, 10))
    .filter((n) => Number.isFinite(n));
  return String((used.length > 0 ? Math.max(...used) : 0) + 1).padStart(2, "0");
}

/** The ticket text, as /to-tickets writes it for the local tracker */
export function ticketMarkdown(number: string, ticket: NewTicket): string {
  const what = ticket.what?.trim() || ticket.title.trim();
  const blockers = ticket.blockedBy?.length ? ticket.blockedBy.join(", ") : "None (can start immediately)";
  const criteria = (ticket.criteria ?? []).map((c) => `- [ ] ${c}`);
  return [
    `# ${number}: ${ticket.title.trim()}`,
    "",
    `**What to build:** ${what}`,
    "",
    `**Blocked by:** ${blockers}`,
    "",
    "**Status:** ready-for-agent",
    ...(criteria.length > 0 ? ["", ...criteria] : []),
    "",
  ].join("\n");
}

/**
 * Feature folders of the repo's tickets, most recently changed first (the default for a new
 * ticket). [] when the repo has none yet.
 */
export function ticketFeatures(repo: string): string[] {
  const latest = new Map<string, number>();
  for (const t of ticketFiles(repo)) {
    let mtime = 0;
    try {
      mtime = statSync(t.path).mtimeMs;
    } catch {
      // removed meanwhile
    }
    latest.set(t.feature, Math.max(latest.get(t.feature) ?? 0, mtime));
  }
  return [...latest.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([f]) => f);
}

async function git(repo: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: repo });
  return stdout;
}

async function hasAuthor(repo: string): Promise<boolean> {
  try {
    await git(repo, ["config", "user.name"]);
    await git(repo, ["config", "user.email"]);
    return true;
  } catch {
    return false;
  }
}

/** Why the board must not commit in the main checkout now (a merge, rebase, … in progress) */
async function commitBlocker(repo: string): Promise<string | undefined> {
  const gitDir = (await git(repo, ["rev-parse", "--absolute-git-dir"])).trim();
  for (const [file, what] of [
    ["MERGE_HEAD", "a merge"],
    ["rebase-merge", "a rebase"],
    ["rebase-apply", "a rebase"],
    ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"],
  ] as const) {
    if (existsSync(join(gitDir, file))) return `${what} is in progress in the main checkout`;
  }
  return undefined;
}

/**
 * Write the ticket at the next free number of its feature and commit only that file, leaving
 * whatever else is changed or staged in the main checkout alone (git commit --only). With
 * `noGit` (demo), or while a merge or rebase is in progress, the file is written but not committed.
 */
export async function createTicket(repo: string, ticket: NewTicket, options: { noGit?: boolean } = {}): Promise<CreatedTicket> {
  const title = ticket.title.trim();
  if (!title) throw new Error("A ticket needs a title");
  const feature = featureSlug(ticket.feature);
  const dir = join(repo, BACKLOG_DIR, feature, "issues");
  mkdirSync(dir, { recursive: true });
  const number = nextNumber(repo, feature);
  const file = join(dir, `${number}-${titleSlug(title)}.md`);
  if (existsSync(file)) throw new Error(`${relative(repo, file)} exists already`);
  writeFileSync(file, ticketMarkdown(number, { ...ticket, title }), { flag: "wx" });
  const path = relative(repo, file);
  const created = { id: `${feature}/${number}`, path, number };
  if (options.noGit) return { ...created, committed: false, notCommittedReason: "no git in the demo" };

  const blocker = await commitBlocker(repo);
  if (blocker) return { ...created, committed: false, notCommittedReason: `${blocker}; commit ${path} yourself` };
  try {
    await git(repo, ["add", "--", path]);
    // the person's ticket: their configured author; pi-board only as a fallback
    const author = await hasAuthor(repo) ? [] : ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost"];
    await git(repo, [...author, "commit", "-q", "--no-verify", "--only", "-m", `pi-board: add ticket ${feature}/${number}: ${title}`, "--", path]);
    return { ...created, committed: true };
  } catch (err) {
    const message = ((err as { stderr?: string }).stderr || (err as Error).message).trim().split("\n")[0];
    return { ...created, committed: false, notCommittedReason: `git commit failed: ${message}` };
  }
}
