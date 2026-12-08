import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WorkflowRunner } from "../src/engine/runner.ts";
import { createRunState } from "../src/engine/state.ts";
import { type CommandOptions, type Executors, type LlmSessionOptions, ModelError, type RunState } from "../src/engine/types.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BUNDLED_WORKFLOWS } from "../src/board/manager.ts";
import { columnFor } from "../src/board/columns.ts";

interface Script {
  /** Answers per node ID, in order */
  llm?: Record<string, string[]>;
  /** Exit codes per script text, in order */
  commands?: Record<string, number[]>;
  /** Nodes whose prompt hangs until cancelled (to interrupt in the middle of a stage) */
  hang?: string[];
  /** Nodes whose model call fails (like a 403 from the provider) */
  modelError?: string[];
}

interface Recorder {
  prompts: { nodeId: string; text: string; options: LlmSessionOptions }[];
  sessionsOpened: string[];
  sessionsClosed: number;
  commands: string[];
  envs: (Record<string, string> | undefined)[];
  checkpoints: string[];
}

/** Mock executors; currentNode returns the node that is running (thread sessions serve several) */
function mockExecutors(
  script: Script,
  currentNode: () => string,
  opts: { resumable?: boolean } = {},
): { executors: Executors; rec: Recorder } {
  const rec: Recorder = { prompts: [], sessionsOpened: [], sessionsClosed: 0, commands: [], envs: [], checkpoints: [] };
  const llm = Object.fromEntries(Object.entries(script.llm ?? {}).map(([k, v]) => [k, [...v]]));
  const cmds = Object.fromEntries(Object.entries(script.commands ?? {}).map(([k, v]) => [k, [...v]]));
  const executors: Executors = {
    async openSession(options) {
      rec.sessionsOpened.push(options.nodeId);
      const resumed = options.resumeSessionFile !== undefined && opts.resumable === true;
      let release: (() => void) | undefined;
      return {
        sessionFile: resumed ? options.resumeSessionFile! : `/tmp/sessions/${options.nodeId}-${rec.sessionsOpened.length}.jsonl`,
        resumed,
        async prompt(text) {
          const nodeId = currentNode() || options.nodeId;
          rec.prompts.push({ nodeId, text, options });
          if (script.hang?.includes(nodeId)) {
            await new Promise<void>((resolve) => (release = resolve));
            return { text: "", aborted: true };
          }
          if (script.modelError?.includes(nodeId)) throw new ModelError("Model call failed: 403 Forbidden");
          const answers = llm[nodeId];
          const answer = answers && answers.length > 0 ? answers.shift()! : "ok";
          options.onStats({ tokens: 100, cost: 0.01 });
          return { text: answer, aborted: false };
        },
        async steer() {},
        async followUp() {},
        async abort() {
          release?.();
        },
        async close() {
          rec.sessionsClosed++;
        },
      };
    },
    async runCommand(options: CommandOptions) {
      rec.commands.push(options.script);
      rec.envs.push(options.env);
      const codes = cmds[options.script];
      const exitCode = codes && codes.length > 0 ? codes.shift()! : 0;
      options.onOutput(`output of ${options.script}\n`);
      return { exitCode, output: `output of ${options.script}\nexit ${exitCode}`, timedOut: false };
    },
    async checkpoint(_cwd, message) {
      rec.checkpoints.push(message);
      return true;
    },
  };
  return { executors, rec };
}

function setup(source: string, script: Script, inputs: Record<string, string> = {}) {
  const { workflow, diagnostics } = loadWorkflowSource(source);
  assert.ok(workflow);
  assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
  const state: RunState = createRunState({
    id: "r1",
    title: "Test task",
    workflow,
    workflowPath: "/tmp/wf.fabro",
    repo: "/tmp/repo",
    repoName: "repo",
    worktree: "/tmp/repo-run-r1",
    branch: "run/r1",
    baseBranch: "main",
    inputs,
  });
  const { executors, rec } = mockExecutors(script, () => state.currentNode ?? "");
  const runner = new WorkflowRunner(workflow, state, executors);
  return { runner, state, rec };
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout while waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const FEATURE = `
digraph Feature {
  graph [goal="{{ inputs.task }}", max_node_visits=4,
         model_stylesheet="* { model: claude-haiku-4-5; reasoning_effort: low; } .coding { model: claude-sonnet-4-5; }"]
  start [shape=Mdiamond]
  exit  [shape=Msquare]
  plan    [label="Plan", shape=tab, prompt="Plan for: {{ goal }}"]
  approve [label="Accept plan?", shape=hexagon]
  subgraph cluster_impl {
    label = "Coding"
    node [thread_id="impl", fidelity="full"]
    implement [label="Implement", prompt="Implement the plan."]
    fix       [label="Fix", prompt="Fix the checks."]
  }
  checks [label="Checks", script="npm test"]
  review [label="Review", prompt="Review", output_schema="routing"]
  start -> plan -> approve
  approve -> implement [label="[A] Accept"]
  approve -> plan      [label="[R] Revise"]
  implement -> checks
  checks -> review [condition="outcome=succeeded"]
  checks -> fix
  fix -> checks
  review -> exit      [condition="outcome=succeeded"]
  review -> implement [label="Changes"]
}`;

describe("WorkflowRunner", () => {
  it("runs the feature workflow with gate, fix loop and review", async () => {
    const { runner, state, rec } = setup(
      FEATURE,
      {
        llm: {
          plan: ["1. Middleware\n2. Tests"],
          review: ['Looks good. {"outcome": "succeeded"}'],
        },
        commands: { "npm test": [1, 0] },
      },
      { task: "Rate limiting" },
    );
    const done = runner.run();

    await waitFor(() => state.status === "waiting");
    assert.equal(state.currentNode, "approve");
    assert.equal(state.pending?.title, "Accept plan?");
    assert.deepEqual(state.pending?.options.map((o) => o.key), ["A", "R"]);
    assert.match(state.pending?.details ?? "", /Middleware/);
    // the plan is an agent's response, so the board shows it as Markdown
    assert.equal(state.pending?.detailsFormat, "markdown");
    runner.answer(state.pending!.id, { value: "[A] Accept", text: "Please use Redis" });

    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => `${s.nodeId}:${s.status}`),
      [
        "start:succeeded",
        "plan:succeeded",
        "approve:succeeded",
        "implement:succeeded",
        "checks:failed",
        "fix:succeeded",
        "checks:succeeded",
        "review:succeeded",
        "exit:succeeded",
      ],
    );
    assert.equal(final.goal, "Rate limiting");
    assert.equal(final.context["human.gate.text"], "Please use Redis");
    assert.equal(final.context["human.gate.selected"], "A");
    assert.equal(final.verifyStarted, true);

    // implement and fix share one session (thread impl, fidelity full)
    assert.deepEqual(rec.sessionsOpened, ["plan", "implement", "review"]);
    const planPrompt = rec.prompts.find((p) => p.nodeId === "plan")!;
    assert.match(planPrompt.text, /Plan for: Rate limiting/);
    assert.equal(planPrompt.options.kind, "prompt");
    assert.equal(planPrompt.options.model, "claude-haiku-4-5");
    assert.equal(planPrompt.options.thinking, "low");
    const implementPrompt = rec.prompts.find((p) => p.nodeId === "implement")!;
    assert.equal(implementPrompt.options.model, "claude-sonnet-4-5", "subgraph label becomes class .coding");
    assert.match(implementPrompt.text, /Please use Redis/, "note from the gate ends up in the preamble");
    const fixPrompt = rec.prompts.find((p) => p.nodeId === "fix")!;
    assert.doesNotMatch(fixPrompt.text, /Context from the run so far/, "fidelity=full: no preamble in the thread");
    assert.match(fixPrompt.text, /New since your last stage[\s\S]*checks \(command\): failed – exit 1[\s\S]*output of npm test/);
    const reviewPrompt = rec.prompts.find((p) => p.nodeId === "review")!;
    assert.match(reviewPrompt.text, /## Routing/);
    assert.match(reviewPrompt.text, /Output of checks/);

    assert.deepEqual(rec.commands, ["npm test", "npm test"]);
    assert.ok(rec.checkpoints.some((c) => c.includes("implement")));
    assert.equal(final.stats.tokens, 300);
    assert.equal(rec.sessionsClosed, 3, "all sessions are closed");
  });

  it("goes back to the plan on Revise and stops at the visit limit", async () => {
    const { runner, state } = setup(FEATURE, {}, { task: "x" });
    let finished = false;
    const done = runner.run().finally(() => (finished = true));
    while (!finished) {
      await waitFor(() => finished || state.status === "waiting");
      if (state.pending) runner.answer(state.pending.id, { value: "[R] Revise" });
    }
    const final = await done;
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /graph limit 4/);
    assert.equal(final.visits.plan, 4);
  });

  it("follows preferred_next_label from the review", async () => {
    const { runner, state } = setup(
      FEATURE,
      // conditions beat preferred_label (Fabro order), hence outcome=failed + label
      { llm: { review: ['{"outcome": "failed", "preferred_next_label": "Changes"}', '{"outcome": "succeeded"}'] } },
      { task: "x" },
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    runner.answer(state.pending!.id, { value: "[A] Accept" });
    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    const ids = final.history.map((s) => s.nodeId);
    assert.deepEqual(ids.slice(-5), ["review", "implement", "checks", "review", "exit"]);
    assert.equal(final.visits.review, 2);
    assert.equal(final.visits.implement, 2);
  });

  it("goal with Kiro stylesheet: work with Sonnet, audit with Opus", async () => {
    const source = readFileSync(join(BUNDLED_WORKFLOWS, "goal.fabro"), "utf8").replace(
      "max_node_visits=14",
      'max_node_visits=14, model_stylesheet="* { model: kiro/claude-sonnet-5-5; reasoning_effort: high; } #audit { model: kiro/claude-opus-5-5; }"',
    );
    const { workflow, diagnostics } = loadWorkflowSource(source, join(BUNDLED_WORKFLOWS, "goal.fabro"));
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "g2", title: "x", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/g", branch: "run/g2", baseBranch: "main", inputs: { task: "x" },
    });
    const { executors, rec } = mockExecutors({ llm: { audit: ['{"outcome": "succeeded", "preferred_next_label": "Done"}'] } }, () => state.currentNode ?? "");
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    const model = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options.model;
    assert.equal(model("work"), "kiro/claude-sonnet-5-5");
    assert.equal(model("audit"), "kiro/claude-opus-5-5");
    assert.equal(final.history.find((s) => s.nodeId === "audit")?.model, "kiro/claude-opus-5-5");
  });

  it("runs the bundled goal workflow (audit loop, verify ⇄ fixup)", async () => {
    const source = readFileSync(join(BUNDLED_WORKFLOWS, "goal.fabro"), "utf8");
    const { workflow, diagnostics } = loadWorkflowSource(source, join(BUNDLED_WORKFLOWS, "goal.fabro"));
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "g1", title: "Calculator with memory", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "/tmp/g", branch: "run/g1", baseBranch: "main",
      inputs: { task: "Calculator with memory" },
    });
    const verifyScript = String(workflow!.nodes.get("verify")!.attrs.script!.text);
    const { executors, rec } = mockExecutors(
      {
        llm: {
          audit: [
            'Memory is still missing.\n{"outcome": "failed", "preferred_next_label": "Continue", "failure_reason": "MR missing", "context_updates": {"goal_status": "incomplete", "goal_remaining_work": "add MR"}}',
            '{"outcome": "succeeded", "preferred_next_label": "Done", "context_updates": {"goal_status": "complete", "goal_remaining_work": ""}}',
          ],
        },
        commands: { [verifyScript]: [1, 0] },
      },
      () => state.currentNode ?? "",
    );
    const final = await new WorkflowRunner(workflow!, state, executors).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => `${s.nodeId}:${s.status}`),
      ["start:succeeded", "work:succeeded", "audit:failed", "work:succeeded", "audit:succeeded", "verify:failed", "fixup:succeeded", "verify:succeeded", "exit:succeeded"],
    );
    assert.equal(final.context.goal_status, "complete");
    // work runs in thread "goal" (one session), audit in a separate session on every visit
    assert.equal(rec.sessionsOpened.filter((n) => n === "work").length, 1);
    assert.equal(rec.sessionsOpened.filter((n) => n === "audit").length, 2);
    const firstWork = rec.prompts.find((p) => p.nodeId === "work")!;
    assert.match(firstWork.text, /<goal>\nCalculator with memory\n<\/goal>/, "@prompts file loaded, {{ goal }} replaced");
    const workPrompts = rec.prompts.filter((p) => p.nodeId === "work");
    const auditPrompts = rec.prompts.filter((p) => p.nodeId === "audit");
    assert.equal(workPrompts[1]!.options, workPrompts[0]!.options, "second work pass in the same session");
    assert.notEqual(auditPrompts[0]!.options, workPrompts[0]!.options, "audit in a separate session");
    assert.match(auditPrompts[0]!.text, /Context from the run so far[\s\S]*Last response from work/, "audit gets the preamble");
    assert.match(auditPrompts[0]!.text, /## Routing/);
    // The audit feedback reaches the second work pass via the delta block
    assert.match(workPrompts[1]!.text, /New since your last stage[\s\S]*audit \(agent\): failed[\s\S]*MR missing/);
    // fixup is a separate session and gets the verify output via the preamble
    const fixup = rec.prompts.find((p) => p.nodeId === "fixup")!;
    assert.match(fixup.text, /Output of verify/);
  });

  it("runs the Fabro port ImplementPlan (lint loop, two simplify models, verify ⇄ fixup)", async () => {
    const wfPath = join(BUNDLED_WORKFLOWS, "implement-plan.fabro");
    const stylesheet =
      'model_stylesheet="* { model: kiro/claude-opus-4-8; } #implement { model: github-copilot/gpt-5.6-sol; } #simplify_sol { model: github-copilot/gpt-5.6-sol; }"';
    const source = readFileSync(wfPath, "utf8").replace("graph [goal=", `graph [${stylesheet}, goal=`);
    const { workflow, diagnostics } = loadWorkflowSource(source, wfPath);
    assert.deepEqual(diagnostics, []);
    const state = createRunState({
      id: "f1", title: "Calculator", workflow: workflow!, workflowPath: wfPath, repo: "", repoName: "", worktree: "/tmp/f", branch: "run/f1", baseBranch: "main",
      inputs: { task: "Calculator", plan: ".scratch/calculator/spec.md" },
    });
    assert.equal(state.goal, "Implement and simplify the plan in .scratch/calculator/spec.md");
    const script = (id: string) => String(workflow!.nodes.get(id)!.attrs.script!.text);
    // scripts come from files (behavior: test/scripts.test.ts, test/sync.test.ts)
    assert.equal(script("verify"), readFileSync(join(BUNDLED_WORKFLOWS, "scripts", "implement-plan", "verify.sh"), "utf8"));
    const { executors, rec } = mockExecutors(
      { commands: { [script("preflight_lint")]: [1, 0], [script("verify")]: [1, 0] } },
      () => state.currentNode ?? "",
    );
    // column per node while it runs (phase="plan" keeps the preflight checks in Working)
    const columns = new Map<string, Set<string>>();
    const final = await new WorkflowRunner(workflow!, state, executors, {
      onChange: (s) => {
        if (s.currentNode && s.status === "running") {
          if (!columns.has(s.currentNode)) columns.set(s.currentNode, new Set());
          columns.get(s.currentNode)!.add(columnFor(s));
        }
      },
    }).run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(
      final.history.map((s) => s.nodeId),
      ["start", "toolchain", "preflight_compile", "preflight_lint", "fix_lints", "preflight_lint", "implement", "simplify_opus", "simplify_sol", "verify", "fixup", "verify", "exit"],
    );
    const opt = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options;
    assert.equal(opt("implement").model, "github-copilot/gpt-5.6-sol");
    assert.equal(opt("simplify_opus").model, "kiro/claude-opus-4-8");
    assert.equal(opt("simplify_sol").model, "github-copilot/gpt-5.6-sol");
    assert.equal(opt("simplify_sol").thinking, "max");
    assert.equal(opt("implement").thinking, "xhigh");
    const simplify = rec.prompts.find((p) => p.nodeId === "simplify_opus")!.text;
    assert.match(simplify, /Use the `subagent` tool/);
    assert.match(simplify, /git diff "\$PI_BOARD_BASE_BRANCH"\.\.\.HEAD/, "diff against the base, not against the last checkpoint");
    assert.doesNotMatch(simplify, /Use the \$\{AGENT_TOOL_NAME\} tool/, "Fabro's placeholder is replaced");
    const env = { PI_BOARD_RUN_ID: "f1", PI_BOARD_TITLE: "Calculator", PI_BOARD_BRANCH: "run/f1", PI_BOARD_BASE_BRANCH: "main" };
    assert.deepEqual(rec.envs[0], env, "commands know run and base branch");
    assert.deepEqual(opt("simplify_opus").env, env, "pi sessions get the same environment");
    for (const id of ["toolchain", "preflight_compile", "preflight_lint", "fix_lints", "implement", "simplify_opus", "simplify_sol"]) {
      assert.deepEqual([...(columns.get(id) ?? [])], ["working"], `${id} runs in Working`);
    }
    for (const id of ["verify", "fixup"]) assert.deepEqual([...(columns.get(id) ?? [])], ["verify"], `${id} runs in Verify`);
  });

  describe("versions with a time budget", () => {
    const MIN = 60_000;
    /** Mock with a clock: every LLM response costs `cost` minutes; checkpoint creates a new commit */
    function versionsSetup(
      answers: Record<string, string[]>,
      commands: number[],
      cost: Record<string, number>,
      source?: string,
      hook?: (nodeId: string, state: RunState, runner: WorkflowRunner) => void,
    ) {
      const wfPath = join(BUNDLED_WORKFLOWS, "versions.fabro");
      const { workflow, diagnostics } = loadWorkflowSource(source ?? readFileSync(wfPath, "utf8"), wfPath);
      assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
      let clock = 1_000_000;
      const state = createRunState({
        id: "v1x", title: "Calculator", workflow: workflow!, workflowPath: wfPath, repo: "", repoName: "", worktree: "/tmp/v", branch: "run/v1x", baseBranch: "main",
        inputs: { task: "Calculator" },
      });
      const { executors, rec } = mockExecutors({ llm: answers }, () => state.currentNode ?? "");
      const checkScript = workflow!.nodes.get("checks")?.attrs.script?.text;
      const codes = [...commands];
      let sha = 0;
      const tags: string[] = [];
      const base = executors.openSession.bind(executors);
      executors.openSession = async (o) => {
        const s = await base(o);
        const prompt = s.prompt.bind(s);
        return { ...s, prompt: async (t: string) => {
          hook?.(state.currentNode ?? "", state, runner);
          const r = await prompt(t);
          clock += (cost[state.currentNode ?? ""] ?? 1) * MIN;
          sha++; // every LLM stage changes code
          return r;
        } };
      };
      executors.runCommand = async (o) => {
        rec.commands.push(o.script);
        const exitCode = o.script === checkScript ? (codes.shift() ?? 0) : 0;
        return { exitCode, output: `checks exit ${exitCode}`, timedOut: false };
      };
      executors.checkpoint = async () => true;
      executors.head = async () => `sha${String(sha).padStart(7, "0")}`;
      executors.tag = async (_cwd, name) => {
        tags.push(name);
        return `sha${String(sha).padStart(7, "0")}`;
      };
      const runner = new WorkflowRunner(workflow!, state, executors, { now: () => clock });
      return { runner, state, rec, tags, advance: (m: number) => (clock += m * MIN) };
    }
    const incomplete = (next: string) => `{"outcome":"succeeded","preferred_next_label":"Next version","context_updates":{"goal_status":"incomplete","next_version":"${next}"}}`;

    it("publishes versions until the budget is used up", async () => {
      const { runner, state, rec, tags } = versionsSetup(
        { audit: [incomplete("parentheses"), incomplete("percent"), incomplete("x")] },
        [0, 1, 0, 0],
        { next: 5, fix: 3, audit: 2 },
      );
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(
        final.history.map((s) => `${s.nodeId}:${s.status}${/· v\d/.test(s.summary ?? "") ? `(${s.summary})` : ""}`),
        [
          "start:succeeded",
          "next:succeeded", "checks:succeeded(exit 0 · v1)", "audit:succeeded",
          "next:succeeded", "checks:failed", "fix:succeeded", "checks:succeeded(exit 0 · v2)", "audit:succeeded",
          "next:succeeded", "checks:succeeded(exit 0 · v3)",
          "exit:succeeded",
        ],
      );
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2", "run/v1x/v3"]);
      assert.deepEqual(final.versions?.map((v) => [v.n, Math.round(v.elapsedMs / MIN)]), [[1, 5], [2, 15], [3, 22]]);
      assert.equal(final.context["internal.budget_exhausted"], true);
      assert.equal(final.history.at(-2)?.route, "condition outcome=succeeded && internal.budget_exhausted || outcome=succeeded && internal.stop_requested");
      // budget and version state are in the prompts
      const nexts = rec.prompts.filter((p) => p.nodeId === "next");
      assert.match(nexts[0]!.text, /Time budget: 20 of 20 min left[\s\S]*No version published yet/);
      assert.match(nexts[1]!.text, /Time budget: 13 of 20 min left[\s\S]*Published versions: v1/);
      assert.match(nexts[1]!.text, /New since your last stage[\s\S]*parentheses/, "audit suggestion reaches next");
      assert.equal(final.activeMs, 22 * MIN);
    });

    it("ends after the goal without using up the budget", async () => {
      const done = '{"outcome":"succeeded","preferred_next_label":"Goal reached","context_updates":{"goal_status":"complete","next_version":""}}';
      const { runner, tags } = versionsSetup({ audit: [incomplete("more"), done] }, [0, 0], { next: 2, audit: 1 });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2"]);
      assert.equal(final.history.at(-2)?.nodeId, "audit");
    });

    it("soft stop: finish the current version, then end", async () => {
      // stop while the second version is being built
      const { runner, tags } = versionsSetup({ audit: [incomplete("a"), incomplete("b")] }, [0, 0, 0], { next: 1, audit: 1 }, undefined, (node, s, r) => {
        if (node === "next" && s.versions?.length === 1) r.requestStop();
      });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1", "run/v1x/v2"]);
      assert.equal(final.context["internal.stop_requested"], true);
    });

    it("does not tag if nothing changed since the last version", async () => {
      const source = `digraph V { graph [budget="10m"] start [shape=Mdiamond] exit [shape=Msquare]
        a [script="true", version=true]
        b [script="true", version=true]
        start -> a -> b -> exit }`;
      const { runner, tags } = versionsSetup({}, [], {}, source.replace(/checks/g, "a"));
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.deepEqual(tags, ["run/v1x/v1"]);
      assert.equal(final.versions?.length, 1);
    });

    it("changes the budget while running", async () => {
      const answers = { audit: Array.from({ length: 8 }, (_, i) => incomplete(`n${i}`)) };
      const { runner } = versionsSetup(answers, Array(10).fill(0), { next: 6, audit: 1 }, undefined, (node, s, r) => {
        if (node === "next" && s.versions?.length === 1 && s.budgetMs === 20 * MIN) r.setBudget(40 * MIN);
      });
      const final = await runner.run();
      assert.equal(final.status, "succeeded", final.error);
      assert.ok((final.versions?.length ?? 0) >= 5, `more versions with a larger budget (${final.versions?.length})`);
    });
  });

  describe("resuming after interruption", () => {
    /** Let a run reach a node, cancel it and mark it as interrupted */
    async function interruptAt(source: string, script: Script, nodeId: string, inputs: Record<string, string> = {}) {
      const { runner, state, rec } = setup(source, script, inputs);
      const done = runner.run();
      await waitFor(() => state.currentNode === nodeId && (state.status === "waiting" || state.history.at(-1)?.status === "running"));
      await runner.cancel();
      await done;
      state.status = "interrupted"; // this is how the RunManager saves on quit
      return { state, rec };
    }

    it("asks an open human gate again and does not count the visit twice", async () => {
      const { state } = await interruptAt(FEATURE, { llm: { review: ['{"outcome": "succeeded"}'] } }, "approve", { task: "x" });
      assert.equal(state.visits.approve, 1);
      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "");
      const runner = new WorkflowRunner(workflow!, state, executors);
      assert.equal(runner.resuming, true);
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      assert.equal(state.visits.approve, 1, "the interrupted visit is repeated, not counted");
      assert.equal(state.resumes, 1);
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      const final = await done;
      assert.equal(final.status, "succeeded", final.error);
      const approves = final.history.filter((s) => s.nodeId === "approve").map((s) => s.status);
      assert.deepEqual(approves, ["cancelled", "succeeded"]);
      assert.equal(final.finishedAt !== undefined && final.error === undefined, true);
    });

    it("reopens the saved thread session and sends only the delta", async () => {
      // interrupt in "fix" (thread impl) after implement opened the session
      // fix hangs so we interrupt in the middle of the thread stage
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      assert.ok(state.threads?.impl, "thread info saved");
      state.threads!.impl!.sessionFile = "/tmp/impl.jsonl";

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: true });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      const resumedPrompt = rec.prompts[0]!;
      assert.equal(resumedPrompt.options.resumeSessionFile, "/tmp/impl.jsonl");
      assert.doesNotMatch(resumedPrompt.text, /Context from the run so far/, "resumed session: no preamble");
      assert.match(resumedPrompt.text, /New since your last stage[\s\S]*checks \(command\): failed/);
    });

    it("starts fresh with a detailed preamble without a saved session", async () => {
      const { runner, state } = setup(FEATURE, { commands: { "npm test": [1, 0] }, hang: ["fix"] }, { task: "x" });
      const done = runner.run();
      await waitFor(() => state.status === "waiting");
      runner.answer(state.pending!.id, { value: "[A] Accept" });
      await waitFor(() => state.currentNode === "fix");
      await runner.cancel();
      await done;
      state.status = "interrupted";
      state.threads!.impl!.sessionFile = "/does/not/exist.jsonl";

      const { workflow } = loadWorkflowSource(FEATURE);
      const { executors, rec } = mockExecutors({ llm: { review: ['{"outcome": "succeeded"}'] } }, () => state.currentNode ?? "", { resumable: false });
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "succeeded", final.error);
      assert.match(rec.prompts[0]!.text, /Context from the run so far[\s\S]*Stages so far/);
    });

    it("fails if the node no longer exists in the workflow", async () => {
      const { state } = await interruptAt(FEATURE, {}, "approve", { task: "x" });
      const changed = FEATURE.replace(/approve/g, "signoff");
      const { workflow } = loadWorkflowSource(changed);
      const { executors } = mockExecutors({}, () => "");
      const final = await new WorkflowRunner(workflow!, state, executors).run();
      assert.equal(final.status, "failed");
      assert.match(final.error ?? "", /node "approve" no longer exists in the workflow/);
    });
  });

  it("passes pi.extensions, pi.skills and pi.mcp on as pi arguments", async () => {
    const { runner, rec } = setup(
      `digraph P { graph [pi.extensions=none, pi.mcp=false]
        start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="a"]
        b [prompt="b", pi.extensions="builtin:mcp", pi.skills=none, pi.mcp=true]
        c [prompt="c", pi.extensions=all, pi.mcp=true]
        start -> a -> b -> c -> exit }`,
      {},
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    const args = (id: string) => rec.prompts.find((p) => p.nodeId === id)!.options.resourceArgs;
    assert.deepEqual(args("a"), ["--no-extensions", "--no-mcp"]);
    assert.deepEqual(args("b"), ["--no-extensions", "-e", "builtin:mcp", "--no-skills"]);
    assert.equal(args("c"), undefined, "pi default: no additional arguments");
  });

  it("asks again for missing routing JSON and fails after output_retries", async () => {
    const { runner, rec } = setup(
      `digraph R { start [shape=Mdiamond] exit [shape=Msquare]
        judge [prompt="judge", output_schema="routing", output_retries=1]
        start -> judge
        judge -> exit [condition="outcome=succeeded"] }`,
      { llm: { judge: ["not json", "still not"] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.equal(rec.prompts.length, 2);
    assert.match(rec.prompts[1]!.text, /no valid routing JSON/);
  });

  it("stops the run on a failed model call instead of looping through the fix edge", async () => {
    // The shape of ImplementTicket: failed checks route to fix, fix routes back unconditionally
    const { runner, state, rec } = setup(
      `digraph T { graph [max_node_visits=4] start [shape=Mdiamond] exit [shape=Msquare]
        implement [prompt="implement"] fix [prompt="fix"] checks [script="check"]
        start -> implement -> checks
        checks -> exit [condition="outcome=succeeded"]
        checks -> fix
        fix -> checks }`,
      { modelError: ["implement"], commands: { check: [1, 1, 1, 1] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /403 Forbidden/);
    assert.deepEqual(rec.commands, [], "checks must not run after the model call failed");
    assert.equal(state.history.at(-1)?.nodeId, "implement");
    assert.equal(state.history.at(-1)?.status, "failed");
  });

  it("evaluates conditional nodes with the outcome of the previous stage", async () => {
    const { runner } = setup(
      `digraph C { start [shape=Mdiamond] exit [shape=Msquare]
        test [script="make test"]
        gate [shape=diamond]
        fix [prompt="fix"]
        start -> test -> gate
        gate -> exit [condition="outcome=succeeded"]
        gate -> fix  [condition="outcome=failed"]
        fix -> test }`,
      { commands: { "make test": [2, 0] } },
    );
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "test", "gate", "fix", "test", "gate", "exit"]);
  });

  it("uses freeform edges and inputs in the script", async () => {
    const { runner, state, rec } = setup(
      `digraph F { start [shape=Mdiamond] exit [shape=Msquare]
        ask [shape=hexagon, label="What should I do?"]
        doit [script="echo {{ inputs.name }}"]
        start -> ask
        ask -> doit [freeform=true]
        doit -> exit }`,
      {},
      { name: "it's me" },
    );
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    assert.equal(state.pending?.freeform, true);
    assert.equal(state.pending?.options.length, 0);
    runner.answer(state.pending!.id, { text: "Do it like this" });
    const final = await done;
    assert.equal(final.status, "succeeded", final.error);
    assert.equal(final.context["human.gate.text"], "Do it like this");
    assert.deepEqual(rec.commands, [`echo 'it'\\''s me'`]);
  });

  it("stops cleanly on cancel", async () => {
    const { runner, state } = setup(FEATURE, {}, { task: "x" });
    const done = runner.run();
    await waitFor(() => state.status === "waiting");
    await runner.cancel();
    const final = await done;
    assert.equal(final.status, "cancelled");
    assert.equal(final.pending, undefined);
    assert.equal(final.history.at(-1)?.status, "cancelled");
  });

  it("retries nodes on execution errors up to max_retries", async () => {
    const { workflow } = loadWorkflowSource(`digraph E { start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="x", max_retries=1]
      start -> a -> exit
      a -> exit [condition="outcome=failed"] }`);
    const state = createRunState({
      id: "e", title: "t", workflow: workflow!, workflowPath: "", repo: "", repoName: "", worktree: "", branch: "", baseBranch: "", inputs: {},
    });
    let opened = 0;
    const runner = new WorkflowRunner(workflow!, state, {
      async openSession() {
        opened++;
        throw new Error("pi not found");
      },
      async runCommand() {
        return { exitCode: 0, output: "", timedOut: false };
      },
    });
    const final = await runner.run();
    assert.equal(opened, 2);
    assert.equal(final.status, "succeeded", "the outcome=failed edge leads to exit");
    assert.equal(final.history[1]?.status, "failed");
    assert.match(final.history[1]?.error ?? "", /pi not found/);
  });
});

describe("routing on failed command nodes", () => {
  const WF = `digraph R {
    graph [goal="g"]
    start [shape=Mdiamond] exit [shape=Msquare]
    ci  [script="ci", output_schema="routing"]
    fix [prompt="fix"]
    start -> ci
    ci -> exit [condition="outcome=succeeded"]
    ci -> fix  [condition="preferred_label=ci_red"]
    fix -> ci
  }`;

  /** outputs: per run of the command, exit code and output */
  function routingSetup(outputs: { exitCode: number; output: string }[]) {
    const { workflow, diagnostics } = loadWorkflowSource(WF);
    assert.ok(workflow);
    assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
    const state: RunState = createRunState({
      id: "r1", title: "t", workflow, workflowPath: "/tmp/wf.fabro", repo: "/tmp/repo", repoName: "repo",
      worktree: "/tmp/repo-run-r1", branch: "run/r1", baseBranch: "main", inputs: {},
    });
    const { executors } = mockExecutors({}, () => state.currentNode ?? "");
    const queue = [...outputs];
    executors.runCommand = async () => ({ ...(queue.shift() ?? { exitCode: 0, output: '{"outcome":"succeeded"}' }), timedOut: false });
    return { runner: new WorkflowRunner(workflow, state, executors), state };
  }

  const RED = 'logs\nFAIL: CI red\n{"outcome":"failed","preferred_next_label":"ci_red","context_updates":{"ci_note":"x"}}';
  const GREEN = 'CI green\n{"outcome":"succeeded"}';

  it("a failed command with a label in its routing JSON takes the labelled edge", async () => {
    const { runner } = routingSetup([{ exitCode: 1, output: RED }, { exitCode: 0, output: GREEN }]);
    const final = await runner.run();
    assert.equal(final.status, "succeeded", final.error);
    assert.deepEqual(final.history.map((s) => `${s.nodeId}:${s.status}`), ["start:succeeded", "ci:failed", "fix:succeeded", "ci:succeeded", "exit:succeeded"]);
    assert.equal(final.history[1]!.summary, "CI red");
    assert.equal(final.context.ci_note, "x");
  });

  it("a failed command without routing JSON ends the run instead of reaching the fix stage", async () => {
    const { runner } = routingSetup([{ exitCode: 1, output: "FAIL: gh is not logged in" }]);
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.deepEqual(final.history.map((s) => s.nodeId), ["start", "ci"]);
  });

  it("the exit code decides the outcome, not the JSON", async () => {
    const { runner } = routingSetup([{ exitCode: 1, output: '{"outcome":"succeeded"}' }]);
    const final = await runner.run();
    assert.equal(final.status, "failed");
    assert.deepEqual(final.history.map((s) => `${s.nodeId}:${s.status}`), ["start:succeeded", "ci:failed"]);
  });
});
