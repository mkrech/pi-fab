// Run detail: execution path on the left, the selected stage on the right.

import type { RunState, StageRecord } from "../engine/types.ts";
import { columnFor } from "../board/columns.ts";
import { remainingOf } from "../engine/runner.ts";
import { deliveryStateBlocker, prUrlOf } from "../engine/state.ts";
import { COLUMN_COLOR, diffText, elapsed, spinner, statusLine } from "./cards.ts";
import { box, c, fit, formatDuration, formatRunCost, formatTokens, sanitize, spread, wrapText } from "./draw.ts";
import { renderMarkdown } from "./markdown.ts";
import { SCROLL_HINT } from "./scroll.ts";

export interface DetailModel {
  run: RunState;
  stageIndex: number;
  scroll: number;
  /** Workflow nodes that have never been visited */
  unvisited: string[];
  now: number;
}

const TYPE_SHORT: Record<string, string> = {
  start: "start",
  exit: "exit",
  agent: "agent",
  prompt: "prompt",
  command: "cmd",
  human: "human",
  conditional: "cond",
};

export function stageIcon(stage: StageRecord, now: number): string {
  switch (stage.status) {
    case "succeeded":
      return c.green("✓");
    case "partially_succeeded":
      return c.yellow("◐");
    case "failed":
      return c.red("✗");
    case "skipped":
      return c.gray("↷");
    case "running":
      return c.blue(spinner(now));
    case "waiting":
      return c.orange("?");
    case "cancelled":
      return c.gray("■");
  }
}

function stageDuration(stage: StageRecord, now: number): string {
  return formatDuration((stage.endedAt ?? now) - stage.startedAt);
}

function stageDetails(run: RunState, stage: StageRecord | undefined, width: number, now: number): string[] {
  if (!stage) return [c.gray("No stage yet.")];
  const lines: string[] = [];
  const kv = (k: string, v: string) => lines.push(`${c.gray(fit(k, 10))} ${v}`);
  lines.push(c.bold(c.white(`${stage.label}`)) + c.gray(`  (${stage.nodeId})`));
  kv("Type", stage.type);
  kv("Status", `${stageIcon(stage, now)} ${stage.status}${stage.summary && stage.type !== "human" ? c.gray(` – ${stage.summary}`) : ""}`);
  kv("Visit", String(stage.visit) + (stage.attempts && stage.attempts > 1 ? c.orange(` · attempt ${stage.attempts}`) : ""));
  kv("Duration", stageDuration(stage, now));
  if (stage.model) kv("Model", stage.model);
  if (stage.route) kv("Route", `${stage.route}${stage.next ? c.gray(` → ${stage.next}`) : ""}`);
  if (stage.error) kv("Error", c.red(stage.error));

  const isLast = run.history.at(-1) === stage;
  let body: string | undefined;
  let heading = "";
  /** Agent and prompt responses are Markdown; command output and gate answers are not */
  let markdown = false;
  if (stage.type === "agent" || stage.type === "prompt") {
    const text = run.context[`response.${stage.nodeId}`];
    if (typeof text === "string") {
      body = text;
      heading = "Last response";
      markdown = true;
    }
  } else if (stage.type === "command") {
    const later = run.history.slice(run.history.indexOf(stage) + 1).some((s) => s.type === "command");
    const out = run.context["command.output"];
    if (!later && typeof out === "string") {
      body = out;
      heading = "Output (tail)";
    }
  } else if (stage.type === "human") {
    // Answer of this visit (the context only holds the gate's last answer)
    const note = stage.summary ? / – "(.*)"$/s.exec(stage.summary) : null;
    if (stage.summary && stage.status !== "waiting") {
      body = note ? `${stage.summary.slice(0, note.index)}\n\nNote: ${note[1]}` : stage.summary;
      heading = "Answer";
    }
    if (isLast && run.pending) {
      body = run.pending.title;
      heading = "Open question (a = answer)";
    }
  }
  if (body !== undefined) {
    lines.push("", c.gray(heading));
    let wrapped = markdown ? renderMarkdown(body, width) : wrapText(sanitize(body), width);
    if (stage.type === "command") wrapped = wrapped.slice(-200);
    lines.push(...wrapped);
  }
  return lines;
}

export function renderDetail(model: DetailModel, width: number, height: number): string[] {
  const { run, now } = model;
  const col = columnFor(run);
  const out: string[] = [];
  out.push(spread(` ${c.gray("← Board")}   ${c.cyan(run.repoName)} ${c.darkGray("·")} ${c.bold(c.white(run.title))}`, c.gray(`${run.branch} · ${run.workflowName} `), width));
  out.push(
    fit(
      ` ${COLUMN_COLOR[col]("●")} ${statusLine(run, now)}   ${c.gray(`${elapsed(run, now)} · ${formatTokens(run.stats.tokens)} tok · ${formatRunCost(run.stats)} ·`)} ${diffText(run)}`,
      width,
    ),
  );

  const bodyHeight = height - out.length - 1;
  const leftWidth = Math.min(44, Math.max(30, Math.floor(width * 0.34)));
  const rightWidth = width - leftWidth - 1;

  // Left column: path
  const pathLines: string[] = [];
  const summaryWidth = Math.max(6, leftWidth - 2 - 2 - 15 - 7 - 1);
  run.history.forEach((stage, i) => {
    const selected = i === model.stageIndex;
    // Gate answers with a note: label without the note, ✎ at the end instead
    let summary = stage.summary ? c.gray(fit(stage.summary, summaryWidth)) : c.gray(stageDuration(stage, now));
    const note = stage.type === "human" && stage.summary ? / – ".*"$/.exec(stage.summary) : null;
    if (note && stage.summary) {
      const label = stage.summary.slice(0, note.index);
      summary = `${c.gray(fit(label, summaryWidth - 2))} ${c.orange("✎")}`;
    }
    const text = `${stageIcon(stage, now)} ${fit(stage.nodeId, 14)} ${c.gray(fit(TYPE_SHORT[stage.type] ?? stage.type, 6))} ${summary}`;
    pathLines.push(selected ? c.selBg(fit(`${c.white("▶")}${text}`, leftWidth - 2)) : ` ${text}`);
  });
  if (model.unvisited.length > 0) {
    pathLines.push("", c.darkGray(" not visited:"));
    for (const id of model.unvisited) pathLines.push(c.darkGray(` ○ ${id}`));
  }
  pathLines.push("", c.gray(` ${run.history.length} stages · ${Object.values(run.visits).filter((v) => v > 1).length} loops`));
  // Keep the selection visible
  const leftInner = bodyHeight - 2;
  const leftOffset = Math.max(0, model.stageIndex - leftInner + 3);
  const left = box(pathLines.slice(leftOffset), leftWidth, { border: c.darkGray, title: c.white("Path") }, bodyHeight);

  // Right column: stage details, scrollable
  const stage = run.history[model.stageIndex];
  const delivery: string[] = [];
  if (run.budgetMs !== undefined) {
    const remaining = remainingOf(run, now) ?? 0;
    delivery.push(`${c.gray(fit("Budget", 10))} ${formatDuration(run.budgetMs - remaining)} of ${formatDuration(run.budgetMs)}${remaining === 0 ? c.red(" · time up") : c.gray(` · ${formatDuration(remaining)} left`)}${run.stopRequested ? c.orange(" · stop requested") : ""}`);
  }
  for (const v of run.versions ?? []) {
    delivery.push(`${c.gray(fit(v === run.versions![0] ? "Versions" : "", 10))} ${c.cyan(`v${v.n}`)} ${c.gray(v.commit.slice(0, 7))} ${c.gray(`after ${formatDuration(v.elapsedMs)} · ${v.nodeId} · ${v.tag}`)}`);
  }
  const info = [
    `${c.gray(fit("Goal", 10))} ${run.goal}`,
    `${c.gray(fit("Worktree", 10))} ${run.worktree}`,
    ...delivery,
    "",
    ...stageDetails(run, stage, rightWidth - 2, now),
  ];
  const wrappedInfo = info.flatMap((l) => wrapText(l, rightWidth - 2));
  const rightInner = bodyHeight - 2;
  const maxScroll = Math.max(0, wrappedInfo.length - rightInner);
  const scroll = Math.min(model.scroll, maxScroll);
  const right = box(wrappedInfo.slice(scroll, scroll + rightInner), rightWidth, {
    border: c.darkGray,
    title: c.white(`Stage ${stage ? stage.nodeId : ""}`),
    ...(maxScroll > 0 ? { footer: c.gray(`${scroll + 1}-${Math.min(wrappedInfo.length, scroll + rightInner)}/${wrappedInfo.length}`) } : {}),
  }, bodyHeight);

  for (let i = 0; i < bodyHeight; i++) out.push(`${left[i] ?? ""} ${right[i] ?? ""}`);
  // a run delivered as a pull request is merged on the forge, not with m; p only where it applies
  const merge = `${prUrlOf(run) ? "" : "  m merge"}${deliveryStateBlocker(run) === undefined && run.diff?.files !== 0 ? "  p PR" : ""}`;
  out.push(fit(c.gray(` ↑↓ stage  ${SCROLL_HINT} scroll  w watch  s steer  a answer  D diff${merge}  r resume  f finish  b budget  x abort  esc back`), width));
  return out.slice(0, height).map((l) => fit(l, width));
}
