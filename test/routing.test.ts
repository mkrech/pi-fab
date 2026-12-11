import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OUTCOMES, extractDirective, findJsonObjects, validateDirective } from "../src/workflow/routing.ts";

describe("routing directives: basics", () => {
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

describe("findJsonObjects", () => {
  it("lists balanced objects in the order they end, nested ones first", () => {
    assert.deepEqual(findJsonObjects('x {"a":{"b":1}} y {"c":2}'), ['{"b":1}', '{"a":{"b":1}}', '{"c":2}']);
  });

  it("ignores braces inside strings, escaped quotes included", () => {
    assert.deepEqual(findJsonObjects(String.raw`{"s":"} \" {"}`), [String.raw`{"s":"} \" {"}`]);
  });

  it("ignores quotes and stray closing braces outside of objects", () => {
    assert.deepEqual(findJsonObjects('He said "hi" } and {"a":1}'), ['{"a":1}']);
  });

  it("finds nothing in plain text or an unclosed object", () => {
    assert.deepEqual(findJsonObjects("no braces here"), []);
    assert.deepEqual(findJsonObjects('{"a": 1'), []);
  });
});

describe("extractDirective: where the JSON stands", () => {
  it("finds the JSON at the end of an agent response after prose", () => {
    const text = [
      "I implemented the feature and ran the tests.",
      "All 12 tests pass. Next the review should look at the error handling.",
      "",
      '{"outcome": "succeeded", "preferred_next_label": "Review"}',
    ].join("\n");
    assert.deepEqual(extractDirective(text), { directive: { outcome: "succeeded", preferred_next_label: "Review" } });
  });

  it("finds the last JSON line of command output between log lines", () => {
    const output = [
      "$ gh pr checks 42",
      "build   pass   1m2s",
      "lint    fail   12s",
      '{"level":"info","msg":"waiting"}',
      '{"outcome":"failed","failure_reason":"lint red","preferred_next_label":"ci_red"}',
      "",
    ].join("\n");
    assert.deepEqual(extractDirective(output).directive, {
      outcome: "failed",
      failure_reason: "lint red",
      preferred_next_label: "ci_red",
    });
  });

  it("reads JSON inside a ```json code fence followed by more prose", () => {
    const text = 'Done.\n\n```json\n{\n  "outcome": "partially_succeeded",\n  "failure_reason": "2 of 3 steps"\n}\n```\n\nLet me know if anything is missing.';
    assert.deepEqual(extractDirective(text).directive, { outcome: "partially_succeeded", failure_reason: "2 of 3 steps" });
  });

  it("takes the whole object, not a nested one with routing field names", () => {
    const text = '{"outcome":"succeeded","context_updates":{"outcome":"failed","note":"inner"}}';
    assert.deepEqual(extractDirective(text).directive, {
      outcome: "succeeded",
      context_updates: { outcome: "failed", note: "inner" },
    });
  });

  it("also finds a directive inside a JSON array", () => {
    assert.deepEqual(extractDirective('[{"outcome":"skipped"}]').directive, { outcome: "skipped" });
  });

  it("is not confused by a stray opening brace in the prose before", () => {
    assert.deepEqual(extractDirective('Use a { to open a block.\n{"outcome":"succeeded"}').directive, { outcome: "succeeded" });
  });

  it("finds the directive after a stray { followed by an odd number of quotes", () => {
    // e.g. a compiler line like:  error: '{' expected near "foo
    const output = 'src/a.ts(3,1): error: { expected near "foo\n{"outcome":"failed","failure_reason":"build"}';
    assert.deepEqual(extractDirective(output).directive, { outcome: "failed", failure_reason: "build" });
    // the same in agent prose, with a pretty-printed directive and Windows line ends
    const prose = 'Fixed the { in "parser.ts.\r\n\r\n{\r\n  "outcome": "succeeded",\r\n  "preferred_next_label": "Approve"\r\n}';
    assert.deepEqual(extractDirective(prose).directive, { outcome: "succeeded", preferred_next_label: "Approve" });
  });

  it("a line break inside a string drops only the objects opened before it", () => {
    assert.deepEqual(findJsonObjects('{"a": "x\n{"b":1}'), ['{"b":1}']);
    // escaped line breaks (\n in JSON) are fine
    assert.deepEqual(findJsonObjects(String.raw`{"msg":"two\nlines","outcome":"failed"}`), [String.raw`{"msg":"two\nlines","outcome":"failed"}`]);
  });
});

describe("extractDirective: invalid and irrelevant JSON", () => {
  it("returns neither directive nor error without JSON", () => {
    assert.deepEqual(extractDirective(""), {});
    assert.deepEqual(extractDirective("All done, tests are green."), {});
  });

  it("skips invalid JSON and falls back to an earlier valid directive", () => {
    const text = '{"outcome":"succeeded"}\nlater: {outcome: failed} and {"outcome": "failed",}';
    assert.deepEqual(extractDirective(text), { directive: { outcome: "succeeded" } });
  });

  it("returns nothing when the only candidate is invalid JSON", () => {
    assert.deepEqual(extractDirective("{outcome: 'succeeded'}"), {});
    assert.deepEqual(extractDirective('{"outcome": "succeeded"'), {});
  });

  it("skips objects without routing fields", () => {
    assert.deepEqual(extractDirective('{"outcome":"failed"} then {"status":"ok","result":{"x":1}}'), {
      directive: { outcome: "failed" },
    });
    assert.deepEqual(extractDirective('{"status":"ok"}'), {});
  });

  it("drops unknown fields from the directive", () => {
    assert.deepEqual(extractDirective('{"outcome":"succeeded","confidence":0.9,"notes":"x"}'), {
      directive: { outcome: "succeeded" },
    });
  });

  it("reports the last mistyped directive instead of falling back to an earlier valid one", () => {
    const result = extractDirective('{"outcome":"succeeded"} and then {"outcome":"done"}');
    assert.equal(result.directive, undefined);
    assert.equal(result.error, "outcome must be one of succeeded, failed, partially_succeeded, skipped");
  });

  it("accepts every outcome", () => {
    for (const outcome of OUTCOMES) {
      assert.deepEqual(extractDirective(JSON.stringify({ outcome })).directive, { outcome });
    }
  });

  it("accepts a directive without outcome", () => {
    assert.deepEqual(extractDirective('{"suggested_next_ids":["fix","review"]}').directive, {
      suggested_next_ids: ["fix", "review"],
    });
  });
});

describe("extractDirective: field types", () => {
  const errorOf = (obj: unknown) => extractDirective(JSON.stringify(obj)).error;

  it("rejects unknown and non-string outcomes, null included", () => {
    for (const outcome of ["Succeeded", "success", "", 1, true, null]) {
      assert.match(errorOf({ outcome }) ?? "", /^outcome must be one of /, JSON.stringify(outcome));
    }
  });

  it("requires strings for preferred_next_label and failure_reason", () => {
    assert.equal(errorOf({ preferred_next_label: 1 }), "preferred_next_label must be a string");
    assert.equal(errorOf({ preferred_next_label: ["a"] }), "preferred_next_label must be a string");
    assert.equal(errorOf({ outcome: "failed", failure_reason: null }), "failure_reason must be a string");
    assert.equal(errorOf({ failure_reason: { text: "x" } }), "failure_reason must be a string");
  });

  it("requires an array of strings for suggested_next_ids", () => {
    assert.equal(errorOf({ suggested_next_ids: "fix" }), "suggested_next_ids must be an array of strings");
    assert.equal(errorOf({ suggested_next_ids: ["fix", 2] }), "suggested_next_ids must be an array of strings");
    assert.equal(errorOf({ suggested_next_ids: null }), "suggested_next_ids must be an array of strings");
    assert.deepEqual(extractDirective('{"suggested_next_ids":[]}').directive, { suggested_next_ids: [] });
  });

  it("requires an object for context_updates", () => {
    for (const cu of [[], ["a"], null, "x", 1, true]) {
      assert.equal(errorOf({ outcome: "succeeded", context_updates: cu }), "context_updates must be an object", JSON.stringify(cu));
    }
  });

  it("passes context_updates values of any JSON type through unchanged", () => {
    const context_updates = {
      plan_path: "docs/plan.md",
      score: 90,
      ratio: 0.5,
      done: false,
      tags: ["a", "b"],
      nested: { deep: { x: 1 } },
      cleared: null,
      "context.dotted": "kept",
    };
    assert.deepEqual(extractDirective(JSON.stringify({ outcome: "succeeded", context_updates })).directive, {
      outcome: "succeeded",
      context_updates,
    });
    assert.deepEqual(extractDirective('{"context_updates":{}}').directive, { context_updates: {} });
  });

  it("validateDirective checks fields in a fixed order and accepts an empty object", () => {
    assert.equal(validateDirective({}), undefined);
    assert.match(validateDirective({ outcome: "x", failure_reason: 1 }) ?? "", /^outcome/);
    assert.equal(validateDirective({ preferred_next_label: 1, failure_reason: 1 }), "preferred_next_label must be a string");
    assert.equal(validateDirective({ outcome: undefined }), undefined, "undefined counts as absent");
  });
});
