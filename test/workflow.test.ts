import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { labelToClass, parseDot } from "../src/dot/parse.ts";
import { evaluateCondition, parseCondition } from "../src/workflow/condition.ts";
import { buildGate, matchOption, parseAccelerator } from "../src/workflow/human.ts";
import { loadWorkflowSource } from "../src/workflow/load.ts";
import { buildWorkflow, parseDuration } from "../src/workflow/model.ts";
import { extractDirective } from "../src/workflow/routing.ts";
import { selectNext } from "../src/workflow/select.ts";
import { parseStylesheet, resolveStyle } from "../src/workflow/stylesheet.ts";
import { TemplateError, render, shellQuote } from "../src/workflow/template.ts";
import { describePiResources, piResourceArgs, resolvePiResources } from "../src/workflow/pi-resources.ts";
import { formatRunCost, formatTotalCost } from "../src/tui/draw.ts";

const FABRO_EXAMPLE = `
digraph ImplementFeature {
    graph [
        goal="Implement a feature with tests and code review",
        model_stylesheet="
            *        { model: claude-haiku-4-5;reasoning_effort: low; }
            .coding  { model: claude-sonnet-4-5;reasoning_effort: high; }
            #review  { model: claude-sonnet-4-5;reasoning_effort: high; }
        "
    ]
    rankdir=LR

    start [shape=Mdiamond, label="Start"]
    exit  [shape=Msquare, label="Exit"]

    // Planning phase
    plan [label="Plan", shape=tab, prompt="Create a detailed implementation plan for: {{ goal }}"]

    /* Human approval */
    approve [shape=hexagon, label="Approve Plan"]

    subgraph cluster_impl {
        label = "Implementation"
        node [thread_id="impl", fidelity="full"]
        implement [label="Implement", class="coding", prompt="Implement the approved plan."]
        test      [label="Write Tests", class="coding", prompt="Write comprehensive tests."]
    }

    validate [label="Run Tests", shape=parallelogram, script="cargo test 2>&1 || true"]
    gate     [shape=diamond, label="Tests passing?"]
    review [label="Code Review", shape=tab, prompt="Review the implementation for correctness."]

    start -> plan -> approve
    approve -> implement [label="[A] Approve"]
    approve -> plan      [label="[R] Revise"]
    implement -> test -> validate -> gate
    gate -> review    [label="Pass", condition="outcome=succeeded"]
    gate -> implement [label="Fix"]
    review -> exit
}
`;

describe("DOT parser", () => {
  it("reads Fabro's full example", () => {
    const g = parseDot(FABRO_EXAMPLE);
    assert.equal(g.name, "ImplementFeature");
    assert.equal(g.attrs.rankdir?.text, "LR");
    assert.match(g.attrs.model_stylesheet!.text, /claude-haiku-4-5/);
    assert.equal(g.nodes.size, 9);
    assert.equal(g.edges.length, 10);
    assert.equal(g.undeclared.size, 0);
  });

  it("applies subgraph defaults and label classes", () => {
    const g = parseDot(FABRO_EXAMPLE);
    const impl = g.nodes.get("implement")!;
    assert.equal(impl.attrs.thread_id?.text, "impl");
    assert.equal(impl.attrs.fidelity?.text, "full");
    assert.deepEqual(impl.subgraphClasses, ["implementation"]);
    assert.equal(g.nodes.get("plan")!.attrs.thread_id, undefined, "defaults must not leak outside");
  });

  it("expands edge chains with shared attributes", () => {
    const g = parseDot(`digraph G { a [prompt="x"] b [prompt="y"] c [prompt="z"] a -> b -> c [weight=2] }`);
    assert.deepEqual(
      g.edges.map((e) => [e.from, e.to, e.attrs.weight?.text]),
      [["a", "b", "2"], ["b", "c", "2"]],
    );
  });

  it("accepts unquoted Fabro values", () => {
    const g = parseDot(`digraph G { a [model=claude-sonnet-4-5, timeout=900s, other=gpt-5.4, n=-1] }`);
    const a = g.nodes.get("a")!.attrs;
    assert.equal(a.model?.text, "claude-sonnet-4-5");
    assert.equal(a.timeout?.text, "900s");
    assert.equal(a.other?.text, "gpt-5.4");
    assert.equal(a.n?.text, "-1");
  });

  it("remembers undeclared edge nodes", () => {
    const g = parseDot(`digraph G { a [prompt="x"]; a -> b }`);
    assert.equal(g.undeclared.get("b"), 1);
  });

  it("recognizes a->b without spaces", () => {
    const g = parseDot(`digraph G { a->b; a; b }`);
    assert.equal(g.edges[0]?.to, "b");
  });

  it("rejects an undirected graph", () => {
    assert.throws(() => parseDot(`graph G { a }`), /digraph/);
  });

  it("turns labels into class names", () => {
    assert.equal(labelToClass("Loop A"), "loop-a");
    assert.equal(labelToClass("Implementation"), "implementation");
  });
});

describe("workflow model and validation", () => {
  it("derives node types from shape, script and ID", () => {
    const wf = buildWorkflow(parseDot(FABRO_EXAMPLE));
    const types = Object.fromEntries([...wf.nodes.values()].map((n) => [n.id, n.type]));
    assert.deepEqual(types, {
      start: "start",
      exit: "exit",
      plan: "prompt",
      approve: "human",
      implement: "agent",
      test: "agent",
      validate: "command",
      gate: "conditional",
      review: "prompt",
    });
    const inferred = buildWorkflow(parseDot(`digraph G { build [script="make"] start; End }`));
    assert.equal(inferred.nodes.get("build")!.type, "command");
    assert.equal(inferred.nodes.get("start")!.type, "start");
    assert.equal(inferred.nodes.get("End")!.type, "exit");
  });

  it("finds no errors in the Fabro example", () => {
    const { diagnostics } = loadWorkflowSource(FABRO_EXAMPLE);
    assert.deepEqual(diagnostics.filter((d) => d.level === "error"), []);
  });

  it("reports typical errors", () => {
    const { diagnostics } = loadWorkflowSource(`
      digraph Bad {
        start [shape=Mdiamond]
        exit [shape=Msquare]
        a [label="no prompt"]
        lonely [prompt="never reached"]
        fan [shape=component]
        start -> a -> fixx
        a -> fan -> exit
        lonely -> exit
        exit -> a
        a -> exit [condition="outcome=succeeded &&"]
      }`);
    const messages = diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("\n");
    assert.match(messages, /"fixx" is used in an edge but never declared/);
    assert.match(messages, /LLM node "a" needs a prompt/);
    assert.match(messages, /"lonely" is not reachable from the start/);
    assert.match(messages, /"parallel" \(fan\) is not supported in pi-fab v1/);
    assert.match(messages, /exit node must not have outgoing edges/);
    assert.match(messages, /condition/);
  });

  it("requires fidelity=full for thread_id", () => {
    const { diagnostics } = loadWorkflowSource(`
      digraph T { start [shape=Mdiamond] exit [shape=Msquare]
        a [prompt="x", thread_id="t"] start -> a -> exit }`);
    assert.ok(diagnostics.some((d) => /thread_id requires fidelity="full"/.test(d.message)));
  });

  it("parses durations", () => {
    assert.equal(parseDuration("900s"), 900_000);
    assert.equal(parseDuration("250ms"), 250);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("30"), 30_000);
    assert.equal(parseDuration("bad"), undefined);
  });
});

describe("conditions", () => {
  const scope = {
    outcome: "succeeded",
    preferred_label: "Approve",
    context: { score: "85", log: "an error happened", tags: ["a", "b"], "context.raw": "x", flag: "false", version: "v2.1" },
  };
  const check = (expr: string) => evaluateCondition(parseCondition(expr), scope);

  it("compares outcome and context", () => {
    assert.equal(check("outcome=succeeded"), true);
    assert.equal(check("outcome!=failed"), true);
    assert.equal(check("context.score > 80"), true);
    assert.equal(check("score >= 86"), false);
    assert.equal(check("context.log contains error"), true);
    assert.equal(check("tags contains b"), true);
    assert.equal(check("context.version matches ^v2\\."), true);
    assert.equal(check('preferred_label="Approve"'), true);
  });

  it("combines with && || and !", () => {
    assert.equal(check("outcome=failed || score > 80 && log contains error"), true);
    assert.equal(check("!outcome=failed"), true);
    assert.equal(check("!outcome=succeeded"), false);
    assert.equal(check("outcome=succeeded&&flag"), false);
  });

  it("checks bare keys for truthiness", () => {
    assert.equal(check("score"), true);
    assert.equal(check("flag"), false);
    assert.equal(check("missing"), false);
  });

  it("reports syntax errors", () => {
    assert.throws(() => parseCondition("outcome="), /Value expected/);
    assert.throws(() => parseCondition(""), /Empty condition/);
  });
});

describe("edge selection", () => {
  const wf = buildWorkflow(parseDot(`
    digraph S {
      start [shape=Mdiamond] exit [shape=Msquare]
      checks [script="npm test"]
      fix [prompt="fix"]
      review [prompt="review"]
      gate [shape=hexagon, label="Mergen?"]
      soft [script="x", on_failure="succeed"]
      hard [script="x", on_failure="exit", retry_target="fix"]
      start -> checks
      checks -> review [condition="outcome=succeeded"]
      checks -> fix
      fix -> checks
      review -> gate [weight=1]
      review -> exit
      review -> fix [label="Changes"]
      gate -> exit [label="[M] Merge"]
      gate -> fix  [label="[R] Rework"]
      soft -> exit [condition="outcome=succeeded"]
      soft -> fix [condition="outcome=failed"]
      hard -> exit
    }`));

  it("prefers matching conditions", () => {
    assert.equal(selectNext(wf, "checks", { status: "succeeded" }, {}).next, "review");
  });

  it("falls back to the edge without condition on failed", () => {
    const s = selectNext(wf, "checks", { status: "failed" }, {});
    assert.equal(s.next, "fix");
    assert.equal(s.status, "failed");
  });

  it("takes the highest weight among several edges", () => {
    assert.equal(selectNext(wf, "review", { status: "succeeded" }, {}).next, "gate");
  });

  it("follows preferred_label and suggested_next_ids", () => {
    assert.equal(selectNext(wf, "review", { status: "succeeded", preferredLabel: "changes" }, {}).next, "fix");
    assert.equal(selectNext(wf, "review", { status: "succeeded", suggestedNextIds: ["nope", "exit"] }, {}).next, "exit");
    assert.equal(selectNext(wf, "gate", { status: "succeeded", preferredLabel: "[M] Merge" }, {}).next, "exit");
    assert.equal(selectNext(wf, "gate", { status: "succeeded", preferredLabel: "Rework" }, {}).next, "fix");
  });

  it("does not let failed human gates fall through to edges without condition", () => {
    const s = selectNext(wf, "gate", { status: "failed" }, {});
    assert.equal(s.next, undefined);
    assert.equal(s.status, "failed");
  });

  it("upgrades with on_failure=succeed, but explicit conditions win", () => {
    assert.equal(selectNext(wf, "soft", { status: "failed" }, {}).next, "fix");
  });

  it("goes to the retry target instead of the edge with on_failure=exit", () => {
    const s = selectNext(wf, "hard", { status: "failed" }, {});
    assert.equal(s.next, "fix");
    assert.match(s.reason, /retry target/);
  });
});

describe("human gates", () => {
  it("reads shortcut keys in all formats", () => {
    assert.deepEqual(parseAccelerator("[A] Approve"), { key: "A", text: "Approve" });
    assert.deepEqual(parseAccelerator("r) Revise"), { key: "R", text: "Revise" });
    assert.deepEqual(parseAccelerator("M - Merge now"), { key: "M", text: "Merge now" });
    assert.deepEqual(parseAccelerator("Just text"), { text: "Just text" });
  });

  it("builds options from the edges and recognizes input", () => {
    const wf = buildWorkflow(parseDot(`digraph H {
      g [shape=hexagon, label="Accept plan?"]
      a [prompt="a"] b [prompt="b"] c [prompt="c"]
      g -> a [label="[A] Accept"]
      g -> b [label="[R] Revise"]
      g -> c [freeform=true]
    }`));
    const gate = buildGate(wf, "g");
    assert.equal(gate.question, "Accept plan?");
    assert.deepEqual(gate.options.map((o) => o.key), ["A", "R"]);
    assert.equal(gate.freeformTo, "c");
    assert.equal(matchOption(gate, "a")?.to, "a");
    assert.equal(matchOption(gate, "revise")?.to, "b");
    assert.equal(matchOption(gate, "something else"), undefined);
  });
});

describe("routing directives", () => {
  it("takes the last object with routing fields", () => {
    const text = 'First {"foo": 1}, then {"outcome":"failed","failure_reason":"x"}\nand at the end {"outcome":"succeeded","context_updates":{"score":90}}';
    assert.deepEqual(extractDirective(text).directive, { outcome: "succeeded", context_updates: { score: 90 } });
  });

  it("ignores objects without routing fields and braces in strings", () => {
    const text = 'Code: {"a": "}"} and ```json\n{"preferred_next_label": "Changes {x}"}\n```';
    assert.deepEqual(extractDirective(text).directive, { preferred_next_label: "Changes {x}" });
    assert.deepEqual(extractDirective("not json").directive, undefined);
  });

  it("reports mistyped directives", () => {
    assert.match(extractDirective('{"outcome":"great"}').error ?? "", /outcome must/);
  });
});

describe("Stylesheet", () => {
  const rules = parseStylesheet(`
    * { model: claude-haiku-4-5; reasoning_effort: low; }
    /* Kommentar */
    tab { reasoning_effort: medium; }
    .coding { model: claude-sonnet-4-5; }
    #review { model: gpt-5; }
  `);
  it("resolves per property by specificity", () => {
    assert.deepEqual(resolveStyle(rules, { id: "x", shape: "box", classes: [] }), {
      model: "claude-haiku-4-5",
      reasoning_effort: "low",
    });
    assert.deepEqual(resolveStyle(rules, { id: "x", shape: "tab", classes: ["coding"] }), {
      model: "claude-sonnet-4-5",
      reasoning_effort: "medium",
    });
    assert.equal(resolveStyle(rules, { id: "review", shape: "tab", classes: ["coding"] }).model, "gpt-5");
  });
  it("reports broken stylesheets", () => {
    assert.throws(() => parseStylesheet("* { model claude }"), /Invalid declaration/);
    assert.throws(() => parseStylesheet("/* open"), /Unclosed/);
  });
});

describe("budget and versions in validation", () => {
  it("checks budget, budget_steer and version", () => {
    const { diagnostics } = loadWorkflowSource(`digraph B {
      graph [budget="soon", budget_steer=maybe]
      start [shape=Mdiamond] exit [shape=Msquare]
      a [script="true", version=yes]
      g [shape=hexagon, label="?", version=true]
      start -> a -> g
      g -> exit [label="[O] Ok"] }`);
    const text = diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n");
    assert.match(text, /error: budget "soon" is not a duration/);
    assert.match(text, /error: Graph attribute budget_steer must be true or false/);
    assert.match(text, /error: "a": version must be true or false/);
    assert.match(text, /warning: "g": version=true only has an effect/);
  });
  it("warns about budget conditions without a budget", () => {
    const { diagnostics } = loadWorkflowSource(`digraph B { start [shape=Mdiamond] exit [shape=Msquare]
      a [script="true"] start -> a
      a -> exit [condition="internal.budget_exhausted"]
      a -> exit }`);
    assert.ok(diagnostics.some((d) => d.level === "warning" && /no budget/.test(d.message)));
  });
});

describe("cost display", () => {
  it("shows cost ? when tokens are reported without a price", () => {
    assert.equal(formatRunCost({ tokens: 99_000, cost: 0 }), "cost ?");
    assert.equal(formatRunCost({ tokens: 0, cost: 0 }), "$0.00");
    assert.equal(formatRunCost({ tokens: 10, cost: 0.123 }), "$0.12");
    assert.equal(formatTotalCost([{ stats: { tokens: 5, cost: 0.1 } }, { stats: { tokens: 9, cost: 0 } }]), "$0.10 +?");
    assert.equal(formatTotalCost([{ stats: { tokens: 5, cost: 0.1 } }]), "$0.10");
  });
});

describe("pi resources", () => {
  const graph = (src: string) => buildWorkflow(parseDot(src));

  it("uses the pi default without any settings", () => {
    const wf = graph(`digraph R { a [prompt="x"] }`);
    const r = resolvePiResources(wf.nodes.get("a")!.attrs, wf.attrs);
    assert.deepEqual(r, { extensions: "all", skills: "all", mcp: true });
    assert.deepEqual(piResourceArgs(r), []);
  });

  it("node overrides graph, lists become -e and --skill", () => {
    const wf = graph(`digraph R {
      graph ["pi.extensions"="none", "pi.mcp"=false]
      a [prompt="x"]
      b [prompt="y", "pi.extensions"="builtin:mcp, ./ext/guard.ts", "pi.skills"="./skills/tdd"]
    }`);
    const a = resolvePiResources(wf.nodes.get("a")!.attrs, wf.attrs);
    assert.deepEqual(piResourceArgs(a), ["--no-extensions", "--no-mcp"]);
    const b = resolvePiResources(wf.nodes.get("b")!.attrs, wf.attrs);
    assert.deepEqual(piResourceArgs(b), ["--no-extensions", "-e", "builtin:mcp", "-e", "./ext/guard.ts", "--no-skills", "--skill", "./skills/tdd", "--no-mcp"]);
    assert.equal(describePiResources(b), "Extensions: builtin:mcp, ./ext/guard.ts · Skills: ./skills/tdd · no MCP");
  });

  it("validates pi.mcp and warns about inconsistent threads", () => {
    const { diagnostics } = loadWorkflowSource(`digraph V {
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a", thread_id="t", fidelity="full", "pi.extensions"="none"]
      b [prompt="b", thread_id="t", fidelity="full", "pi.mcp"=maybe]
      c [script="true", "pi.skills"="none"]
      start -> a -> b -> c -> exit }`);
    const text = diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n");
    assert.match(text, /error: "b": pi.mcp must be true or false/);
    assert.match(text, /warning: "c": pi.extensions\/pi.skills\/pi.mcp only apply/);
    assert.match(text, /warning: Thread "t": nodes have different/);
  });
});

describe("templates", () => {
  const scope = { goal: "Rate limiting", inputs: { task: "it's done" }, vars: {} };
  it("replaces goal, inputs and vars", () => {
    assert.equal(render("Plan for: {{ goal }} / {{inputs.task}}", scope), "Plan for: Rate limiting / it's done");
  });
  it("quotes values for the shell", () => {
    assert.equal(render("echo {{ inputs.task }}", scope, shellQuote), `echo 'it'\\''s done'`);
  });
  it("reports missing variables", () => {
    assert.throws(() => render("{{ inputs.missing }} {{ vars.x }}", scope), (err: unknown) => {
      assert.ok(err instanceof TemplateError);
      assert.deepEqual(err.missing, ["inputs.missing", "vars.x"]);
      return true;
    });
  });
});
