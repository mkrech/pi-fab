import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseDot } from "../src/dot/parse.ts";
import { buildWorkflow } from "../src/workflow/model.ts";
import { type Diagnostic, hasErrors, validateWorkflow } from "../src/workflow/validate.ts";

const validate = (source: string): Diagnostic[] => validateWorkflow(buildWorkflow(parseDot(source)));

/**
 * A valid workflow start -> a -> exit with extra statements. `node` replaces the attributes of
 * the middle node a, `body` adds statements, `graph` adds graph attributes.
 */
function wf({ node = 'prompt="do it"', body = "", graph = "" } = {}): string {
  return `digraph T {
  graph [${graph}]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  a [${node}]
  start -> a -> exit
  ${body}
}`;
}

/** Diagnostics whose message matches */
const matching = (diagnostics: Diagnostic[], re: RegExp) => diagnostics.filter((d) => re.test(d.message));

/** Asserts exactly one diagnostic matching re, with level and line (undefined: no line) */
function expectOne(diagnostics: Diagnostic[], re: RegExp, level: Diagnostic["level"], line?: number): Diagnostic {
  const found = matching(diagnostics, re);
  assert.equal(found.length, 1, `one diagnostic ${re} expected, got:\n${diagnostics.map((d) => `${d.level}: ${d.message}`).join("\n")}`);
  const d = found[0]!;
  assert.equal(d.level, level, d.message);
  assert.equal(d.line, line, `line of: ${d.message}`);
  if (line === undefined) assert.ok(!("line" in d), "graph-level diagnostics carry no line");
  return d;
}

function expectNone(diagnostics: Diagnostic[], re: RegExp): void {
  assert.deepEqual(matching(diagnostics, re), []);
}

describe("validateWorkflow: a clean workflow", () => {
  it("reports nothing for a minimal valid workflow", () => {
    assert.deepEqual(validate(wf()), []);
  });

  it("reports nothing for all supported node types used correctly", () => {
    const d = validate(`digraph Ok {
      graph [goal="g", budget="20m", default_fidelity="compact", retry_target="plan", "pi.mcp"=true, pull_request=false, delivery=false, update=false, budget_steer=true]
      start [shape=Mdiamond] exit [shape=Msquare]
      plan [shape=tab, prompt="plan", phase=plan, output_schema="routing", version=true]
      work [prompt="work", thread_id="t", fidelity="full", "pi.skills"="none", goal_gate=true]
      check [script="npm test", phase=verify]
      gate [shape=diamond]
      ask [shape=hexagon, label="Ok?"]
      sub [shape=house, stack.child_workflow="child.dot", manager.max_cycles=3, manager.stop_condition="outcome=failed"]
      start -> plan -> work -> check -> gate
      gate -> ask [condition="outcome=succeeded"]
      gate -> work [condition="outcome=failed && internal.remaining_min > 5", fidelity="summary:low"]
      ask -> sub [label="[Y] Yes"]
      ask -> plan [freeform=true]
      sub -> exit
    }`);
    assert.deepEqual(d, []);
  });

  it("hasErrors is true only with an error", () => {
    assert.equal(hasErrors([]), false);
    assert.equal(hasErrors([{ level: "warning", message: "w" }]), false);
    assert.equal(hasErrors([{ level: "warning", message: "w" }, { level: "error", message: "e" }]), true);
  });
});

describe("validateWorkflow: start and exit", () => {
  it("requires exactly one start node", () => {
    const none = validate(`digraph T { exit [shape=Msquare] a [prompt="x"] a -> exit }`);
    expectOne(none, /^Exactly one start node required \(shape=Mdiamond\), found: 0$/, "error");
    expectNone(none, /not reachable/);

    const two = validate(wf({ body: "s2 [shape=Mdiamond] s2 -> a" }));
    expectOne(two, /^Exactly one start node required \(shape=Mdiamond\), found: 2$/, "error");
  });

  it("requires exactly one exit node", () => {
    const none = validate(`digraph T { start [shape=Mdiamond] a [prompt="x"] start -> a -> a }`);
    expectOne(none, /^Exactly one exit node required \(shape=Msquare\), found: 0$/, "error");

    const two = validate(wf({ body: "End\n a -> End" }));
    expectOne(two, /^Exactly one exit node required \(shape=Msquare\), found: 2$/, "error");
  });

  it("forbids edges into the start and out of the exit, with the edge's line", () => {
    const d = validate(wf({ body: "a -> start [condition=\"outcome=failed\"]\n  exit -> a" }));
    expectOne(d, /^Edge a -> start: the start node must not have incoming edges$/, "error", 7);
    expectOne(d, /^Edge exit -> a: the exit node must not have outgoing edges$/, "error", 8);
  });
});

describe("validateWorkflow: nodes and edges", () => {
  it("reports undeclared edge nodes at their first use", () => {
    const d = validate(wf({ body: "a -> ghost [condition=\"outcome=failed\"]" }));
    expectOne(d, /^Node "ghost" is used in an edge but never declared$/, "error", 7);
  });

  it("reports nodes not reachable from the start", () => {
    const d = validate(wf({ body: 'island [prompt="x"]\n  island -> exit' }));
    expectOne(d, /^Node "island" is not reachable from the start$/, "error", 7);
  });

  it("counts retry targets of reached nodes as reachable", () => {
    for (const key of ["retry_target", "fallback_retry_target"]) {
      const d = validate(wf({ node: `prompt="x", ${key}="fix"`, body: 'fix [prompt="fix"]\n  fix -> exit' }));
      assert.deepEqual(d, [], key);
    }
  });

  it("reports a node without outgoing edge", () => {
    const d = validate(wf({ body: 'a -> dead [condition="outcome=failed"]\n  dead [prompt="x"]' }));
    expectOne(d, /^Node "dead" has no outgoing edge$/, "error", 8);
  });

  it("reports an invalid edge condition with the condition's own message", () => {
    const d = validate(wf({ body: 'a -> exit [condition="outcome=succeeded &&"]' }));
    expectOne(d, /^Key expected at position \d+ in condition "outcome=succeeded &&"$/, "error", 7);
  });

  it("ignores an empty condition", () => {
    assert.deepEqual(validate(wf({ body: 'a -> exit [condition=" "]' })), []);
  });

  it("checks fidelity on edges and nodes", () => {
    const d = validate(wf({ node: 'prompt="x", fidelity="half"', body: 'a -> exit [fidelity="brief"]' }));
    expectOne(d, /^Unknown fidelity "brief"$/, "error", 7);
    expectOne(d, /^Unknown fidelity "half" on "a"$/, "error", 5);
    for (const f of ["full", "compact", "truncate", "summary:high", "summary:medium", "summary:low"]) {
      assert.deepEqual(validate(wf({ node: `prompt="x", fidelity="${f}"`, body: `a -> exit [fidelity="${f}"]` })), [], f);
    }
  });

  it("warns that loop_restart is ignored", () => {
    const d = validate(wf({ body: "a -> a [loop_restart=true, condition=\"outcome=failed\"]" }));
    expectOne(d, /^loop_restart is ignored in v1 \(a -> a\)$/, "warning", 7);
    expectNone(validate(wf({ body: 'a -> a [loop_restart=false, condition="outcome=failed"]' })), /loop_restart/);
  });
});

describe("validateWorkflow: node types", () => {
  it("reports an unknown type and skips the other checks of that node", () => {
    const d = validate(wf({ body: 'odd [type="banana"]\n  a -> odd [condition="outcome=failed"]' }));
    expectOne(d, /^Unknown node type "banana" on "odd"$/, "error", 7);
    expectNone(d, /"odd" (needs|has no outgoing)/);
  });

  it("reports node types pi-fab v1 cannot run, by shape or type", () => {
    const d = validate(
      wf({
        body: `fan [shape=component] join [shape=tripleoctagon] pause [shape=insulator] w2 [type="wait"]
  a -> fan -> join -> pause -> w2 -> exit`,
      }),
    );
    expectOne(d, /^Node type "parallel" \(fan\) is not supported in pi-fab v1$/, "error", 7);
    expectOne(d, /^Node type "parallel.fan_in" \(join\) is not supported in pi-fab v1$/, "error", 7);
    expectOne(d, /^Node type "wait" \(pause\) is not supported in pi-fab v1$/, "error", 7);
    expectOne(d, /^Node type "wait" \(w2\) is not supported in pi-fab v1$/, "error", 7);
  });

  it("forbids prompt and script together", () => {
    const d = validate(wf({ node: 'prompt="x", script="true"' }));
    expectOne(d, /^"a" has both prompt and script; only one of them is allowed$/, "error", 5);
  });

  it("requires a prompt on agent and prompt nodes", () => {
    expectOne(validate(wf({ node: 'label="no prompt"' })), /^LLM node "a" needs a prompt attribute$/, "error", 5);
    expectOne(validate(wf({ node: "shape=tab" })), /^LLM node "a" needs a prompt attribute$/, "error", 5);
  });

  it("requires a script on command nodes", () => {
    expectOne(validate(wf({ node: "shape=parallelogram" })), /^Command node "a" needs a script attribute$/, "error", 5);
  });

  it("requires several conditional edges on a conditional node", () => {
    const one = validate(wf({ node: "shape=diamond" }));
    expectOne(one, /^Conditional node "a" needs several outgoing edges with conditions$/, "error", 5);
    const noConditions = validate(wf({ node: "shape=diamond", body: "a -> start2\n start2 [prompt=\"x\"] start2 -> exit" }));
    expectOne(noConditions, /^Conditional node "a" needs several/, "error", 5);
    const ok = validate(wf({ node: "shape=diamond", body: 'a -> a [condition="outcome=failed"]' }));
    expectNone(ok, /Conditional node/);
  });
});

describe("validateWorkflow: human gates", () => {
  it("requires an option or a freeform edge", () => {
    const d = validate(wf({ node: 'shape=hexagon, label="?"', body: "" }).replace("start -> a -> exit", 'start -> a\n  a -> exit [condition="outcome=succeeded"]'));
    expectOne(d, /^Human gate "a" needs at least one option \(edge label\) or a freeform edge$/, "error", 5);
  });

  it("accepts a freeform edge alone", () => {
    const d = validate(wf({ node: "shape=hexagon" }).replace("start -> a -> exit", "start -> a\n  a -> exit [freeform=true]"));
    assert.deepEqual(d, []);
  });

  it("warns about an option edge without label", () => {
    const d = validate(wf({ node: "shape=hexagon" }));
    expectOne(d, /^Edge a -> exit at the human gate has no label$/, "warning", 6);
    expectNone(d, /needs at least one option/);
  });
});

describe("validateWorkflow: thread_id and node attributes", () => {
  it("requires fidelity=full for thread_id, from the node or the graph default", () => {
    expectOne(validate(wf({ node: 'prompt="x", thread_id="t"' })), /^"a": thread_id requires fidelity="full"$/, "error", 5);
    expectOne(validate(wf({ node: 'prompt="x", thread_id="t", fidelity="compact"' })), /thread_id requires/, "error", 5);
    assert.deepEqual(validate(wf({ node: 'prompt="x", thread_id="t", fidelity="full"' })), []);
    assert.deepEqual(validate(wf({ node: 'prompt="x", thread_id="t"', graph: 'default_fidelity="full"' })), []);
    expectOne(
      validate(wf({ node: 'prompt="x", thread_id="t", fidelity="compact"', graph: 'default_fidelity="full"' })),
      /thread_id requires/,
      "error",
      5,
    );
  });

  it("checks that retry targets exist", () => {
    const d = validate(wf({ node: 'prompt="x", retry_target="nope", fallback_retry_target="gone"' }));
    expectOne(d, /^retry_target "nope" on "a" does not exist$/, "error", 5);
    expectOne(d, /^fallback_retry_target "gone" on "a" does not exist$/, "error", 5);
  });

  it("checks the phase", () => {
    expectOne(validate(wf({ node: 'prompt="x", phase=ship' })), /^Unknown phase "ship" on "a" \(allowed: plan, work, verify\)$/, "error", 5);
    for (const phase of ["plan", "work", "verify"]) assert.deepEqual(validate(wf({ node: `prompt="x", phase=${phase}` })), [], phase);
  });

  it("only supports output_schema=routing", () => {
    expectOne(
      validate(wf({ node: 'prompt="x", output_schema="custom"' })),
      /^"a": output_schema="custom" is not supported in v1, only "routing"$/,
      "error",
      5,
    );
  });

  it("rejects backend=acp", () => {
    expectOne(validate(wf({ node: 'prompt="x", backend=acp' })), /^"a": backend="acp" is not supported \(pi is the backend\)$/, "error", 5);
  });

  it("warns that selection=random is deterministic", () => {
    expectOne(validate(wf({ node: 'prompt="x", selection=random' })), /^"a": selection="random" is treated deterministically in v1$/, "warning", 5);
  });

  it("requires version to be true or false and warns where it has no effect", () => {
    expectOne(validate(wf({ node: 'prompt="x", version=yes' })), /^"a": version must be true or false$/, "error", 5);
    assert.deepEqual(validate(wf({ node: 'prompt="x", version=TRUE' })), []);
    const d = validate(wf({ body: "start [version=true] exit [version=true]" }));
    expectOne(d, /^"start": version=true only has an effect on agent, prompt and command nodes$/, "warning", 3);
    expectOne(d, /^"exit": version=true only has an effect/, "warning", 4);
    expectNone(validate(wf({ node: 'script="true", version=true' })), /version/);
  });

  it("requires pi.mcp to be true or false", () => {
    expectOne(validate(wf({ node: 'prompt="x", "pi.mcp"=maybe' })), /^"a": pi.mcp must be true or false$/, "error", 5);
  });

  it("warns about pi resources on nodes that are not agent or prompt nodes", () => {
    for (const key of ["pi.extensions", "pi.skills", "pi.mcp"]) {
      const value = key === "pi.mcp" ? "false" : '"none"';
      expectOne(
        validate(wf({ node: `script="true", "${key}"=${value}` })),
        /^"a": pi.extensions\/pi.skills\/pi.mcp only apply to agent and prompt nodes$/,
        "warning",
        5,
      );
    }
  });

  it("warns about inputs.*, stack.* and manager.* outside sub-workflow nodes", () => {
    for (const key of ["inputs.plan", "stack.child_workflow", "manager.max_cycles"]) {
      expectOne(
        validate(wf({ node: `prompt="x", ${key}="v"` })),
        /^"a": inputs\.\*, stack\.\* and manager\.\* only apply to sub-workflow nodes \(shape=house\)$/,
        "warning",
        5,
      );
    }
  });

  it("requires a retry_target for goal gates, on the node or the graph", () => {
    expectOne(validate(wf({ node: 'prompt="x", goal_gate=true' })), /^Goal gate "a" needs a retry_target \(on the node or the graph\)$/, "error", 5);
    assert.deepEqual(validate(wf({ node: 'prompt="x", goal_gate=true, retry_target=a' })), []);
    assert.deepEqual(validate(wf({ node: 'prompt="x", goal_gate=true', graph: "retry_target=a" })), []);
    assert.deepEqual(validate(wf({ node: 'prompt="x", goal_gate=false' })), []);
  });
});

describe("validateWorkflow: quoted placeholders in scripts", () => {
  it("warns about placeholders inside single or double quotes", () => {
    const d = validate(wf({ node: String.raw`script="echo '{{ inputs.spec }}' \"{{ goal }}\" {{ vars.x }}"` }));
    const w = expectOne(d, /stands inside quotes in the script/, "warning", 5);
    assert.ok(w.message.startsWith('"a": {{ inputs.spec }}, {{ goal }} stands inside quotes in the script. '), w.message);
    assert.match(w.message, /Remove the quotes around the placeholder \(e\.g\. spec=\{\{ inputs\.spec \}\}\)\.$/);
    assert.doesNotMatch(w.message, /vars\.x/);
  });

  it("lists a placeholder only once", () => {
    const d = validate(wf({ node: `script="echo '{{ goal }}' '{{goal}}'"` }));
    assert.match(expectOne(d, /stands inside quotes/, "warning", 5).message, /^"a": \{\{ goal \}\} stands/);
  });

  it("does not warn about unquoted placeholders, comments or python scripts", () => {
    assert.deepEqual(validate(wf({ node: 'script="test -f {{ inputs.spec }} && echo ok"' })), []);
    assert.deepEqual(validate(wf({ node: `script="true # '{{ goal }}'"` })), []);
    assert.deepEqual(validate(wf({ node: `script="print('{{ goal }}')", language=python` })), []);
  });
});

describe("validateWorkflow: sub-workflow nodes", () => {
  const house = (attrs: string) => wf({ node: `shape=house, ${attrs}` });

  it("requires a child workflow, file or inline", () => {
    expectOne(
      validate(wf({ node: "shape=house" })),
      /^Sub-workflow "a" needs stack.child_workflow \(file\) or stack.child_dot_source$/,
      "error",
      5,
    );
  });

  it("rejects an empty child reference and both kinds at once", () => {
    expectOne(validate(house('stack.child_workflow="@ "')), /^"a": stack.child_workflow is empty$/, "error", 5);
    expectOne(validate(house('stack.child_dot_source="  "')), /^"a": stack.child_dot_source is empty$/, "error", 5);
    expectOne(
      validate(house('stack.child_workflow="c.dot", stack.child_dot_source="digraph C {}"')),
      /^"a": stack.child_workflow and stack.child_dot_source are mutually exclusive$/,
      "error",
      5,
    );
  });

  it("requires a positive whole number for manager.max_cycles", () => {
    for (const v of ["0", "-1", "1.5", "many"]) {
      expectOne(
        validate(house(`stack.child_workflow="c.dot", manager.max_cycles="${v}"`)),
        /^"a": manager.max_cycles must be a positive whole number$/,
        "error",
        5,
      );
    }
    assert.deepEqual(validate(house('stack.child_workflow="c.dot", manager.max_cycles=1')), []);
  });

  it("checks manager.stop_condition and ignores an empty one", () => {
    expectOne(
      validate(house('stack.child_workflow="c.dot", manager.stop_condition="outcome="')),
      /^"a": manager.stop_condition: .* in condition "outcome="$/,
      "error",
      5,
    );
    assert.deepEqual(validate(house('stack.child_workflow="c.dot", manager.stop_condition=""')), []);
  });

  it("warns that manager.poll_interval is ignored", () => {
    expectOne(
      validate(house('stack.child_workflow="c.dot", manager.poll_interval="10s"')),
      /^"a": manager.poll_interval is ignored/,
      "warning",
      5,
    );
  });

  it("accepts inputs.* on a sub-workflow node", () => {
    assert.deepEqual(validate(house('stack.child_dot_source="digraph C {}", inputs.plan="p.md"')), []);
  });
});

describe("validateWorkflow: graph attributes", () => {
  it("checks graph retry targets", () => {
    const d = validate(wf({ graph: "retry_target=nope, fallback_retry_target=gone" }));
    expectOne(d, /^Graph retry_target "nope" does not exist$/, "error");
    expectOne(d, /^Graph fallback_retry_target "gone" does not exist$/, "error");
  });

  it("checks default_fidelity", () => {
    expectOne(validate(wf({ graph: 'default_fidelity="lossy"' })), /^Unknown default_fidelity "lossy"$/, "error");
  });

  it("requires true or false for the boolean graph attributes", () => {
    for (const key of ["pi.mcp", "pull_request", "delivery", "update", "budget_steer"]) {
      expectOne(validate(wf({ graph: `"${key}"=maybe` })), new RegExp(`^Graph attribute ${key.replace(".", "\\.")} must be true or false$`), "error");
      assert.deepEqual(validate(wf({ graph: `"${key}"=false` })), [], key);
    }
  });

  it("requires a duration for budget", () => {
    expectOne(validate(wf({ graph: 'budget="soon"' })), /^budget "soon" is not a duration \(e\.g\. 20m, 1h\)$/, "error");
    for (const b of ["20m", "1h", "90s", "1.5h", "600"]) assert.deepEqual(validate(wf({ graph: `budget="${b}"` })), [], b);
  });

  it("warns about budget conditions without a budget, but not with one", () => {
    for (const cond of ["internal.remaining_min < 5", "internal.budget_exhausted"]) {
      const body = `a -> a [condition="${cond}"]`;
      expectOne(validate(wf({ body })), /^Conditions use internal.remaining_min\/budget_exhausted, but the graph has no budget$/, "warning");
      assert.deepEqual(validate(wf({ body, graph: "budget=20m" })), [], cond);
    }
    expectNone(validate(wf({ body: 'a -> a [condition="internal.elapsed_min > 5"]' })), /no budget/);
  });

  it("reports an invalid model_stylesheet and skips templated ones", () => {
    expectOne(validate(wf({ graph: 'model_stylesheet="* { model claude }"' })), /^model_stylesheet: Invalid declaration 'model claude'$/, "error");
    assert.deepEqual(validate(wf({ graph: 'model_stylesheet="{{ vars.sheet }}"' })), []);
    assert.deepEqual(validate(wf({ graph: 'model_stylesheet="* { model: claude-haiku-4-5; }"' })), []);
  });
});

describe("validateWorkflow: threads", () => {
  const thread = (a: string, b: string) =>
    validate(`digraph T {
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a", thread_id="t", fidelity="full"${a}]
      b [prompt="b", thread_id="t", fidelity="full"${b}]
      start -> a -> b -> exit
    }`);

  it("warns when nodes of one thread have different pi resources", () => {
    expectOne(
      thread(', "pi.skills"="none"', ""),
      /^Thread "t": nodes have different pi.extensions\/pi.skills\/pi.mcp; the setting of the first executed node applies$/,
      "warning",
    );
    expectOne(thread(', "pi.mcp"=false', ', "pi.mcp"=true'), /^Thread "t": nodes have different/, "warning");
  });

  it("does not warn when the resources agree", () => {
    assert.deepEqual(thread("", ""), []);
    assert.deepEqual(thread(', "pi.skills"="none"', ', "pi.skills"="none"'), []);
  });

  it("only compares agent nodes (shape box) that run with fidelity=full", () => {
    const d = validate(`digraph T {
      start [shape=Mdiamond] exit [shape=Msquare]
      a [prompt="a", thread_id="t", fidelity="full"]
      p [shape=tab, prompt="p", thread_id="t", fidelity="full", "pi.skills"="none"]
      start -> a -> p -> exit
    }`);
    expectNone(d, /Thread/);
  });
});
