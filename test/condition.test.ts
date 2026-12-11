import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ConditionError,
  type ConditionScope,
  evaluateCondition,
  isTruthy,
  parseCondition,
  resolveKey,
} from "../src/workflow/condition.ts";

const evaluate = (expr: string, scope: ConditionScope) => evaluateCondition(parseCondition(expr), scope);

describe("conditions: basics", () => {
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

describe("parseCondition: syntax tree", () => {
  it("parses every operator", () => {
    for (const op of ["=", "!=", ">", "<", ">=", "<="] as const) {
      assert.deepEqual(parseCondition(`n${op}5`), { kind: "compare", key: "n", op, value: "5" }, op);
      assert.deepEqual(parseCondition(`n ${op} 5`), { kind: "compare", key: "n", op, value: "5" }, `${op} with spaces`);
    }
    assert.deepEqual(parseCondition("log contains err"), { kind: "compare", key: "log", op: "contains", value: "err" });
    assert.deepEqual(parseCondition("v matches ^v\\d+$"), { kind: "compare", key: "v", op: "matches", value: "^v\\d+$" });
  });

  it("reads a bare key as a truthiness check", () => {
    assert.deepEqual(parseCondition("  internal.budget_exhausted  "), { kind: "truthy", key: "internal.budget_exhausted" });
  });

  it("allows dots, hyphens and digits in keys", () => {
    assert.deepEqual(parseCondition("context.my-key_2.x=1"), { kind: "compare", key: "context.my-key_2.x", op: "=", value: "1" });
  });

  it("gives && precedence over ||", () => {
    assert.deepEqual(parseCondition("a || b && c"), {
      kind: "or",
      items: [
        { kind: "truthy", key: "a" },
        { kind: "and", items: [{ kind: "truthy", key: "b" }, { kind: "truthy", key: "c" }] },
      ],
    });
    assert.deepEqual(parseCondition("a && b || c && d"), {
      kind: "or",
      items: [
        { kind: "and", items: [{ kind: "truthy", key: "a" }, { kind: "truthy", key: "b" }] },
        { kind: "and", items: [{ kind: "truthy", key: "c" }, { kind: "truthy", key: "d" }] },
      ],
    });
  });

  it("flattens chains of the same operator", () => {
    assert.deepEqual(parseCondition("a&&b&&c"), {
      kind: "and",
      items: [{ kind: "truthy", key: "a" }, { kind: "truthy", key: "b" }, { kind: "truthy", key: "c" }],
    });
  });

  it("binds ! tighter than && and allows repeating it", () => {
    assert.deepEqual(parseCondition("!a && b"), {
      kind: "and",
      items: [{ kind: "not", item: { kind: "truthy", key: "a" } }, { kind: "truthy", key: "b" }],
    });
    assert.deepEqual(parseCondition("! ! a"), { kind: "not", item: { kind: "not", item: { kind: "truthy", key: "a" } } });
  });

  it("does not read != as a negation", () => {
    assert.deepEqual(parseCondition("outcome!=failed"), { kind: "compare", key: "outcome", op: "!=", value: "failed" });
  });

  it("ends unquoted values at whitespace, && or ||", () => {
    assert.deepEqual(parseCondition("a=1&&b=2||c=3"), {
      kind: "or",
      items: [
        {
          kind: "and",
          items: [
            { kind: "compare", key: "a", op: "=", value: "1" },
            { kind: "compare", key: "b", op: "=", value: "2" },
          ],
        },
        { kind: "compare", key: "c", op: "=", value: "3" },
      ],
    });
  });

  it("keeps =, ! and quotes in unquoted values", () => {
    assert.deepEqual(parseCondition("a=b=c"), { kind: "compare", key: "a", op: "=", value: "b=c" });
    assert.deepEqual(parseCondition("a!=!x"), { kind: "compare", key: "a", op: "!=", value: "!x" });
  });

  it("reads quoted values with spaces, operators and escapes", () => {
    assert.deepEqual(parseCondition('label="[A] Approve && go"'), {
      kind: "compare",
      key: "label",
      op: "=",
      value: "[A] Approve && go",
    });
    assert.deepEqual(parseCondition(String.raw`msg contains "say \"hi\" \\ there"`), {
      kind: "compare",
      key: "msg",
      op: "contains",
      value: 'say "hi" \\ there',
    });
    assert.deepEqual(parseCondition('x=""'), { kind: "compare", key: "x", op: "=", value: "" });
  });

  it("needs whitespace after contains and matches", () => {
    // "containsfoo" is no operator, so "x" stays a bare key and the rest is left over
    assert.throws(() => parseCondition("x containsfoo"), /Unexpected 'containsfoo'/);
    assert.deepEqual(parseCondition("contains"), { kind: "truthy", key: "contains" });
  });
});

describe("parseCondition: invalid conditions", () => {
  const cases: [string, RegExp][] = [
    ["", /Empty condition at position 1/],
    ["   ", /Empty condition at position 4/],
    ["outcome=", /Value expected at position 9/],
    ["outcome= && x", /Value expected/],
    ["&& a", /Key expected at position 1/],
    ["a &&", /Key expected at position 5/],
    ["a ||", /Key expected/],
    ["!", /Key expected/],
    ["a b", /Unexpected 'b' at position 3/],
    ["outcome=succeeded failed", /Unexpected 'failed'/],
    ['x="open', /Unclosed string/],
    ["(a)", /Key expected/],
    ["a & b", /Unexpected '& b'/],
    ["1a=1", /Key expected/],
  ];
  for (const [expr, message] of cases) {
    it(`rejects ${JSON.stringify(expr)}`, () => {
      assert.throws(
        () => parseCondition(expr),
        (err: unknown) => {
          assert.ok(err instanceof ConditionError);
          assert.equal(err.name, "ConditionError");
          assert.match(err.message, message);
          assert.ok(err.message.endsWith(` in condition "${expr}"`), err.message);
          return true;
        },
      );
    });
  }
});

describe("resolveKey", () => {
  const scope: ConditionScope = {
    outcome: "failed",
    preferred_label: "Fix",
    context: {
      outcome: "from-context",
      score: 7,
      "context.raw": "literal",
      raw: "stripped",
      plain: "p",
      "internal.remaining_min": 4.5,
    },
  };

  it("reads outcome and preferred_label from the scope, not the context", () => {
    assert.equal(resolveKey("outcome", scope), "failed");
    assert.equal(resolveKey("preferred_label", scope), "Fix");
    assert.equal(resolveKey("context.outcome", scope), "from-context");
  });

  it("treats a missing outcome or preferred_label as empty", () => {
    assert.equal(resolveKey("outcome", { context: {} }), "");
    assert.equal(resolveKey("preferred_label", { context: {} }), "");
  });

  it("prefers the literal context.* key and falls back to the key without prefix", () => {
    assert.equal(resolveKey("context.raw", scope), "literal");
    assert.equal(resolveKey("context.score", scope), 7);
    assert.equal(resolveKey("context.missing", scope), undefined);
  });

  it("reads other keys (internal.* included) straight from the context", () => {
    assert.equal(resolveKey("plain", scope), "p");
    assert.equal(resolveKey("internal.remaining_min", scope), 4.5);
    assert.equal(resolveKey("context.internal.remaining_min", scope), 4.5);
    assert.equal(resolveKey("raw", scope), "stripped");
  });
});

describe("isTruthy", () => {
  it("is false for empty, false, 0, null, undefined and empty arrays", () => {
    for (const v of ["", "false", "0", 0, false, null, undefined, []]) assert.equal(isTruthy(v), false, JSON.stringify(v));
  });
  it("is true for everything else", () => {
    for (const v of ["x", "true", "00", "False", 1, -1, 0.5, true, ["x"], [""], {}, { a: 1 }]) {
      assert.equal(isTruthy(v), true, JSON.stringify(v));
    }
  });
});

describe("evaluateCondition", () => {
  const scope: ConditionScope = {
    outcome: "succeeded",
    preferred_label: "[A] Approve",
    context: {
      score: "85",
      count: 3,
      ratio: "0.5",
      padded: "007",
      name: "Alice",
      empty: "",
      done: true,
      off: false,
      tags: ["a", "b"],
      nums: [1, 2],
      obj: { k: "v" },
      "internal.remaining_min": 4.5,
      "internal.budget_exhausted": false,
      "internal.stop_requested": true,
      "internal.version_count": 2,
    },
  };
  const check = (expr: string) => evaluate(expr, scope);

  it("compares = and != numerically when both sides are numbers", () => {
    assert.equal(check("score=85.0"), true);
    assert.equal(check("padded=7"), true);
    assert.equal(check("count=3"), true);
    assert.equal(check("ratio=.5"), true);
    assert.equal(check("count!=3.0"), false);
    assert.equal(check("count!=4"), true);
  });

  it("compares = and != as strings otherwise, case-sensitively", () => {
    assert.equal(check("name=Alice"), true);
    assert.equal(check("name=alice"), false);
    assert.equal(check("name!=alice"), true);
    assert.equal(check('preferred_label="[A] Approve"'), true);
    assert.equal(check("done=true"), true);
    assert.equal(check("off=false"), true);
  });

  it("treats missing keys as the empty string for = and !=", () => {
    assert.equal(check('missing=""'), true);
    assert.equal(check('empty=""'), true);
    assert.equal(check("missing=0"), false, "empty is not numerically 0");
    assert.equal(check("missing!=x"), true);
  });

  it("orders numbers with > < >= <=", () => {
    assert.equal(check("score > 80"), true);
    assert.equal(check("score < 80"), false);
    assert.equal(check("score >= 85"), true);
    assert.equal(check("score <= 84.9"), false);
    assert.equal(check("count<=3"), true);
    assert.equal(check("internal.remaining_min < 5"), true);
    assert.equal(check("internal.remaining_min >= 5"), false);
  });

  it("is false for ordering comparisons on missing or non-numeric values", () => {
    for (const expr of ["missing > 0", "missing < 0", "missing <= 0", "name > 1", "name < 1", "score > abc", "score < abc"]) {
      assert.equal(check(expr), false, expr);
    }
    // ... so negating them is true
    assert.equal(check("!missing < 1"), true);
  });

  it("checks contains as substring on strings and as element on arrays", () => {
    assert.equal(check("name contains lic"), true);
    assert.equal(check("name contains LIC"), false);
    assert.equal(check("tags contains a"), true);
    assert.equal(check("tags contains ab"), false, "array elements are matched exactly");
    assert.equal(check("nums contains 2"), true);
    assert.equal(check("missing contains x"), false);
    assert.equal(check('obj contains "\\"k\\""'), true, "objects are matched against their JSON");
    assert.equal(check('name contains ""'), true);
  });

  it("checks matches as a regular expression on the text", () => {
    assert.equal(check("name matches ^A.*e$"), true);
    assert.equal(check("name matches ^a"), false);
    assert.equal(check("count matches ^\\d$"), true);
    assert.equal(check("tags matches ^a,b$"), false, "arrays are matched as JSON");
    assert.equal(check('tags matches "^\\\\[\\"a\\""'), true);
    assert.equal(check("missing matches ^$"), true);
  });

  it("drops the backslash of every escape in a quoted value, also in regular expressions", () => {
    // Current behaviour: in "…" a backslash escapes any character, so \d turns into d.
    // An unquoted value keeps it; a quoted one needs \\d.
    const v: ConditionScope = { context: { v: "v12" } };
    assert.deepEqual(parseCondition(String.raw`v matches "^v\d+$"`), { kind: "compare", key: "v", op: "matches", value: "^vd+$" });
    assert.equal(evaluate(String.raw`v matches "^v\d+$"`, v), false);
    assert.equal(evaluate(String.raw`v matches "^v\\d+$"`, v), true);
    assert.equal(evaluate(String.raw`v matches ^v\d+$`, v), true);
  });

  it("is false for an invalid regular expression instead of throwing", () => {
    assert.equal(check("name matches (unclosed"), false);
    assert.equal(check("!name matches [z-a]"), true);
  });

  it("checks bare keys for truthiness", () => {
    assert.equal(check("outcome"), true);
    assert.equal(check("done"), true);
    assert.equal(check("off"), false);
    assert.equal(check("empty"), false);
    assert.equal(check("tags"), true);
    assert.equal(check("internal.stop_requested"), true);
    assert.equal(check("internal.budget_exhausted"), false);
    assert.equal(check("!internal.budget_exhausted"), true);
    assert.equal(evaluate("outcome", { context: {} }), false);
  });

  it("reads the internal.* budget and version keys", () => {
    assert.equal(check("internal.version_count >= 2"), true);
    assert.equal(check("internal.budget_exhausted=false"), true);
    assert.equal(check("internal.remaining_min<=4.5 && !internal.budget_exhausted"), true);
    assert.equal(evaluate("internal.budget_exhausted", { context: { "internal.budget_exhausted": true } }), true);
    assert.equal(evaluate("internal.remaining_min < 5", { context: {} }), false, "no budget: key is missing");
  });

  it("evaluates && before || and ! before &&", () => {
    assert.equal(check("outcome=failed && name=Alice || done"), true);
    assert.equal(check("done || off && outcome=failed"), true, "= done || (off && …)");
    assert.equal(check("off && outcome=succeeded || off"), false);
    assert.equal(check("!off && !empty"), true);
    assert.equal(check("!done || done"), true);
  });

  it("routes on outcome and preferred_label like the docs show", () => {
    const failed: ConditionScope = { outcome: "failed", preferred_label: "Changes", context: {} };
    assert.equal(evaluate("outcome=failed", failed), true);
    assert.equal(evaluate("outcome=succeeded", failed), false);
    assert.equal(evaluate("outcome!=succeeded && preferred_label=Changes", failed), true);
    assert.equal(evaluate("outcome=partially_succeeded || outcome=skipped", failed), false);
  });
});
