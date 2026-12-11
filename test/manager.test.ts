import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS, RunManager, escapeGitignore } from "../src/board/manager.ts";
import type { Executors, RunState } from "../src/engine/types.ts";
import { commitAll, headCommit, tagHead } from "../src/exec/git.ts";
import { runShell } from "../src/exec/local.ts";
import { deliveryUnavailableReason, loadRunWorkflow } from "../src/workflow/load.ts";

/** Real shell and git executors without pi */
function createLocalExecutorsForTest(): Omit<Executors, "openSession"> {
  return { runCommand: runShell, checkpoint: commitAll, tag: tagHead, head: headCommit };
}

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-test-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "# app\n");
  mkdirSync(join(repo, ".board"));
  writeFileSync(join(repo, ".board", "check.sh"), "test -f feature.txt\n");
  mkdirSync(join(repo, ".board", "workflows"));
  writeFileSync(
    join(repo, ".board", "workflows", "mini.dot"),
    `digraph Mini {
      graph [goal="{{ inputs.task }}"]
      start [shape=Mdiamond] exit [shape=Msquare]
      implement [prompt="Build {{ goal }}"]
      checks [script="sh .board/check.sh"]
      start -> implement -> checks
      checks -> exit [condition="outcome=succeeded"]
      checks -> implement
    }`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Fake pi: writes feature.txt into the worktree on the first call */
function fakeExecutors(_run: RunState): Executors {
  return {
    async openSession(options) {
      return {
        async prompt() {
          writeFileSync(join(options.cwd, "feature.txt"), "new\n");
          options.onLog({ kind: "text", text: "done" });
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
  };
}

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("RunManager with git", () => {
  it("creates a worktree, commits checkpoints, merges and cleans up", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const workflows = manager.listWorkflows();
    const mini = workflows.find((w) => w.name === "Mini");
    assert.ok(mini, "workflow from .board/workflows is found");
    assert.deepEqual(mini.inputs, ["task"]);
    assert.ok(workflows.some((w) => w.bundled), "examples are included too");
    assert.ok(workflows.some((w) => w.bundled && w.name === "Quick"), "examples that were not copied stay visible");

    // Copying an example into the repo removes the bundled one with the same name from the list
    writeFileSync(join(repo, ".board", "workflows", "quick.dot"), readFileSync(join(BUNDLED_WORKFLOWS, "quick.dot")));
    const after = manager.listWorkflows().filter((w) => w.name === "Quick");
    assert.equal(after.length, 1);
    assert.equal(after[0]?.bundled, false);
    rmSync(join(repo, ".board", "workflows", "quick.dot"));

    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.branch, `run/${state.id}`);
    assert.equal(state.baseBranch, "main");
    assert.ok(existsSync(state.worktree));

    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    await waitFor(() => (state.diff?.files ?? 0) > 0);
    assert.deepEqual(state.diff, { files: 1, added: 1, removed: 0 });

    const log = git(state.worktree, "log", "--format=%s", "main..HEAD");
    assert.match(log, /pi-fab\(.+\): implement #1/);

    // State lives under .board/runs and is excluded from git locally
    assert.ok(existsSync(join(repo, ".board", "runs", `${state.id}.json`)));
    assert.equal(git(repo, "status", "--porcelain"), "");

    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
    assert.ok(!existsSync(state.worktree), "worktree is removed");
    assert.equal(git(repo, "branch", "--list", state.branch).trim(), "", "run branch is deleted");
    assert.match(git(repo, "log", "-1", "--format=%s"), /pi-fab: Feature X/);
    assert.equal(manager.list().length, 0);
  });

  it("checks the models of all workflows once, refuses runs only after a failure, and checks again then", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, ".board", "workflows", "models.fabro"),
      `digraph Models {
        graph [goal="{{ inputs.task }}", model_stylesheet="* { provider: kiro; model: claude-sonnet-5-5; } #review { model: claude-opus-5-5; }"]
        start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="Build"] fix [prompt="Fix"] review [prompt="Review"]
        start -> implement -> fix -> review -> exit
      }`,
    );
    const checked: string[] = [];
    let fail = true;
    const manager = new RunManager({
      repo,
      executors: fakeExecutors,
      async checkModel(ref) {
        checked.push(ref.model ? `${ref.provider}/${ref.model}` : "default");
        if (fail && ref.model === "claude-opus-5-5") throw new Error("403 Forbidden");
      },
    });
    assert.equal(manager.models.state, "unchecked");

    // at board start: every model of every workflow once, in parallel (the bundled ones use the default)
    const first = manager.checkAllModels();
    const again = manager.checkAllModels();
    assert.equal(first, again, "concurrent calls share one check");
    const result = await first;
    assert.deepEqual(checked.sort(), ["default", "kiro/claude-opus-5-5", "kiro/claude-sonnet-5-5"]);
    assert.equal(result.state, "failed");
    assert.deepEqual(result.state === "failed" && result.failures, [{ model: "kiro/claude-opus-5-5", error: "403 Forbidden" }]);

    // while it failed, a start checks again first and is refused before a worktree exists
    const info = manager.listWorkflows().find((w) => w.name === "Mini")!;
    checked.length = 0;
    await assert.rejects(manager.createRun(info.path, "X", { task: "X" }), /Model not reachable, run not started\. kiro\/claude-opus-5-5: 403 Forbidden \(c checks again\)/);
    assert.equal(checked.length, 3, "checked again before refusing");
    assert.equal(manager.list().length, 0);
    assert.equal(git(repo, "worktree", "list").trim().split("\n").length, 1, "no worktree");

    // the login was renewed: the next start checks again, passes, and later starts do not check at all
    fail = false;
    checked.length = 0;
    const a = await manager.createRun(info.path, "A", { task: "A" });
    assert.equal(checked.length, 3);
    assert.equal(manager.models.state, "ok");
    checked.length = 0;
    const b = await manager.createRun(info.path, "B", { task: "B" });
    assert.deepEqual(checked, [], "no check per run");
    await waitFor(() => a.status !== "running" && b.status !== "running");
  });

  it("without a check function (demo, own executors) the models count as ok and nothing is checked", async () => {
    const manager = new RunManager({ repo: makeRepo(), executors: fakeExecutors });
    const result = await manager.checkAllModels();
    assert.equal(result.state, "ok");
  });

  it("aborts on merge conflicts without touching the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const a = await manager.createRun(mini.path, "A", { task: "A" });
    const b = await manager.createRun(mini.path, "B", { task: "B" });
    await waitFor(() => a.status === "succeeded" && b.status === "succeeded");
    // B changes feature.txt differently from A
    writeFileSync(join(b.worktree, "feature.txt"), "different\n");
    await commitAll(b.worktree, "B different");
    await manager.merge(a.id);
    const head = git(repo, "rev-parse", "HEAD");
    await assert.rejects(manager.merge(b.id), /Merge conflict .* in: feature\.txt\. Nothing changed/);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(git(repo, "status", "--porcelain"), "");
    assert.ok(!existsSync(join(repo, ".git", "MERGE_HEAD")));
    assert.ok(existsSync(b.worktree), "the run's worktree is kept");
    assert.equal(manager.get(b.id)?.state.status, "succeeded");
  });

  it("refuses the merge if the run creates a file that is untracked in the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    // The main checkout has its own uncommitted feature.txt (like an old .board/check.sh)
    writeFileSync(join(repo, "feature.txt"), "local\n");
    // git overwrites ignored files anyway, they do not get in the way
    writeFileSync(join(repo, ".git", "info", "exclude"), "\nnotes.txt\n", { flag: "a" });
    writeFileSync(join(repo, "notes.txt"), "local\n");
    const head = git(repo, "rev-parse", "HEAD");
    await assert.rejects(manager.merge(state.id), /Untracked in the repo, but the run creates them: feature\.txt\. .*nothing was changed/);
    assert.equal(git(repo, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "local\n", "local file is left untouched");
    assert.ok(existsSync(state.worktree), "the run's worktree is kept");
    assert.equal(manager.get(state.id)?.state.merged, undefined);

    // After moving it away the merge works
    rmSync(join(repo, "feature.txt"));
    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  });

  it("refuses the merge if another branch is checked out in the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Y", { task: "Y" });
    await waitFor(() => state.status === "succeeded");
    git(repo, "checkout", "-q", "-b", "other");
    await assert.rejects(manager.merge(state.id), /not the base branch "main"/);
    git(repo, "checkout", "-q", "main");
    await manager.discard(state.id);
    assert.ok(!existsSync(state.worktree));
    assert.equal(state.closed, "discarded");
  });

  it("finishes a delivered run like a discard, but records it as delivered", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    await manager.discard(state.id, "delivered");
    assert.ok(!existsSync(state.worktree));
    assert.equal(state.merged, true);
    assert.equal(state.closed, "delivered");
  });

  it("marks running runs as interrupted after a restart", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    const saved = { id: "abc", status: "waiting", history: [{ status: "waiting" }], pending: { id: "q" }, stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(repo, ".board", "runs", "abc.json"), JSON.stringify(saved));
    const manager = new RunManager({ repo });
    manager.loadPersisted();
    const run = manager.get("abc")!.state;
    assert.equal(run.status, "interrupted");
    assert.equal(run.pending, undefined);
    assert.equal(run.history[0]?.status, "cancelled");
    assert.ok(run.finishedAt, "end time set, the duration stops counting");
  });

  it("repairs old interrupted state without an end time using the last activity", () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".board", "runs"), { recursive: true });
    const saved = { id: "old", status: "interrupted", createdAt: 1000, updatedAt: 5000, history: [{ status: "running", startedAt: 2000 }], stats: { tokens: 0, cost: 0 } };
    writeFileSync(join(repo, ".board", "runs", "old.json"), JSON.stringify(saved));
    const manager = new RunManager({ repo });
    manager.loadPersisted();
    const run = manager.get("old")!.state;
    assert.equal(run.finishedAt, 5000);
    assert.equal(run.history[0]?.endedAt, 5000);
    assert.equal(run.history[0]?.status, "cancelled");
  });

  it("sets the running stage to cancelled on quit", async () => {
    const repo = makeRepo();
    const slow: (run: RunState) => Executors = () => ({
      async openSession() {
        let abort: () => void = () => {};
        return {
          prompt: () => new Promise((resolve) => (abort = () => resolve({ text: "", aborted: true }))),
          async steer() {},
          async followUp() {},
          async abort() {
            abort();
          },
          async close() {},
        };
      },
      runCommand: runShell,
    });
    const manager = new RunManager({ repo, executors: slow });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "S", { task: "S" });
    await waitFor(() => state.currentNode === "implement");
    await manager.shutdown();
    const saved = JSON.parse(readFileSync(join(repo, ".board", "runs", `${state.id}.json`), "utf8")) as RunState;
    assert.equal(saved.status, "interrupted");
    assert.equal(saved.history.at(-1)?.status, "cancelled");
  });

  it("resumes an interrupted run in the same worktree after a restart", async () => {
    const repo = makeRepo();
    const hanging: (run: RunState) => Executors = () => ({
      async openSession() {
        let release: () => void = () => {};
        return {
          prompt: () => new Promise((resolve) => (release = () => resolve({ text: "", aborted: true }))),
          async steer() {},
          async followUp() {},
          async abort() {
            release();
          },
          async close() {},
        };
      },
      runCommand: runShell,
    });
    const first = new RunManager({ repo, executors: hanging });
    const mini = first.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await first.createRun(mini.path, "Resume", { task: "Resume" });
    await waitFor(() => state.currentNode === "implement");
    await first.shutdown();

    // "restart": a new manager reads the saved state
    const second = new RunManager({ repo, executors: fakeExecutors });
    second.loadPersisted();
    const saved = second.get(state.id)!.state;
    assert.equal(saved.status, "interrupted");
    assert.deepEqual(second.resumable().map((r) => r.id), [state.id]);
    assert.equal(second.resumeBlocker(state.id), undefined);

    second.resume(state.id);
    await waitFor(() => saved.status === "succeeded" || saved.status === "failed");
    assert.equal(saved.status, "succeeded", saved.error);
    assert.equal(saved.resumes, 1);
    assert.deepEqual(
      saved.history.map((s) => `${s.nodeId}:${s.status}`),
      ["start:succeeded", "implement:cancelled", "implement:succeeded", "checks:succeeded", "exit:succeeded"],
    );
    assert.equal(saved.visits.implement, 1);
    assert.equal(readFileSync(join(saved.worktree, "feature.txt"), "utf8"), "new\n");
    await second.discard(state.id);
  });

  it("refuses to resume without a worktree or with the wrong status", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Z", { task: "Z" });
    await waitFor(() => state.status === "succeeded");
    assert.match(manager.resumeBlocker(state.id) ?? "", /Only interrupted or cancelled/);
    state.status = "interrupted";
    rmSync(state.worktree, { recursive: true, force: true });
    assert.match(manager.resumeBlocker(state.id) ?? "", /worktree .* no longer exists/);
    assert.throws(() => manager.resume(state.id), /no longer exists/);
  });

  it("versions: tags in real git, merges only the last version, discarding deletes the tags", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, ".board", "workflows", "ver.dot"),
      `digraph Ver {
        graph [goal="{{ inputs.task }}", budget="30m"]
        start [shape=Mdiamond] exit [shape=Msquare]
        v1    [prompt="v1"]
        check [script="test -f feature.txt", version=true]
        later [prompt="unpublished"]
        start -> v1 -> check -> later -> exit
      }`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ver");
    const byNode: (run: RunState) => Executors = (run) => ({
      ...createLocalExecutorsForTest(),
      async openSession(options) {
        return {
          async prompt() {
            const file = options.nodeId === "v1" ? "feature.txt" : "later.txt";
            writeFileSync(join(options.cwd, file), `${options.nodeId}\n`);
            return { text: "ok", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
    });
    const manager = new RunManager({ repo, executors: byNode });
    const wf = manager.listWorkflows().find((w) => w.name === "Ver")!;
    const state = await manager.createRun(wf.path, "Versions", { task: "Versions" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.deepEqual(state.versions?.map((v) => v.tag), [`run/${state.id}/v1`]);
    assert.equal(git(repo, "tag", "-l", `run/${state.id}/*`).trim(), `run/${state.id}/v1`);
    assert.equal(state.budgetMs, 30 * 60_000);
    assert.deepEqual(manager.mergeTarget(state.id), { ref: `run/${state.id}/v1`, label: `v1 (run/${state.id}/v1)` });

    await manager.merge(state.id);
    assert.ok(existsSync(join(repo, "feature.txt")), "v1 is merged");
    assert.ok(!existsSync(join(repo, "later.txt")), "work after the last version stays out");
    assert.match(git(repo, "log", "-1", "--format=%s"), /v1 \(run\/.+\/v1\)/);
    assert.equal(git(repo, "tag", "-l", `run/${state.id}/*`).trim(), `run/${state.id}/v1`, "tags remain after the merge");

    // the second run is discarded: its tags disappear
    const second = await manager.createRun(wf.path, "Weg", { task: "Weg" });
    await waitFor(() => second.status === "succeeded" || second.status === "failed");
    assert.equal(second.versions?.length, 1);
    await manager.discard(second.id);
    assert.equal(git(repo, "tag", "-l", `run/${second.id}/*`).trim(), "");
  });

  it("blocks the local merge of a run delivered as a pull/merge request", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "PR", { task: "PR" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(manager.mergeBlocker(state.id), undefined);
    state.context.pr_url = "https://github.com/o/r/pull/7";
    assert.match(manager.mergeBlocker(state.id) ?? "", /delivered as a pull\/merge request \(https:\/\/github\.com\/o\/r\/pull\/7\)/);
    await assert.rejects(manager.merge(state.id), /pull\/merge request/);
    assert.ok(!existsSync(join(repo, "feature.txt")), "nothing merged");
  });

  it("delivers a finished run as PR/MR with p, using the repo's own lib/deliver-pr.dot", async () => {
    const repo = makeRepo();
    // the repo's delivery wins over the bundled one; pr.sh fails once, then reports a PR
    const lib = join(repo, ".board", "workflows", "lib");
    mkdirSync(lib);
    const mark = join(dirname(repo), "pushed-once");
    writeFileSync(
      join(lib, "pr.sh"),
      `if [ ! -f '${mark}' ]; then touch '${mark}'; echo "FAIL: push rejected"; exit 1; fi\n` +
        `echo '{"outcome":"succeeded","context_updates":{"pr_url":"https://github.com/o/r/pull/9"}}'\n`,
    );
    writeFileSync(
      join(lib, "deliver-pr.dot"),
      `digraph D { start [shape=Mdiamond] exit [shape=Msquare]
        pr [script="@pr.sh", output_schema="routing"]
        start -> pr
        pr -> exit [condition="outcome=succeeded"] }`,
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    assert.equal(manager.deliveryPath(), join(lib, "deliver-pr.dot"));
    assert.ok(!manager.listWorkflows().some((w) => w.name === "D"), "lib/ is not listed in the dialog");
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "PR", { task: "PR" });
    assert.equal(manager.deliverBlocker(state.id), "The run is still active");
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(manager.deliverBlocker(state.id), undefined);

    // first attempt fails: the run fails, but the delivery can be tried again
    manager.deliver(state.id);
    await waitFor(() => state.status === "failed" || (state.status === "succeeded" && state.context.pr_url !== undefined));
    assert.equal(state.status, "failed");
    assert.match(state.error ?? "", /Delivery as PR\/MR failed: .*push rejected/);
    assert.equal(manager.deliverBlocker(state.id), undefined, "a failed delivery can be tried again");

    manager.deliver(state.id);
    await waitFor(() => state.status === "succeeded" && state.context.pr_url !== undefined);
    assert.equal(state.context.pr_url, "https://github.com/o/r/pull/9");
    assert.match(manager.deliverBlocker(state.id) ?? "", /already delivered/);
    assert.match(manager.mergeBlocker(state.id) ?? "", /merge it there/);
  });

  it("checks that the delivery file is usable before asking, before starting and before resuming", async () => {
    const repo = makeRepo();
    const lib = join(repo, ".board", "workflows", "lib");
    mkdirSync(lib);
    writeFileSync(join(lib, "deliver-pr.dot"), "digraph Broken { start [shape=Mdiamond] }");
    writeFileSync(
      join(repo, ".board", "workflows", "auto.dot"),
      readFileSync(join(repo, ".board", "workflows", "mini.dot"), "utf8").replace("digraph Mini {", "digraph Auto {\n      graph [pull_request=true]"),
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const reason = deliveryUnavailableReason(loadRunWorkflow(join(repo, ".board", "workflows", "mini.dot"), manager.deliveryPath()));
    assert.match(reason ?? "", /^\/.*deliver-pr\.dot: .*exit node/, "the path and the error, without a doubled prefix");

    // the dialog refuses pull_request=true, createRun too
    const auto = manager.listWorkflows().find((w) => w.name === "Auto")!;
    assert.match(auto.load.diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n"), /error: pull_request=true, but the delivery as PR\/MR is unavailable: \/.*deliver-pr\.dot: .*exit node/);
    await assert.rejects(manager.createRun(auto.path, "A", { task: "A" }), /pull_request=true, but the delivery as PR\/MR is unavailable: \/.*exit node/);

    // p is refused before the confirmation
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "M", { task: "M" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.match(manager.deliverBlocker(state.id) ?? "", /Delivery as PR\/MR unavailable/);

    // a run interrupted in its delivery cannot be resumed without the file
    state.status = "interrupted";
    state.currentNode = "deliver/pr";
    state.context["internal.delivery_node"] = "deliver";
    assert.match(manager.resumeBlocker(state.id) ?? "", /stopped in its delivery as PR\/MR, which cannot continue: \/.*deliver-pr\.dot: .*exit node/);
  });

  it("names the reason when the delivery cannot be attached for other reasons than the file (cycle)", async () => {
    const repo = makeRepo();
    const lib = join(repo, ".board", "workflows", "lib");
    mkdirSync(lib);
    // the delivery file loads on its own, but runs auto.dot as a sub-workflow: attached to auto, a cycle
    writeFileSync(
      join(lib, "deliver-pr.dot"),
      `digraph D { start [shape=Mdiamond] exit [shape=Msquare]
        back [shape=house, stack.child_workflow="../auto.dot"]
        start -> back
        back -> exit [condition="outcome=succeeded"] }`,
    );
    writeFileSync(
      join(repo, ".board", "workflows", "auto.dot"),
      readFileSync(join(repo, ".board", "workflows", "mini.dot"), "utf8").replace("digraph Mini {", "digraph Auto {\n      graph [pull_request=true]"),
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const auto = manager.listWorkflows().find((w) => w.name === "Auto")!;
    const errors = auto.load.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("\n");
    assert.match(errors, /pull_request=true, but the delivery as PR\/MR is unavailable: .*deliver-pr\.dot: .*sub-workflow cycle/);
    await assert.rejects(manager.createRun(auto.path, "A", { task: "A" }), /delivery as PR\/MR is unavailable: .*sub-workflow cycle \(auto\.dot → deliver-pr\.dot → auto\.dot\)/);
  });

  it("p: a failed delivery is retried even if its node got another ID; a run without changes is refused", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "M", { task: "M" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    // a delivery that failed back when the node was called deliver_pr
    state.status = "failed";
    state.currentNode = "deliver_pr/pr";
    state.context["internal.delivery"] = "manual";
    state.context["internal.delivery_node"] = "deliver_pr";
    assert.equal(manager.deliverBlocker(state.id), undefined);
    // a stale cached diff of 0 does not hide real changes: p asks git
    state.status = "succeeded";
    state.currentNode = "exit";
    state.diff = { files: 0, added: 0, removed: 0 };
    assert.equal(manager.deliverBlocker(state.id), undefined);
    // a deleted worktree is named as such, not as "no changes"
    const worktree = state.worktree;
    state.worktree = `${worktree}-gone`;
    assert.match(manager.deliverBlocker(state.id) ?? "", /The worktree .* no longer exists/);
    state.worktree = worktree;
  });

  it("p refuses a run without committed changes (asked from git)", async () => {
    const repo = makeRepo();
    writeFileSync(
      join(repo, ".board", "workflows", "noop.dot"),
      `digraph Noop { graph [goal="{{ inputs.task }}"]
        start [shape=Mdiamond] exit [shape=Msquare]
        look [script="ls > /dev/null"]
        start -> look -> exit }`,
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const noop = manager.listWorkflows().find((w) => w.name === "Noop")!;
    const state = await manager.createRun(noop.path, "N", { task: "N" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    state.diff = { files: 3, added: 9, removed: 0 }; // stale in the other direction
    assert.match(manager.deliverBlocker(state.id) ?? "", /no changes against main: nothing to create a pull\/merge request for/);
  });

  it("pull_request=true delivers a run with changes (asked from git)", async () => {
    const repo = makeRepo();
    const lib = join(repo, ".board", "workflows", "lib");
    mkdirSync(lib);
    writeFileSync(
      join(lib, "deliver-pr.dot"),
      `digraph D { start [shape=Mdiamond] exit [shape=Msquare]
        pr [script="echo '{\\"outcome\\":\\"succeeded\\",\\"context_updates\\":{\\"pr_url\\":\\"https://github.com/o/r/pull/5\\"}}'", output_schema="routing"]
        start -> pr
        pr -> exit [condition="outcome=succeeded"] }`,
    );
    writeFileSync(
      join(repo, ".board", "workflows", "auto.dot"),
      readFileSync(join(repo, ".board", "workflows", "mini.dot"), "utf8").replace("digraph Mini {", "digraph Auto {\n      graph [pull_request=true]"),
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const auto = manager.listWorkflows().find((w) => w.name === "Auto")!;
    assert.deepEqual(auto.load.diagnostics.filter((d) => d.level === "error"), []);
    const state = await manager.createRun(auto.path, "A", { task: "A" });
    await waitFor(() => state.status === "failed" || (state.status === "succeeded" && state.context.pr_url !== undefined));
    assert.equal(state.status, "succeeded", state.error);
    assert.equal(state.context.pr_url, "https://github.com/o/r/pull/5");
    assert.ok(state.history.some((h) => h.nodeId === "deliver/pr"));
  });

  it("pull_request=true skips a run without changes (checked with git, not the cached diff)", async () => {
    const repo = makeRepo();
    const lib = join(repo, ".board", "workflows", "lib");
    mkdirSync(lib);
    // a delivery that would fail if it ran
    writeFileSync(
      join(lib, "deliver-pr.dot"),
      `digraph D { start [shape=Mdiamond] exit [shape=Msquare]
        pr [script="echo 'FAIL: must not run'; exit 1"]
        start -> pr
        pr -> exit [condition="outcome=succeeded"] }`,
    );
    writeFileSync(
      join(repo, ".board", "workflows", "noop.dot"),
      `digraph Noop { graph [goal="{{ inputs.task }}", pull_request=true]
        start [shape=Mdiamond] exit [shape=Msquare]
        look [script="ls > /dev/null"]
        start -> look -> exit }`,
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const noop = manager.listWorkflows().find((w) => w.name === "Noop")!;
    const state = await manager.createRun(noop.path, "N", { task: "N" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.ok(!state.history.some((h) => h.nodeId.startsWith("deliver")), "the delivery did not run");
    const log = manager.get(state.id)!.log.map((e) => e.text).join("\n");
    assert.match(log, /pull_request=true: not delivered, the run has no changes against main/);
  });

  it("resume in a delivery: a broken workflow is named as such", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "M", { task: "M" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    state.status = "interrupted";
    state.currentNode = "deliver/pr";
    state.context["internal.delivery_node"] = "deliver";
    writeFileSync(mini.path, "digraph Mini { start [shape=Mdiamond] }");
    assert.match(manager.resumeBlocker(state.id) ?? "", /which cannot continue: the workflow has errors: .*exit node/);
  });

  it("after a failed delivery without a request, the run can still be merged locally", async () => {
    const repo = makeRepo();
    const lib = join(repo, ".board", "workflows", "lib");
    mkdirSync(lib);
    writeFileSync(
      join(lib, "deliver-pr.dot"),
      `digraph D { start [shape=Mdiamond] exit [shape=Msquare]
        pr [script="echo 'FAIL: push rejected'; exit 1"]
        start -> pr
        pr -> exit [condition="outcome=succeeded"] }`,
    );
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "M", { task: "M" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    manager.deliver(state.id);
    await waitFor(() => state.status === "failed");
    assert.equal(manager.mergeBlocker(state.id), undefined);
    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
  });

  it("refuses p for failed, stopped and versioned runs", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "X", { task: "X" });
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    state.status = "failed";
    assert.match(manager.deliverBlocker(state.id) ?? "", /Only successful runs/);
    state.status = "cancelled";
    assert.match(manager.deliverBlocker(state.id) ?? "", /Resume the run with r first/);
    state.status = "succeeded";
    state.versions = [{ n: 1, tag: "run/x/v1", commit: "abc", at: 0 } as never];
    assert.match(manager.deliverBlocker(state.id) ?? "", /Runs with versions are merged with m/);
  });

  it("asks only for inputs that sub-workflows do not get mapped, including the child's goal", () => {
    const repo = makeRepo();
    const dir = join(repo, ".board", "workflows");
    writeFileSync(join(dir, "child.dot"), `digraph Child { graph [goal="{{ inputs.plan }} with {{ inputs.extra }}"]
      start [shape=Mdiamond] exit [shape=Msquare] w [prompt="{{ inputs.plan }}"] start -> w -> exit }`);
    writeFileSync(join(dir, "wrap.dot"), `digraph Wrap { start [shape=Mdiamond] exit [shape=Msquare]
      h [shape=house, stack.child_workflow="child.dot", inputs.plan="{{ inputs.task }}.md"] start -> h -> exit }`);
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const wrap = manager.listWorkflows().find((w) => w.name === "Wrap")!;
    assert.deepEqual(wrap.load.diagnostics, []);
    assert.deepEqual(wrap.inputs.sort(), ["extra", "task"]);
  });

  it("rejects repos without a commit", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-empty-")));
    roots.push(root);
    git(root, "init", "-q");
    const manager = new RunManager({ repo: root, executors: fakeExecutors });
    const quick = manager.listWorkflows().find((w) => w.name === "Quick")!;
    await assert.rejects(manager.createRun(quick.path, "Z", { task: "Z" }), /no commit yet/);
  });
});

describe("RunManager: worktree directory", () => {
  it("puts worktrees into a directory inside the repo and keeps it out of git status", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: ".worktrees" });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(repo, ".worktrees", `app-run-${state.id}`));
    assert.ok(existsSync(state.worktree));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(state.status, "succeeded", state.error);
    assert.match(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), /^\/\.worktrees\/$/m);
    assert.equal(git(repo, "status", "--porcelain"), "");
    await manager.merge(state.id);
    assert.equal(readFileSync(join(repo, "feature.txt"), "utf8"), "new\n");
    assert.ok(!existsSync(state.worktree), "worktree is removed");
  });

  it("accepts an absolute directory outside the repo and creates it", async () => {
    const repo = makeRepo();
    const dir = join(dirname(repo), "elsewhere", "wt");
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: dir });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(dir, `app-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.doesNotMatch(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), /elsewhere/);
  });

  it("defaults to next to the repo", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(dirname(repo), `app-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
  });
});

describe("RunManager: worktree directory edge cases", () => {
  it("excludes worktrees placed directly in the repo root (--worktrees .)", async () => {
    const repo = makeRepo();
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: "." });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(repo, `app-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });
  it("keeps state and worktrees out of git status when the repo is itself a linked worktree", async () => {
    const main = makeRepo();
    const linked = join(dirname(main), "linked");
    git(main, "worktree", "add", "-q", "-b", "side", linked);
    const manager = new RunManager({ repo: linked, executors: fakeExecutors, worktreeDir: ".worktrees" });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
    assert.equal(state.worktree, join(linked, ".worktrees", `linked-run-${state.id}`));
    await waitFor(() => state.status === "succeeded" || state.status === "failed");
    assert.equal(git(linked, "status", "--porcelain"), "");
  });

  it("excludes a worktree directory inside the repo whose name has pattern characters", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "wtX")); // must stay visible: "wt*" or a character class would hide it
    writeFileSync(join(repo, "wtX", "keep.txt"), "x");
    for (const dir of ["wt[1]", "wt*"]) {
      const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: dir });
      const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
      const state = await manager.createRun(mini.path, "Feature X", { task: "Feature X" });
      await waitFor(() => state.status === "succeeded" || state.status === "failed");
    }
    assert.equal(git(repo, "status", "--porcelain"), "?? wtX/\n");
  });

  it("refuses a worktree directory that is a file", async () => {
    const repo = makeRepo();
    const file = join(dirname(repo), "not-a-dir");
    writeFileSync(file, "x");
    const manager = new RunManager({ repo, executors: fakeExecutors, worktreeDir: file });
    const mini = manager.listWorkflows().find((w) => w.name === "Mini")!;
    await assert.rejects(manager.createRun(mini.path, "Feature X", { task: "Feature X" }), /is a file, not a directory/);
  });
});

describe("escapeGitignore", () => {
  it("makes the repo-root pattern match repo names with pattern characters literally", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-ign-")));
    roots.push(root);
    git(root, "init", "-q");
    for (const name of ["app[1]", "a*b", "plain", "q?x"]) {
      writeFileSync(join(root, ".gitignore"), `/${escapeGitignore(name)}-run-*/\n`);
      mkdirSync(join(root, `${name}-run-abc`), { recursive: true });
      writeFileSync(join(root, `${name}-run-abc`, "f"), "x");
      // check-ignore exits 0 when the path is ignored
      assert.match(git(root, "check-ignore", `${name}-run-abc/f`), /-run-abc\/f/, name);
    }
    writeFileSync(join(root, ".gitignore"), `/${escapeGitignore("a*b")}-run-*/\n`);
    mkdirSync(join(root, "aXXb-run-abc"));
    writeFileSync(join(root, "aXXb-run-abc", "f"), "x");
    assert.throws(() => git(root, "check-ignore", "aXXb-run-abc/f")); // "*" is literal, not a wildcard
  });
});
