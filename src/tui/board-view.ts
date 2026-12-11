// Board: the backlog (tickets) and the four run columns with cards, header line, footer line.

import { deliveredTicket, isDone, runForTicket, type Ticket } from "../board/backlog.ts";
import { BOARD_COLUMNS, type BoardColumn, COLUMNS, type Column, columnFor, sortRuns } from "../board/columns.ts";
import type { RunState } from "../engine/types.ts";
import type { ModelCheckState } from "../board/manager.ts";
import { COLUMN_COLOR, cardHints, diffText, elapsed, nodeBadge, statusLine } from "./cards.ts";
import { box, c, fit, formatTotalCost, spread, wrapText } from "./draw.ts";

export const CARD_HEIGHT = 8;
/** Done tickets get a flat card: number and status, title (plus the frame) */
export const DONE_CARD_HEIGHT = 4;
const MIN_COLUMN_WIDTH = 30;

export interface BoardModel {
  runs: RunState[];
  /** The backlog column: open tickets in board order, then recently done ones (see backlog.ts) */
  tickets?: Ticket[];
  /** Every ticket, done ones included, to see which delivered runs are done; default: tickets */
  allTickets?: Ticket[];
  /** All done tickets are shown (t), not only the recent ones */
  allDone?: boolean;
  /** Run id, or ticket id in the backlog */
  selectedId?: string;
  /** Column of the selection (index in BOARD_COLUMNS); with no card selected the column to highlight */
  selectedColumn: number;
  filter: string;
  filterActive: boolean;
  repoLabel: string;
  now: number;
  demo: boolean;
  /** The runs live in the repo's daemon: q only disconnects, Q stops the daemon */
  daemon?: boolean;
  /** Result of the model check when the board started (see RunManager.checkAllModels) */
  models?: ModelCheckState;
}

/** The model check in the header: quiet when ok, a note while checking, red on a failure */
function modelBadge(models: ModelCheckState | undefined): string {
  if (!models) return "";
  switch (models.state) {
    case "checking":
      return c.gray("  ◌ checking models …");
    case "failed":
      return c.red(`  ✗ ${models.failures.map((f) => `${f.model}: ${f.error}`).join("; ")}`) + c.gray("  c check again");
    default:
      return "";
  }
}

export type Grouped = Record<Column, RunState[]>;

/** Cards of every board column: tickets in the backlog, runs in the others */
export type BoardCards = { backlog: Ticket[] } & Grouped;

function matches(hay: string, filter: string): boolean {
  if (!filter) return true;
  const text = hay.toLowerCase();
  return filter.toLowerCase().split(/\s+/).every((t) => text.includes(t));
}

export function matchesFilter(run: RunState, filter: string): boolean {
  return matches(`${run.title} ${run.repoName} ${run.workflowName} ${run.currentNode ?? ""} ${run.id}`, filter);
}

export function ticketMatchesFilter(ticket: Ticket, filter: string): boolean {
  return matches(`${ticket.title} ${ticket.feature} ${ticket.number} ${ticket.status} ${ticket.id}`, filter);
}

export function groupRuns(runs: RunState[], filter: string): Grouped {
  const grouped: Grouped = { working: [], pending: [], verify: [], merge: [] };
  for (const run of runs) if (matchesFilter(run, filter)) grouped[columnFor(run)].push(run);
  for (const col of COLUMNS) grouped[col.id] = sortRuns(grouped[col.id]);
  return grouped;
}

export function groupCards(runs: RunState[], tickets: readonly Ticket[], filter: string): BoardCards {
  return { backlog: tickets.filter((t) => ticketMatchesFilter(t, filter)), ...groupRuns(runs, filter) };
}

function renderCard(run: RunState, column: Column, width: number, selected: boolean, now: number, delivered?: Ticket): string[] {
  const inner = width - 2;
  const compact = inner < 26;
  const k = (key: string, rest: string) => (compact ? c.gray(key) : `${c.gray("[")}${c.white(key)}${c.gray("]")}${c.gray(rest)}`);
  const title = wrapText(run.title, inner);
  const lines = [
    spread(c.cyan(run.repoName) + c.darkGray(` #${run.id}`), c.gray(elapsed(run, now)), inner),
    c.bold(c.white(fit(title[0] ?? "", inner))),
    title.length > 1 ? c.bold(c.white(fit(title.length > 2 ? `${title[1]!.slice(0, -1)}…` : title[1]!, inner))) : "",
    nodeBadge(run, now),
    delivered ? deliveredLine(delivered) : statusLine(run, now),
    spread(diffText(run), delivered ? k("d", "one") : cardHints(run, column, compact), inner),
  ];
  return frame(lines, column, width, selected);
}

/** A delivered run whose ticket is done in the base branch: its request was merged */
export function deliveredLine(ticket: Ticket): string {
  return c.green(`✓ delivered · ${ticket.number} ${ticket.status}`);
}

/** What a ticket card says about the ticket's state, one line; with a run: the run */
export function ticketStatusLine(t: Ticket, run?: RunState): string {
  if (isDone(t)) {
    const mark = t.status === "wontfix" ? c.gray(`✗ ${t.status}`) : c.green(`✓ ${t.status}`);
    return run ? mark + c.gray(` · run #${run.id}`) : mark;
  }
  if (run) {
    const done = run.status === "succeeded" ? "ready to merge" : run.status;
    return c.lightBlue(`▶ run #${run.id} · ${done}`);
  }
  if (t.state === "blocked") return c.gray(`⛔ blocked by ${t.openBlockers.join(", ")}`);
  if (t.state === "ready") return c.green(`● ${t.status}`);
  return c.orange(`◌ ${t.status || "no status"}`);
}

/** Height of a card on the board: flat for done tickets, the full card for everything else */
export function cardHeight(item: RunState | Ticket, column: BoardColumn): number {
  return column === "backlog" && isDone(item as Ticket) ? DONE_CARD_HEIGHT : CARD_HEIGHT;
}

/**
 * Which cards of a column fit into `space` lines, as [start, end): from the top, scrolled down just
 * far enough that the selected card (index, -1 for none) is whole on screen. At least one card.
 */
export function cardWindow(heights: readonly number[], selIndex: number, space: number): [number, number] {
  const sum = (from: number, to: number) => heights.slice(from, to).reduce((a, h) => a + h, 0);
  let start = 0;
  if (selIndex >= 0) while (start < selIndex && sum(start, selIndex + 1) > space) start++;
  let end = start;
  while (end < heights.length && (end === start || sum(start, end + 1) <= space)) end++;
  return [start, end];
}

/** A done ticket's flat card: feature, number and status on one line, the title dimmed below */
function renderDoneTicketCard(t: Ticket, width: number, selected: boolean, run: RunState | undefined): string[] {
  const inner = width - 2;
  const lines = [spread(c.cyan(t.feature) + c.darkGray(` · ${t.number}`), ticketStatusLine(t, run), inner), c.gray(fit(t.title, inner))];
  return frame(lines, "backlog", width, selected, DONE_CARD_HEIGHT);
}

function renderTicketCard(t: Ticket, width: number, selected: boolean, run: RunState | undefined): string[] {
  const inner = width - 2;
  const done = isDone(t);
  if (done) return renderDoneTicketCard(t, width, selected, run);
  const dim = done || (t.state === "blocked" && !run);
  const titleColor = dim ? c.gray : (s: string) => c.bold(c.white(s));
  const title = wrapText(t.title, inner);
  const criteria = t.criteria.total > 0 && !done ? c.gray(`☐ ${t.criteria.done}/${t.criteria.total}`) : "";
  const notes = [t.uncommitted ? c.orange("not committed") : "", t.warnings.length > 0 ? c.orange(`⚠ ${t.warnings[0]}`) : ""].filter(Boolean).join(c.darkGray(" · "));
  const lines = [
    spread(c.cyan(t.feature) + c.darkGray(` · ${t.number}`), criteria, inner),
    titleColor(fit(title[0] ?? "", inner)),
    title.length > 1 ? titleColor(fit(title.length > 2 ? `${title[1]!.slice(0, -1)}…` : title[1]!, inner)) : "",
    ticketStatusLine(t, run),
    notes,
    spread("", c.gray(t.state === "ready" && !run && !t.uncommitted ? "[⏎] show [s]tart" : "[⏎] show"), inner),
  ];
  return frame(lines, "backlog", width, selected);
}

function frame(lines: string[], column: BoardColumn, width: number, selected: boolean, height = CARD_HEIGHT): string[] {
  const border = selected ? (s: string) => c.bold(COLUMN_COLOR[column](s)) : c.darkGray;
  const boxed = box(lines, width, { border }, height);
  if (selected) boxed[0] = boxed[0]!.replace("┌─", "┌▶");
  return boxed;
}

/** The line between the open and the done tickets of the backlog */
function doneSeparator(width: number): string {
  const label = " done ";
  return c.darkGray(fit(`──${label}${"─".repeat(Math.max(0, width - 2 - label.length))}`, width));
}

export function visibleColumnRange(width: number, selectedColumn: number, total = BOARD_COLUMNS.length): [number, number] {
  const count = Math.max(1, Math.min(total, Math.floor(width / MIN_COLUMN_WIDTH)));
  let start = Math.max(0, selectedColumn - Math.floor(count / 2));
  start = Math.min(start, total - count);
  return [start, start + count];
}

export function renderBoard(model: BoardModel, width: number, height: number): string[] {
  const cards = groupCards(model.runs, model.tickets ?? [], model.filter);
  const allTickets = model.allTickets ?? model.tickets ?? [];
  const all = model.runs;
  const running = all.filter((r) => r.status === "running").length;
  const waiting = all.filter((r) => r.status === "waiting").length;

  const out: string[] = [];
  const title = `${c.bold(c.lightBlue(" ◆ pi-fab"))}  ${c.gray(model.repoLabel)}${model.demo ? c.orange("  DEMO") : ""}${modelBadge(model.models)}`;
  const stats = c.gray(`${running} running · `) + (waiting > 0 ? c.orange(`${waiting} waiting`) : c.gray("0 waiting")) + c.gray(` · ${formatTotalCost(all)} `);
  out.push(spread(title, stats, width));
  const filterLine = model.filterActive
    ? `${c.white(" / ")}${model.filter}${c.inverse(" ")}`
    : model.filter
      ? c.gray(` / ${model.filter}  `) + c.darkGray("(Esc clears)")
      : c.darkGray(" / search");
  out.push(fit(filterLine, width));

  const [startCol, endCol] = visibleColumnRange(width, model.selectedColumn);
  const shown = BOARD_COLUMNS.slice(startCol, endCol);
  const gap = 1;
  const colWidth = Math.floor((width - gap * (shown.length - 1)) / shown.length);
  const bodyHeight = Math.max(0, height - out.length - 2);

  const columnsLines: string[][] = shown.map((col, idx) => {
    const colIndex = startCol + idx;
    const items: readonly { id: string }[] = cards[col.id];
    const color = COLUMN_COLOR[col.id];
    const isSelectedCol = colIndex === model.selectedColumn;
    // the backlog counts its open tickets; the done ones below them get a count of their own
    const doneCount = col.id === "backlog" ? (items as Ticket[]).filter(isDone).length : 0;
    const count = c.gray(String(items.length - doneCount)) + (doneCount > 0 ? c.darkGray(` ✓${doneCount}`) : "");
    const header = `${color("●")} ${isSelectedCol ? c.bold(c.white(col.title)) : c.white(col.title)} ${count}`;
    const lines = [fit(` ${header}`, colWidth)];
    const selIndex = items.findIndex((r) => r.id === model.selectedId);
    // in the backlog a line "── done ──" stands above the first done ticket and counts with its card
    const firstDone = col.id === "backlog" ? (items as Ticket[]).findIndex(isDone) : -1;
    const heights = items.map((item, i) => cardHeight(item as RunState | Ticket, col.id) + (i === firstDone ? 1 : 0));
    const [offset, end] = cardWindow(heights, selIndex, bodyHeight - 1);
    if (offset > 0) lines[0] = spread(lines[0]!, c.darkGray(`↑${offset} `), colWidth);
    const visible = items.slice(offset, end);
    for (const [i, item] of visible.entries()) {
      const selected = item.id === model.selectedId;
      if (offset + i === firstDone) lines.push(doneSeparator(colWidth));
      lines.push(
        ...(col.id === "backlog"
          ? renderTicketCard(item as Ticket, colWidth, selected, runForTicket(item as Ticket, model.runs))
          : renderCard(item as RunState, col.id, colWidth, selected, model.now, deliveredTicket(item as RunState, allTickets))),
      );
    }
    const hidden = items.length - offset - visible.length;
    if (items.length === 0) lines.push(fit(c.darkGray(col.id === "backlog" ? "  – (.scratch/*/issues/*.md)" : "  –"), colWidth));
    while (lines.length < bodyHeight) lines.push(" ".repeat(colWidth));
    if (hidden > 0) lines[bodyHeight - 1] = fit(c.darkGray(`  ↓ ${hidden} more`), colWidth);
    return lines.slice(0, bodyHeight);
  });

  for (let row = 0; row < bodyHeight; row++) {
    out.push(fit(columnsLines.map((col) => col[row] ?? " ".repeat(colWidth)).join(" ".repeat(gap)), width));
  }

  const scrollHint = shown.length < BOARD_COLUMNS.length ? c.darkGray(` [${startCol + 1}-${endCol}/${BOARD_COLUMNS.length}]`) : "";
  const inBacklog = BOARD_COLUMNS[model.selectedColumn]?.id === "backlog";
  const quit = model.daemon ? "q detach  Q stop" : "q quit";
  const keys = inBacklog
    ? ` ←→ column  ↑↓ ticket  ⏎ show ticket  s start run  n new ticket  N new run  t ${model.allDone ? "recent" : "all"} done  / search  ${quit}`
    : ` ←→ column  ↑↓ card  ⏎ details  n new ticket  N new run  w watch  s steer  a answer  m merge  u update  p PR  r resume  f finish  b budget  d discard  x abort  c check models  / search  ${quit}`;
  out.push(fit("", width));
  out.push(fit(c.gray(keys) + scrollHint, width));
  while (out.length < height) out.splice(out.length - 2, 0, " ".repeat(width));
  return out.slice(0, height);
}
