// Starting a run for a backlog ticket: implement-ticket, the resolve script, the dialog, the rules.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { loadTickets, runForTicket, TICKET_WORKFLOW, ticketStartBlocker, type Ticket } from "../src/board/backlog.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { NewRunDialog } from "../src/tui/dialogs.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";
import { render, shellQuote } from "../src/workflow/template.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const strip = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd()).join("\n");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function tempRepo(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-ticket-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

const TICKET = "# 01: Add\n\n**What to build:** add\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n\n- [ ] 2 + 3 is 5\n";

async function resolveScript(cwd: string, ticket: string) {
  const src = readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "ticket", "resolve.sh"), "utf8");
  const script = render(src, { goal: "", inputs: { ticket }, vars: {}, context: {} } as never, shellQuote);
  return runShell({ cwd, script, language: "shell", signal: new AbortController().signal, onOutput: () => {} });
}

describe("scripts/ticket/resolve.sh", () => {
  const dir = () => {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-resolve-")));
    roots.push(d);
    return d;
  };

  it("sets a bold Status line to resolved and changes nothing else", async () => {
    const d = dir();
    writeFileSync(join(d, "t.md"), TICKET.replace("Status:** ready", "Status:** ready") + "\nLater: Status: keep\n");
    const r = await resolveScript(d, "t.md");
    assert.equal(r.exitCode, 0, r.output);
    const text = readFileSync(join(d, "t.md"), "utf8");
    assert.match(text, /^\*\*Status:\*\* resolved$/m);
    assert.match(text, /^Later: Status: keep$/m, "only the first Status line");
    assert.equal(text.replace("resolved", "ready-for-agent"), TICKET + "\nLater: Status: keep\n");
  });

  it("keeps a plain Status line plain, and adds one below the title when there is none", async () => {
    const d = dir();
    writeFileSync(join(d, "a.md"), "# 02: A\nStatus: needs-info\n");
    writeFileSync(join(d, "b.md"), "# 03: B\n\nBlocked by: None\n");
    assert.equal((await resolveScript(d, "a.md")).exitCode, 0);
    assert.equal((await resolveScript(d, "b.md")).exitCode, 0);
    assert.equal(readFileSync(join(d, "a.md"), "utf8"), "# 02: A\nStatus: resolved\n");
    assert.equal(readFileSync(join(d, "b.md"), "utf8"), "# 03: B\n\n**Status:** resolved\n\nBlocked by: None\n");
  });

  it("handles a path with spaces and fails with a FAIL line when the ticket is missing", async () => {
    const d = dir();
    mkdirSync(join(d, "my issues"));
    writeFileSync(join(d, "my issues", "01 a.md"), TICKET);
    assert.equal((await resolveScript(d, "my issues/01 a.md")).exitCode, 0);
    assert.match(readFileSync(join(d, "my issues", "01 a.md"), "utf8"), /Status:\*\* resolved/);
    const r = await resolveScript(d, "nope.md");
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: ticket not found: nope\.md$/m);
  });
});

describe("implement-ticket workflow", () => {
  it("is valid, named as the board preselects it, and asks only for task and ticket", () => {
    const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "implement-ticket.fabro"));
    assert.deepEqual(diagnostics, []);
    assert.equal(workflow!.name, TICKET_WORKFLOW);
    assert.match(str(workflow!.attrs, "goal") ?? "", /\{\{ inputs\.ticket \}\}/);
    const manager = new RunManager({ repo: tempRepo({ "README.md": "x" }) });
    const info = manager.listWorkflows().find((w) => w.name === TICKET_WORKFLOW)!;
    assert.deepEqual(info.inputs.sort(), ["ticket"]);
  });

  it("has no gate: implement, checks with fix loop, review, resolve", () => {
    const { workflow } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "implement-ticket.fabro"));
    const nodes = [...workflow!.nodes.values()];
    assert.equal(nodes.filter((n) => n.type === "human").length, 0);
    const edges = workflow!.edges.map((e) => `${e.from}->${e.to}`);
    for (const e of ["start->implement", "implement->checks", "checks->review", "checks->fix", "fix->checks", "review->resolve", "review->implement", "resolve->exit"]) {
      assert.ok(edges.includes(e), e);
    }
  });
});

describe("starting a ticket", () => {
  const ticket = (over: Partial<Ticket> = {}): Ticket => ({
    id: "calc/01",
    feature: "calc",
    number: "01",
    title: "Add",
    status: "ready-for-agent",
    blockedBy: [],
    openBlockers: [],
    state: "ready",
    criteria: { done: 0, total: 1 },
    path: ".scratch/calc/issues/01-add.md",
    text: TICKET,
    uncommitted: false,
    warnings: [],
    ...over,
  });
  const run = (over: Partial<RunState>) => ({ id: "r1", status: "running", inputs: { ticket: ".scratch/calc/issues/01-add.md" }, createdAt: 1, ...over }) as RunState;

  it("allows a ready, committed ticket without a run", () => {
    assert.equal(ticketStartBlocker(ticket(), []), undefined);
  });

  it("refuses a ticket that has a run, is not committed, is blocked or is not for an agent", () => {
    assert.match(ticketStartBlocker(ticket(), [run({})])!, /already has run r1 \(running\)/);
    assert.match(ticketStartBlocker(ticket({ uncommitted: true }), [])!, /not committed/);
    assert.match(ticketStartBlocker(ticket({ state: "blocked", openBlockers: ["02"] }), [])!, /blocked by 02/);
    assert.match(ticketStartBlocker(ticket({ state: "waiting", status: "ready-for-human" }), [])!, /is ready-for-human, not ready-for-agent/);
  });

  it("finds the ticket's run, the newest unmerged one", () => {
    const runs = [run({ id: "old", createdAt: 1 }), run({ id: "new", createdAt: 2 }), run({ id: "merged", createdAt: 3, merged: true }), run({ id: "other", inputs: { ticket: "x.md" } })];
    assert.equal(runForTicket(ticket(), runs)?.id, "new");
    assert.equal(runForTicket(ticket({ path: "y.md" }), runs), undefined);
  });

  it("prefills the new-run dialog with implement-ticket, the title as task and the ticket path", () => {
    const manager = new RunManager({ repo: tempRepo({ "README.md": "x" }) });
    let submitted: { workflowPath: string; title: string; inputs: Record<string, string> } | undefined;
    const dialog = new NewRunDialog(manager.listWorkflows(), (req) => (submitted = req), () => {}, {
      workflow: TICKET_WORKFLOW,
      inputs: { task: "01: Add", ticket: ".scratch/calc/issues/01-add.md" },
    });
    const text = strip(dialog.render(120));
    assert.match(text, /◀ ImplementTicket \(example\) ▶/);
    assert.match(text, /Task\s+01: Add/);
    assert.match(text, /ticket\s+\.scratch\/calc\/issues\/01-add\.md/);
    dialog.handleInput("\r");
    assert.ok(submitted, "⏎ starts right away");
    assert.match(submitted.workflowPath, /implement-ticket\.fabro$/);
    assert.deepEqual(submitted.inputs, { task: "01: Add", ticket: ".scratch/calc/issues/01-add.md" });
  });

  it("keeps the ticket when another workflow is chosen, and fills its fields of the same name", () => {
    const manager = new RunManager({ repo: tempRepo({ "README.md": "x" }) });
    let submitted: { workflowPath: string; inputs: Record<string, string> } | undefined;
    const dialog = new NewRunDialog(manager.listWorkflows(), (req) => (submitted = req), () => {}, { workflow: TICKET_WORKFLOW, inputs: { task: "01: Add", ticket: "t.md" } });
    // to the workflow field, then to a workflow that only takes a task (Quick)
    for (let i = 0; i < 5; i++) dialog.handleInput("\x1b[A");
    for (let i = 0; i < 20 && !/◀ Quick/.test(strip(dialog.render(120))); i++) dialog.handleInput("\x1b[C");
    assert.match(strip(dialog.render(120)), /◀ Quick/);
    dialog.handleInput("\x13"); // ctrl+s
    assert.match(submitted!.workflowPath, /quick\.fabro$/);
    assert.deepEqual(submitted!.inputs, { task: "01: Add" });
  });
});

describe("starting a ticket twice", () => {
  it("createRun refuses a second run for a ticket while the first one is still being started", async () => {
    const repo = tempRepo({ ".scratch/calc/issues/01-add.md": TICKET });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let failing = true;
    const manager = new RunManager({
      repo,
      executors: () => ({ openSession: () => new Promise(() => {}), runCommand: runShell }),
      // after a failed check a start checks again, which takes a while, as with a real provider
      checkModel: async () => {
        if (failing) throw new Error("403 Forbidden");
        await gate;
      },
    });
    await manager.checkAllModels();
    failing = false;
    const info = manager.listWorkflows().find((w) => w.name === TICKET_WORKFLOW)!;
    const inputs = { task: "01: Add", ticket: ".scratch/calc/issues/01-add.md" };
    const first = manager.createRun(info.path, "01: Add", inputs);
    await assert.rejects(manager.createRun(info.path, "01: Add", inputs), /already being started/);
    release();
    await first;
    await assert.rejects(manager.createRun(info.path, "01: Add", inputs), /already has run \w+/);
    assert.equal(manager.list().length, 1);
    assert.equal(git(repo, "worktree", "list").split("\n").length, 2, "one run worktree");
    await manager.shutdown();
  });

  it("the new-run dialog ignores a second ⏎ while the run is being started, and accepts input again after a failure", () => {
    const manager = new RunManager({ repo: tempRepo({ "README.md": "x" }) });
    let submits = 0;
    const dialog = new NewRunDialog(manager.listWorkflows(), () => submits++, () => {}, { workflow: TICKET_WORKFLOW, inputs: { task: "01: Add", ticket: "t.md" } });
    dialog.handleInput("\r");
    dialog.handleInput("\r");
    dialog.handleInput("\x13");
    assert.equal(submits, 1);
    assert.equal(dialog.isStarting, true);
    assert.match(strip(dialog.render(120)), /Starting … \(creating the worktree\)/);
    dialog.setError("Model not reachable, run not started. kiro/x: 403 Forbidden");
    assert.equal(dialog.isStarting, false);
    assert.match(strip(dialog.render(120)), /403 Forbidden/);
    dialog.handleInput("\r");
    assert.equal(submits, 2, "after a failure ⏎ starts again");
  });
});

describe("a ticket run end to end (real git, fake pi)", () => {
  it("implements, checks, reviews, resolves the ticket in its branch, and the merge frees the next ticket", async () => {
    const repo = tempRepo({
      ".board/check.sh": "test -f add.txt\n",
      ".scratch/calc/issues/01-add.md": TICKET,
      ".scratch/calc/issues/02-mul.md": "# 02: Mul\n\n**Blocked by:** 01\n\n**Status:** ready-for-agent\n",
    });
    const prompts: string[] = [];
    const executors = (_run: RunState): Executors => ({
      async openSession(options) {
        return {
          async prompt(text: string) {
            prompts.push(`${options.nodeId}: ${text}`);
            if (options.nodeId === "implement") {
              writeFileSync(join(options.cwd, "add.txt"), "2 + 3 = 5\n");
              const path = join(options.cwd, ".scratch/calc/issues/01-add.md");
              writeFileSync(path, readFileSync(path, "utf8").replace("- [ ]", "- [x]"));
              return { text: "done", aborted: false };
            }
            return { text: 'Looks good. {"outcome": "succeeded", "preferred_next_label": "Approve"}', aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
      runCommand: runShell,
      checkpoint: commitAll,
    });
    const manager = new RunManager({ repo, executors });
    const tickets = await loadTickets(repo);
    const first = tickets.find((t) => t.number === "01")!;
    assert.equal(ticketStartBlocker(first, manager.list()), undefined);
    const info = manager.listWorkflows().find((w) => w.name === TICKET_WORKFLOW)!;
    const state = await manager.createRun(info.path, "01: Add", { task: "01: Add", ticket: first.path });
    assert.equal(runForTicket(first, manager.list())?.id, state.id, "the card shows the run");

    const start = Date.now();
    while (manager.get(state.id)!.state.status === "running") {
      if (Date.now() - start > 20_000) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 20));
    }
    const done = manager.get(state.id)!.state;
    assert.equal(done.status, "succeeded", done.error);
    assert.deepEqual(done.history.map((s) => s.nodeId), ["start", "implement", "checks", "review", "resolve", "exit"]);
    assert.match(prompts[0]!, /Ticket: `\.scratch\/calc\/issues\/01-add\.md`/, "the prompt names the ticket");

    // in the run's branch the ticket is resolved, in main still open
    const inRun = readFileSync(join(done.worktree, ".scratch/calc/issues/01-add.md"), "utf8");
    assert.match(inRun, /\*\*Status:\*\* resolved/);
    assert.match(inRun, /- \[x\] 2 \+ 3 is 5/);
    assert.equal((await loadTickets(repo)).find((t) => t.number === "02")!.state, "blocked");

    await manager.merge(state.id);
    const after = await loadTickets(repo);
    assert.equal(after.find((t) => t.number === "01")!.status, "resolved");
    assert.equal(after.find((t) => t.number === "02")!.state, "ready", "the merge freed the next ticket");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });
});
