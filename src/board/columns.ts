// Mapping of a run to a board column, derived from its state (not from the graph).

import type { RunState } from "../engine/types.ts";

export type Column = "working" | "pending" | "verify" | "merge";

export const COLUMNS: { id: Column; title: string }[] = [
  { id: "working", title: "Working" },
  { id: "pending", title: "Pending" },
  { id: "verify", title: "Verify" },
  { id: "merge", title: "Merge" },
];

/** Columns on the board: the backlog (tickets, see backlog.ts) before the run columns */
export type BoardColumn = "backlog" | Column;
export const BOARD_COLUMNS: { id: BoardColumn; title: string }[] = [{ id: "backlog", title: "Backlog" }, ...COLUMNS];

export function columnFor(state: RunState): Column {
  switch (state.status) {
    case "waiting":
      return "pending";
    case "running": {
      // Nodes with a phase attribute: plan is always in Working, verify in Verify,
      // work in Working until the verify phase has started once
      switch (state.currentPhase) {
        case "plan":
          return "working";
        case "verify":
          return "verify";
        case "work":
          return state.verifyStarted ? "verify" : "working";
      }
      const type = state.currentType;
      if (type === "command" || type === "conditional") return "verify";
      return state.verifyStarted ? "verify" : "working";
    }
    default:
      // succeeded, failed, cancelled, interrupted: done, ready to merge or clean up
      return "merge";
  }
}

/** Sorting within a column: waiting runs first by age, otherwise most recent activity on top */
export function sortRuns(runs: RunState[]): RunState[] {
  return [...runs].sort((a, b) => {
    if (a.status === "waiting" && b.status === "waiting") return (a.pending?.createdAt ?? 0) - (b.pending?.createdAt ?? 0);
    return b.updatedAt - a.updatedAt;
  });
}
