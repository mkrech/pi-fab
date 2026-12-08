import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { Executors, PendingQuestion, RunState } from "../src/engine/types.ts";
import { renderDetail } from "../src/tui/detail-view.ts";
import { QuestionDialog } from "../src/tui/dialogs.ts";
import { renderMarkdown } from "../src/tui/markdown.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";

const strip = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()).join("\n");

const PLAN = `# Implementation plan: calculator CLI

1. **Create the package structure.**
   - \`calc/__init__.py\`
   - \`calc/core.py\` for pure logic, with no I/O and a long line that has to wrap somewhere
2. **Implement \`calc/core.py\`.**`;

describe("renderMarkdown", () => {
  it("drops the Markdown syntax and styles headings, emphasis and code", () => {
    const lines = renderMarkdown(PLAN, 60);
    const text = strip(lines);
    assert.match(text, /^Implementation plan: calculator CLI$/m);
    assert.doesNotMatch(text, /\*\*|`|^#/m);
    assert.match(text, /^1\. Create the package structure\.$/m);
    // bold and code are styled
    assert.ok(lines.some((l) => l.includes("\x1b[1m")));
    assert.ok(lines.some((l) => l.includes("\x1b[38;5;214m")));
  });

  it("keeps a wrapped list item indented", () => {
    const text = strip(renderMarkdown(PLAN, 60));
    const lines = text.split("\n");
    const i = lines.findIndex((l) => l.includes("calc/core.py for pure logic"));
    assert.ok(i >= 0);
    assert.match(lines[i + 1]!, /^\s{4,}\S/, "continuation is indented");
  });

  it("removes escape sequences from the text", () => {
    const text = strip(renderMarkdown("Plan \x1b]0;title\x07with \x1b[31mred\x1b[0m", 40));
    assert.equal(text, "Plan with red");
  });
});

describe("Markdown in the views", () => {
  const run = { repoName: "calc", title: "Calculator" } as RunState;
  const question = (format: PendingQuestion["detailsFormat"]): PendingQuestion => ({
    id: "q",
    kind: "gate",
    nodeId: "approve",
    title: "Accept plan?",
    details: "# Plan\n\n1. **Bold step** with `code`\n\nexit *1*",
    ...(format ? { detailsFormat: format } : {}),
    options: [{ key: "A", text: "Accept", value: "[A] Accept" }],
    freeform: false,
    createdAt: 0,
  });

  it("renders an agent's response in the answer dialog as Markdown", () => {
    const text = strip(new QuestionDialog(run, question("markdown"), () => {}, () => {}).render(100, 40));
    assert.match(text, /│Plan\s/);
    assert.match(text, /│exit 1\s/);
    assert.match(text, /1\. Bold step with code/);
    assert.doesNotMatch(text, /\*\*Bold step\*\*/);
  });

  it("keeps command output and older questions without a format as they are", () => {
    for (const format of ["text", undefined] as const) {
      const text = strip(new QuestionDialog(run, question(format), () => {}, () => {}).render(100, 40));
      assert.match(text, /# Plan/);
      assert.match(text, /\*\*Bold step\*\* with `code`/);
      assert.match(text, /exit \*1\*/);
    }
  });

  it("renders the last response of an agent stage in the details as Markdown", () => {
    const { workflow } = loadWorkflowSource(`digraph X { start [shape=Mdiamond] exit [shape=Msquare] plan [prompt="p"] start -> plan -> exit }`);
    const state = createRunState({ id: "r1", title: "Calc", workflow: workflow!, workflowPath: "x.fabro", repo: "/r", repoName: "r", worktree: "/r", branch: "run/r1", baseBranch: "main", inputs: {} });
    state.history.push({ nodeId: "plan", type: "agent", label: "Plan", visit: 1, status: "succeeded", startedAt: 0, endedAt: 1 });
    state.context["response.plan"] = "## Steps\n\n- **one**\n- `two`";
    const text = strip(renderDetail({ run: state, stageIndex: 0, scroll: 0, unvisited: [], now: 2 }, 120, 30));
    assert.match(text, /Last response/);
    assert.match(text, /Steps/);
    assert.match(text, /- one/);
    assert.doesNotMatch(text, /\*\*one\*\*|## Steps|`two`/);
  });
});

describe("the runner marks what a gate shows", () => {
  const executors: Executors = {
    async openSession() {
      return {
        async prompt() {
          return { text: "**plan**", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    async runCommand() {
      return { exitCode: 0, output: "3 passed *ok*", timedOut: false };
    },
  };

  async function pendingAfter(source: string): Promise<PendingQuestion> {
    const { workflow } = loadWorkflowSource(source);
    const state = createRunState({ id: "r", title: "t", workflow: workflow!, workflowPath: "x.fabro", repo: "/r", repoName: "r", worktree: "/r", branch: "run/r", baseBranch: "main", inputs: {} });
    const runner = new WorkflowRunner(workflow!, state, executors);
    void runner.run();
    const start = Date.now();
    while (!state.pending) {
      if (Date.now() - start > 2000) throw new Error("no question");
      await new Promise((r) => setTimeout(r, 5));
    }
    const q = state.pending;
    await runner.cancel();
    return q;
  }

  it("after an agent: Markdown", async () => {
    const q = await pendingAfter(`digraph X { start [shape=Mdiamond] exit [shape=Msquare] plan [prompt="p"] ok [shape=hexagon, label="OK?"]
      start -> plan -> ok  ok -> exit [label="[Y] Yes"] }`);
    assert.equal(q.details, "**plan**");
    assert.equal(q.detailsFormat, "markdown");
  });

  it("after a command: text", async () => {
    const q = await pendingAfter(`digraph X { start [shape=Mdiamond] exit [shape=Msquare] plan [prompt="p"] test [script="true"] ok [shape=hexagon, label="OK?"]
      start -> plan -> test -> ok  ok -> exit [label="[Y] Yes"] }`);
    assert.match(q.details ?? "", /3 passed/);
    assert.equal(q.detailsFormat, "text");
  });
});
