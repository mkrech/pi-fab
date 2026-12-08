// Bringing a finished run up to date with its base branch (key u, or m on a stale run):
// lib/update.fabro, its scripts, the manager's rules, real git with conflicts, fake pi.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import type { Executors, LlmSessionOptions, RunState } from "../src/engine/types.ts";
import { commitAll } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { statusLine, cardHints } from "../src/tui/cards.ts";
import { loadRunWorkflow, loadWorkflowFile } from "../src/workflow/load.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** calc.py with an operation table, as in the calculator the tickets built */
const CALC = 'OPS = {\n    "add": lambda a, b: a + b,\n}\n';
/** each run adds its operation to the table, all at the same place: a textual conflict */
const withOp = (text: string, name: string, expr: string) => text.replace("}\n", `    "${name}": lambda a, b: ${expr},\n}\n`);
/** the checks: the table must still be Python-like and have no conflict markers; add must survive */
const CHECK = 'grep -q \'"add"\' calc.py || { echo "FAIL: add missing"; exit 1; }; ! grep -qE "^(<<<<<<<|>>>>>>>|=======)" calc.py || { echo "FAIL: markers"; exit 1; }\n';

const WORKFLOW = `digraph Mini {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond] exit [shape=Msquare]
  implement [prompt="Add {{ inputs.task }}"]
  checks [script="sh .board/check.sh"]
  start -> implement -> checks
  checks -> exit [condition="outcome=succeeded"]
  checks -> implement
}`;

function makeRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-update-")));
  roots.push(root);
  const repo = join(root, "calc");
  mkdirSync(join(repo, ".board", "workflows"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "calc.py"), CALC);
  writeFileSync(join(repo, ".board", "check.sh"), CHECK);
  writeFileSync(join(repo, ".board", "workflows", "mini.fabro"), WORKFLOW);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

/**
 * Fake pi: "implement" adds the run's operation (task "multiply" → a * b) and records it in
 * .board/ops for the checks; the update's "resolve" combines the conflicting table by keeping
 * every entry of both sides; "review" approves. Records the prompts.
 */
function fakePi(prompts: string[], options: { resolve?: "combine" | "leave-markers" } = {}) {
  const EXPR: Record<string, string> = { multiply: "a * b", subtract: "a - b", divide: "a / b" };
  return (_run: RunState): Executors => ({
    async openSession(o: LlmSessionOptions) {
      return {
        async prompt(text: string) {
          prompts.push(`${o.nodeId}: ${text}`);
          const node = o.nodeId.split("/").pop();
          if (node === "implement") {
            const op = /Add (\w+)/.exec(text)?.[1] ?? "x";
            writeFileSync(join(o.cwd, "calc.py"), withOp(readFileSync(join(o.cwd, "calc.py"), "utf8"), op, EXPR[op] ?? "0"));
            return { text: "done", aborted: false };
          }
          if (node === "resolve") {
            if (options.resolve === "leave-markers") return { text: "I could not resolve it", aborted: false };
            for (const file of git(o.cwd, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean)) {
              const path = join(o.cwd, file);
              // keep both sides of every conflict (the table entries of both runs)
              const text = readFileSync(path, "utf8").replace(/<<<<<<< [^\n]*\n([\s\S]*?)=======\n([\s\S]*?)>>>>>>> [^\n]*\n/g, (_m, ours: string, theirs: string) => {
                const lines = [...new Set([...ours.split("\n"), ...theirs.split("\n")].filter(Boolean))];
                return `${lines.join("\n")}\n`;
              });
              writeFileSync(path, text);
            }
            git(o.cwd, "add", "-A");
            // commit as the prompt asks; check-resolved.sh would commit it too
            git(o.cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--no-edit");
            return { text: "Kept both entries of the table.", aborted: false };
          }
          if (node === "review") return { text: 'Both operations work. {"outcome": "succeeded", "preferred_next_label": "Approve"}', aborted: false };
          return { text: "done", aborted: false };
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
}

async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Two runs started from the same main, both editing calc.py's table; the first one merged */
async function twoRunsFirstMerged(options: { resolve?: "combine" | "leave-markers" } = {}) {
  const repo = makeRepo();
  const prompts: string[] = [];
  const manager = new RunManager({ repo, executors: fakePi(prompts, options) });
  const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
  const a = await manager.createRun(mini.path, "multiply", { task: "multiply" });
  const b = await manager.createRun(mini.path, "subtract", { task: "subtract" });
  await waitFor(() => a.status === "succeeded" && b.status === "succeeded");
  await manager.merge(a.id);
  return { repo, manager, a, b: manager.get(b.id)!.state, prompts };
}

describe("lib/update.fabro", () => {
  it("is valid and attached to every run's workflow as the update node", () => {
    const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "lib", "update.fabro"));
    assert.deepEqual(diagnostics, []);
    const edges = workflow!.edges.map((e) => `${e.from}->${e.to}`);
    for (const e of ["start->merge_base", "merge_base->checks", "merge_base->resolve", "resolve->no_markers", "no_markers->checks", "no_markers->resolve", "checks->review", "checks->fix", "review->exit", "review->fix"]) {
      assert.ok(edges.includes(e), e);
    }
    const run = loadRunWorkflow(join(BUNDLED_WORKFLOWS, "feature.fabro"), join(BUNDLED_WORKFLOWS, "lib", "deliver-pr.fabro"), join(BUNDLED_WORKFLOWS, "lib", "update.fabro"));
    assert.equal(run.workflow!.update, "update");
    assert.equal(run.workflow!.delivery, "deliver");
    assert.ok(run.workflow!.nodes.has("update/resolve"));
    assert.ok(!run.diagnostics.some((d) => d.level === "error"), JSON.stringify(run.diagnostics));
  });
});

describe("updating a run with its base branch", () => {
  it("marks the other finished run as conflicting after a merge, and m refuses it with the files", async () => {
    const { manager, b } = await twoRunsFirstMerged();
    // checked when it finished (up to date then), and again after the other run's merge
    await waitFor(() => (b.baseStatus?.behind ?? 0) > 0);
    assert.equal(b.baseStatus!.behind, 2, "the other run's commit and its merge commit");
    assert.deepEqual(b.baseStatus!.conflicts, ["calc.py"]);
    assert.match(strip(statusLine(b, Date.now())), /⚠ conflicts with main: calc\.py/);
    assert.match(strip(cardHints(b, "merge", false)), /\[u\]pdate/);
    assert.doesNotMatch(strip(cardHints(b, "merge", false)), /\[m\]erge/);
    assert.deepEqual(await manager.needsUpdate(b.id), { behind: 2, conflicts: ["calc.py"] });
    await assert.rejects(manager.merge(b.id), /Merge conflict .* in: calc\.py\. Nothing changed/);
  });

  it("u merges in the base, an agent resolves the conflict, checks and review run again, then m merges both", async () => {
    const { repo, manager, b, prompts } = await twoRunsFirstMerged();
    assert.equal(manager.updateBlocker(b.id), undefined);
    const before = b.history.length;
    await manager.update(b.id);
    await waitFor(() => b.status !== "running");
    assert.equal(b.status, "succeeded", b.error);
    const update = b.history.slice(before).map((s) => `${s.nodeId}:${s.status}`);
    assert.deepEqual(update, [
      "update/start:succeeded",
      "update/merge_base:failed",
      "update/resolve:succeeded",
      "update/no_markers:succeeded",
      "update/checks:succeeded",
      "update/review:succeeded",
      "update:succeeded",
      "exit:succeeded",
    ]);
    const resolvePrompt = prompts.find((p) => p.startsWith("update/resolve:"))!;
    assert.match(resolvePrompt, /being brought up to date with `main`/);
    assert.match(resolvePrompt, /Run task: subtract/);
    assert.equal(await manager.needsUpdate(b.id), undefined, "up to date now: m merges without asking");
    assert.equal(b.baseStatus?.behind, 0);

    await manager.merge(b.id);
    const calc = readFileSync(join(repo, "calc.py"), "utf8");
    assert.match(calc, /"multiply": lambda a, b: a \* b/);
    assert.match(calc, /"subtract": lambda a, b: a - b/);
    assert.doesNotMatch(calc, /<<<<<<<|>>>>>>>/);
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  it("without a conflict, u merges in the base and runs checks and review, no resolve", async () => {
    const repo = makeRepo();
    const prompts: string[] = [];
    const manager = new RunManager({ repo, executors: fakePi(prompts) });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const b = await manager.createRun(mini.path, "divide", { task: "divide" });
    await waitFor(() => b.status === "succeeded");
    // main moves without touching calc.py
    writeFileSync(join(repo, "README.md"), "# calc\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "readme");
    assert.deepEqual(await manager.needsUpdate(b.id), { behind: 1, conflicts: [] });
    const before = b.history.length;
    await manager.update(b.id);
    await waitFor(() => b.status !== "running");
    assert.equal(b.status, "succeeded", b.error);
    const nodes = b.history.slice(before).map((s) => s.nodeId);
    assert.ok(!nodes.includes("update/resolve"));
    assert.ok(nodes.includes("update/checks") && nodes.includes("update/review"));
    assert.equal(await manager.needsUpdate(b.id), undefined, "m merges it now without asking");
    await manager.merge(b.id);
    assert.ok(existsSync(join(repo, "README.md")));
  });

  it("fails when the conflict stays unresolved, keeps the worktree, and u tries again", async () => {
    const { manager, b } = await twoRunsFirstMerged({ resolve: "leave-markers" });
    await manager.update(b.id);
    await waitFor(() => b.status !== "running");
    assert.equal(b.status, "failed");
    assert.match(b.error ?? "", /Update with main failed|not resolved/);
    const resolves = b.history.filter((s) => s.nodeId === "update/resolve").length;
    assert.equal(resolves, 3, "max_visits=3 on resolve");
    assert.ok(existsSync(b.worktree));
    assert.match(git(b.worktree, "diff", "--name-only", "--diff-filter=U"), /calc\.py/, "the merge is left in the worktree for a look by hand");
    assert.match(strip(cardHints(b, "merge", false)), /\[u\]pdate \[m\]erge \[d\]iscard/);
    await assert.rejects(manager.merge(b.id), /unfinished merge of main .*git merge --abort.*or u/, "m says what to do with the half-done merge");
    assert.equal(manager.updateBlocker(b.id), undefined, "u may try again");
    await manager.update(b.id);
    await waitFor(() => b.status !== "running");
    assert.equal(b.status, "failed", "the fake agent still leaves the markers");
    assert.equal(b.history.filter((s) => s.nodeId === "update/merge_base").length, 2, "the second update started with a fresh merge, not 'a merge is already in progress'");
  });

  it("refuses runs that are active, delivered, have versions, or are not finished", async () => {
    const { manager, b } = await twoRunsFirstMerged();
    const s = b as RunState;
    s.status = "running";
    assert.match(manager.updateBlocker(b.id)!, /still active/);
    s.status = "cancelled";
    assert.match(manager.updateBlocker(b.id)!, /Only successfully finished runs/);
    s.status = "succeeded";
    s.context.pr_url = "https://github.com/o/r/pull/1";
    assert.match(manager.updateBlocker(b.id)!, /pull\/merge request/);
    delete s.context.pr_url;
    s.versions = [{ n: 1, tag: "t", commit: "c", nodeId: "x", at: 0, elapsedMs: 0 }];
    assert.match(manager.updateBlocker(b.id)!, /versions/);
    assert.equal(await manager.needsUpdate(b.id), undefined, "runs with versions merge their version as it was");
  });
});

describe("scripts/update", () => {
  async function script(name: string, cwd: string, base = "main") {
    const text = readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "update", name), "utf8");
    return runShell({ cwd, script: text, language: "shell", env: { PI_BOARD_BASE_BRANCH: base }, signal: new AbortController().signal, onOutput: () => {} });
  }

  function branchRepo(): string {
    const repo = makeRepo();
    git(repo, "checkout", "-q", "-b", "run/x");
    writeFileSync(join(repo, "calc.py"), withOp(CALC, "subtract", "a - b"));
    git(repo, "commit", "-qam", "run");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "calc.py"), withOp(CALC, "multiply", "a * b"));
    git(repo, "commit", "-qam", "main");
    git(repo, "checkout", "-q", "run/x");
    return repo;
  }

  it("merge-base.sh: up to date, a clean merge, and a conflict left in place with routing JSON", async () => {
    const repo = branchRepo();
    const r = await script("merge-base.sh", repo);
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: conflicts with main in: calc\.py/m);
    const json = JSON.parse(r.output.trim().split("\n").at(-1)!);
    assert.deepEqual(json, { outcome: "failed", preferred_next_label: "conflicts", context_updates: { conflict_files: "calc.py" } });
    assert.ok(existsSync(join(repo, ".git", "MERGE_HEAD")), "the merge stays in progress for the agent");
    const again = await script("merge-base.sh", repo);
    assert.match(again.output, /a merge is already in progress/);
    git(repo, "merge", "--abort");

    git(repo, "reset", "-q", "--hard", "main");
    const up = await script("merge-base.sh", repo);
    assert.equal(up.exitCode, 0);
    assert.match(up.output, /Already up to date with main/);
    assert.match(up.output, /\{"outcome":"succeeded"\}/);
    assert.match((await script("merge-base.sh", repo, "nope")).output, /FAIL: base branch nope not found/);
  });

  it("check-resolved.sh: red with markers or unmerged files, commits a resolved merge, green after", async () => {
    const repo = branchRepo();
    await script("merge-base.sh", repo);
    const red = await script("check-resolved.sh", repo);
    assert.equal(red.exitCode, 1);
    assert.match(red.output, /Still unmerged[\s\S]*calc\.py/);
    // markers resolved in the file but forgotten in it: still red
    writeFileSync(join(repo, "calc.py"), readFileSync(join(repo, "calc.py"), "utf8").replace(/^<<<<<<< .*\n/m, ""));
    git(repo, "add", "calc.py");
    const markers = await script("check-resolved.sh", repo);
    assert.equal(markers.exitCode, 1);
    assert.match(markers.output, /Conflict markers left:\ncalc\.py:\d+:=======/);
    writeFileSync(join(repo, "calc.py"), withOp(withOp(CALC, "multiply", "a * b"), "subtract", "a - b"));
    git(repo, "add", "calc.py");
    const green = await script("check-resolved.sh", repo);
    assert.equal(green.exitCode, 0, green.output);
    assert.match(green.output, /Committed the merge of main/);
    assert.ok(!existsSync(join(repo, ".git", "MERGE_HEAD")));
    assert.equal(git(repo, "merge-base", "--is-ancestor", "main", "HEAD"), "");
  });
});
