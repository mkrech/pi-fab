import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { runShell } from "../src/exec/local.ts";
import { loadWorkflowFile, loadWorkflowSource } from "../src/workflow/load.ts";
import { placeholdersInShellQuotes, render, shellQuote } from "../src/workflow/template.ts";

const QUOTE_WARNING = /stands inside quotes in the script/;

describe("placeholdersInShellQuotes", () => {
  it("accepts unquoted placeholders", () => {
    assert.deepEqual(placeholdersInShellQuotes("spec={{ inputs.spec }}\necho {{ goal }}"), []);
  });

  it("finds placeholders in double and single quotes", () => {
    assert.deepEqual(placeholdersInShellQuotes('echo "task: {{ inputs.task }}"'), ["inputs.task"]);
    assert.deepEqual(placeholdersInShellQuotes("echo '{{ goal }}'"), ["goal"]);
  });

  it("knows where quotes end", () => {
    assert.deepEqual(placeholdersInShellQuotes(`echo "a" {{ goal }} 'b' {{ inputs.x }}`), []);
    assert.deepEqual(placeholdersInShellQuotes(`echo "it's" {{ goal }}`), []);
  });

  it("respects backslash escapes", () => {
    assert.deepEqual(placeholdersInShellQuotes(`echo \\" {{ goal }} \\"`), []);
    assert.deepEqual(placeholdersInShellQuotes(`echo "a \\" {{ goal }}"`), ["goal"]);
  });

  it("ignores comments", () => {
    assert.deepEqual(placeholdersInShellQuotes(`# "{{ goal }}"\necho {{ goal }}`), []);
    assert.deepEqual(placeholdersInShellQuotes(`echo a#"{{ goal }}"`), ["goal"]);
  });

  it("reports each placeholder once", () => {
    assert.deepEqual(placeholdersInShellQuotes(`echo "{{ goal }}" "{{ goal }}"`), ["goal"]);
  });
});

describe("why quoted placeholders are dangerous", () => {
  async function exec(script: string, task: string): Promise<string> {
    const cwd = mkdtempSync(join(tmpdir(), "pi-fab-quote-"));
    const rendered = render(script, { inputs: { task }, vars: {} }, shellQuote);
    const result = await runShell({ cwd, script: rendered, language: "shell", signal: new AbortController().signal, onOutput: () => {} });
    return result.output.trim();
  }

  it("unquoted: the value stays literal", async () => {
    assert.equal(await exec("echo {{ inputs.task }}", "ok $(echo INJECTED)"), "ok $(echo INJECTED)");
  });

  it("inside double quotes: $(…) in the value runs", async () => {
    assert.match(await exec('echo "{{ inputs.task }}"', "ok $(echo INJECTED)"), /'ok INJECTED'/);
  });
});

describe("pi-fab check warns about quoted placeholders", () => {
  it("in a command node", () => {
    const { diagnostics } = loadWorkflowSource(`
      digraph Q { graph [goal="{{ inputs.task }}"]
        start [shape=Mdiamond] exit [shape=Msquare]
        run [script="echo '{{ inputs.task }}'"]
        start -> run -> exit }`);
    const warnings = diagnostics.filter((d) => d.level === "warning" && QUOTE_WARNING.test(d.message));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.message, /"run": \{\{ inputs\.task \}\}/);
  });

  it("not for unquoted placeholders or Python scripts", () => {
    const { diagnostics } = loadWorkflowSource(`
      digraph Q { graph [goal="{{ inputs.task }}"]
        start [shape=Mdiamond] exit [shape=Msquare]
        sh [script="echo {{ inputs.task }}"]
        py [script="print('{{ inputs.task }}')", language="python"]
        start -> sh -> py -> exit }`);
    assert.deepEqual(diagnostics.filter((d) => QUOTE_WARNING.test(d.message)), []);
  });

  it("not for the bundled examples", () => {
    const lib = readdirSync(join(BUNDLED_WORKFLOWS, "lib")).filter((f) => f.endsWith(".fabro")).map((f) => join("lib", f));
    for (const file of [...readdirSync(BUNDLED_WORKFLOWS).filter((f) => f.endsWith(".fabro")), ...lib]) {
      const { diagnostics } = loadWorkflowFile(join(BUNDLED_WORKFLOWS, file));
      assert.deepEqual(diagnostics.filter((d) => QUOTE_WARNING.test(d.message)), [], file);
    }
  });
});
