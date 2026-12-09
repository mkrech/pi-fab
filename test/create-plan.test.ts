// create-plan: the check_plan node with real git, and the flow in the runner.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { WorkflowRunner, failLine } from "../src/engine/runner.ts";
import { statusLine } from "../src/tui/cards.ts";
import { createRunState } from "../src/engine/state.ts";
import type { Executors } from "../src/engine/types.ts";
import { runShell } from "../src/exec/local.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";
import { render, shellQuote } from "../src/workflow/template.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const WF_PATH = join(BUNDLED_WORKFLOWS, "create-plan.fabro");
const { workflow, diagnostics } = loadWorkflowFile(WF_PATH);

/** Repo with a committed spec and a run worktree in which `files` are changed and committed */
function runWith(files: Record<string, string>, baseFiles: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-plan-")));
  roots.push(root);
  const repo = join(root, "app");
  mkdirSync(join(repo, ".scratch", "calculator"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, ".scratch", "calculator", "spec.md"), "# Spec\n");
  writeFileSync(join(repo, "app.py"), "print(1)\n");
  for (const [name, text] of Object.entries(baseFiles)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const wt = join(root, "app-run");
  git(repo, "worktree", "add", "-q", "-b", "run/p", wt, "main");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, name)), { recursive: true });
    writeFileSync(join(wt, name), text);
  }
  if (Object.keys(files).length > 0) {
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "plan");
  }
  return wt;
}

async function checkPlan(wt: string, spec: string, node = "check_plan") {
  const script = render(str(workflow!.nodes.get(node)!.attrs, "script")!, { goal: "", inputs: { spec, task: "x" }, vars: {} }, shellQuote);
  return runShell({ cwd: wt, script, language: "shell", env: { PI_FAB_BASE_BRANCH: "main" }, signal: new AbortController().signal, onOutput: () => {} });
}

describe("create-plan", () => {
  it("is valid without errors or warnings and asks for spec", () => {
    assert.deepEqual(diagnostics, []);
    assert.match(str(workflow!.attrs, "goal")!, /inputs\.spec/);
  });

  it("check_plan: green with plan.md next to the spec and newly created checks (spec as file or folder)", async () => {
    const files = {
      ".scratch/calculator/plan.md": "# Plan\n1. ...\n",
      "GLOSSARY.md": "# G\n",
      "docs/adr/0001-x.md": "# ADR\n",
      ".board/check.sh": "echo check\n",
      ".board/build.sh": "echo build\n",
      ".board/lint.sh": "echo lint\n",
    };
    const r1 = await checkPlan(runWith(files), ".scratch/calculator/spec.md");
    assert.equal(r1.exitCode, 0, r1.output);
    assert.match(r1.output, /OK: \.scratch\/calculator\/plan\.md/);
    const r2 = await checkPlan(runWith(files), ".scratch/calculator/");
    assert.equal(r2.exitCode, 0, r2.output);
  });

  it("check_spec: green with an existing spec, red with a suggestion for a wrong path", async () => {
    const wt = runWith({});
    const ok = await checkPlan(wt, ".scratch/calculator/spec.md", "check_spec");
    assert.equal(ok.exitCode, 0, ok.output);
    const dir = await checkPlan(wt, ".scratch/calculator", "check_spec");
    assert.equal(dir.exitCode, 0, dir.output);
    const bad = await checkPlan(wt, "spec.md", "check_spec");
    assert.equal(bad.exitCode, 1);
    assert.match(bad.output, /FAIL: spec not found: spec\.md[\s\S]*Did you mean:\n\.scratch\/calculator\/spec\.md/);
  });

  it("Runner: a wrong spec path ends the run immediately without starting the agent", async () => {
    const state = createRunState({
      id: "c2", title: "x", workflow: workflow!, workflowPath: WF_PATH, repo: "", repoName: "", worktree: "/tmp/c", branch: "run/c2", baseBranch: "main",
      inputs: { task: "x", spec: "spec.md" },
    });
    let sessions = 0;
    const executors: Executors = {
      async openSession() {
        sessions++;
        throw new Error("must not start");
      },
      async runCommand(options) {
        options.onOutput("FAIL: spec not found: spec.md");
        return { exitCode: 1, output: "FAIL: spec not found: spec.md", timedOut: false };
      },
    };
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "failed");
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "check_spec"]);
    assert.equal(sessions, 0);
    // The FAIL line appears in the error and on the card, not just "exit 1"
    assert.match(final.error ?? "", /exit 1: spec not found: spec\.md/);
    assert.equal(final.history.at(-1)?.summary, "spec not found: spec.md");
    assert.match(statusLine(final, Date.now()), /✗ spec not found: spec\.md/);
  });

  it("failLine: first FAIL, ERROR or Fehler line without the prefix", () => {
    assert.equal(failLine("ok\nFAIL: a missing\nFAIL: b"), "a missing");
    assert.equal(failLine("  ERROR: broken"), "broken");
    assert.equal(failLine("Fehler: Keine Tests gefunden"), "Keine Tests gefunden");
    assert.equal(failLine("FAILED (failures=1)\nexit 1"), undefined, "unittest summary does not count");
    assert.equal(failLine("FAIL:"), undefined);
  });

  it("check_plan: red without plan.md and without check.sh", async () => {
    const r = await checkPlan(runWith({}), ".scratch/calculator/spec.md");
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: no plan\.md created or changed/);
    assert.match(r.output, /FAIL: \.board\/check\.sh missing/);
    assert.match(r.output, /FAIL: \.board\/build\.sh missing/);
  });

  it("check_plan: red if build.sh or lint.sh are red on the current state", async () => {
    const r = await checkPlan(
      runWith({ ".scratch/calculator/plan.md": "# Plan\n", ".board/check.sh": "echo check\n", ".board/build.sh": "echo build\n", ".board/lint.sh": "exit 1\n" }),
      ".scratch/calculator/spec.md",
    );
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: \.board\/lint\.sh is red on the current state/);
    assert.doesNotMatch(r.output, /build\.sh is/);
  });

  it("check_plan: check.sh runs with PI_FAB_ALLOW_NO_TESTS=1", async () => {
    const check = 'if [ "$PI_FAB_ALLOW_NO_TESTS" = 1 ]; then exit 0; fi; exit 1\n';
    const r = await checkPlan(runWith({ ".scratch/calculator/plan.md": "# Plan\n", ".board/check.sh": check, ".board/build.sh": "true\n" }), ".scratch/calculator/spec.md");
    assert.equal(r.exitCode, 0, r.output);
  });

  it("check_plan: green with an existing, unchanged check.sh", async () => {
    const r = await checkPlan(runWith({ ".scratch/calculator/plan.md": "# Plan\n" }, { ".board/check.sh": "echo old\n", ".board/build.sh": "echo build\n" }), ".scratch/calculator/spec.md");
    assert.equal(r.exitCode, 0, r.output);
  });

  it("check_plan: red if an existing check.sh is changed", async () => {
    const r = await checkPlan(
      runWith({ ".scratch/calculator/plan.md": "# Plan\n", ".board/check.sh": "echo new\n" }, { ".board/check.sh": "echo old\n", ".board/build.sh": "echo build\n" }),
      ".scratch/calculator/spec.md",
    );
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: \.board\/check\.sh already existed/);
  });

  it("check_plan: red if the plan run changes code", async () => {
    const r = await checkPlan(runWith({ ".scratch/calculator/plan.md": "# Plan\n", ".board/check.sh": "echo\n", ".board/build.sh": "true\n", "app.py": "print(2)\n" }), ".scratch/calculator/spec.md");
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /may only create plan\.md[\s\S]*app\.py/);
  });

  it("Runner: write_plan gets the spec path and revises in the same session after a red check_plan", async () => {
    const state = createRunState({
      id: "c1", title: "Calculator", workflow: workflow!, workflowPath: WF_PATH, repo: "", repoName: "", worktree: "/tmp/c", branch: "run/c1", baseBranch: "main",
      inputs: { task: "Calculator", spec: ".scratch/calculator/spec.md" },
    });
    const prompts: { node: string; text: string }[] = [];
    let sessions = 0;
    let checks = 0;
    const executors: Executors = {
      async openSession() {
        sessions++;
        return {
          sessionFile: "/tmp/s.jsonl",
          resumed: false,
          async prompt(text) {
            prompts.push({ node: state.currentNode ?? "", text });
            return { text: ".scratch/calculator/plan.md", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
      async runCommand(options) {
        if (options.script.includes("spec not found")) return { exitCode: 0, output: "OK: spec", timedOut: false };
        checks++;
        const exitCode = checks === 1 ? 1 : 0;
        const output = exitCode ? "FAIL: .scratch/calculator/plan.md missing or empty" : "OK";
        options.onOutput(output);
        return { exitCode, output, timedOut: false };
      },
      async checkpoint() {
        return true;
      },
    };
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "check_spec", "write_plan", "check_plan", "write_plan", "check_plan", "exit"]);
    assert.equal(sessions, 1, "both passes in thread plan");
    assert.match(prompts[0]!.text, /Goal: Implementation plan for the spec \.scratch\/calculator\/spec\.md/);
    assert.match(prompts[1]!.text, /New since your last stage[\s\S]*FAIL: \.scratch\/calculator\/plan\.md missing/);
  });

  it("check_plan: red with several plan.md", async () => {
    const r = await checkPlan(
      runWith({ ".scratch/calculator/plan.md": "# A\n", ".scratch/other/plan.md": "# B\n", ".board/check.sh": "echo\n", ".board/build.sh": "true\n" }),
      ".scratch/calculator/spec.md",
    );
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /FAIL: several plan\.md changed/);
  });
});

describe("create-plan-from-task", () => {
  const path = join(BUNDLED_WORKFLOWS, "create-plan-from-task.fabro");
  const loaded = loadWorkflowFile(path);

  it("is valid, needs only the task and shares prompt and check script with create-plan", () => {
    assert.deepEqual(loaded.diagnostics, []);
    const placeholders = [...(str(loaded.workflow!.attrs, "goal") ?? "").matchAll(/\{\{\s*inputs\.(\w+)/g)].map((m) => m[1]);
    assert.deepEqual(placeholders, ["task"]);
    assert.equal(str(loaded.workflow!.nodes.get("write_plan")!.attrs, "prompt"), str(workflow!.nodes.get("write_plan")!.attrs, "prompt"));
    assert.equal(str(loaded.workflow!.nodes.get("check_plan")!.attrs, "script"), str(workflow!.nodes.get("check_plan")!.attrs, "script"));
  });

  it("check_plan: green with a new .scratch/<short-name>/plan.md", async () => {
    const r = await checkPlan(runWith({ ".scratch/cli-calculator/plan.md": "# Plan\n## Task\n…\n", ".board/check.sh": "echo\n", ".board/build.sh": "true\n" }), "");
    assert.equal(r.exitCode, 0, r.output);
    assert.match(r.output, /OK: \.scratch\/cli-calculator\/plan\.md/);
  });

  it("Runner: the prompt gets the description as the goal", async () => {
    const state = createRunState({
      id: "t1", title: "CLI calculator in Python, four basic operations", workflow: loaded.workflow!, workflowPath: path, repo: "", repoName: "", worktree: "/tmp/t", branch: "run/t1", baseBranch: "main",
      inputs: { task: "CLI calculator in Python, four basic operations" },
    });
    const prompts: string[] = [];
    const executors: Executors = {
      async openSession() {
        return {
          async prompt(text) {
            prompts.push(text);
            return { text: ".scratch/cli-calculator/plan.md", aborted: false };
          },
          async steer() {},
          async followUp() {},
          async abort() {},
          async close() {},
        };
      },
      async runCommand() {
        return { exitCode: 0, output: "OK", timedOut: false };
      },
    };
    const final = await new WorkflowRunner(loaded.workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "write_plan", "check_plan", "exit"]);
    assert.match(prompts[0]!, /Goal: Implementation plan for: CLI calculator in Python, four basic operations/);
    assert.match(prompts[0]!, /free description[\s\S]*\.scratch\/<short-name>\/plan\.md/);
  });
});
