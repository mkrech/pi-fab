// Bundled shell scripts (examples/workflows/scripts) and script="@file" in the loader.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { runShell } from "../src/exec/local.ts";
import { loadWorkflowFile, loadWorkflowSource } from "../src/workflow/load.ts";
import { str } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function dir(files: Record<string, string> = {}): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-scripts-")));
  roots.push(d);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(d, name, ".."), { recursive: true });
    writeFileSync(join(d, name), text);
  }
  return d;
}

async function run(script: string, cwd: string, env: Record<string, string> = {}) {
  const text = readFileSync(join(BUNDLED_WORKFLOWS, "scripts", script), "utf8");
  return runShell({ cwd, script: text, language: "shell", env, signal: new AbortController().signal, onOutput: () => {} });
}

/** check.sh that is red without tests, unless PI_FAB_ALLOW_NO_TESTS=1 */
const STRICT = 'if [ "$PI_FAB_ALLOW_NO_TESTS" = 1 ]; then echo allowed; exit 0; fi; echo "no tests"; exit 1\n';

describe("scripts/check.sh", () => {
  it("calls .board/check.sh and passes on its exit code", async () => {
    assert.equal((await run("check.sh", dir({ ".board/check.sh": "echo good\n" }))).exitCode, 0);
    assert.equal((await run("check.sh", dir({ ".board/check.sh": "exit 3\n" }))).exitCode, 3);
  });

  it("is red without a check and without package.json, with a FAIL line", async () => {
    const r = await run("check.sh", dir());
    assert.equal(r.exitCode, 1);
    assert.match(r.output, /^FAIL: No check configured/m);
  });

  it("does not set PI_FAB_ALLOW_NO_TESTS (verify requires tests)", async () => {
    assert.equal((await run("check.sh", dir({ ".board/check.sh": STRICT }))).exitCode, 1);
  });
});

describe("script=\"@file\" in the loader", () => {
  it("loads the script relative to the workflow file", () => {
    const { workflow, diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "quick.fabro"));
    assert.deepEqual(diagnostics, []);
    assert.equal(str(workflow!.nodes.get("checks")!.attrs, "script"), readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "check.sh"), "utf8"));
  });

  it("reports a missing script file as an error", () => {
    const d = dir();
    const { diagnostics } = loadWorkflowSource(
      `digraph X { start [shape=Mdiamond] exit [shape=Msquare] c [shape=parallelogram, script="@scripts/missing.sh"] start -> c -> exit }`,
      join(d, "x.fabro"),
    );
    assert.ok(diagnostics.some((x) => x.level === "error" && /"c": file @scripts\/missing\.sh not found/.test(x.message)));
  });
});
