// Content for a run's cards and status lines.

import type { BoardColumn, Column } from "../board/columns.ts";
import { remainingOf } from "../engine/runner.ts";
import { deliveryStateBlocker, inDelivery, inUpdate, prUrlOf } from "../engine/state.ts";
import type { RunState } from "../engine/types.ts";
import { c, formatDuration, formatRunCost, formatTokens } from "./draw.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinner(now: number): string {
  return SPINNER[Math.floor(now / 120) % SPINNER.length]!;
}

export const COLUMN_COLOR: Record<BoardColumn, (s: string) => string> = {
  backlog: c.white,
  working: c.blue,
  pending: c.orange,
  verify: c.green,
  merge: c.lightBlue,
};

export function elapsed(state: RunState, now: number): string {
  return formatDuration((state.finishedAt ?? now) - state.createdAt);
}

/** "v3 · ⏱12m", "stop" – empty if the run has neither versions nor a budget */
export function deliveryBadge(state: RunState, now: number): string {
  const parts: string[] = [];
  const last = state.versions?.at(-1);
  if (last) parts.push(c.cyan(`v${last.n}`));
  const remaining = remainingOf(state, now);
  if (remaining !== undefined) {
    // short so it fits on the card: ⏱12m, ⏱45s
    const short = remaining >= 60_000 ? `${Math.ceil(remaining / 60_000)}m` : `${Math.ceil(remaining / 1000)}s`;
    const text = remaining === 0 ? "time up" : `⏱${short}`;
    parts.push(remaining === 0 ? c.red(text) : remaining < 5 * 60_000 ? c.orange(text) : c.gray(text));
  }
  if (state.stopRequested && (state.status === "running" || state.status === "waiting")) parts.push(c.orange("stop"));
  return parts.join(c.darkGray(" · "));
}

export function nodeBadge(state: RunState, now = Date.now()): string {
  const node = state.currentNode ?? "–";
  const visits = state.currentNode ? (state.visits[state.currentNode] ?? 0) : 0;
  const loop = visits > 1 ? ` ${c.orange(`⟳${visits}`)}` : "";
  const delivery = deliveryBadge(state, now);
  return `${c.gray(state.workflowName)} ${c.darkGray("›")} ${c.magenta(node)}${loop}${delivery ? ` ${c.darkGray("·")} ${delivery}` : ""}`;
}

export function lastCommandStage(state: RunState) {
  return [...state.history].reverse().find((s) => s.type === "command" && s.status !== "running");
}

/** Status line of a card (one line, colored) */
export function statusLine(state: RunState, now: number): string {
  switch (state.status) {
    case "waiting": {
      const kind = state.pending?.kind === "extension" ? "pi asks" : "?";
      return c.orange(`${kind} ${state.pending?.title ?? "waiting for an answer"}`);
    }
    case "running": {
      if (state.currentType === "command") return c.yellow(`${spinner(now)} running: ${state.currentNode}`);
      const cmd = lastCommandStage(state);
      if (state.verifyStarted && cmd && cmd.status === "failed") {
        return c.red(`✗ ${cmd.nodeId}: ${cmd.summary ?? "failed"}`) + c.gray(` → ${state.currentNode}`);
      }
      const parts = [state.model ?? "pi", formatTokens(state.stats.tokens) + " tok", formatRunCost(state.stats)];
      return c.blue(spinner(now)) + " " + c.gray(parts.join(" · "));
    }
    case "succeeded": {
      const pr = prUrlOf(state);
      if (pr) return c.green("✓ PR ") + c.gray(pr.replace(/^https?:\/\//, ""));
      const base = state.baseStatus;
      if (base && base.conflicts.length > 0) return c.red(`⚠ conflicts with ${state.baseBranch}: ${base.conflicts.join(", ")}`);
      if (base && base.behind > 0) return c.orange(`⚠ ${state.baseBranch} moved (+${base.behind}): update first`);
      const cmd = lastCommandStage(state);
      const checks = cmd ? (cmd.status === "succeeded" ? c.green(`✓ ${cmd.nodeId}`) : c.red(`✗ ${cmd.nodeId}`)) + " · " : "";
      return `${checks}${c.green("✓ ready to merge")}`;
    }
    case "failed": {
      const last = state.versions?.at(-1);
      if (last) return c.red("✗ failed") + c.gray(` · v${last.n} mergeable`);
      // If the run failed at a command with a FAIL line, that line goes on the card (details with ⏎)
      const stage = state.history.at(-1);
      if (stage?.type === "command" && stage.status === "failed" && stage.summary && !/^exit \d+$/.test(stage.summary)) {
        return c.red(`✗ ${stage.summary}`);
      }
      return c.red(`✗ ${state.error ?? "failed"}`);
    }
    case "cancelled":
      return c.gray("■ cancelled") + (state.versions?.length ? c.gray(` · v${state.versions.at(-1)!.n} mergeable`) : "");
    case "interrupted":
      return c.orange(`⚠ interrupted at ${state.currentNode ?? "?"}`);
  }
}

export function diffText(state: RunState): string {
  if (!state.diff || (state.diff.added === 0 && state.diff.removed === 0)) return c.darkGray("±0");
  return `${c.green(`+${state.diff.added}`)} ${c.red(`-${state.diff.removed}`)}`;
}

/** Key hints of a card depending on state */
export function cardHints(state: RunState, column: Column, compact: boolean): string {
  const k = (key: string, rest: string) => (compact ? c.gray(key) : `${c.gray("[")}${c.white(key)}${c.gray("]")}${c.gray(rest)}`);
  switch (column) {
    case "working":
      return [k("w", "atch"), k("s", "teer")].join(" ");
    case "pending":
      return c.orange(compact ? "a" : "[a]nswer");
    case "verify":
      return [k("w", "atch"), k("s", "teer")].join(" ");
    case "merge": {
      const versions = (state.versions?.length ?? 0) > 0;
      // from the run state only: rules that need files (delivery file, worktree, empty diff) are
      // checked by the board when p is pressed, before the confirmation
      // A cached diff of 0 hides p too, since p would refuse it. Deliberately the cached diff, not
      // git: cards render often. It is refreshed after every stage, so it is rarely stale; p itself
      // asks git, and works even when a stale 0 hid the hint.
      const p = deliveryStateBlocker(state) === undefined && state.diff?.files !== 0 ? [k("p", "r")] : [];
      const pr = prUrlOf(state) !== undefined;
      // stopped runs resume first, also with an open request (e.g. cancelled in the CI wait)
      if (state.status === "interrupted" || state.status === "cancelled") {
        return [k("r", "esume"), ...(versions && !pr ? [k("m", "erge")] : []), k("d", "iscard")].join(" ");
      }
      // a failed delivery: retry with p; m only while no request was opened
      if (state.status === "failed" && inDelivery(state)) return [...(pr ? [] : [k("m", "erge")]), ...p, k("d", "iscard")].join(" ");
      if (pr) return k("d", "iscard");
      // a failed update: try it again, or merge the run as it was
      if (state.status === "failed" && inUpdate(state)) return [k("u", "pdate"), k("m", "erge"), k("d", "iscard")].join(" ");
      if (state.status === "succeeded" && (state.baseStatus?.behind ?? 0) > 0) return [k("u", "pdate"), ...p, k("d", "iscard")].join(" ");
      if (state.status === "succeeded") return [k("m", "erge"), ...p, k("d", "iscard")].join(" ");
      return [...(versions ? [k("m", "erge")] : []), k("d", "iscard")].join(" ");
    }
  }
}
