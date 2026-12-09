// Workflows are .dot files; repos set up with the .fabro extension of earlier versions keep working.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import { installBoardFiles } from "../src/board/setup.ts";
import { loadWorkflowFile, workflowFile } from "../src/workflow/load.ts";
import { execFileSync } from "node:child_process";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-ext-")));
after(() => rmSync(root, { recursive: true, force: true }));

/** A repo whose .board/workflows holds the bundled examples renamed to .fabro, as older versions set it up */
function oldRepo(name: string): string {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: repo });
  const target = join(repo, ".board", "workflows");
  cpSync(BUNDLED_WORKFLOWS, target, { recursive: true });
  const rename = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) rename(path);
      else if (entry.name.endsWith(".dot")) cpSync(path, path.replace(/\.dot$/, ".fabro")), rmSync(path);
    }
  };
  rename(target);
  return repo;
}

describe("workflow file extensions", () => {
  it("the bundled workflows are .dot files", () => {
    const files = readdirSync(BUNDLED_WORKFLOWS, { recursive: true }).map(String);
    assert.ok(files.includes("feature.dot") && files.includes(join("lib", "deliver-pr.dot")));
    assert.ok(!files.some((f) => f.endsWith(".fabro")));
  });

  it("workflowFile finds the same name with the other extension", () => {
    const dir = join(root, "files");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.fabro"), "digraph A {}");
    writeFileSync(join(dir, "b.dot"), "digraph B {}");
    assert.equal(workflowFile(join(dir, "a.dot")), join(dir, "a.fabro"));
    assert.equal(workflowFile(join(dir, "b.fabro")), join(dir, "b.dot"));
    assert.equal(workflowFile(join(dir, "c.dot")), join(dir, "c.dot"), "missing: unchanged, so the error names it");
  });

  it("a workflow naming its child x.dot loads x.fabro of an older repo", () => {
    const repo = oldRepo("child");
    // forge-pr names its children create-plan-from-task.dot and implement-plan.dot; the repo has .fabro files
    const load = loadWorkflowFile(join(repo, ".board", "workflows", "forge-pr.fabro"));
    assert.deepEqual(load.diagnostics.filter((d) => d.level === "error"), []);
    assert.ok(load.workflow?.subflows?.size, "the sub-workflows are expanded");
  });

  it("the board lists a repo's .fabro workflows instead of the .dot examples, and uses its lib/*.fabro", () => {
    const repo = oldRepo("board");
    const manager = new RunManager({ repo, executors: () => { throw new Error("no runs"); } });
    const listed = manager.listWorkflows();
    const feature = listed.filter((w) => w.name === "Feature");
    assert.equal(feature.length, 1);
    assert.equal(feature[0]!.bundled, false);
    assert.ok(feature[0]!.path.endsWith("feature.fabro"));
    assert.ok(manager.deliveryPath().endsWith(join(".board", "workflows", "lib", "deliver-pr.fabro")));
    assert.ok(manager.updatePath().endsWith(join(".board", "workflows", "lib", "update.fabro")));
  });

  it("init adds no .dot copy of a workflow the repo has as .fabro", () => {
    const repo = oldRepo("init");
    installBoardFiles(repo, () => {});
    assert.equal(existsSync(join(repo, ".board", "workflows", "feature.dot")), false);
    assert.equal(existsSync(join(repo, ".board", "workflows", "lib", "update.dot")), false);
  });
});
