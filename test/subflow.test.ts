// Sub-workflows (shape=house, stack.child_workflow): loading, validation and execution.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import type { CommandOptions, Executors, RunState } from "../src/engine/types.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";
import type { Workflow } from "../src/workflow/model.ts";
import { str } from "../src/workflow/model.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function files(map: Record<string, string>): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-subflow-")));
  roots.push(d);
  for (const [name, text] of Object.entries(map)) writeFileSync(join(d, name), text);
  return d;
}

const CHILD = `digraph Child {
  graph [goal="Build {{ inputs.plan }}", max_node_visits=2, default_fidelity="full", default_thread="work"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  work  [prompt="Build {{ inputs.plan }} for {{ inputs.task }} ({{ goal }})"]
  check [shape=parallelogram, script="child-check"]
  fix   [prompt="fix"]
  start -> work -> check
  check -> exit [condition="outcome=succeeded"]
  check -> fix
  fix -> check
}`;

const parent = (house: string, extra = "") => `digraph Parent {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  prep  [prompt="prep"]
  sub   [shape=house, ${house}]
  after [shape=parallelogram, script="after"]
  failed [shape=parallelogram, script="failed"]
  start -> prep -> sub
  sub -> after [condition="outcome=succeeded"]
  sub -> failed
  ${extra || "after -> exit"}
  failed -> exit
}`;

const MAPPED = 'stack.child_workflow="child.fabro", inputs.plan="{{ context.plan_path }}"';
const PREP = '{"context_updates": {"plan_path": "p.md"}}';

interface Mock {
  llm?: Record<string, string[]>;
  commands?: Record<string, number[]>;
}

function setup(workflow: Workflow, mock: Mock) {
  const state: RunState = createRunState({
    id: "s1", title: "Calc", workflow, workflowPath: "/tmp/p.fabro", repo: "", repoName: "", worktree: "/tmp/w",
    branch: "run/s1", baseBranch: "main", inputs: { task: "Calc" },
  });
  const prompts: { nodeId: string; text: string; model?: string }[] = [];
  const sessions: string[] = [];
  const llm = Object.fromEntries(Object.entries(mock.llm ?? {}).map(([k, v]) => [k, [...v]]));
  const cmds = Object.fromEntries(Object.entries(mock.commands ?? {}).map(([k, v]) => [k, [...v]]));
  const executors: Executors = {
    async openSession(options) {
      sessions.push(options.nodeId);
      return {
        async prompt(text) {
          const nodeId = state.currentNode ?? options.nodeId;
          prompts.push({ nodeId, text, ...(options.model ? { model: options.model } : {}) });
          return { text: llm[nodeId]?.shift() ?? "ok", aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {},
        async close() {},
      };
    },
    async runCommand(options: CommandOptions) {
      const exitCode = cmds[options.script]?.shift() ?? 0;
      return { exitCode, output: `${options.script} exit ${exitCode}`, timedOut: false };
    },
  };
  return { runner: new WorkflowRunner(workflow, state, executors), state, prompts, sessions };
}

function load(dir: string, file = "parent.fabro") {
  const result = loadWorkflowFile(join(dir, file));
  return { workflow: result.workflow!, errors: result.diagnostics.filter((d) => d.level === "error").map((d) => d.message), warnings: result.diagnostics.filter((d) => d.level === "warning").map((d) => d.message) };
}

const path = (state: RunState) => state.history.map((s) => s.nodeId).join(" ");

describe("sub-workflows: loading", () => {
  it("expands the child with prefixed IDs, redirected edges and its own graph defaults", () => {
    const { workflow, errors } = load(files({ "parent.fabro": parent(MAPPED), "child.fabro": CHILD }));
    assert.deepEqual(errors, []);
    for (const id of ["sub/start", "sub/work", "sub/check", "sub/fix"]) assert.ok(workflow.nodes.has(id), id);
    assert.ok(!workflow.nodes.has("sub/exit"), "the child's exit becomes the house node");
    assert.ok(workflow.edges.some((e) => e.from === "prep" && e.to === "sub/start"));
    assert.ok(workflow.edges.some((e) => e.from === "sub/check" && e.to === "sub" && e.conditionText === "outcome=succeeded"));
    const work = workflow.nodes.get("sub/work")!;
    assert.deepEqual(work.scope, ["sub"]);
    assert.equal(work.localId, "work");
    assert.equal(str(work.attrs, "fidelity"), "full");
    assert.equal(str(work.attrs, "thread_id"), "sub/work", "child threads never share a session with the parent");
    assert.equal(str(work.attrs, "max_visits"), "2", "max_node_visits of the child applies to its nodes");
    const sub = workflow.subflows!.get("sub")!;
    assert.equal(sub.entry, "sub/start");
    assert.equal(sub.name, "Child");
    assert.deepEqual(sub.inputs, { plan: "{{ context.plan_path }}" });
  });

  it("reports missing attributes and files, cycles, depth and ignored attributes", () => {
    const d = files({
      "noattr.fabro": parent("label=x"),
      "missing.fabro": parent('stack.child_workflow="nope.fabro"'),
      "a.fabro": parent('stack.child_workflow="b.fabro"'),
      "b.fabro": parent('stack.child_workflow="a.fabro"'),
      "d1.fabro": parent('stack.child_workflow="d2.fabro"'),
      "d2.fabro": parent('stack.child_workflow="d3.fabro"'),
      "d3.fabro": parent('stack.child_workflow="d4.fabro"'),
      "d4.fabro": parent('stack.child_workflow="d5.fabro"'),
      "d5.fabro": parent('stack.child_workflow="child.fabro"'),
      "i1.fabro": parent(`stack.child_dot_source="digraph I { start [shape=Mdiamond]; exit [shape=Msquare]; h [shape=house, stack.child_workflow=\\"d3.fabro\\"]; start -> h -> exit }"`),
      "empty.fabro": parent('stack.child_workflow="@"'),
      "poll.fabro": parent('stack.child_workflow="child.fabro", manager.poll_interval="10s", manager.max_cycles=0'),
      "child.fabro": CHILD,
    });
    assert.match(load(d, "noattr.fabro").errors.join("\n"), /Sub-workflow "sub" needs stack.child_workflow/);
    assert.match(load(d, "missing.fabro").errors.join("\n"), /"sub": file nope\.fabro not found/);
    assert.match(load(d, "a.fabro").errors.join("\n"), /sub-workflow cycle \(a\.fabro → b\.fabro → a\.fabro\)/);
    assert.match(load(d, "d1.fabro").errors.join("\n"), /nested deeper than 3 levels/);
    assert.deepEqual(load(d, "d3.fabro").errors, [], "three levels below the top are allowed (d4, d5, child)");
    assert.match(load(d, "i1.fabro").errors.join("\n"), /nested deeper than 3 levels/, "inline children count towards the depth");
    assert.match(load(d, "empty.fabro").errors.join("\n"), /stack\.child_workflow is empty/);
    const poll = load(d, "poll.fabro");
    assert.match(poll.errors.join("\n"), /manager\.max_cycles must be a positive whole number/);
    assert.match(poll.warnings.join("\n"), /manager\.poll_interval is ignored/);
  });

  it("supports nesting and inline children (stack.child_dot_source)", () => {
    const inline = 'digraph I { start [shape=Mdiamond]; exit [shape=Msquare]; step [prompt=\\"inner\\"]; start -> step -> exit }';
    const d = files({
      "parent.fabro": parent('stack.child_workflow="middle.fabro"'),
      "middle.fabro": `digraph Middle { start [shape=Mdiamond]; exit [shape=Msquare]; deep [shape=house, stack.child_dot_source="${inline}"]; start -> deep -> exit }`,
    });
    const { workflow, errors } = load(d);
    assert.deepEqual(errors, []);
    assert.deepEqual(workflow.nodes.get("sub/deep/step")?.scope, ["sub", "sub/deep"]);
    assert.ok(workflow.edges.some((e) => e.from === "sub/deep/step" && e.to === "sub/deep"));
    assert.ok(workflow.edges.some((e) => e.from === "sub/start" && e.to === "sub/deep/start"));
    assert.equal(workflow.subflows!.get("sub/deep")?.entry, "sub/deep/start");
  });

  it("the bundled forge-pr workflow wraps create-plan-from-task, implement-plan and deliver-pr", () => {
    const result = loadWorkflowFile(join(BUNDLED_WORKFLOWS, "forge-pr.fabro"));
    assert.deepEqual(result.diagnostics, []);
    const nodes = result.workflow!.nodes;
    for (const id of ["plan/write_plan", "plan/check_plan", "implement/implement", "implement/verify", "publish", "deliver/pr", "deliver/ci", "deliver/fix_ci"]) assert.ok(nodes.has(id), id);
    assert.equal(str(nodes.get("implement/verify")!.attrs, "retry_target"), "implement/fixup");
    // push gate: [P] continues with the delivery, [K] ends the run without pushing
    const edges = result.workflow!.edges.filter((e) => e.from === "publish").map((e) => `${e.label} -> ${e.to}`);
    assert.deepEqual(edges.sort(), ["[K] Keep local -> exit", "[P] Push -> deliver/start"]);
    assert.ok(result.workflow!.subflows!.get("deliver")!.delivery, "deliver-pr is marked delivery=true");
  });
});

describe("sub-workflows: execution", () => {
  const dir = () => files({ "parent.fabro": parent(MAPPED), "child.fabro": CHILD });

  it("runs the child inline with mapped inputs, its own goal and thread, then follows the parent's edges", async () => {
    const { workflow } = load(dir());
    const { runner, state, prompts, sessions } = setup(workflow, { llm: { prep: [PREP] }, commands: { "child-check": [1, 0] } });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(path(final), "start prep sub/start sub/work sub/check sub/fix sub/check sub after exit");
    const work = prompts.find((p) => p.nodeId === "sub/work")!.text;
    assert.match(work, /Build p\.md for Calc \(Build p\.md\)/, "inputs.plan from the context, {{ goal }} is the child's goal");
    assert.match(work, /Sub-workflow Child, its goal: Build p\.md/);
    assert.deepEqual(sessions, ["prep", "sub/work"], "work and fix share the child thread");
    const house = final.history.find((s) => s.nodeId === "sub")!;
    assert.equal(house.summary, "Child ✓");
    assert.equal(final.context["internal.subflow.sub.active"], false);
  });

  it("a failure inside the child fails the house node; the parent routes on", async () => {
    const { workflow } = load(dir());
    const { runner, state } = setup(workflow, { llm: { prep: [PREP] }, commands: { "child-check": [1, 1, 1] } });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(path(final), "start prep sub/start sub/work sub/check sub/fix sub/check sub/fix sub failed exit");
    const house = final.history.find((s) => s.nodeId === "sub")!;
    assert.equal(house.status, "failed");
    assert.match(house.summary ?? "", /Child ✗ Node "sub\/check" visited 2× \(node limit 2\)/);
    void state;
  });

  it("a child that reaches its exit over a failed stage fails the house node", async () => {
    const child = `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]
      tool [shape=parallelogram, script="tool"]
      start -> tool
      tool -> exit [condition="outcome=succeeded"]
      tool -> exit }`;
    const { workflow } = load(files({ "parent.fabro": parent('stack.child_workflow="child.fabro"'), "child.fabro": child }));
    const { runner } = setup(workflow, { commands: { tool: [1] } });
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub/tool sub failed exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /ended after failed sub\/tool/);
  });

  it("manager.stop_condition ends the child early as succeeded", async () => {
    const { workflow } = load(files({ "parent.fabro": parent(`${MAPPED}, manager.stop_condition="context.stop=true"`), "child.fabro": CHILD }));
    const { runner } = setup(workflow, { llm: { prep: [PREP], "sub/work": ['{"context_updates": {"stop": "true"}}'] } });
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub/work sub after exit");
    assert.equal(final.history.find((s) => s.nodeId === "sub")!.summary, "Child · stop condition met");
  });

  it("manager.max_cycles limits the stages of one child run", async () => {
    const { workflow } = load(files({ "parent.fabro": parent(`${MAPPED}, manager.max_cycles=3`), "child.fabro": CHILD }));
    const { runner } = setup(workflow, { llm: { prep: [PREP] }, commands: { "child-check": [1, 1] } });
    const final = await runner.run();
    // at most 3 stages of the child (its start is not counted), then the house node fails
    assert.equal(path(final), "start prep sub/start sub/work sub/check sub/fix sub failed exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /manager\.max_cycles 3 reached/);
  });

  it("goal gates of the child are checked at its end and send it to the retry target", async () => {
    const child = `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]
      check [shape=parallelogram, script="gate", goal_gate=true, retry_target="fix"]
      fix [prompt="fix"]
      start -> check -> exit
      fix -> check }`;
    const { workflow } = load(files({ "parent.fabro": parent('stack.child_workflow="child.fabro"'), "child.fabro": child }));
    const { runner } = setup(workflow, { commands: { gate: [1, 0] } });
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub/check sub/fix sub/check sub after exit");
  });

  it("an edge back to the house node starts the child again", async () => {
    const { workflow } = load(files({
      "parent.fabro": parent(MAPPED, 'after -> exit [condition="outcome=succeeded"]\n  after -> sub'),
      "child.fabro": CHILD,
    }));
    const { runner } = setup(workflow, { llm: { prep: [PREP] }, commands: { after: [1, 0] } });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(path(final), "start prep sub/start sub/work sub/check sub after sub/start sub/work sub/check sub after exit");
    assert.equal(final.visits["sub/start"], 2);
  });

  it("an unknown context key in inputs.NAME fails the house node", async () => {
    const { workflow } = load(dir());
    const { runner } = setup(workflow, {});
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub failed exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /Unbound variables: context\.plan_path/);
  });

  it("child nodes never fall back to the parent graph's retry_target, on_failure or limits", async () => {
    const child = `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]
      work [prompt="w"]
      check [shape=parallelogram, script="child-check"]
      start -> work -> check
      check -> exit [condition="outcome=succeeded"] }`;
    const d = files({
      "parent.fabro": parent('stack.child_workflow="child.fabro"').replace('graph [goal="{{ inputs.task }}"]', 'graph [goal="{{ inputs.task }}", retry_target="prep", on_failure="succeed", max_node_visits=1, default_fidelity="full"]'),
      "child.fabro": child,
    });
    const { workflow } = load(d);
    const { runner, sessions } = setup(workflow, { commands: { "child-check": [1] } });
    const final = await runner.run();
    // the child's check fails (no retry_target/on_failure of the parent), the house node fails;
    // the parent's on_failure=succeed then applies to the house node itself
    assert.equal(path(final), "start prep sub/start sub/work sub/check sub after exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /^C ✗ "sub\/check" failed/);
    assert.deepEqual(sessions, ["prep", "sub/work"], "the child's default fidelity is compact, it does not join the parent's run thread");
  });

  it("a goal gate whose retry_target is the child's exit fails the house node instead of looping", async () => {
    const child = `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]
      check [shape=parallelogram, script="gate", goal_gate=true, retry_target="exit"]
      start -> check -> exit }`;
    const { workflow } = load(files({ "parent.fabro": parent('stack.child_workflow="child.fabro"'), "child.fabro": child }));
    assert.equal(str(workflow.nodes.get("sub/check")!.attrs, "retry_target"), undefined);
    const { runner } = setup(workflow, { commands: { gate: [1] } });
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub/check sub failed exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /goal gate "sub\/check" not met/);
  });

  it("every start of the child begins fresh: visits, threads and goal gates of the previous run do not count", async () => {
    const child = `digraph C {
      graph [max_node_visits=1, default_fidelity="full"]
      start [shape=Mdiamond]; exit [shape=Msquare]
      work [prompt="w"]
      pick [shape=parallelogram, script="pick"]
      gate [shape=parallelogram, script="gate", goal_gate=true, retry_target="pick"]
      start -> work -> pick
      pick -> gate [condition="outcome=succeeded"]
      pick -> exit
      gate -> exit }`;
    const { workflow, errors } = load(files({
      "parent.fabro": parent('stack.child_workflow="child.fabro"', 'after -> exit [condition="outcome=succeeded"]\n  after -> sub'),
      "child.fabro": child,
    }));
    assert.deepEqual(errors, []);
    // run 1: pick ok, gate ok; parent loops back; run 2 (visits reset, so max_node_visits=1 allows it):
    // pick fails and skips the gate -> the gate of run 1 does not count -> retry at pick exceeds the limit
    const { runner, sessions } = setup(workflow, { commands: { after: [1], pick: [0, 1] } });
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub/work sub/pick sub/gate sub after sub/start sub/work sub/pick sub failed exit");
    assert.deepEqual(sessions, ["prep", "sub/work", "sub/work"], "a new thread session per child run");
  });

  it("a child stylesheet with placeholders is rendered with the child's inputs", async () => {
    const child = `digraph C {
      graph [model_stylesheet="* { model: {{ inputs.model }}; }"]
      start [shape=Mdiamond]; exit [shape=Msquare]
      work [prompt="w"]
      start -> work -> exit }`;
    const { workflow } = load(files({ "parent.fabro": parent('stack.child_workflow="child.fabro", inputs.model="kiro/sonnet"'), "child.fabro": child }));
    const { runner, prompts } = setup(workflow, {});
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(prompts.find((p) => p.nodeId === "sub/work")?.model, "kiro/sonnet");
    assert.equal(prompts.find((p) => p.nodeId === "prep")?.model, undefined);
  });
  it("max_visits on the house node is checked before the child starts again", async () => {
    const { workflow } = load(files({
      "parent.fabro": parent('stack.child_workflow="child.fabro", max_visits=1', 'after -> exit [condition="outcome=succeeded"]\n  after -> sub'),
      "child.fabro": `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]; work [shape=parallelogram, script="w"]; start -> work -> exit }`,
    }));
    const { runner } = setup(workflow, { commands: { after: [1] } });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /Node "sub" visited 1× \(node limit 1\)/);
    assert.equal(final.visits["sub/start"], 1, "the child does not run a second time");
  });

  it("a nested house node's visit limit fails the child it belongs to", async () => {
    const { workflow, errors } = load(files({
      "parent.fabro": parent('stack.child_workflow="mid.fabro"'),
      "mid.fabro": `digraph M { start [shape=Mdiamond]; exit [shape=Msquare]
        in [shape=house, stack.child_workflow="leaf.fabro", max_visits=1]
        again [shape=parallelogram, script="again"]
        start -> in -> again
        again -> exit [condition="outcome=succeeded"]
        again -> in }`,
      "leaf.fabro": `digraph L { start [shape=Mdiamond]; exit [shape=Msquare]; leaf [shape=parallelogram, script="leaf"]; start -> leaf -> exit }`,
    }));
    assert.deepEqual(errors, []);
    const { runner } = setup(workflow, { commands: { again: [1] } });
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(path(final), "start prep sub/start sub/in/start sub/in/leaf sub/in sub/again sub failed exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /M ✗ Node "sub\/in" visited 1× \(node limit 1\)/);
  });

  it("a goal gate whose retry_target is the child's start fails the house node instead of restarting it", async () => {
    const child = `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]
      check [shape=parallelogram, script="gate", goal_gate=true, retry_target="start"]
      start -> check -> exit }`;
    const { workflow } = load(files({ "parent.fabro": parent('stack.child_workflow="child.fabro"'), "child.fabro": child }));
    const { runner } = setup(workflow, { commands: { gate: [1] } });
    const final = await runner.run();
    assert.equal(path(final), "start prep sub/start sub/check sub failed exit");
    assert.match(final.history.find((s) => s.nodeId === "sub")!.summary ?? "", /goal gate "sub\/check" not met/);
  });

  it("a top-level goal gate whose retry_target is the exit fails the run instead of looping", async () => {
    const { workflow } = load(files({ "flat.fabro": `digraph F { start [shape=Mdiamond]; exit [shape=Msquare]
      g [shape=parallelogram, script="gate", goal_gate=true, retry_target="exit"]
      start -> g -> exit }` }), "flat.fabro");
    const { runner } = setup(workflow, { commands: { gate: [1] } });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /Goal gate "g" not met/);
  });

  it("child nodes do not use the parent graph's stylesheet", async () => {
    const child = `digraph C { start [shape=Mdiamond]; exit [shape=Msquare]; work [prompt="w"]; start -> work -> exit }`;
    const { workflow } = load(files({
      "parent.fabro": parent('stack.child_workflow="child.fabro"').replace('graph [goal="{{ inputs.task }}"]', 'graph [goal="{{ inputs.task }}", model_stylesheet="* { model: parent/m; }"]'),
      "child.fabro": child,
    }));
    const { runner, prompts } = setup(workflow, {});
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(prompts.find((p) => p.nodeId === "prep")?.model, "parent/m");
    assert.equal(prompts.find((p) => p.nodeId === "sub/work")?.model, undefined);
  });

  it("a directory as stack.child_workflow is reported, not a crash", () => {
    const d = files({ "parent.fabro": parent('stack.child_workflow="prompts"') });
    mkdirSync(join(d, "prompts"));
    const { errors } = load(d);
    assert.ok(errors.some((e) => /"sub": file prompts not found/.test(e)), errors.join("\n"));
  });
  it("a top-level goal gate retrying at the start loops over the workflow, bounded by max_node_visits", async () => {
    const { workflow } = load(files({ "flat.fabro": `digraph F { graph [max_node_visits=2]
      start [shape=Mdiamond]; exit [shape=Msquare]
      g [shape=parallelogram, script="gate", goal_gate=true, retry_target="start"]
      start -> g -> exit }` }), "flat.fabro");
    const { runner } = setup(workflow, { commands: { gate: [1, 1, 1] } });
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(path(final), "start g start g");
    assert.match(final.error ?? "", /Node "start" visited 2× \(graph limit 2\)/);
  });
});
