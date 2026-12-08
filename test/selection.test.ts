import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BoardColumn } from "../src/board/columns.ts";
import type { RunState } from "../src/engine/types.ts";
import { type Cards, type Selection, moveColumn, moveRow, nearestColumnWithCards, syncSelection } from "../src/tui/selection.ts";

/** Board from IDs per run column: working, pending, verify, merge; the backlog (column 0) is empty unless given */
function board(working: string[], pending: string[], verify: string[], merge: string[], backlog: string[] = []): Cards {
  const cards = (ids: string[]) => ids.map((id) => ({ id }));
  return { backlog: cards(backlog), working: cards(working), pending: cards(pending), verify: cards(verify), merge: cards(merge) } satisfies Record<BoardColumn, unknown>;
}
/** Selection by run column (0 = Working, …, 3 = Merge); the board's column index is one more (the backlog is 0) */
const sel = (column: number, id: string | undefined, row = 0): Selection => ({ column: column + 1, id, row });
const inBacklog = (id: string | undefined, row = 0): Selection => ({ column: 0, id, row });

describe("board selection", () => {
  it("on start: the first column with cards, its first card", () => {
    assert.deepEqual(syncSelection(board([], [], ["v1"], ["m1"]), sel(0, undefined)), sel(2, "v1", 0));
  });

  it("← / → skip empty columns and keep the row as far as possible", () => {
    const cards = board(["w1", "w2"], [], [], ["m1"]);
    assert.deepEqual(moveColumn(cards, sel(0, "w2", 1), 1), sel(3, "m1", 0), "over Pending and Verify to Merge");
    assert.deepEqual(moveColumn(cards, sel(3, "m1", 0), -1), sel(0, "w1", 0));
  });

  it("← / → stay where they are when there is no column with cards in that direction", () => {
    const cards = board(["w1"], [], [], []);
    assert.deepEqual(moveColumn(cards, sel(0, "w1", 0), 1), sel(0, "w1", 0));
    assert.deepEqual(moveColumn(cards, sel(0, "w1", 0), -1), sel(0, "w1", 0));
  });

  it("↑ / ↓ move within the column and stop at its ends", () => {
    const cards = board(["w1", "w2", "w3"], [], [], []);
    assert.deepEqual(moveRow(cards, sel(0, "w1", 0), 1), sel(0, "w2", 1));
    assert.deepEqual(moveRow(cards, sel(0, "w3", 2), 1), sel(0, "w3", 2));
    assert.deepEqual(moveRow(cards, sel(0, "w1", 0), -1), sel(0, "w1", 0));
  });

  it("a selected card that moves to another column stays selected there", () => {
    assert.deepEqual(syncSelection(board([], [], ["r1"], []), sel(0, "r1", 0)), sel(2, "r1", 0));
  });

  it("a merged or discarded card hands over to the card now at its position", () => {
    assert.deepEqual(syncSelection(board([], [], [], ["m1", "m3"]), sel(3, "m2", 1)), sel(3, "m3", 1), "the next card moved up");
    assert.deepEqual(syncSelection(board([], [], [], ["m1"]), sel(3, "m2", 1)), sel(3, "m1", 0), "it was the last one: the one above");
  });

  it("the last card of a column leaves: the nearest column with cards (the bug: selection in an empty column)", () => {
    assert.deepEqual(syncSelection(board(["w1", "w2"], [], [], []), sel(3, "m1", 0)), sel(0, "w1", 0));
    assert.deepEqual(syncSelection(board(["w1"], [], ["v1"], []), sel(3, "m1", 0)), sel(2, "v1", 0), "Verify is nearer than Working");
  });

  it("an empty board selects nothing, and arrows change nothing", () => {
    const empty = board([], [], [], []);
    assert.deepEqual(syncSelection(empty, sel(3, "m1", 0)), sel(3, undefined, 0));
    assert.deepEqual(moveColumn(empty, sel(1, undefined), 1), sel(1, undefined));
    assert.deepEqual(moveRow(empty, sel(1, undefined), 1), sel(1, undefined));
  });

  it("nearest column with cards: left first on a tie", () => {
    assert.equal(nearestColumnWithCards(board(["w"], [], ["v"], []), 2), 1);
    assert.equal(nearestColumnWithCards(board([], [], [], []), 3), -1);
  });

  it("the backlog is the first column: tickets are selected like runs", () => {
    const cards = board(["w1"], [], [], [], ["calc/01", "calc/02"]);
    assert.deepEqual(syncSelection(cards, inBacklog(undefined)), inBacklog("calc/01", 0), "start: the backlog's first ticket");
    assert.deepEqual(moveRow(cards, inBacklog("calc/01", 0), 1), inBacklog("calc/02", 1));
    assert.deepEqual(moveColumn(cards, inBacklog("calc/02", 1), 1), sel(0, "w1", 0), "→ to Working");
    assert.deepEqual(moveColumn(cards, sel(0, "w1", 0), -1), inBacklog("calc/01", 0), "← back to the backlog");
    assert.deepEqual(syncSelection(board(["w1"], [], [], [], ["calc/02"]), inBacklog("calc/01", 0)), inBacklog("calc/02", 0), "a resolved ticket hands over to the next");
  });
});

describe("board selection in the app", () => {
  it("keys and a changing board always leave a card selected", async () => {
    const { BoardApp } = await import("../src/tui/app.ts");
    const { createRunState } = await import("../src/engine/state.ts");
    const { loadWorkflowSource } = await import("../src/workflow/load.ts");
    const { workflow } = loadWorkflowSource('digraph W { start [shape=Mdiamond]; exit [shape=Msquare]; work [prompt="x"]; start -> work -> exit }');
    const run = (id: string, status: RunState["status"]) => {
      const state = createRunState({
        id, title: id, workflow: workflow!, workflowPath: "", repo: "", repoName: "r", worktree: "/tmp/w",
        branch: `run/${id}`, baseBranch: "main", inputs: {},
      });
      state.status = status;
      if (status === "running") Object.assign(state, { currentNode: "work", currentType: "agent" });
      return state;
    };
    let runs = [run("w1", "running"), run("m1", "succeeded")];
    const manager = { list: () => runs, repo: "/tmp/r" } as unknown as import("../src/board/manager.ts").RunManager;
    const { Backlog } = await import("../src/board/backlog.ts");
    const app = new BoardApp({
      manager,
      backlog: new Backlog("/nonexistent", { noGit: true }),
      tui: { requestRender() {} } as unknown as import("@earendil-works/pi-tui").TUI,
      terminal: { rows: 40, columns: 160 } as unknown as import("@earendil-works/pi-tui").Terminal,
      demo: false,
      onQuit: () => {},
    });
    const selected = () => {
      app.render(160);
      return (app as unknown as { selectedId?: string }).selectedId;
    };
    const RIGHT = "\u001b[C";
    const LEFT = "\u001b[D";

    assert.equal(selected(), "w1", "start: first column with cards");
    app.handleInput(RIGHT);
    assert.equal(selected(), "m1", "over the empty Pending and Verify columns");
    app.handleInput(RIGHT);
    assert.equal(selected(), "m1", "at the edge it stays");
    runs = [run("w1", "running")]; // m1 merged
    assert.equal(selected(), "w1", "its column is empty now: the nearest column with cards");
    app.handleInput(RIGHT);
    assert.equal(selected(), "w1", "no column with cards to the right");
    app.handleInput(LEFT);
    assert.equal(selected(), "w1");
    runs = [];
    assert.equal(selected(), undefined, "empty board: nothing selected");
  });
});
