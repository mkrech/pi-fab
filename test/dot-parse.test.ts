import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DotParseError, labelToClass, parseDot, tokenize } from "../src/dot/parse.ts";

/** Asserts that parsing fails with a DotParseError at the given position */
function assertParseError(source: string, message: RegExp, line: number, column: number): void {
  assert.throws(
    () => parseDot(source),
    (err: unknown) => {
      assert.ok(err instanceof DotParseError, `DotParseError expected, got ${String(err)}`);
      assert.match(err.message, message);
      assert.equal(err.line, line, `line of: ${err.message}`);
      assert.equal(err.column, column, `column of: ${err.message}`);
      assert.match(err.message, new RegExp(`\\(line ${line}, column ${column}\\)$`));
      return true;
    },
  );
}

describe("DOT parser: basics", () => {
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

describe("DOT tokenizer", () => {
  it("tracks line and column of every token", () => {
    const tokens = tokenize('digraph G {\n  a -> "b"\n}');
    assert.deepEqual(
      tokens.map((t) => [t.kind, t.text, t.line, t.column]),
      [
        ["word", "digraph", 1, 1],
        ["word", "G", 1, 9],
        ["punct", "{", 1, 11],
        ["word", "a", 2, 3],
        ["arrow", "->", 2, 5],
        ["string", "b", 2, 8],
        ["punct", "}", 3, 1],
        ["eof", "", 3, 2],
      ],
    );
  });

  it("splits a word at an arrow but keeps hyphens, dots and plus signs", () => {
    const words = tokenize("claude-sonnet-4-5 gpt-5.4 +1 a->b-c").map((t) => t.text);
    assert.deepEqual(words, ["claude-sonnet-4-5", "gpt-5.4", "+1", "a", "->", "b-c", ""]);
  });
});

describe("DOT parser: comments", () => {
  it("skips line and block comments, also between statements and attributes", () => {
    const g = parseDot(`// leading comment
      digraph G { // after the brace
        /* block
           over several lines */
        a [prompt="x" /* inside the list */, label="A"] // trailing
        a -> b /* before attrs */ [weight=1]
        b
      }
      // after the graph`);
    assert.deepEqual([...g.nodes.keys()], ["a", "b"]);
    assert.equal(g.nodes.get("a")!.attrs.label?.text, "A");
    assert.equal(g.edges[0]?.attrs.weight?.text, "1");
  });

  it("keeps // and /* inside strings", () => {
    const g = parseDot(`digraph G { a [prompt="see https://x.io/* not a comment */"] }`);
    assert.equal(g.nodes.get("a")!.attrs.prompt?.text, "see https://x.io/* not a comment */");
  });

  it("counts lines inside block comments", () => {
    const g = parseDot("digraph G {\n/*\n\n*/\na\n}");
    assert.equal(g.nodes.get("a")!.line, 5);
  });

  it("reports an unclosed block comment at its start", () => {
    assertParseError("digraph G {\n  a\n  /* open\n}", /Unclosed block comment/, 3, 3);
  });

  it("does not support # comments", () => {
    assertParseError("digraph G {\n# note\n}", /Unexpected character '#'/, 2, 1);
  });
});

describe("DOT parser: quoting and escapes", () => {
  it("resolves \\n, \\t, \\\" and \\\\ and keeps unknown escapes", () => {
    const g = parseDot(String.raw`digraph G { a [prompt="line1\nline2\tTab \"q\" back\\slash \d+ \{"] }`);
    assert.equal(g.nodes.get("a")!.attrs.prompt?.text, 'line1\nline2\tTab "q" back\\slash \\d+ \\{');
  });

  it("marks quoted and unquoted values", () => {
    const g = parseDot(`digraph G { a [x="1", y=1, z=""] }`);
    const attrs = g.nodes.get("a")!.attrs;
    assert.deepEqual(attrs.x, { text: "1", quoted: true });
    assert.deepEqual(attrs.y, { text: "1", quoted: false });
    assert.deepEqual(attrs.z, { text: "", quoted: true });
  });

  it("allows quoted graph names, node IDs and attribute keys", () => {
    const g = parseDot(`digraph "My Flow" { "a" ["pi.mcp"=false]; "a" -> "b"; b }`);
    assert.equal(g.name, "My Flow");
    assert.equal(g.nodes.get("a")!.attrs["pi.mcp"]?.text, "false");
    assert.deepEqual([g.edges[0]?.from, g.edges[0]?.to], ["a", "b"]);
  });

  it("rejects node IDs that are not identifiers, even when quoted", () => {
    assertParseError(`digraph G {\n  "a b"\n}`, /Invalid node ID 'a b'/, 2, 3);
    assertParseError(`digraph G { 1a }`, /Invalid node ID '1a'/, 1, 13);
    assertParseError(`digraph G { a-b }`, /Invalid node ID 'a-b'/, 1, 13);
  });

  it("reports an unclosed string at its opening quote", () => {
    assertParseError(`digraph G {\n  a [prompt="never closed]\n}`, /Unclosed string/, 2, 13);
  });
});

describe("DOT parser: multi-line attributes", () => {
  it("keeps line breaks and indentation of multi-line strings", () => {
    const g = parseDot(`digraph G {
  a [prompt="first
  second
    third"]
  b
}`);
    assert.equal(g.nodes.get("a")!.attrs.prompt?.text, "first\n  second\n    third");
    assert.equal(g.nodes.get("b")!.line, 5, "lines after a multi-line string stay correct");
  });

  it("spreads one attribute list over several lines with , ; or no separator", () => {
    const g = parseDot(`digraph G {
      a [
        x=1,
        y=2;
        z=3
        w="4"
      ]
    }`);
    const attrs = g.nodes.get("a")!.attrs;
    assert.deepEqual(
      Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, v.text])),
      { x: "1", y: "2", z: "3", w: "4" },
    );
  });

  it("merges consecutive attribute lists, the later one wins", () => {
    const g = parseDot(`digraph G { a [x=1, y=1] [y=2] }`);
    const attrs = g.nodes.get("a")!.attrs;
    assert.equal(attrs.x?.text, "1");
    assert.equal(attrs.y?.text, "2");
  });

  it("accepts an empty attribute list and a trailing separator", () => {
    const g = parseDot(`digraph G { a [] b [x=1,] }`);
    assert.deepEqual(g.nodes.get("a")!.attrs, {});
    assert.equal(g.nodes.get("b")!.attrs.x?.text, "1");
  });

  it("merges attributes of a redeclared node and keeps its first line", () => {
    const g = parseDot("digraph G {\n a [x=1, y=1]\n a [y=2]\n}");
    const a = g.nodes.get("a")!;
    assert.equal(a.attrs.x?.text, "1");
    assert.equal(a.attrs.y?.text, "2");
    assert.equal(a.line, 2);
  });
});

describe("DOT parser: graph attributes", () => {
  it("reads graph [...], key=value statements and quoted keys", () => {
    const g = parseDot(`digraph G {
      graph [goal="Ship it", budget=20m]
      rankdir=LR
      "pi.mcp"=false;
      graph [goal="Ship it now"]
    }`);
    assert.equal(g.attrs.goal?.text, "Ship it now");
    assert.equal(g.attrs.budget?.text, "20m");
    assert.equal(g.attrs.rankdir?.text, "LR");
    assert.equal(g.attrs["pi.mcp"]?.text, "false");
    assert.equal(g.nodes.size, 0);
  });

  it("treats keywords case-insensitively", () => {
    const g = parseDot(`DiGraph G { NODE [prompt="p"] a; Edge [weight=2] a -> b; b }`);
    assert.equal(g.nodes.get("a")!.attrs.prompt?.text, "p");
    assert.equal(g.edges[0]?.attrs.weight?.text, "2");
  });

  it("allows empty statements and an empty graph", () => {
    assert.equal(parseDot(`digraph G { ;; a ;; }`).nodes.size, 1);
    const empty = parseDot(`digraph Empty {}`);
    assert.equal(empty.name, "Empty");
    assert.equal(empty.nodes.size, 0);
    assert.equal(empty.edges.length, 0);
  });
});

describe("DOT parser: subgraphs, clusters and defaults", () => {
  it("applies node defaults to later nodes only, explicit attributes win", () => {
    const g = parseDot(`digraph G {
      early
      node [fidelity="full", thread_id="t"]
      late
      own [thread_id="mine"]
    }`);
    assert.equal(g.nodes.get("early")!.attrs.fidelity, undefined);
    assert.equal(g.nodes.get("late")!.attrs.thread_id?.text, "t");
    assert.equal(g.nodes.get("own")!.attrs.thread_id?.text, "mine");
    assert.equal(g.nodes.get("own")!.attrs.fidelity?.text, "full");
  });

  it("inherits defaults through nested subgraphs, inner ones override outer ones", () => {
    const g = parseDot(`digraph G {
      node [model=outer, reasoning_effort=low]
      subgraph cluster_a {
        node [model=middle]
        subgraph cluster_b {
          node [reasoning_effort=high]
          inner
        }
        middle
      }
      after
    }`);
    const attr = (id: string, key: string) => g.nodes.get(id)!.attrs[key]?.text;
    assert.deepEqual([attr("inner", "model"), attr("inner", "reasoning_effort")], ["middle", "high"]);
    assert.deepEqual([attr("middle", "model"), attr("middle", "reasoning_effort")], ["middle", "low"]);
    assert.deepEqual([attr("after", "model"), attr("after", "reasoning_effort")], ["outer", "low"]);
  });

  it("turns subgraph labels into classes for all nodes declared inside, nested ones included", () => {
    const g = parseDot(`digraph G {
      subgraph cluster_outer {
        label="Loop A"
        x
        subgraph cluster_inner {
          graph [label="Review & Fix"]
          y
        }
      }
      z
    }`);
    assert.deepEqual(g.nodes.get("x")!.subgraphClasses, ["loop-a"]);
    assert.deepEqual(g.nodes.get("y")!.subgraphClasses, ["review-fix", "loop-a"]);
    assert.deepEqual(g.nodes.get("z")!.subgraphClasses, []);
    assert.equal(g.attrs.label, undefined, "subgraph attributes do not leak into the graph");
  });

  it("gives a node referenced only in an edge inside a cluster no class", () => {
    const g = parseDot(`digraph G {
      a
      b
      subgraph cluster_c { label="C"; a -> b }
    }`);
    assert.deepEqual(g.nodes.get("a")!.subgraphClasses, []);
    assert.equal(g.edges.length, 1);
  });

  it("accepts anonymous subgraphs and bare { } blocks", () => {
    const g = parseDot(`digraph G {
      subgraph { node [x=1] a }
      { node [x=2] b }
      subgraph "quoted name" { label="Q"; c }
    }`);
    assert.equal(g.nodes.get("a")!.attrs.x?.text, "1");
    assert.equal(g.nodes.get("b")!.attrs.x?.text, "2");
    assert.deepEqual(g.nodes.get("c")!.subgraphClasses, ["q"]);
  });

  it("adds no class for a label without letters or digits", () => {
    const g = parseDot(`digraph G { subgraph cluster_x { label="---"; a } }`);
    assert.deepEqual(g.nodes.get("a")!.subgraphClasses, []);
  });

  it("does not list a class twice when two subgraphs have the same label", () => {
    const g = parseDot(`digraph G {
      subgraph one { label="Same"; subgraph two { label="Same"; a } }
    }`);
    assert.deepEqual(g.nodes.get("a")!.subgraphClasses, ["same"]);
  });
});

describe("DOT parser: edges", () => {
  it("expands a chain into one edge per pair, each with the line of its source", () => {
    const g = parseDot("digraph G {\n a\n b\n c\n d\n a -> b\n   -> c -> d [label=x]\n}");
    assert.deepEqual(
      g.edges.map((e) => [e.from, e.to, e.attrs.label?.text, e.line]),
      [
        ["a", "b", "x", 6],
        ["b", "c", "x", 6],
        ["c", "d", "x", 7],
      ],
    );
  });

  it("gives every edge of a chain its own attribute object", () => {
    const g = parseDot(`digraph G { a -> b -> c [weight=1]; a; b; c }`);
    assert.notEqual(g.edges[0]!.attrs, g.edges[1]!.attrs);
    g.edges[0]!.attrs.weight = { text: "9", quoted: false };
    assert.equal(g.edges[1]!.attrs.weight?.text, "1");
  });

  it("applies edge defaults of all enclosing scopes, explicit attributes win", () => {
    const g = parseDot(`digraph G {
      edge [weight=1, fidelity="compact"]
      a -> b
      subgraph s {
        edge [weight=2]
        b -> c
        c -> a [fidelity="full"]
      }
      c -> b
      a; b; c
    }`);
    assert.deepEqual(
      g.edges.map((e) => `${e.from}->${e.to} w=${e.attrs.weight?.text} f=${e.attrs.fidelity?.text}`),
      ["a->b w=1 f=compact", "b->c w=2 f=compact", "c->a w=2 f=full", "c->b w=1 f=compact"],
    );
  });

  it("reads several attributes on an edge, quoted and unquoted", () => {
    const g = parseDot(`digraph G { a -> b [label="[A] Approve", condition="outcome=succeeded", weight=-2, freeform=true]; a; b }`);
    const attrs = g.edges[0]!.attrs;
    assert.equal(attrs.label?.text, "[A] Approve");
    assert.equal(attrs.condition?.text, "outcome=succeeded");
    assert.equal(attrs.weight?.text, "-2");
    assert.equal(attrs.freeform?.text, "true");
  });

  it("does not declare nodes through edges and records the first use of undeclared ones", () => {
    const g = parseDot("digraph G {\n a -> x\n a -> y\n x -> y\n a\n}");
    assert.deepEqual([...g.nodes.keys()], ["a"]);
    assert.deepEqual([...g.undeclared], [["x", 2], ["y", 3]]);
  });

  it("counts nodes declared after their first use as declared", () => {
    const g = parseDot(`digraph G { a -> b; b [prompt="x"]; a }`);
    assert.equal(g.undeclared.size, 0);
  });

  it("rejects subgraphs as edge targets", () => {
    assertParseError(`digraph G {\n a -> { b c }\n}`, /Subgraphs as edge targets are not supported/, 2, 7);
    assertParseError(`digraph G { a -> subgraph s { b } }`, /Subgraphs as edge targets/, 1, 18);
  });

  it("reports an arrow without target", () => {
    assertParseError(`digraph G {\n a ->\n}`, /Node ID expected/, 3, 1);
  });
});

describe("DOT parser: malformed input", () => {
  it("rejects strict graphs and undirected graphs", () => {
    assertParseError(`strict digraph G {}`, /'strict' is not supported/, 1, 1);
    assertParseError(`graph G {}`, /Only 'digraph' is supported/, 1, 1);
    assertParseError(`\n\n  flow G {}`, /'digraph' expected/, 3, 3);
  });

  it("requires a graph name and an opening brace", () => {
    assertParseError(`digraph {}`, /Graph name missing/, 1, 9);
    assertParseError(`digraph G a`, /'\{' expected, found 'a'/, 1, 11);
    assertParseError(`digraph G`, /'\{' expected, found 'end of file'/, 1, 10);
  });

  it("reports a missing closing brace at the end of the file", () => {
    assertParseError("digraph G {\n  a\n", /'\}' expected/, 3, 1);
    assertParseError("digraph G {\n  subgraph s {\n  a\n}", /'\}' expected/, 4, 2);
  });

  it("rejects content after the graph", () => {
    assertParseError("digraph G { a }\ndigraph H { b }", /Nothing may follow the graph/, 2, 1);
  });

  it("reports broken attribute lists with their position", () => {
    assertParseError(`digraph G {\n a [prompt "x"]\n}`, /'=' expected, found 'x'/, 2, 12);
    assertParseError(`digraph G {\n a [prompt=]\n}`, /Value expected, found '\]'/, 2, 12);
    assertParseError(`digraph G {\n a [=1]\n}`, /Attribute name expected/, 2, 5);
    assertParseError(`digraph G {\n a [x=1`, /'\]' expected/, 2, 8);
  });

  it("reports unexpected characters", () => {
    assertParseError(`digraph G {\n a [x=1] @\n}`, /Unexpected character '@'/, 2, 10);
    assertParseError(`digraph G { a -- b }`, /Invalid node ID '--'/, 1, 15);
  });

  it("exposes line and column on the error object", () => {
    try {
      parseDot("digraph G {\n\n   a [x=]\n}");
      assert.fail("parse error expected");
    } catch (err) {
      assert.ok(err instanceof DotParseError);
      assert.equal(err.name, "DotParseError");
      assert.equal(err.line, 3);
      assert.equal(err.column, 9);
    }
  });
});

describe("labelToClass", () => {
  it("lowercases and joins runs of other characters with a single hyphen", () => {
    assert.equal(labelToClass("Loop A"), "loop-a");
    assert.equal(labelToClass("Implementation"), "implementation");
    assert.equal(labelToClass("  Review & Fix (v2)  "), "review-fix-v2");
    assert.equal(labelToClass("--a__b--"), "a-b");
    assert.equal(labelToClass("Größe"), "gr-e");
    assert.equal(labelToClass("!!!"), "");
  });
});
