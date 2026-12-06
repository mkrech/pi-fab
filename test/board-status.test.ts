import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ProgramStatus, Terminal, TUI } from "@earendil-works/pi-tui";
import { formatProgramStatus } from "@earendil-works/pi-tui";
import type { RunManager } from "../src/board/manager.ts";
import type { RunState } from "../src/engine/types.ts";
import { BoardStatusReporter, boardStatus } from "../src/tui/board-status.ts";

const run = (title: string, status: RunState["status"], id = title) => ({ id, title, status }) as RunState;

function recorder() {
  const statuses: ProgramStatus[] = [];
  const titles: string[] = [];
  const reporter = new BoardStatusReporter({ setProgramStatus: (s) => statuses.push(s), setTitle: (t) => titles.push(t) });
  return { reporter, statuses, titles, states: () => statuses.map((s) => s.state) };
}

describe("board status for the terminal (OSC 7501, shown by Herdr)", () => {
  it("what needs the person first (gates, then failures), then running runs, else idle", () => {
    assert.deepEqual(boardStatus([run("A", "running"), run("Calc", "waiting")]), {
      status: { state: "blocked", app: "pi-board", kind: "question", message: "Gate: Calc" },
      title: "pi-board · Gate: Calc",
    });
    assert.equal(boardStatus([run("B", "waiting"), run("C", "waiting")]).title, "pi-board · 2 gates: B, …");
    assert.deepEqual(boardStatus([run("Calc", "running"), run("Old", "succeeded")]), { status: { state: "working", app: "pi-board" }, title: "pi-board · Calc" });
    assert.equal(boardStatus([run("A", "running"), run("B", "running")]).title, "pi-board · 2 runs");
    const failed = run("X", "failed");
    assert.deepEqual(boardStatus([failed], [failed]), { status: { state: "blocked", app: "pi-board", message: "Failed: X" }, title: "pi-board · Failed: X" });
    assert.deepEqual(boardStatus([run("Old", "succeeded"), failed]), { status: { state: "idle", app: "pi-board" }, title: "pi-board" }, "failures from before this session do not count");
    assert.deepEqual(boardStatus([run("A", "running"), failed], [failed]), boardStatus([failed], [failed]), "a failure is not hidden by running runs");
    assert.equal(boardStatus([run("A", "waiting"), failed], [failed]).status.message, "Gate: A", "a gate comes first");
    const y = run("Y", "failed");
    assert.equal(boardStatus([failed, y], [failed, y]).title, "pi-board · 2 failed: X, …");
  });

  it("encodes as Herdr expects it (pi-tui's encoder)", () => {
    assert.match(formatProgramStatus(boardStatus([run("Calc", "waiting")]).status), /^\x1b\]7501;state=blocked:app=pi-board:kind=question:msg=/);
  });

  it("passes on only changes; done after a success, kept until something changes", () => {
    const { reporter, titles, states } = recorder();
    reporter.update([]);
    reporter.update([]);
    reporter.update([run("Calc", "running")]);
    reporter.update([run("Calc", "waiting")]);
    reporter.update([run("Calc", "running")]);
    reporter.update([run("Calc", "succeeded")]);
    reporter.update([run("Calc", "succeeded")]);
    reporter.update([]); // merged
    reporter.update([run("Next", "running")]);
    assert.deepEqual(states(), ["idle", "working", "blocked", "working", "done", "working"]);
    assert.deepEqual(titles, ["pi-board", "pi-board · Calc", "pi-board · Gate: Calc", "pi-board · Calc", "pi-board", "pi-board · Next"]);
  });

  it("a run that fails needs the person until it is retried or discarded", () => {
    const { reporter, statuses, states } = recorder();
    reporter.update([run("Calc", "running")]);
    reporter.update([run("Calc", "failed")]);
    assert.deepEqual(statuses.at(-1), { state: "blocked", app: "pi-board", message: "Failed: Calc" });
    reporter.update([run("Calc", "failed")]);
    reporter.update([run("Calc", "running")]); // a failed delivery retried with p
    reporter.update([run("Calc", "failed")]);
    reporter.update([]); // discarded
    assert.deepEqual(states(), ["working", "blocked", "working", "blocked", "idle"], "no done after a failure");
  });

  it("a failure stays blocked while other runs run, until it leaves the board", () => {
    const { reporter, states, titles } = recorder();
    reporter.update([run("A", "running"), run("X", "running")]);
    reporter.update([run("A", "running"), run("X", "failed")]);
    reporter.update([run("A", "running"), run("X", "failed"), run("B", "running")]); // another run starts
    reporter.update([run("A", "succeeded"), run("X", "failed"), run("B", "running")]);
    reporter.update([run("A", "succeeded"), run("B", "running")]); // X discarded
    assert.deepEqual(states(), ["working", "blocked", "working"]);
    assert.deepEqual(titles, ["pi-board · 2 runs", "pi-board · Failed: X", "pi-board · B"]);
  });

  it("catches runs that fail or succeed before a render saw them running", () => {
    const fail = recorder();
    fail.reporter.update([]);
    fail.reporter.update([run("Fast", "failed")]);
    assert.deepEqual(fail.states(), ["idle", "blocked"]);
    const succeed = recorder();
    succeed.reporter.update([]);
    succeed.reporter.update([run("Fast", "succeeded")]);
    assert.deepEqual(succeed.states(), ["idle", "done"]);
    const started = recorder(); // started and failed between two renders
    started.reporter.update([run("A", "succeeded")]);
    started.reporter.update([run("A", "succeeded"), run("New", "failed")]);
    assert.deepEqual(started.states(), ["idle", "blocked"]);
  });

  it("the first update is the baseline: runs that failed or succeeded before the session are no news", () => {
    const { reporter, states } = recorder();
    reporter.update([run("Old", "failed"), run("Done", "succeeded")]);
    reporter.update([run("Old", "failed"), run("Done", "succeeded")]);
    assert.deepEqual(states(), ["idle"]);
    reporter.update([run("Old", "failed"), run("Done", "succeeded"), run("New", "running")]);
    reporter.update([run("Old", "failed"), run("Done", "succeeded"), run("New", "failed")]);
    assert.deepEqual(states(), ["idle", "working", "blocked"]);
  });

  it("a cancelled run is no news: idle, not done", () => {
    const { reporter, states } = recorder();
    reporter.update([run("Calc", "running")]);
    reporter.update([run("Calc", "cancelled")]);
    assert.deepEqual(states(), ["working", "idle"]);
  });
});

describe("board status in the app", () => {
  it("rendering the board passes the status and the title to the terminal", async () => {
    const { BoardApp } = await import("../src/tui/app.ts");
    let runs: RunState[] = [];
    const statuses: ProgramStatus[] = [];
    const titles: string[] = [];
    const terminal = {
      rows: 40,
      columns: 160,
      setProgramStatus: (s: ProgramStatus) => statuses.push(s),
      setTitle: (t: string) => titles.push(t),
    } as unknown as Terminal;
    const app = new BoardApp({
      manager: { list: () => runs, repo: "/tmp/r" } as unknown as RunManager,
      tui: { requestRender() {} } as unknown as TUI,
      terminal,
      demo: false,
      onQuit: () => {},
    });
    const full = (title: string, status: RunState["status"]) =>
      ({ ...run(title, status), repoName: "r", workflowName: "Quick", history: [], context: {}, visits: {}, stats: { tokens: 0, cost: 0 }, startedAt: 0 }) as unknown as RunState;
    app.render(160);
    runs = [full("Calc", "waiting")];
    app.render(160);
    app.render(160);
    assert.deepEqual(statuses.map((s) => s.state), ["idle", "blocked"]);
    assert.equal(titles.at(-1), "pi-board · Gate: Calc");
  });
});
