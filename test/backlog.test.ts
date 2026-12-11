import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { Backlog, DONE_SHOWN, backlogTickets, deliveredTicket, loadTickets, openTickets, parseTicket, ticketStartBlocker } from "../src/board/backlog.ts";
import type { RunState } from "../src/engine/types.ts";
import { CARD_HEIGHT, DONE_CARD_HEIGHT, cardWindow, renderBoard } from "../src/tui/board-view.ts";
import { renderTicket } from "../src/tui/ticket-view.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const strip = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()).join("\n");

/** A ticket file as /to-tickets writes it for the local tracker */
function ticket(n: string, title: string, blockedBy: string, status = "ready-for-agent", criteria = ["- [ ] It works"]): string {
  return `# ${n}: ${title}\n\n**What to build:** ${title} end to end.\n\n**Blocked by:** ${blockedBy}\n\n**Status:** ${status}\n\n${criteria.join("\n")}\n`;
}

function repo(files: Record<string, string>, options: { commit?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-backlog-")));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  if (options.commit !== false) {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "tickets");
  }
  return root;
}

const CALC = {
  ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None (can start immediately)", "ready-for-agent", ["- [x] add", "- [ ] subtract"]),
  ".scratch/calc/issues/02-multiply.md": ticket("02", "Multiply", "01"),
  ".scratch/calc/issues/03-divide-with-error.md": ticket("03", "Divide with clear error", "01, 02"),
  ".scratch/calc/issues/04-cli.md": ticket("04", "CLI", "Multiply", "ready-for-human"),
};

describe("parseTicket", () => {
  it("reads number, title, status, blockers and criteria of a /to-tickets file", () => {
    const t = parseTicket(ticket("03", "Divide with clear error", "01, 02", "ready-for-agent", ["- [x] a", "- [ ] b", "- [X] c"]), "03", "x");
    assert.equal(t.title, "Divide with clear error");
    assert.equal(t.status, "ready-for-agent");
    assert.deepEqual(t.blockedByRaw, ["01", "02"]);
    assert.deepEqual(t.criteria, { done: 2, total: 3 });
  });

  it("takes plain and bold fields, None in its wordings, and numbers with titles", () => {
    assert.deepEqual(parseTicket("# 1: A\nBlocked by: None\nStatus: needs-info", "01", "").blockedByRaw, []);
    assert.deepEqual(parseTicket("# A\n**Blocked by**: None (can start immediately)\n", "01", "").blockedByRaw, []);
    assert.deepEqual(parseTicket("# A\n**Blocked by:** #01 and 02: Multiply; Setup", "05", "").blockedByRaw, ["01", "02: Multiply", "Setup"]);
    assert.equal(parseTicket("# A\nStatus: `Resolved`", "01", "").status, "resolved");
    assert.equal(parseTicket("no heading here", "07", "fallback title").title, "fallback title");
  });
});

describe("loadTickets", () => {
  it("resolves blockers by number and title and derives the state", async () => {
    const tickets = await loadTickets(repo(CALC));
    const by = (n: string) => tickets.find((t) => t.number === n)!;
    assert.equal(by("01").state, "ready");
    assert.equal(by("02").state, "blocked");
    assert.deepEqual(by("02").openBlockers, ["01"]);
    assert.deepEqual(by("03").openBlockers, ["01", "02"]);
    assert.deepEqual(by("04").blockedBy, ["02"], "blocked by a title");
    assert.equal(by("04").state, "blocked", "blocked wins over ready-for-human");
    assert.equal(by("01").id, "calc/01");
    assert.equal(by("01").path, ".scratch/calc/issues/01-add-and-subtract.md");
    assert.ok(tickets.every((t) => !t.uncommitted && t.warnings.length === 0));
  });

  it("frees a ticket once its blockers are resolved, and hides done tickets", async () => {
    const tickets = await loadTickets(
      repo({
        ...CALC,
        ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None", "resolved"),
        ".scratch/calc/issues/02-multiply.md": ticket("02", "Multiply", "01", "wontfix"),
      }),
    );
    const open = openTickets(tickets);
    assert.deepEqual(open.map((t) => `${t.number}:${t.state}`), ["03:ready", "04:waiting"], "ready first, done ones gone");
  });

  it("orders by state, then feature and number, across features", async () => {
    const open = openTickets(
      await loadTickets(
        repo({
          ".scratch/web/issues/01-page.md": ticket("01", "Page", "None"),
          ".scratch/calc/issues/02-b.md": ticket("02", "B", "01"),
          ".scratch/calc/issues/01-a.md": ticket("01", "A", "None"),
        }),
      ),
    );
    assert.deepEqual(open.map((t) => t.id), ["calc/01", "web/01", "calc/02"]);
  });

  it("warns about unknown blockers and a missing status, which block and wait", async () => {
    const [t] = await loadTickets(repo({ ".scratch/x/issues/01-a.md": "# 01: A\n\n**Blocked by:** 09\n" }));
    assert.equal(t!.state, "blocked");
    assert.deepEqual(t!.warnings, ['unknown blocker "09"', "no Status line"]);
  });

  it("marks tickets the main checkout has not committed", async () => {
    const root = repo(CALC);
    writeFileSync(join(root, ".scratch/calc/issues/05-new.md"), ticket("05", "New", "None"));
    writeFileSync(join(root, ".scratch/calc/issues/02-multiply.md"), ticket("02", "Multiply changed", "01"));
    const tickets = await loadTickets(root);
    const by = (n: string) => tickets.find((t) => t.number === n)!;
    assert.equal(by("05").uncommitted, true, "new");
    assert.equal(by("02").uncommitted, true, "changed");
    assert.equal(by("01").uncommitted, false);
  });

  it("ignores files that are not tickets and repos without a backlog", async () => {
    const root = repo({
      ".scratch/calc/spec.md": "# Spec",
      ".scratch/calc/issues/notes.md": "# not numbered",
      ".scratch/calc/issues/01-a.md": ticket("01", "A", "None"),
    });
    assert.deepEqual((await loadTickets(root)).map((t) => t.id), ["calc/01"]);
    assert.deepEqual(await loadTickets(repo({ "README.md": "x" })), []);
  });

  it("Backlog reads on refresh and reports whether something changed", async () => {
    const root = repo(CALC);
    const backlog = new Backlog(root);
    assert.equal(await backlog.refresh(), true);
    assert.equal(backlog.open().length, 4);
    assert.equal(await backlog.refresh(), false);
    writeFileSync(join(root, ".scratch/calc/issues/01-add-and-subtract.md"), ticket("01", "Add and subtract", "None", "resolved"));
    assert.equal(await backlog.refresh(), true);
    assert.equal(backlog.open().length, 3);
    assert.equal(backlog.get("calc/02")?.state, "ready");
  });
});

describe("backlog on the board", () => {
  it("shows the backlog as the first column with ticket cards", async () => {
    const tickets = openTickets(await loadTickets(repo(CALC)));
    const text = strip(renderBoard({ runs: [], tickets, selectedColumn: 0, selectedId: "calc/01", filter: "", filterActive: false, repoLabel: "~/calc", now: 0, demo: false }, 160, 40));
    const header = text.split("\n").find((l) => l.includes("Working"))!;
    assert.ok(header.indexOf("Backlog 4") < header.indexOf("Working"), "Backlog left of Working");
    assert.match(text, /calc · 01\s+☐ 1\/2/);
    assert.match(text, /● ready-for-agent/);
    assert.match(text, /⛔ blocked by 01, 02/);
    assert.match(text, /⏎ show ticket/, "footer names the ticket keys");
  });

  it("shows the model check in the header: quiet when ok, a note while checking, red with c on a failure", () => {
    const base = { runs: [], selectedColumn: 0, filter: "", filterActive: false, repoLabel: "~/calc", now: 0, demo: false };
    const header = (models: Parameters<typeof renderBoard>[0]["models"]) => strip(renderBoard({ ...base, ...(models ? { models } : {}) }, 160, 20)).split("\n")[0]!;
    assert.doesNotMatch(header({ state: "ok", models: ["pi default model"], at: 0 }), /model/);
    assert.match(header({ state: "checking" }), /◌ checking models …/);
    assert.match(header({ state: "failed", failures: [{ model: "kiro/claude-sonnet-5-5", error: "403 Forbidden" }], at: 0 }), /✗ kiro\/claude-sonnet-5-5: 403 Forbidden\s+c check again/);
  });

  it("filters tickets with /", async () => {
    const tickets = openTickets(await loadTickets(repo(CALC)));
    const text = strip(renderBoard({ runs: [], tickets, selectedColumn: 0, filter: "divide", filterActive: false, repoLabel: "", now: 0, demo: false }, 160, 40));
    assert.match(text, /Backlog 1/);
    assert.match(text, /Divide with clear/);
    assert.doesNotMatch(text, /Multiply/);
  });

  it("shows a ticket as Markdown with its blockers", async () => {
    const tickets = await loadTickets(repo(CALC));
    const t = tickets.find((x) => x.number === "03")!;
    const text = strip(renderTicket(t, tickets, { scroll: 0 }, 120, 30));
    assert.match(text, /calc · 03: Divide with clear error/);
    assert.match(text, /blocked by ◌ 01 Add and subtract, ◌ 02 Multiply/);
    assert.match(text, /What to build: Divide with clear error end to end\./, "Markdown rendered, no **");
    assert.doesNotMatch(text, /\*\*/);
  });
});

describe("done tickets in the backlog", () => {
  /** Commit with a fixed date, so the order of the done tickets is known */
  function commitAt(root: string, files: Record<string, string>, seconds: number): void {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const date = `${seconds} +0000`;
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], { cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  }

  it("shows open tickets first, then the done ones, most recently committed first", async () => {
    const root = repo(CALC);
    commitAt(root, { ".scratch/calc/issues/02-multiply.md": ticket("02", "Multiply", "01", "resolved") }, 1_700_000_000);
    commitAt(root, { ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None", "done") }, 1_700_000_100);
    const tickets = await loadTickets(root);
    assert.equal(tickets.find((t) => t.number === "02")!.doneAt, 1_700_000_000_000);
    assert.deepEqual(
      backlogTickets(tickets).map((t) => t.number),
      ["03", "04", "01", "02"],
    );
  });

  it("shows only the last few done tickets, all of them with allDone", async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= DONE_SHOWN + 2; i++) files[`.scratch/old/issues/0${i}-t.md`] = ticket(`0${i}`, `T${i}`, "None", "resolved");
    const tickets = await loadTickets(repo(files));
    assert.equal(backlogTickets(tickets).length, DONE_SHOWN);
    assert.equal(backlogTickets(tickets, { allDone: true }).length, DONE_SHOWN + 2);
  });

  it("draws done tickets dimmed with their status, counted apart from the open ones", async () => {
    const root = repo({ ...CALC, ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None", "resolved") });
    const tickets = await loadTickets(root);
    const text = strip(renderBoard({ runs: [], tickets: backlogTickets(tickets), selectedColumn: 0, filter: "", filterActive: false, repoLabel: "", now: 0, demo: false }, 160, 60));
    assert.match(text, /Backlog 3 ✓1/);
    assert.match(text, /✓ resolved/);
    assert.match(text, /t all done/, "footer names the toggle");
    assert.match(ticketStartBlocker(tickets.find((t) => t.number === "01")!, []) ?? "", /is resolved: nothing to start/);
  });

  it("knows a run delivered as a request is done once its ticket is resolved in the main checkout", async () => {
    const path = ".scratch/calc/issues/01-add-and-subtract.md";
    const run = (over: Partial<RunState> = {}) =>
      ({ id: "r1", title: "Add", repoName: "calc", workflowName: "ImplementTicket", status: "succeeded", inputs: { ticket: path }, context: { pr_url: "https://forge.example/pr/1" }, history: [], visits: {}, stats: { tokens: 0 }, createdAt: 1, updatedAt: 1, ...over }) as unknown as RunState;
    const open = await loadTickets(repo(CALC));
    assert.equal(deliveredTicket(run(), open), undefined, "ticket still open: the request is not merged yet");
    const done = await loadTickets(repo({ ...CALC, [path]: ticket("01", "Add and subtract", "None", "resolved") }));
    assert.equal(deliveredTicket(run(), done)?.number, "01");
    assert.equal(deliveredTicket(run({ context: {} }), done), undefined, "merged locally with m, not delivered");
    assert.equal(deliveredTicket(run({ status: "running" }), done), undefined);

    const text = strip(renderBoard({ runs: [run()], tickets: backlogTickets(done), allTickets: done, selectedColumn: 4, filter: "", filterActive: false, repoLabel: "", now: 0, demo: false }, 200, 40));
    assert.match(text, /✓ delivered · 01 resolved/);
    assert.match(text, /\[d\]one/);
  });
});

describe("flat cards for done tickets", () => {
  it("draws a done ticket in four lines: number and status, then the title", async () => {
    const root = repo({ ...CALC, ".scratch/calc/issues/01-add-and-subtract.md": ticket("01", "Add and subtract", "None", "resolved") });
    const tickets = await loadTickets(root);
    const lines = strip(renderBoard({ runs: [], tickets: backlogTickets(tickets), selectedColumn: 0, filter: "", filterActive: false, repoLabel: "", now: 0, demo: false }, 160, 60)).split("\n");
    const status = lines.findIndex((l) => /calc · 01\s+✓ resolved/.test(l));
    assert.ok(status > 0, "number and status share the first line");
    assert.match(lines[status + 1]!, /Add and subtract/);
    assert.match(lines[status + 2]!, /^└/, "the frame closes right after the title");
    assert.match(lines[status - 1]!, /^┌/);
    assert.match(lines[status - 2]!, /^── done ─+/, "a line separates the done tickets from the open ones");
    assert.equal(lines.filter((l) => /^── done/.test(l)).length, 1, "only one separator");
  });

  it("fits cards of different heights into a column and keeps the selected one whole", () => {
    const heights = [CARD_HEIGHT, CARD_HEIGHT, DONE_CARD_HEIGHT, DONE_CARD_HEIGHT, DONE_CARD_HEIGHT];
    assert.deepEqual(cardWindow(heights, -1, 26), [0, 4], "8 + 8 + 4 + 4 fit into 26, the fifth does not");
    assert.deepEqual(cardWindow(heights, 4, 26), [1, 5], "scrolls one card so the last done ticket is whole");
    assert.deepEqual(cardWindow(heights, 0, 5), [0, 1], "always at least the selected card");
    assert.deepEqual(cardWindow([CARD_HEIGHT, CARD_HEIGHT, CARD_HEIGHT], 2, 17), [1, 3], "uniform cards scroll as before");
  });
});
