// Creating backlog tickets on the board (key n): the file, its number, the commit, the dialog.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { stripTerminalSequences, type Terminal, type TUI } from "@earendil-works/pi-tui";
import { Backlog, loadTickets, parseTicket } from "../src/board/backlog.ts";
import { RunManager } from "../src/board/manager.ts";
import { DEFAULT_FEATURE, createTicket, featureSlug, nextNumber, parseBlockers, splitList, ticketFeatures, ticketMarkdown, titleSlug } from "../src/board/new-ticket.ts";
import { BoardApp } from "../src/tui/app.ts";
import { NewTicketDialog, type NewTicketRequest } from "../src/tui/dialogs.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const strip = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");

function repo(files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-new-ticket-")));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "me@example.com");
  git(root, "config", "user.name", "Me");
  for (const [path, text] of Object.entries({ "README.md": "x\n", ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  return root;
}

const OLD = "# 05: Old\n\n**Blocked by:** None\n\n**Status:** resolved\n";

describe("ticket files", () => {
  it("writes the /to-tickets format, which the board and the skills read", () => {
    const text = ticketMarkdown("06", { feature: "calc-cli", title: "Power operation", what: "calc power 2 3 prints 8", criteria: ["2^3 is 8", "negative exponents"], blockedBy: ["03"] });
    assert.equal(
      text,
      "# 06: Power operation\n\n**What to build:** calc power 2 3 prints 8\n\n**Blocked by:** 03\n\n**Status:** ready-for-agent\n\n- [ ] 2^3 is 8\n- [ ] negative exponents\n",
    );
    const parsed = parseTicket(text, "06", "");
    assert.deepEqual(parsed, { number: "06", title: "Power operation", status: "ready-for-agent", blockedByRaw: ["03"], criteria: { done: 0, total: 2 } });
  });

  it("without what, criteria and blockers: the title, None, no list", () => {
    const text = ticketMarkdown("01", { feature: "x", title: "Readme" });
    assert.match(text, /\*\*What to build:\*\* Readme/);
    assert.match(text, /\*\*Blocked by:\*\* None \(can start immediately\)/);
    assert.doesNotMatch(text, /- \[ \]/);
  });

  it("slugs, lists and blockers", () => {
    assert.equal(titleSlug("Power operation (x^y) für Zahlen"), "power-operation-x-y-fur-zahlen");
    assert.equal(titleSlug("!!!"), "ticket");
    assert.equal(featureSlug("Calc CLI"), "calc-cli");
    assert.equal(featureSlug("  "), DEFAULT_FEATURE);
    assert.deepEqual(splitList("a; b ;; c"), ["a", "b", "c"]);
    assert.deepEqual(parseBlockers("3, #04 and 12"), ["03", "04", "12"]);
    assert.deepEqual(parseBlockers(""), []);
  });

  it("numbers after the highest ticket of the feature, and orders features by their last change", () => {
    const root = repo({ ".scratch/calc-cli/issues/05-old.md": OLD, ".scratch/calc-cli/issues/02-b.md": OLD, ".scratch/web/issues/01-a.md": OLD });
    assert.equal(nextNumber(root, "calc-cli"), "06");
    assert.equal(nextNumber(root, "web"), "02");
    assert.equal(nextNumber(root, "new"), "01");
    writeFileSync(join(root, ".scratch/web/issues/01-a.md"), OLD + "\n");
    assert.deepEqual(ticketFeatures(root), ["web", "calc-cli"]);
    assert.deepEqual(ticketFeatures(repo()), []);
  });
});

describe("createTicket", () => {
  it("writes the next ticket of the feature and commits only that file, with the configured author", async () => {
    const root = repo({ ".scratch/calc-cli/issues/05-old.md": OLD, "src.py": "a\n" });
    // the person's own work in progress stays as it is: changed, staged and untracked
    writeFileSync(join(root, "src.py"), "changed\n");
    writeFileSync(join(root, "staged.txt"), "staged\n");
    git(root, "add", "staged.txt");
    writeFileSync(join(root, "untracked.txt"), "u\n");

    const created = await createTicket(root, { feature: "calc-cli", title: "Power operation", criteria: ["2^3 is 8"] });
    assert.deepEqual(created, { id: "calc-cli/06", path: ".scratch/calc-cli/issues/06-power-operation.md", number: "06", committed: true });
    assert.equal(git(root, "log", "-1", "--format=%s|%an"), "pi-board: add ticket calc-cli/06: Power operation|Me");
    assert.equal(git(root, "show", "--name-only", "--format=", "HEAD"), ".scratch/calc-cli/issues/06-power-operation.md");
    const status = git(root, "status", "--porcelain").split("\n").sort();
    assert.deepEqual(status, ["?? untracked.txt", "A  staged.txt", "M src.py"], "the person's changes are untouched, staged.txt still staged");

    const [t] = (await loadTickets(root)).filter((x) => x.id === "calc-cli/06");
    assert.equal(t!.state, "ready");
    assert.equal(t!.uncommitted, false);
  });

  it("creates a new feature folder, and the backlog default when the repo has none", async () => {
    const root = repo();
    const a = await createTicket(root, { feature: "Calc CLI", title: "First" });
    assert.equal(a.id, "calc-cli/01");
    const b = await createTicket(root, { feature: DEFAULT_FEATURE, title: "Other" });
    assert.equal(b.path, ".scratch/backlog/issues/01-other.md");
  });

  it("blocked by an open ticket: the new ticket is blocked", async () => {
    const root = repo({ ".scratch/calc-cli/issues/01-a.md": "# 01: A\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n" });
    await createTicket(root, { feature: "calc-cli", title: "B", blockedBy: ["01"] });
    const t = (await loadTickets(root)).find((x) => x.id === "calc-cli/02")!;
    assert.equal(t.state, "blocked");
    assert.deepEqual(t.openBlockers, ["01"]);
  });

  it("does not commit while a merge is in progress, and says so", async () => {
    const root = repo({ "f.txt": "base\n" });
    git(root, "checkout", "-q", "-b", "other");
    writeFileSync(join(root, "f.txt"), "other\n");
    git(root, "commit", "-qam", "other");
    git(root, "checkout", "-q", "main");
    writeFileSync(join(root, "f.txt"), "main\n");
    git(root, "commit", "-qam", "main");
    assert.throws(() => git(root, "merge", "other"));
    const head = git(root, "rev-parse", "HEAD");
    const created = await createTicket(root, { feature: "x", title: "During merge" });
    assert.equal(created.committed, false);
    assert.match(created.notCommittedReason!, /a merge is in progress in the main checkout; commit \.scratch\/x\/issues\/01-during-merge\.md yourself/);
    assert.equal(git(root, "rev-parse", "HEAD"), head);
    git(root, "merge", "--abort");
  });

  it("refuses an empty title", async () => {
    await assert.rejects(createTicket(repo(), { feature: "x", title: "  " }), /needs a title/);
  });
});

describe("New ticket dialog", () => {
  const type = (d: NewTicketDialog, text: string) => {
    for (const ch of text) d.handleInput(ch);
  };

  it("fills the fields, ⏎ through them and creates on the last; ctrl+s creates and starts", () => {
    const got: NewTicketRequest[] = [];
    const d = new NewTicketDialog(["calc-cli", "web"], "calc-cli", (r) => got.push(r), () => {});
    type(d, "Power");
    d.handleInput("\r");
    type(d, "calc power 2 3");
    d.handleInput("\r");
    type(d, "a; b");
    d.handleInput("\r");
    type(d, "03");
    d.handleInput("\r");
    assert.equal(got.length, 0, "on Feature now");
    assert.match(strip(d.render(120)), /Feature\s+◀ calc-cli\s+▶ \(existing\)/);
    d.handleInput("\x1b[C");
    assert.match(strip(d.render(120)), /◀ web\s+▶ \(existing\)/);
    d.handleInput("\r");
    assert.deepEqual(got, [{ feature: "web", title: "Power", what: "calc power 2 3", criteria: "a; b", blockedBy: "03", start: false }]);
    assert.equal(d.isBusy, true);
    d.handleInput("\r");
    assert.equal(got.length, 1, "busy: a second ⏎ creates nothing");
    d.setError("boom");
    d.handleInput("\x13");
    assert.equal(got[1]!.start, true);
  });

  it("needs a title, and marks a new feature name", () => {
    const got: NewTicketRequest[] = [];
    const d = new NewTicketDialog([], "backlog", (r) => got.push(r), () => {});
    d.handleInput("\x13");
    assert.equal(got.length, 0);
    assert.match(strip(d.render(120)), /Please enter a title/);
    type(d, "X");
    for (let i = 0; i < 4; i++) d.handleInput("\t");
    for (let i = 0; i < 7; i++) d.handleInput("\x7f");
    type(d, "docs");
    assert.match(strip(d.render(120)), /Feature\s+◀? ?docs\s+.*\(new\)/);
    assert.match(strip(d.render(120)), /\.scratch\/docs\/issues\/<NN>-<title>\.md/);
  });
});

describe("n on the board", () => {
  it("opens New ticket with the selected ticket's feature, creates and selects the ticket; N opens New run", async () => {
    const root = repo({ ".scratch/web/issues/01-a.md": OLD.replace("05: Old", "01: A").replace("resolved", "ready-for-agent"), ".scratch/calc-cli/issues/01-b.md": OLD.replace("05: Old", "01: B").replace("resolved", "ready-for-agent") });
    const manager = new RunManager({ repo: root, executors: () => ({ openSession: () => new Promise(() => {}), runCommand: async () => ({ exitCode: 0, output: "", timedOut: false }) }) });
    const backlog = new Backlog(root);
    await backlog.refresh();
    const app = new BoardApp({ manager, backlog, tui: { requestRender() {} } as unknown as TUI, terminal: { rows: 40, columns: 160 } as unknown as Terminal, demo: false, onQuit: () => {} });
    app.render(160);
    app.handleInput("\x1b[B"); // second ticket in the backlog: web/01 (calc-cli/01 first)
    app.render(160);
    app.handleInput("n");
    assert.match(strip(app.render(160)), /New ticket[\s\S]*Feature\s+web/);
    for (const ch of "Dark mode") app.handleInput(ch);
    for (let i = 0; i < 5; i++) app.handleInput("\r"); // through the fields, create on Feature
    const start = Date.now();
    while (!backlog.get("web/02") && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 20));
    const screen = strip(app.render(160));
    assert.doesNotMatch(screen, /New ticket/, "the dialog closed");
    assert.match(screen, /Ticket web\/02 created and committed/);
    assert.equal((app as unknown as { selectedId?: string }).selectedId, "web/02");
    assert.match(git(root, "log", "-1", "--format=%s"), /add ticket web\/02: Dark mode/);

    app.handleInput("N");
    assert.match(strip(app.render(160)), /New run/);
  });
});
