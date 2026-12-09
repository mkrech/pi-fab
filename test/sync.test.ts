// verify of the Fabro port: merges the base branch into the run branch and checks, with real git.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { runShell } from "../src/exec/local.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Repo with main and a run worktree on run/r1, each with its own change */
function setup(mainFile: string, mainText: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-sync-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(root, "app-run-r1");
  git(repo, "worktree", "add", "-q", "-b", "run/r1", wt, "main");
  writeFileSync(join(wt, "a.txt"), "from run\n");
  git(wt, "commit", "-q", "-am", "run");
  if (mainFile) {
    writeFileSync(join(repo, mainFile), mainText);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main moves on");
  }
  return { repo, wt };
}

describe("implement-plan: verify (merge in base, build, lint, check)", () => {
  const fabro = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "implement-plan.fabro")).workflow!;
  const VERIFY = str(fabro.nodes.get("verify")!.attrs, "script")!;
  const verify = (cwd: string) =>
    runShell({ cwd, script: VERIFY, language: "shell", env: { PI_FAB_BASE_BRANCH: "main" }, signal: new AbortController().signal, onOutput: () => {} });
  const board = (wt: string, files: Record<string, string>) => {
    mkdirSync(join(wt, ".board"), { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(wt, ".board", name), text);
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "checks");
  };

  it("merges in main and runs build, lint and check in order", async () => {
    const { wt } = setup("b.txt", "new in main\n");
    board(wt, { "build.sh": "echo build\n", "lint.sh": "echo lint\n", "check.sh": "test -f b.txt && echo check\n" });
    const r = await verify(wt);
    assert.equal(r.exitCode, 0, r.output);
    assert.match(r.output, /build[\s\S]*lint[\s\S]*check/);
  });

  it("stops as soon as a step fails (set -e)", async () => {
    const { wt } = setup("", "");
    board(wt, { "build.sh": "echo broken; exit 3\n", "check.sh": "echo check\n" });
    const r = await verify(wt);
    assert.notEqual(r.exitCode, 0);
    assert.doesNotMatch(r.output, /check/);
  });

  it("aborts the merge on conflicts with main", async () => {
    const { wt } = setup("a.txt", "different in main\n");
    board(wt, { "check.sh": "echo check\n" });
    const r = await verify(wt);
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /Conflicts while merging in main:[\s\S]*a\.txt/);
    assert.equal(git(wt, "status", "--porcelain"), "");
  });
});
