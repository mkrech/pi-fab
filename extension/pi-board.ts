// pi extension (pi-board.ts): control running pi-boards from a pi session.
//   board_status  tool: the boards, their runs and the questions waiting for an answer
//   board_answer  tool: answer a run's open question (human gate or dialog of a pi extension)
//   /board        command: the same overview as board_status
// While the session runs, the footer shows the boards' state, and every new question is announced.
// Boards are found through their control sockets (src/control/), so any pi-board started anywhere
// on this machine is reachable.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { BoardClient, type FoundBoard, findBoards } from "../src/control/client.ts";
import { type BoardInfo, type RunSummary, socketDir } from "../src/control/protocol.ts";

const SCAN_INTERVAL_MS = 3000;
const STATUS_KEY = "pi-board";
/** Stage output per question in the overview; board_status with run shows all of it */
const DETAILS_PREVIEW = 600;

const COLUMN_TITLES: Record<RunSummary["column"], string> = { working: "Working", pending: "Pending", verify: "Verify", merge: "Merge" };

function optionList(q: NonNullable<RunSummary["question"]>): string {
  const opts = q.options.map((o) => (o.key ? `[${o.key}] ${o.text}` : o.text));
  if (q.freeform) opts.push(q.options.length > 0 ? "or free text" : "free text");
  return opts.join(", ");
}

function formatRun(r: RunSummary, full: boolean): string[] {
  const lines = [`  #${r.id} [${COLUMN_TITLES[r.column]}] ${r.title} — ${r.workflow}${r.node ? ` › ${r.node}` : ""} (${r.status})`];
  if (r.error && r.status === "failed") lines.push(`     error: ${r.error}`);
  if (r.prUrl) lines.push(`     PR: ${r.prUrl}`);
  const q = r.question;
  if (q) {
    lines.push(`     ? ${q.title}${q.message ? ` — ${q.message}` : ""}`);
    lines.push(`       answer with: ${optionList(q)}`);
    if (q.details) {
      const details = full || q.details.length <= DETAILS_PREVIEW ? q.details : `${q.details.slice(0, DETAILS_PREVIEW)} … (board_status with run=${r.id} shows all)`;
      lines.push(`       context:\n${details.replace(/^/gm, "         ")}`);
    }
  }
  return lines;
}

function boardHead(info: BoardInfo, runs: RunSummary[]): string {
  const where = info.demo ? "simulated runs" : info.repo;
  const running = runs.filter((r) => r.status === "running").length;
  const waiting = runs.filter((r) => r.status === "waiting").length;
  return `pi-board ${info.repoName} · ${where} · ${runs.length} run(s), ${running} running, ${waiting} waiting`;
}

function formatBoard(info: BoardInfo, runs: RunSummary[], onlyRun?: string): string {
  const shown = onlyRun ? runs.filter((r) => r.id === onlyRun) : runs;
  const head = boardHead(info, runs);
  if (shown.length === 0) return `${head}\n  (no runs)`;
  return [head, ...shown.flatMap((r) => formatRun(r, onlyRun !== undefined))].join("\n");
}

/** For people (/board): one line per run, waiting runs first with their question */
function formatBoardCompact(info: BoardInfo, runs: RunSummary[]): string {
  const head = boardHead(info, runs);
  if (runs.length === 0) return `${head}\n  (no runs)`;
  const waiting = runs.filter((r) => r.question);
  const others = runs.filter((r) => !r.question);
  const lines = [
    ...waiting.map((r) => `  ? #${r.id} ${r.title}: ${r.question!.title}  ${optionList(r.question!)}`),
    ...others.map((r) => {
      const state = r.status === "running" && r.node ? `running: ${r.node}` : r.status;
      return `    #${r.id} ${r.title}  (${COLUMN_TITLES[r.column]}, ${state})`;
    }),
  ];
  return [head, ...lines].join("\n");
}

function matchesBoard(info: BoardInfo, query: string): boolean {
  const q = query.toLowerCase();
  return info.repoName.toLowerCase() === q || info.repo.toLowerCase() === q || info.repo.toLowerCase().endsWith(`/${q}`);
}

async function withClient<T>(board: FoundBoard, fn: (c: BoardClient) => Promise<T>): Promise<T> {
  const client = await BoardClient.connect(board.path);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

const NO_BOARD = "No pi-board is running. Start one in another terminal: pi-board <repo> (or pi-board --demo).";

export default function (pi: ExtensionAPI) {
  // pi sessions started by pi-board itself (the agents of a run) must not control the board
  if (process.env.PI_BOARD === "1") return;

  // ---------------------------------------------------------------- Live connection for the footer

  interface Watched {
    client: BoardClient;
    info: BoardInfo;
    runs: RunSummary[];
  }
  const watched = new Map<string, Watched>();
  const connecting = new Set<string>();
  /** Questions already announced (by question id) */
  const announced = new Set<string>();
  let scanTimer: NodeJS.Timeout | undefined;
  let uiCtx: ExtensionContext | undefined;

  const updateFooter = () => {
    const ctx = uiCtx;
    if (!ctx) return;
    if (watched.size === 0) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const all = [...watched.values()].flatMap((w) => w.runs);
    const running = all.filter((r) => r.status === "running").length;
    const waiting = all.filter((r) => r.status === "waiting").length;
    const theme = ctx.ui.theme;
    const parts = [`${running} running`];
    if (waiting > 0) parts.push(theme.fg("warning", `${waiting} waiting`));
    const boards = watched.size === 1 ? [...watched.values()][0]!.info.repoName : `${watched.size} boards`;
    ctx.ui.setStatus(STATUS_KEY, `${theme.fg("accent", "◆")} ${boards}: ${parts.join(" · ")}`);
  };

  const onRuns = (w: Watched, runs: RunSummary[]) => {
    w.runs = runs;
    // info notifications replace each other: one per update, naming every new question
    const fresh = runs.filter((r) => r.question && !announced.has(r.question.id));
    for (const r of fresh) announced.add(r.question!.id);
    if (fresh.length === 1) {
      const r = fresh[0]!;
      uiCtx?.ui.notify(`pi-board ${w.info.repoName} #${r.id} waits: ${r.question!.title} (${r.title})`, "info");
    } else if (fresh.length > 1) {
      const list = fresh.map((r) => `#${r.id} ${r.question!.title} (${r.title})`).join("; ");
      uiCtx?.ui.notify(`pi-board ${w.info.repoName}: ${fresh.length} questions wait: ${list}`, "info");
    }
    updateFooter();
  };

  const connect = async (path: string) => {
    if (watched.has(path) || connecting.has(path)) return;
    connecting.add(path);
    try {
      const client = await BoardClient.connect(path);
      const info = await client.hello();
      const w: Watched = { client, info, runs: [] };
      watched.set(path, w);
      client.onClose(() => {
        watched.delete(path);
        updateFooter();
      });
      await client.subscribe((e) => onRuns(w, e.runs));
    } catch {
      // not a live board (findBoards cleans up stale sockets)
    } finally {
      connecting.delete(path);
    }
  };

  const scan = () => {
    let files: string[];
    try {
      files = readdirSync(socketDir()).filter((f) => f.endsWith(".sock"));
    } catch {
      return;
    }
    for (const f of files) void connect(join(socketDir(), f));
  };

  const stopWatching = () => {
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = undefined;
    for (const w of watched.values()) w.client.close();
    watched.clear();
    uiCtx?.ui.setStatus(STATUS_KEY, undefined);
    uiCtx = undefined;
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    uiCtx = ctx;
    scan();
    scanTimer = setInterval(scan, SCAN_INTERVAL_MS);
    scanTimer.unref();
  });

  pi.on("session_shutdown", async () => {
    stopWatching();
  });

  // ---------------------------------------------------------------- Overview

  async function overview(boardQuery?: string, run?: string, compact = false): Promise<string> {
    let boards = await findBoards();
    if (boards.length === 0) return NO_BOARD;
    if (boardQuery) {
      boards = boards.filter((b) => matchesBoard(b.info, boardQuery));
      if (boards.length === 0) return `No running pi-board matches "${boardQuery}".`;
    }
    const parts = await Promise.all(
      boards.map(async (b) => {
        try {
          const runs = await withClient(b, (c) => c.list());
          if (run && !runs.some((r) => r.id === run)) return undefined;
          return compact ? formatBoardCompact(b.info, runs) : formatBoard(b.info, runs, run);
        } catch (err) {
          return `pi-board ${b.info.repoName}: ${(err as Error).message}`;
        }
      }),
    );
    const text = parts.filter((p) => p !== undefined).join("\n\n");
    return text || `No run #${run} on the running boards.`;
  }

  pi.registerTool({
    name: "board_status",
    label: "Board status",
    description:
      "Show the running pi-boards (Kanban boards that run Fabro workflows with pi): their runs, the column " +
      "(Working, Pending, Verify, Merge), and the open questions with the options to answer them. " +
      "Pass run to see one run with the full context of its question.",
    promptSnippet: "Show pi-board runs and the questions waiting for an answer",
    promptGuidelines: [
      "Use board_status when the user asks about pi-board, its runs, gates or what waits for them.",
    ],
    parameters: Type.Object({
      board: Type.Optional(Type.String({ description: "Repo name or path of the board; default: all running boards" })),
      run: Type.Optional(Type.String({ description: "Run id (e.g. a3d7d8) to show one run in full" })),
    }),
    async execute(_id, params) {
      const run = params.run?.replace(/^#/, "");
      return { content: [{ type: "text", text: await overview(params.board, run) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "board_answer",
    label: "Board answer",
    description:
      "Answer the open question of a pi-board run: a human gate of the workflow (e.g. \"Accept plan?\") or a " +
      "dialog of a pi extension. Give choice (shortcut key, option text) and/or text (free text, or a note " +
      "along with the choice that the run passes on).",
    promptSnippet: "Answer a pi-board run's open question (gate)",
    promptGuidelines: [
      "Use board_answer only with the answer the user asked for; never decide a pi-board gate on your own.",
      "Before board_answer, check the options with board_status unless the user named one exactly.",
      "Pass the user's note to board_answer verbatim in text: the run passes it on to the agent as written.",
    ],
    parameters: Type.Object({
      run: Type.String({ description: "Run id, e.g. a3d7d8" }),
      choice: Type.Optional(Type.String({ description: "Option: shortcut key (A) or text (Accept)" })),
      text: Type.Optional(
        Type.String({
          description: "Free text, or a note along with the choice. Pass the user's words verbatim: same wording, case and language, no rephrasing",
        }),
      ),
      board: Type.Optional(Type.String({ description: "Repo name or path of the board; default: the board that has the run" })),
    }),
    async execute(_id, params) {
      const run = params.run.replace(/^#/, "");
      let boards = await findBoards();
      if (params.board) boards = boards.filter((b) => matchesBoard(b.info, params.board!));
      if (boards.length === 0) throw new Error(NO_BOARD);
      for (const b of boards) {
        const result = await withClient(b, async (c) => {
          const runs = await c.list();
          const r = runs.find((x) => x.id === run);
          if (!r) return undefined;
          await c.answer({
            run,
            ...(params.choice ? { choice: params.choice } : {}),
            ...(params.text ? { text: params.text } : {}),
            ...(r.question ? { question: r.question.id } : {}),
          });
          return `Answered "${r.question?.title ?? "question"}" of #${run} (${r.title}) on ${b.info.repoName}: ${[params.choice, params.text].filter(Boolean).join(" — ")}`;
        });
        if (result) return { content: [{ type: "text", text: result }], details: undefined };
      }
      throw new Error(`No run #${run} on the running boards`);
    },
  });

  pi.registerCommand("board", {
    description: "pi-board: runs and open questions of the running boards",
    handler: async (args, ctx) => {
      const text = await overview(args.trim() || undefined, undefined, true);
      ctx.ui.notify(text, "info");
    },
  });
}
