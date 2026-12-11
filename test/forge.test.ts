// Forge scripts (examples/workflows/scripts/forge): push, PR/MR and CI with fake gh/glab, real git.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { runShell } from "../src/exec/local.ts";
import { extractDirective } from "../src/workflow/routing.ts";
import { createRunState } from "../src/engine/state.ts";
import { loadWorkflowFile, loadWorkflowSource } from "../src/workflow/load.ts";
import { selectNext } from "../src/workflow/select.ts";
import { cardHints, statusLine } from "../src/tui/cards.ts";
import { renderDetail } from "../src/tui/detail-view.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });

/** Fake gh and glab: log their arguments, answer from FAKE_* variables */
const FAKE = `#!/bin/sh
echo "$(basename "$0") $*" >> "$FAKE_LOG"
# the first $FAKE_FLAKY reads fail like a hiccup of the forge API, then they work
flaky() {
  [ -n "$FAKE_FLAKY" ] || return 1
  n=$(cat "$FAKE_LOG.flaky" 2>/dev/null || echo 0)
  [ "$n" -ge "$FAKE_FLAKY" ] && return 1
  echo $((n + 1)) > "$FAKE_LOG.flaky"
  echo "GraphQL: Something went wrong while executing your query"
}
case "$(basename "$0") $1 $2" in
  "gh auth status" | "glab auth status") exit "\${FAKE_AUTH_EXIT:-0}" ;;
  "gh pr list") echo "\${FAKE_PR_LIST:-[]}" ;;
  "gh pr create") echo "Creating pull request"; echo "https://github.com/o/r/pull/7" ;;
  "gh pr checks")
    case "$*" in
      *--watch*) echo "ci  fail"; exit "\${FAKE_WATCH_EXIT:-0}" ;;
      *bucket*)
        if [ -n "$FAKE_BUCKETS_ERROR" ]; then echo "$FAKE_BUCKETS_ERROR"; exit 1; fi
        # like the real gh: exit 1 when a check failed, even with --json
        buckets=\${FAKE_BUCKETS:-'[{"name":"ci","bucket":"fail"}]'}
        echo "$buckets"; exit 1 ;;
      *)
        if [ -n "$FAKE_CHECKS_ERROR" ]; then echo "$FAKE_CHECKS_ERROR"; exit 1; fi
        if flaky; then exit 1; fi
        echo "\${FAKE_CHECKS:-[]}" ;;
    esac ;;
  "gh run list") echo '[{"databaseId":42}]' ;;
  "gh run view") echo "boom in job" ;;
  "glab mr create") echo "https://gitlab.example.com/o/r/-/merge_requests/5" ;;
  "glab api "*)
    # like the real glab: with -f/-F fields the default method is POST unless --method GET
    case " $* " in
      *" -f "* | *" -F "* | *" --field "* | *" --raw-field "*)
        case " $* " in
          *" --method GET "* | *" -X GET "*) ;;
          *) echo "fake glab: unexpected POST $2"; exit 1 ;;
        esac ;;
    esac
    case "$2" in
      *merge_requests*) echo "[]" ;;
      *pipelines/9/jobs*) echo '[{"id":11}]' ;;
      *pipelines*)
        if [ -n "$FAKE_API_ERROR" ]; then echo "$FAKE_API_ERROR"; exit 1; fi
        if flaky; then exit 1; fi
        echo "\${FAKE_PIPELINE:-[]}" ;;
      *jobs/11/trace*) echo "trace boom" ;;
    esac ;;
esac
`;

/** Repo with origin (path contains the forge name), main pushed and a run branch with a plan */
function setup(forge = "github") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-forge-")));
  roots.push(root);
  const origin = join(root, forge, "origin.git");
  mkdirSync(origin, { recursive: true });
  git(origin, "init", "--bare", "-q");
  const repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "switch", "-q", "-c", "run/r1");
  mkdirSync(join(repo, ".scratch", "calc"), { recursive: true });
  writeFileSync(join(repo, ".scratch", "calc", "plan.md"), "# Plan\n- step one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "plan");
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const name of ["gh", "glab"]) {
    writeFileSync(join(bin, name), FAKE);
    chmodSync(join(bin, name), 0o755);
  }
  const log = join(root, "calls.log");
  writeFileSync(log, "");
  return { root, origin, repo, bin, log };
}

async function run(script: string, ctx: ReturnType<typeof setup>, env: Record<string, string> = {}) {
  const text = readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "forge", script), "utf8");
  const result = await runShell({
    cwd: ctx.repo,
    script: text,
    language: "shell",
    env: {
      PATH: `${ctx.bin}:${process.env.PATH}`,
      FAKE_LOG: ctx.log,
      PI_FAB_RUN_ID: "r1",
      PI_FAB_TITLE: "Calculator",
      PI_FAB_BRANCH: "run/r1",
      PI_FAB_BASE_BRANCH: "main",
      PI_FAB_CI_APPEAR: "0",
      PI_FAB_CI_POLL: "0",
      PI_FAB_CI_RETRY_WAIT: "0",
      ...env,
    },
    signal: new AbortController().signal,
    onOutput: () => {},
  });
  return { ...result, calls: readFileSync(ctx.log, "utf8") };
}

describe("forge: plan-path.sh", () => {
  it("puts the plan.md of the run branch into the context", async () => {
    const r = await run("plan-path.sh", setup());
    assert.equal(r.exitCode, 0, r.output);
    assert.deepEqual(extractDirective(r.output).directive?.context_updates, { plan_path: ".scratch/calc/plan.md" });
  });

  it("fails if several plan.md changed", async () => {
    const ctx = setup();
    mkdirSync(join(ctx.repo, ".scratch", "other"), { recursive: true });
    writeFileSync(join(ctx.repo, ".scratch", "other", "plan.md"), "# Other\n");
    git(ctx.repo, "add", ".");
    git(ctx.repo, "commit", "-q", "-m", "second plan");
    const r = await run("plan-path.sh", ctx);
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: several plan\.md changed/m);
  });
});

describe("forge: pr-create.sh", () => {
  it("refuses a branch without changes before pushing", async () => {
    const ctx = setup("github");
    git(ctx.repo, "reset", "-q", "--hard", "main");
    const r = await run("pr-create.sh", ctx);
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: run\/r1 has no changes against main: nothing to create a pull\/merge request for/m);
    assert.equal(r.calls, "", "gh did not run");
    assert.equal(git(ctx.origin, "branch", "--list", "run/r1").trim(), "", "nothing was pushed");
  });

  it("GitHub: pushes the run branch, opens the PR with the run title and returns pr_url", async () => {
    const ctx = setup("github");
    const r = await run("pr-create.sh", ctx);
    assert.equal(r.exitCode, 0, r.output);
    assert.match(git(ctx.origin, "branch", "--list", "run/r1"), /run\/r1/, "branch pushed to origin");
    assert.match(r.calls, /gh pr create --base main --head run\/r1 --title Calculator --body-file /);
    assert.deepEqual(extractDirective(r.output).directive?.context_updates, { pr_url: "https://github.com/o/r/pull/7" });
  });

  it("GitHub: reuses an open PR of the branch (after CI fixes)", async () => {
    const r = await run("pr-create.sh", setup("github"), { FAKE_PR_LIST: '[{"url":"https://github.com/o/r/pull/3"}]' });
    assert.equal(r.exitCode, 0, r.output);
    assert.doesNotMatch(r.calls, /pr create/);
    assert.deepEqual(extractDirective(r.output).directive?.context_updates, { pr_url: "https://github.com/o/r/pull/3" });
  });

  it("GitLab: opens a merge request with glab", async () => {
    const r = await run("pr-create.sh", setup("gitlab"));
    assert.equal(r.exitCode, 0, r.output);
    // -f instead of a hand-built query: glab encodes the slash of the branch itself
    assert.match(r.calls, /glab api projects\/:id\/merge_requests --method GET -f state=opened -f source_branch=run\/r1/);
    assert.match(r.calls, /glab mr create --source-branch run\/r1 --target-branch main --title Calculator/);
    assert.deepEqual(extractDirective(r.output).directive?.context_updates, { pr_url: "https://gitlab.example.com/o/r/-/merge_requests/5" });
  });

  it("fails with a FAIL line if origin is neither GitHub nor GitLab", async () => {
    const r = await run("pr-create.sh", setup("forgejo"));
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: origin .* is neither GitHub nor GitLab; set PI_FAB_FORGE/m);
  });

  it("PI_FAB_FORGE overrides the detection (self-hosted)", async () => {
    const r = await run("pr-create.sh", setup("forgejo"), { PI_FAB_FORGE: "github" });
    assert.equal(r.exitCode, 0, r.output);
  });
});

const GREEN = '{"outcome":"succeeded"}';
const RED = '{"outcome":"failed","preferred_next_label":"ci_red"}';
function lastLine(output: string): string {
  return output.trim().split("\n").at(-1)!.trim();
}

describe("forge: ci-wait.sh", () => {
  it("retries read errors of the forge API (a GitHub hiccup does not end the run)", async () => {
    const hub = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS: '[{"name":"ci"}]', FAKE_FLAKY: "2" });
    assert.equal(hub.exitCode, 0, hub.output);
    assert.match(hub.output, /^Read error, retry 1 of 3 in 0s: GraphQL: Something went wrong/m);
    assert.match(hub.output, /^Read error, retry 2 of 3/m);
    assert.equal(lastLine(hub.output), GREEN);

    const lab = await run("ci-wait.sh", setup("gitlab"), { FAKE_FLAKY: "1", FAKE_PIPELINE: '[{"id":9,"status":"success","web_url":"u"}]' });
    assert.equal(lab.exitCode, 0, lab.output);
    assert.match(lab.output, /^Read error, retry 1 of 3/m);
    assert.equal(lastLine(lab.output), GREEN);
  });

  it("counts read errors in a row: hiccups before the watch do not use up its retries", async () => {
    const r = await run("ci-wait.sh", setup("github"), {
      FAKE_CHECKS: '[{"name":"ci"}]', FAKE_FLAKY: "2", FAKE_WATCH_EXIT: "1", FAKE_BUCKETS: '[{"name":"ci","bucket":"pending"}]',
    });
    assert.equal(r.exitCode, 1);
    assert.equal(r.output.match(/^Read error, retry 1 of 3/gm)?.length, 2, "once while checks show up, once for the watch");
    assert.equal(r.calls.match(/--watch/g)?.length, 4, "the watch keeps all 3 retries");
    assert.match(r.output, /^FAIL: gh pr checks --watch failed while checks of run\/r1 are still running .*\(after 3 retries\)/m);
  });

  it("reads numbers only: other values of the CI variables fall back to the defaults", async () => {
    const r = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS: '[{"name":"ci"}]', FAKE_FLAKY: "9", PI_FAB_CI_RETRIES: "lots" });
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: could not read the checks of run\/r1 \(after 3 retries\)/m);
    const one = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS: '[{"name":"ci"}]', FAKE_FLAKY: "9", PI_FAB_CI_RETRIES: "1" });
    assert.match(one.output, /\(after 1 retry\)$/m);
  });

  it("gives up after the retries, without the ci_red label", async () => {
    const r = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS: '[{"name":"ci"}]', FAKE_FLAKY: "9", PI_FAB_CI_RETRIES: "2" });
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: could not read the checks of run\/r1 \(after 2 retries\)/m);
    assert.doesNotMatch(r.output, /ci_red/);
  });

  it("GitHub: green checks pass", async () => {
    const r = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS: '[{"name":"ci"}]' });
    assert.equal(r.exitCode, 0, r.output);
    assert.match(r.calls, /gh pr checks run\/r1 --watch/);
    assert.equal(lastLine(r.output), GREEN);
  });

  it("GitHub: red checks fail with the logs of the failed jobs", async () => {
    const r = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS: '[{"name":"ci"}]', FAKE_WATCH_EXIT: "1" });
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /boom in job/);
    assert.match(r.output, /^FAIL: CI checks of run\/r1 failed/m);
    assert.equal(lastLine(r.output), RED);
    assert.match(r.calls, /gh pr checks run\/r1 --json name,bucket/);
  });

  it("GitHub: canceled checks count as red, as on GitLab", async () => {
    const r = await run("ci-wait.sh", setup("github"), {
      FAKE_CHECKS: '[{"name":"ci"}]', FAKE_WATCH_EXIT: "1", FAKE_BUCKETS: '[{"name":"ci","bucket":"cancel"}]',
    });
    assert.equal(r.exitCode, 1);
    assert.equal(lastLine(r.output), RED);
  });

  it("GitHub: an error of gh during --watch is not a red CI", async () => {
    const pending = await run("ci-wait.sh", setup("github"), {
      FAKE_CHECKS: '[{"name":"ci"}]', FAKE_WATCH_EXIT: "1", FAKE_BUCKETS: '[{"name":"ci","bucket":"pending"}]',
    });
    assert.equal(pending.exitCode, 1);
    assert.match(pending.output, /^FAIL: gh pr checks --watch failed while checks of run\/r1 are still running/m);
    assert.match(pending.output, /^Read error, retry 1 of 3 in 0s: gh pr checks --watch stopped, checks still running/m);
    assert.equal(pending.calls.match(/--watch/g)?.length, 4, "watched again after each retry");

    const unreadable = await run("ci-wait.sh", setup("github"), {
      FAKE_CHECKS: '[{"name":"ci"}]', FAKE_WATCH_EXIT: "1", FAKE_BUCKETS_ERROR: "HTTP 401: Bad credentials",
    });
    assert.equal(unreadable.exitCode, 1);
    assert.match(unreadable.output, /HTTP 401[\s\S]*^FAIL: gh pr checks --watch failed and the checks of run\/r1 could not be read/m);

    for (const r of [pending, unreadable]) {
      assert.doesNotMatch(r.output, /ci_red/);
      assert.doesNotMatch(r.calls, /gh run list/);
    }
  });

  it("GitHub: --watch failed but all checks passed in the end counts as green", async () => {
    const r = await run("ci-wait.sh", setup("github"), {
      FAKE_CHECKS: '[{"name":"ci"}]', FAKE_WATCH_EXIT: "1", FAKE_BUCKETS: '[{"name":"ci","bucket":"pass"},{"name":"lint","bucket":"skipping"}]',
    });
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(lastLine(r.output), GREEN);
  });

  it("GitHub: without checks there is nothing to wait for", async () => {
    const r = await run("ci-wait.sh", setup("github"));
    assert.equal(r.exitCode, 0, r.output);
    assert.match(r.output, /No CI checks reported/);
    assert.equal(lastLine(r.output), GREEN);
  });

  it("GitLab: a failed pipeline fails with the job traces", async () => {
    const r = await run("ci-wait.sh", setup("gitlab"), { FAKE_PIPELINE: '[{"id":9,"status":"failed","web_url":"u"}]' });
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /trace boom/);
    assert.match(r.output, /^FAIL: CI pipeline of run\/r1 failed/m);
    assert.equal(lastLine(r.output), RED);
    assert.match(r.calls, /glab api projects\/:id\/pipelines --method GET -f ref=run\/r1 -f per_page=1/);
    assert.match(r.calls, /glab api projects\/:id\/pipelines\/9\/jobs --method GET -f scope\[\]=failed/);
  });

  it("fails instead of passing if the CLI is missing, not logged in or the API fails", async () => {
    // PATH with node and the system tools, but without gh and glab: the real gh may be installed,
    // on CI runners even in /usr/bin, so the system directories are linked tool by tool
    const ctx = setup("github");
    const tools = join(ctx.root, "tools-without-forge-cli");
    mkdirSync(tools);
    const linked = new Set(["node", "gh", "glab"]);
    symlinkSync(process.execPath, join(tools, "node"));
    for (const dir of ["/usr/bin", "/bin"]) {
      for (const name of readdirSync(dir)) {
        if (linked.has(name)) continue;
        linked.add(name);
        symlinkSync(join(dir, name), join(tools, name));
      }
    }
    const missing = await run("ci-wait.sh", ctx, { PATH: tools, PI_FAB_FORGE: "github" });
    assert.equal(missing.exitCode, 1);
    assert.match(missing.output, /^FAIL: gh is not installed/m);

    const auth = await run("ci-wait.sh", setup("github"), { FAKE_AUTH_EXIT: "1" });
    assert.equal(auth.exitCode, 1);
    assert.match(auth.output, /^FAIL: gh is not logged in/m);

    const api = await run("ci-wait.sh", setup("github"), { FAKE_CHECKS_ERROR: "HTTP 401: Bad credentials" });
    assert.equal(api.exitCode, 1);
    assert.match(api.output, /HTTP 401[\s\S]*^FAIL: could not read the checks of run\/r1/m);

    const lab = await run("ci-wait.sh", setup("gitlab"), { FAKE_API_ERROR: "404 Project Not Found" });
    assert.equal(lab.exitCode, 1);
    assert.match(lab.output, /404 Project Not Found[\s\S]*^FAIL: could not read the pipelines of run\/r1/m);

    // no ci_red label: these failures must not reach fix_ci
    for (const r of [missing, auth, api, lab]) assert.doesNotMatch(r.output, /ci_red/);
  });

  it("GitLab: skipped pipelines and pipelines waiting for a manual job count as done", async () => {
    for (const status of ["skipped", "manual"]) {
      const r = await run("ci-wait.sh", setup("gitlab"), { FAKE_PIPELINE: `[{"id":9,"status":"${status}","web_url":"u"}]` });
      assert.equal(r.exitCode, 0, `${status}: ${r.output}`);
      assert.equal(lastLine(r.output), GREEN);
    }
  });

  it("GitLab: a successful pipeline passes", async () => {
    const r = await run("ci-wait.sh", setup("gitlab"), { FAKE_PIPELINE: '[{"id":9,"status":"success","web_url":"u"}]' });
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(lastLine(r.output), GREEN);
  });
});

describe("deliver-pr: which CI failures reach fix_ci", () => {
  const { workflow } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "lib", "deliver-pr.dot"));
  assert.ok(workflow);

  it("green CI ends the run", () => {
    assert.equal(selectNext(workflow, "ci", { status: "succeeded" }, {}).next, "exit");
  });

  it("red CI (label ci_red from ci-wait.sh) goes to fix_ci", () => {
    const sel = selectNext(workflow, "ci", { status: "failed", preferredLabel: "ci_red" }, {});
    assert.equal(sel.next, "fix_ci");
    // the condition must be what selects the edge; the old unconditional edge also reached fix_ci
    assert.match(sel.reason, /condition preferred_label=ci_red/);
  });

  it("other failures (logged out, API error, timeout) end the run", () => {
    const sel = selectNext(workflow, "ci", { status: "failed", failureReason: "Timeout" }, { preferred_label: "ci_red" });
    assert.equal(sel.next, undefined);
    assert.equal(sel.status, "failed");
  });
});

describe("forge: card of a run delivered as PR/MR", () => {
  it("shows the link and offers only discard", () => {
    const { workflow } = loadWorkflowSource('digraph W { start [shape=Mdiamond]; exit [shape=Msquare]; start -> exit }');
    const state = createRunState({
      id: "p1", title: "Calc", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/p",
      branch: "run/p1", baseBranch: "main", inputs: {},
    });
    state.status = "succeeded";
    const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(plain(cardHints(state, "merge", false)), /\[m\]erge/);
    state.context.pr_url = "https://github.com/o/r/pull/7";
    assert.equal(plain(statusLine(state, Date.now())), "✓ PR github.com/o/r/pull/7");
    assert.equal(plain(cardHints(state, "merge", false)), "[d]iscard");
  });

  it("the detail view does not offer m merge for a PR run", () => {
    const { workflow } = loadWorkflowSource('digraph W { start [shape=Mdiamond]; exit [shape=Msquare]; start -> exit }');
    const state = createRunState({
      id: "p2", title: "Calc", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/p",
      branch: "run/p2", baseBranch: "main", inputs: {},
    });
    state.status = "succeeded";
    const footer = () => renderDetail({ run: state, stageIndex: 0, scroll: 0, unvisited: [], now: Date.now() }, 200, 30).join("\n");
    assert.match(footer(), /m merge/);
    state.context.pr_url = "https://github.com/o/r/pull/7";
    assert.doesNotMatch(footer(), /m merge/);
  });

  it("the detail view offers p PR only where p applies", () => {
    const { workflow } = loadWorkflowSource('digraph W { start [shape=Mdiamond]; exit [shape=Msquare]; start -> exit }');
    const state = createRunState({
      id: "p3", title: "Calc", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/p",
      branch: "run/p3", baseBranch: "main", inputs: {},
    });
    state.status = "succeeded";
    const footer = () => renderDetail({ run: state, stageIndex: 0, scroll: 0, unvisited: [], now: Date.now() }, 200, 30).join("\n");
    state.diff = { files: 2, added: 5, removed: 1 };
    assert.match(footer(), /p PR/);
    state.diff = { files: 0, added: 0, removed: 0 };
    assert.doesNotMatch(footer(), /p PR/, "empty diff: p would refuse it");
    state.diff = { files: 2, added: 5, removed: 1 };
    state.context.pr_url = "https://github.com/o/r/pull/7";
    assert.doesNotMatch(footer(), /p PR/, "already delivered");
  });
});
