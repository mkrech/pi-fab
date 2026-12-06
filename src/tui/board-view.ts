// Board: four columns with cards, header line, footer line.

import { COLUMNS, type Column, columnFor, sortRuns } from "../board/columns.ts";
import type { RunState } from "../engine/types.ts";
import { COLUMN_COLOR, cardHints, diffText, elapsed, nodeBadge, statusLine } from "./cards.ts";
import { box, c, fit, formatTotalCost, spread, wrapText } from "./draw.ts";

export const CARD_HEIGHT = 8;
const MIN_COLUMN_WIDTH = 30;

export interface BoardModel {
  runs: RunState[];
  selectedId?: string;
  /** Column of the selection; with no card selected (only on an empty board) the column to highlight */
  selectedColumn: number;
  filter: string;
  filterActive: boolean;
  repoLabel: string;
  now: number;
  demo: boolean;
}

export type Grouped = Record<Column, RunState[]>;

export function matchesFilter(run: RunState, filter: string): boolean {
  if (!filter) return true;
  const hay = `${run.title} ${run.repoName} ${run.workflowName} ${run.currentNode ?? ""} ${run.id}`.toLowerCase();
  return filter.toLowerCase().split(/\s+/).every((t) => hay.includes(t));
}

export function groupRuns(runs: RunState[], filter: string): Grouped {
  const grouped: Grouped = { working: [], pending: [], verify: [], merge: [] };
  for (const run of runs) if (matchesFilter(run, filter)) grouped[columnFor(run)].push(run);
  for (const col of COLUMNS) grouped[col.id] = sortRuns(grouped[col.id]);
  return grouped;
}

function renderCard(run: RunState, column: Column, width: number, selected: boolean, now: number): string[] {
  const inner = width - 2;
  const compact = inner < 26;
  const title = wrapText(run.title, inner);
  const lines = [
    spread(c.cyan(run.repoName) + c.darkGray(` #${run.id}`), c.gray(elapsed(run, now)), inner),
    c.bold(c.white(fit(title[0] ?? "", inner))),
    title.length > 1 ? c.bold(c.white(fit(title.length > 2 ? `${title[1]!.slice(0, -1)}…` : title[1]!, inner))) : "",
    nodeBadge(run, now),
    statusLine(run, now),
    spread(diffText(run), cardHints(run, column, compact), inner),
  ];
  const border = selected ? (s: string) => c.bold(COLUMN_COLOR[column](s)) : c.darkGray;
  const boxed = box(lines, width, { border }, CARD_HEIGHT);
  if (selected) boxed[0] = boxed[0]!.replace("┌─", "┌▶");
  return boxed;
}

export function visibleColumnRange(width: number, selectedColumn: number): [number, number] {
  const count = Math.max(1, Math.min(COLUMNS.length, Math.floor(width / MIN_COLUMN_WIDTH)));
  let start = Math.max(0, selectedColumn - Math.floor(count / 2));
  start = Math.min(start, COLUMNS.length - count);
  return [start, start + count];
}

export function renderBoard(model: BoardModel, width: number, height: number): string[] {
  const grouped = groupRuns(model.runs, model.filter);
  const all = model.runs;
  const running = all.filter((r) => r.status === "running").length;
  const waiting = all.filter((r) => r.status === "waiting").length;

  const out: string[] = [];
  const title = `${c.bold(c.lightBlue(" ◆ pi-board"))}  ${c.gray(model.repoLabel)}${model.demo ? c.orange("  DEMO") : ""}`;
  const stats = c.gray(`${running} running · `) + (waiting > 0 ? c.orange(`${waiting} waiting`) : c.gray("0 waiting")) + c.gray(` · ${formatTotalCost(all)} `);
  out.push(spread(title, stats, width));
  const filterLine = model.filterActive
    ? `${c.white(" / ")}${model.filter}${c.inverse(" ")}`
    : model.filter
      ? c.gray(` / ${model.filter}  `) + c.darkGray("(Esc clears)")
      : c.darkGray(" / search");
  out.push(fit(filterLine, width));

  const [startCol, endCol] = visibleColumnRange(width, model.selectedColumn);
  const shown = COLUMNS.slice(startCol, endCol);
  const gap = 1;
  const colWidth = Math.floor((width - gap * (shown.length - 1)) / shown.length);
  const bodyHeight = Math.max(0, height - out.length - 2);

  const columnsLines: string[][] = shown.map((col, idx) => {
    const colIndex = startCol + idx;
    const runs = grouped[col.id];
    const color = COLUMN_COLOR[col.id];
    const isSelectedCol = colIndex === model.selectedColumn;
    const header = `${color("●")} ${isSelectedCol ? c.bold(c.white(col.title)) : c.white(col.title)} ${c.gray(String(runs.length))}`;
    const lines = [fit(` ${header}`, colWidth)];
    const capacity = Math.max(1, Math.floor((bodyHeight - 1) / CARD_HEIGHT));
    const selIndex = runs.findIndex((r) => r.id === model.selectedId);
    const offset = selIndex >= capacity ? selIndex - capacity + 1 : 0;
    if (offset > 0) lines[0] = spread(lines[0]!, c.darkGray(`↑${offset} `), colWidth);
    const visible = runs.slice(offset, offset + capacity);
    for (const run of visible) lines.push(...renderCard(run, col.id, colWidth, run.id === model.selectedId, model.now));
    const hidden = runs.length - offset - visible.length;
    if (runs.length === 0) lines.push(fit(c.darkGray("  –"), colWidth));
    while (lines.length < bodyHeight) lines.push(" ".repeat(colWidth));
    if (hidden > 0) lines[bodyHeight - 1] = fit(c.darkGray(`  ↓ ${hidden} more`), colWidth);
    return lines.slice(0, bodyHeight);
  });

  for (let row = 0; row < bodyHeight; row++) {
    out.push(fit(columnsLines.map((col) => col[row] ?? " ".repeat(colWidth)).join(" ".repeat(gap)), width));
  }

  const scrollHint = shown.length < COLUMNS.length ? c.darkGray(` [${startCol + 1}-${endCol}/${COLUMNS.length}]`) : "";
  out.push(fit("", width));
  out.push(
    fit(
      c.gray(" ←→ column  ↑↓ card  ⏎ details  n new run  w watch  s steer  a answer  m merge  p PR  r resume  f finish  b budget  d discard  x abort  / search  q quit") + scrollHint,
      width,
    ),
  );
  while (out.length < height) out.splice(out.length - 2, 0, " ".repeat(width));
  return out.slice(0, height);
}
