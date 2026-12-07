import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PendingQuestion, RunState } from "../src/engine/types.ts";
import { QuestionDialog } from "../src/tui/dialogs.ts";
import { scrollKey, scrollLines } from "../src/tui/scroll.ts";

const KEYS = {
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  shiftUp: "\x1b[1;2A",
  shiftDown: "\x1b[1;2B",
  ctrlU: "\x15",
  ctrlD: "\x04",
  tab: "\t",
};

describe("scroll keys", () => {
  it("knows PgUp/PgDn, shift+↑/↓ and ctrl+u/ctrl+d", () => {
    assert.deepEqual(scrollKey(KEYS.pageDown), { dir: 1, size: "page" });
    assert.deepEqual(scrollKey(KEYS.pageUp), { dir: -1, size: "page" });
    assert.deepEqual(scrollKey(KEYS.shiftDown), { dir: 1, size: "half" });
    assert.deepEqual(scrollKey(KEYS.shiftUp), { dir: -1, size: "half" });
    assert.deepEqual(scrollKey(KEYS.ctrlD), { dir: 1, size: "half" });
    assert.deepEqual(scrollKey(KEYS.ctrlU), { dir: -1, size: "half" });
    assert.equal(scrollKey("j"), undefined);
  });

  it("leaves ctrl+u/ctrl+d to a text field", () => {
    assert.equal(scrollKey(KEYS.ctrlD, { ctrl: false }), undefined);
    assert.deepEqual(scrollKey(KEYS.shiftDown, { ctrl: false }), { dir: 1, size: "half" });
  });

  it("moves a page or half a page", () => {
    assert.equal(scrollLines({ dir: 1, size: "page" }, 20), 20);
    assert.equal(scrollLines({ dir: -1, size: "half" }, 21), -11);
    assert.equal(scrollLines({ dir: 1, size: "half" }, 0), 1);
  });
});

describe("question dialog scrolling", () => {
  const plan = Array.from({ length: 60 }, (_, i) => `step ${i + 1}`).join("\n");
  const question: PendingQuestion = {
    id: "q",
    kind: "gate",
    nodeId: "approve",
    title: "Accept plan?",
    details: plan,
    options: [
      { key: "A", text: "Accept", value: "[A] Accept" },
      { key: "R", text: "Revise", value: "[R] Revise" },
    ],
    freeform: false,
    createdAt: 0,
  };
  const run = { repoName: "calc", title: "Calculator" } as RunState;
  const dialog = () => new QuestionDialog(run, question, () => {}, () => {});
  /** First plan line shown, from the box footer "… 11-30/60" */
  const firstLine = (d: QuestionDialog) => {
    const m = /(\d+)-\d+\/60/.exec(d.render(100, 40).join("\n"));
    return Number(m?.[1]);
  };

  it("uses the window's height for the plan", () => {
    const text = dialog().render(100, 40).join("\n");
    assert.match(text, /1-22\/60/);
  });

  it("scrolls with shift+↓, ctrl+d and back with ctrl+u", () => {
    const d = dialog();
    assert.equal(firstLine(d), 1);
    d.handleInput(KEYS.shiftDown);
    assert.equal(firstLine(d), 12);
    d.handleInput(KEYS.ctrlD);
    assert.equal(firstLine(d), 23);
    d.handleInput(KEYS.ctrlU);
    assert.equal(firstLine(d), 12);
    d.handleInput(KEYS.pageDown);
    assert.equal(firstLine(d), 34);
  });

  it("lets the note use ctrl+d while it has the focus, shift+↓ still scrolls", () => {
    const d = dialog();
    d.render(100, 40);
    d.handleInput(KEYS.tab);
    d.handleInput(KEYS.ctrlD);
    assert.equal(firstLine(d), 1);
    d.handleInput(KEYS.shiftDown);
    assert.equal(firstLine(d), 12);
  });
});
