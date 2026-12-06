// The board's status for the terminal (Program Status Protocol, OSC 7501), as Herdr shows it:
// Herdr lists terminals whose program reports a status as agents and sorts the ones that need the
// person to the top. pi-board reports the whole board as one program:
//   blocked  a run waits at a gate or a question, or a run failed during this session (as long as
//            it stays failed on the board: until it is discarded, or a failed delivery is retried
//            with p or merged with m): both need the person, also while other runs are running
//   working  runs are running
//   done     a run succeeded and nothing else is going on; the terminal turns it into idle once
//            the person looks, so pi-board does not report idle over it
//   idle     otherwise (also after runs were cancelled: the person did that themselves)
// Herdr knows only these four states, so a failure is reported as blocked, not as error.
// The terminal title names the run. pi-tui sends the status only to terminals that answer its
// OSC 7501 query and clears it on quit; PI_PROGRAM_STATUS=0 turns the status off, =1 forces it on.

import type { ProgramStatus } from "@earendil-works/pi-tui";
import type { RunState } from "../engine/types.ts";

const APP = "pi-board";

export interface BoardStatus {
  status: ProgramStatus;
  title: string;
}

/** "Gate: A" or "2 gates: A, …" */
function summary(what: string, plural: string, runs: readonly RunState[]): string {
  const first = runs[0]!.title;
  return runs.length === 1 ? `${what}: ${first}` : `${runs.length} ${plural}: ${first}, …`;
}

/**
 * The board as one program: what needs the person comes first (gates, then failures), then what
 * is running. `failed`: runs that failed during this session and still need the person.
 */
export function boardStatus(runs: readonly RunState[], failed: readonly RunState[] = []): BoardStatus {
  const waiting = runs.filter((r) => r.status === "waiting");
  if (waiting.length > 0) {
    const message = summary("Gate", "gates", waiting);
    return { status: { state: "blocked", app: APP, kind: "question", message }, title: `${APP} · ${message}` };
  }
  if (failed.length > 0) {
    const message = summary("Failed", "failed", failed);
    return { status: { state: "blocked", app: APP, message }, title: `${APP} · ${message}` };
  }
  const running = runs.filter((r) => r.status === "running");
  if (running.length > 0) {
    return { status: { state: "working", app: APP }, title: running.length === 1 ? `${APP} · ${running[0]!.title}` : `${APP} · ${running.length} runs` };
  }
  return { status: { state: "idle", app: APP }, title: APP };
}

/** What the reporter needs from the terminal (pi-tui's Terminal has both) */
export interface StatusTerminal {
  setProgramStatus(status: ProgramStatus): void;
  setTitle(title: string): void;
}

/** Passes the board's status and title to the terminal when they change */
export class BoardStatusReporter {
  private readonly terminal: StatusTerminal;
  private lastKey: string | undefined;
  private lastTitle: string | undefined;
  /** Each run's status at the last update; undefined before the first one */
  private previous: Map<string, RunState["status"]> | undefined;
  /** Runs that failed during this session and are still failed on the board */
  private readonly failed = new Set<string>();
  /** A run succeeded since the board was last busy; reported as done until something changes */
  private succeeded = false;

  constructor(terminal: StatusTerminal) {
    this.terminal = terminal;
  }

  update(runs: readonly RunState[]): void {
    // The first update is the baseline: runs that were already failed or succeeded before this
    // session are no news. After it, a run is news when it reaches failed or succeeded since the
    // last update, also when no render saw it running (it failed at once, or it is new).
    const previous = this.previous;
    this.previous = new Map(runs.map((r) => [r.id, r.status]));
    if (previous) {
      for (const r of runs) {
        if (previous.get(r.id) === r.status) continue;
        if (r.status === "failed") this.failed.add(r.id);
        else if (r.status === "succeeded") this.succeeded = true;
      }
    }
    // a failure needs the person as long as the run stays failed on the board
    for (const id of this.failed) if (this.previous.get(id) !== "failed") this.failed.delete(id);

    const failedRuns = runs.filter((r) => this.failed.has(r.id));
    const { status, title } = boardStatus(runs, failedRuns);
    let next = status;
    if (status.state !== "idle") this.succeeded = false;
    else if (this.succeeded) next = { state: "done", app: APP };

    if (title !== this.lastTitle) {
      this.terminal.setTitle(title);
      this.lastTitle = title;
    }
    const key = JSON.stringify(next);
    if (key !== this.lastKey) {
      this.terminal.setProgramStatus(next);
      this.lastKey = key;
    }
  }
}
