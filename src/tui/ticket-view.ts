// Ticket view: one backlog ticket as Markdown, with its state and blockers on top.

import { DONE_STATUSES, type Ticket } from "../board/backlog.ts";
import type { RunState } from "../engine/types.ts";
import { ticketStatusLine } from "./board-view.ts";
import { c, fit, spread, wrapText } from "./draw.ts";
import { renderMarkdown } from "./markdown.ts";
import { SCROLL_HINT } from "./scroll.ts";

export function renderTicket(ticket: Ticket, all: readonly Ticket[], view: { scroll: number }, width: number, height: number, run?: RunState): string[] {
  const out: string[] = [];
  out.push(spread(` ${c.gray("← Board")}   ${c.cyan(ticket.feature)} ${c.darkGray("·")} ${c.bold(c.white(`${ticket.number}: ${ticket.title}`))}`, c.gray(`${ticket.path} `), width));

  const facts: string[] = [ticketStatusLine(ticket, run)];
  if (ticket.blockedBy.length > 0) {
    const blockers = ticket.blockedBy.map((n) => {
      const other = all.find((t) => t.feature === ticket.feature && t.number === n);
      const done = other !== undefined && DONE_STATUSES.has(other.status);
      const label = other ? `${n} ${other.title}` : n;
      return done ? c.green(`✓ ${label}`) : c.orange(`◌ ${label}`);
    });
    facts.push(`${c.gray("blocked by")} ${blockers.join(c.darkGray(", "))}`);
  }
  if (ticket.criteria.total > 0) facts.push(c.gray(`criteria ${ticket.criteria.done}/${ticket.criteria.total}`));
  if (ticket.uncommitted) facts.push(c.orange("not committed: runs see only committed files"));
  for (const w of ticket.warnings) facts.push(c.orange(`⚠ ${w}`));
  out.push(fit(` ${facts.join(c.darkGray("  ·  "))}`, width));
  out.push(c.darkGray("─".repeat(width)));

  const body = Math.max(1, height - out.length - 1);
  const lines = ticket.text.trim() ? renderMarkdown(ticket.text, width - 2) : wrapText(c.gray("(empty file)"), width - 2);
  view.scroll = Math.max(0, Math.min(view.scroll, lines.length - body));
  for (const line of lines.slice(view.scroll, view.scroll + body)) out.push(fit(` ${line}`, width));
  while (out.length < height - 1) out.push("");
  const pos = lines.length > body ? c.darkGray(`${view.scroll + 1}-${Math.min(lines.length, view.scroll + body)}/${lines.length} `) : "";
  const start = ticket.state === "ready" && !run && !ticket.uncommitted ? "  s start run" : "";
  out.push(spread(c.gray(` ↑↓ space/b ${SCROLL_HINT} scroll  g/G top/bottom${start}  esc back`), pos, width));
  return out.map((l) => fit(l, width));
}
