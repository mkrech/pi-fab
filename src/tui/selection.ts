// Card selection on the board: which column and card the arrow keys are on. Kept apart from the
// app so the rules can be tested without a terminal. The rule: as long as any card is on the
// board, one of them is selected; the selection never rests in an empty column.

import { BOARD_COLUMNS as COLUMNS, type BoardColumn } from "../board/columns.ts";

/** Cards per column, in display order (only the IDs matter here): tickets in the backlog, runs in the others */
export type Cards = Record<BoardColumn, readonly { id: string }[]>;

export interface Selection {
  column: number;
  id: string | undefined;
  /** Position in the column, so the neighbour takes over when the selected card leaves */
  row: number;
}

const cardsIn = (cards: Cards, column: number) => cards[COLUMNS[column]!.id];

function at(cards: Cards, column: number, row: number): Selection {
  const runs = cardsIn(cards, column);
  const clamped = Math.max(0, Math.min(row, runs.length - 1));
  return { column, id: runs[clamped]?.id, row: clamped };
}

/** Nearest column with cards, searching outward from `from` (left first on a tie); -1 if there is none */
export function nearestColumnWithCards(cards: Cards, from: number): number {
  for (let distance = 0; distance < COLUMNS.length; distance++) {
    for (const column of distance === 0 ? [from] : [from - distance, from + distance]) {
      if (column >= 0 && column < COLUMNS.length && cardsIn(cards, column).length > 0) return column;
    }
  }
  return -1;
}

/**
 * Keep the selection valid after the board changed: a card that moved to another column stays
 * selected there; a card that left the board (merged, discarded, filtered out) hands over to the
 * card now at its position, or to the nearest column with cards if its column is empty now.
 */
export function syncSelection(cards: Cards, sel: Selection): Selection {
  if (sel.id !== undefined) {
    for (let column = 0; column < COLUMNS.length; column++) {
      const row = cardsIn(cards, column).findIndex((r) => r.id === sel.id);
      if (row !== -1) return { column, id: sel.id, row };
    }
  }
  if (cardsIn(cards, sel.column).length > 0) return at(cards, sel.column, sel.row);
  const column = nearestColumnWithCards(cards, sel.column);
  return column === -1 ? { column: sel.column, id: undefined, row: 0 } : at(cards, column, sel.row);
}

/** ← / →: to the next column with cards in that direction (empty ones are skipped); stays if there is none */
export function moveColumn(cards: Cards, sel: Selection, dir: -1 | 1): Selection {
  for (let column = sel.column + dir; column >= 0 && column < COLUMNS.length; column += dir) {
    if (cardsIn(cards, column).length > 0) return at(cards, column, sel.row);
  }
  return sel;
}

/** ↑ / ↓: the previous or next card in the column, stopping at the ends */
export function moveRow(cards: Cards, sel: Selection, dir: -1 | 1): Selection {
  const runs = cardsIn(cards, sel.column);
  if (runs.length === 0) return sel;
  const index = runs.findIndex((r) => r.id === sel.id);
  return at(cards, sel.column, (index === -1 ? sel.row : index) + dir);
}
