// pi extension (pi-board.ts): control running pi-boards from a pi session.
//   board_status        tool: the boards, their runs, the questions waiting for an answer, the backlog
//   board_answer        tool: answer a run's open question (human gate or dialog of a pi extension)
//   board_start_ticket  tool: start a run for a backlog ticket, after the user confirms it in pi
//   /board              command: the same overview as board_status, one line per run and ticket
// While the session runs, the footer shows the boards' state, and every new question is announced.
// Boards are found through their control sockets (src/control/), so any pi-board started anywhere
// on this machine is reachable.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { BoardClient, type FoundBoard, findBoards } from "../src/control/client.ts";
import { type BoardInfo, type RunSummary, type TicketSummary, boardLabels, matchesBoard, socketDir } from "../src/control/protocol.ts";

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
  if (r.base) {
    const conflicts = r.base.conflicts.length > 0 ? `, conflicts in ${r.base.conflicts.join(", ")}` : "";
    lines.push(`     ⚠ ${r.base.branch} moved (+${r.base.behind})${conflicts}: update it on the board with u before merging`);
  }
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

function boardHead(info: BoardInfo, label: string, runs: RunSummary[]): string {
  const where = info.demo ? "simulated runs" : info.repo;
  const running = runs.filter((r) => r.status === "running").length;
  const waiting = runs.filter((r) => r.status === "waiting").length;
  return `pi-board ${label} · ${where} · ${runs.length} run(s), ${running} running, ${waiting} waiting`;
}

function ticketState(t: TicketSummary): string {
  if (t.run) return `run #${t.run.id} ${t.run.status}`;
  if (t.state === "blocked") return `blocked by ${t.blockedBy.join(", ")}`;
  return t.status || "no status";
}

function formatTicket(t: TicketSummary): string {
  const notes = [t.criteria.total > 0 ? `criteria ${t.criteria.done}/${t.criteria.total}` : "", t.uncommitted ? "not committed" : "", ...t.warnings].filter(Boolean);
  const startable = t.startBlocker ? "" : ", startable";
  return `  ticket ${t.id} ${t.title} (${ticketState(t)}${startable})${notes.length ? ` — ${notes.join(", ")}` : ""}`;
}

function formatBacklog(tickets: TicketSummary[]): string[] {
  return tickets.length === 0 ? [] : ["  Backlog:", ...tickets.map((t) => `  ${formatTicket(t)}`)];
}

function formatBoard(info: BoardInfo, label: string, runs: RunSummary[], onlyRun?: string, tickets: TicketSummary[] = []): string {
  const shown = onlyRun ? runs.filter((r) => r.id === onlyRun) : runs;
  const head = boardHead(info, label, runs);
  const backlog = onlyRun ? [] : formatBacklog(tickets);
  if (shown.length === 0) return [head, "  (no runs)", ...backlog].join("\n");
  return [head, ...shown.flatMap((r) => formatRun(r, onlyRun !== undefined)), ...backlog].join("\n");
}

/** For people (/board): one line per run, waiting runs first with their question */
function formatBoardCompact(info: BoardInfo, label: string, runs: RunSummary[], tickets: TicketSummary[] = []): string {
  const head = boardHead(info, label, runs);
  const backlog = tickets.map((t) => `  ${t.startBlocker ? " " : "●"} ${t.id} ${t.title}  (${ticketState(t)})`);
  if (runs.length === 0) return [head, "  (no runs)", ...backlog].join("\n");
  const waiting = runs.filter((r) => r.question);
  const others = runs.filter((r) => !r.question);
  const lines = [
    ...waiting.map((r) => `  ? #${r.id} ${r.title}: ${r.question!.title}  ${optionList(r.question!)}`),
    ...others.map((r) => {
      const state = r.status === "running" && r.node ? `running: ${r.node}` : r.status;
      return `    #${r.id} ${r.title}  (${COLUMN_TITLES[r.column]}, ${state})`;
    }),
  ];
  return [head, ...lines, ...backlog].join("\n");
}

async function withClient<T>(board: FoundBoard, fn: (c: BoardClient) => Promise<T>): Promise<T> {
  const client = await BoardClient.connect(board.path);
  try {
    return await fn(client);
  } finally {
    client.close();
  }
}

/** The board's backlog; [] from a board that predates it (unknown method) */
async function backlogOf(client: BoardClient): Promise<TicketSummary[]> {
  try {
    return await client.backlog();
  } catch {
    return [];
  }
}

const NO_BOARD = "No pi-board is running. Start one in another terminal: pi-board <repo> (or pi-board --demo).";

/** The running boards with their names, narrowed to the ones matching query (if given) */
async function boardsWithLabels(query?: string): Promise<{ boards: (FoundBoard & { label: string })[]; error?: string }> {
  const found = await findBoards();
  if (found.length === 0) return { boards: [], error: NO_BOARD };
  const labels = boardLabels(found.map((b) => b.info));
  const all = found.map((b) => ({ ...b, label: labels.get(b.info.repo) ?? b.info.repoName }));
  if (!query) return { boards: all };
  // an exact name wins: "demo" means the board named demo, not also "demo 2" (whose repo name is demo too)
  const q = query.trim().replace(/\/+$/, "").toLowerCase();
  const exact = all.filter((b) => b.label.toLowerCase() === q);
  const boards = exact.length > 0 ? exact : all.filter((b) => matchesBoard(b.info, b.label, query));
  if (boards.length > 0) return { boards };
  return { boards, error: `No running pi-board matches "${query}". Running: ${all.map((b) => b.label).join(", ")}` };
}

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

  /** Names of the watched boards, unique among them (see boardLabels) */
  const labelOf = (w: Watched): string => boardLabels([...watched.values()].map((x) => x.info)).get(w.info.repo) ?? w.info.repoName;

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
    const boards = watched.size === 1 ? labelOf([...watched.values()][0]!) : `${watched.size} boards`;
    ctx.ui.setStatus(STATUS_KEY, `${theme.fg("accent", "◆")} ${boards}: ${parts.join(" · ")}`);
  };

  const onRuns = (w: Watched, runs: RunSummary[]) => {
    w.runs = runs;
    // info notifications replace each other: one per update, naming every new question
    const fresh = runs.filter((r) => r.question && !announced.has(r.question.id));
    for (const r of fresh) announced.add(r.question!.id);
    if (fresh.length === 1) {
      const r = fresh[0]!;
      uiCtx?.ui.notify(`pi-board ${labelOf(w)} #${r.id} waits: ${r.question!.title} (${r.title})`, "info");
    } else if (fresh.length > 1) {
      const list = fresh.map((r) => `#${r.id} ${r.question!.title} (${r.title})`).join("; ");
      uiCtx?.ui.notify(`pi-board ${labelOf(w)}: ${fresh.length} questions wait: ${list}`, "info");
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
    const { boards, error } = await boardsWithLabels(boardQuery);
    if (error) return error;
    const parts = await Promise.all(
      boards.map(async (b) => {
        try {
          const [runs, tickets] = await withClient(b, async (c) => [await c.list(), await backlogOf(c)] as const);
          if (run && !runs.some((r) => r.id === run)) return undefined;
          return compact ? formatBoardCompact(b.info, b.label, runs, tickets) : formatBoard(b.info, b.label, runs, run, tickets);
        } catch (err) {
          return `pi-board ${b.label}: ${(err as Error).message}`;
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
      "(Working, Pending, Verify, Merge), the open questions with the options to answer them, and the backlog " +
      "(open tickets: ready, blocked by other tickets, or waiting for a human). " +
      "Pass run to see one run with the full context of its question, or ticket to read one ticket in full.",
    promptSnippet: "Show pi-board runs, the questions waiting for an answer and the backlog of tickets",
    promptGuidelines: [
      "Use board_status when the user asks about pi-board, its runs, gates, tickets or what waits for them.",
    ],
    parameters: Type.Object({
      board: Type.Optional(Type.String({ description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; default: all running boards" })),
      run: Type.Optional(Type.String({ description: "Run id (e.g. a3d7d8) to show one run in full" })),
      ticket: Type.Optional(Type.String({ description: "Ticket id (calc/03), number (03) or path to read one ticket in full" })),
    }),
    async execute(_id, params) {
      if (params.ticket) return { content: [{ type: "text", text: await ticketText(params.ticket, params.board) }], details: undefined };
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
      board: Type.Optional(
        Type.String({ description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; needed when the run id exists on several boards" }),
      ),
    }),
    async execute(_id, params) {
      const run = params.run.replace(/^#/, "");
      const { boards, error } = await boardsWithLabels(params.board);
      if (error) throw new Error(error);
      // which boards have the run? ids are random per board, so the same id on two boards is rare but possible
      const hits = (
        await Promise.all(
          boards.map(async (b) => {
            try {
              const r = (await withClient(b, (c) => c.list())).find((x) => x.id === run);
              return r ? { board: b, run: r } : undefined;
            } catch {
              return undefined;
            }
          }),
        )
      ).filter((h) => h !== undefined);
      if (hits.length === 0) throw new Error(`No run #${run} on ${params.board ? `board "${params.board}"` : "the running boards"}`);
      if (hits.length > 1) {
        const where = hits.map((h) => `${h.board.label} (${h.run.title})`).join(", ");
        throw new Error(`Run #${run} exists on several boards: ${where}. Ask the user which one and pass it as board.`);
      }
      const { board, run: r } = hits[0]!;
      await withClient(board, (c) =>
        c.answer({
          run,
          ...(params.choice ? { choice: params.choice } : {}),
          ...(params.text ? { text: params.text } : {}),
          ...(r.question ? { question: r.question.id } : {}),
        }),
      );
      const text = `Answered "${r.question?.title ?? "question"}" of #${run} (${r.title}) on ${board.label}: ${[params.choice, params.text].filter(Boolean).join(" — ")}`;
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  /** The board that has the ticket, and the ticket; refuses when several boards have it */
  async function findTicketBoard(query: string, boardQuery?: string): Promise<{ board: FoundBoard & { label: string }; ticket: TicketSummary }> {
    const { boards, error } = await boardsWithLabels(boardQuery);
    if (error) throw new Error(error);
    const hits = (
      await Promise.all(
        boards.map(async (b) => {
          try {
            const [ticket] = await withClient(b, (c) => c.backlog(query));
            return ticket ? { board: b, ticket } : undefined;
          } catch {
            return undefined;
          }
        }),
      )
    ).filter((h) => h !== undefined);
    if (hits.length === 0) throw new Error(`No ticket ${query} on ${boardQuery ? `board "${boardQuery}"` : "the running boards"}`);
    if (hits.length > 1) {
      throw new Error(`Ticket ${query} exists on several boards: ${hits.map((h) => `${h.board.label} (${h.ticket.id} ${h.ticket.title})`).join(", ")}. Ask the user which one and pass it as board.`);
    }
    return hits[0]!;
  }

  async function ticketText(query: string, boardQuery?: string): Promise<string> {
    const { board, ticket } = await findTicketBoard(query, boardQuery);
    const head = [`pi-board ${board.label} · ${formatTicket(ticket).trim()}`, `  file: ${ticket.path}`];
    if (ticket.startBlocker) head.push(`  cannot start: ${ticket.startBlocker}`);
    return `${head.join("\n")}\n\n${ticket.text ?? ""}`;
  }

  pi.registerTool({
    name: "board_start_ticket",
    label: "Board start ticket",
    description:
      "Start a run for a ticket in a pi-board's backlog: the workflow implement-ticket implements it, runs the checks, " +
      "reviews it against the acceptance criteria and marks it resolved; the user merges it on the board. " +
      "Asks the user to confirm in pi first. Only tickets that are ready (not blocked, ready-for-agent, committed, no run yet) can start.",
    promptSnippet: "Start a run for a pi-board backlog ticket (asks the user first)",
    promptGuidelines: [
      "Use board_start_ticket only when the user asks to start or work on a ticket; never start tickets on your own.",
      "Before board_start_ticket, check with board_status that the ticket is startable unless the user named it exactly.",
    ],
    parameters: Type.Object({
      ticket: Type.String({ description: "Ticket id (calc/03), number (03) or path" }),
      board: Type.Optional(
        Type.String({ description: "Board name as shown (e.g. app, work/app), repo name or path; needed when several boards have the ticket" }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const { board, ticket } = await findTicketBoard(params.ticket, params.board);
      if (ticket.startBlocker) throw new Error(ticket.startBlocker);
      // starting a run costs tokens and changes a worktree: the person decides, not the model
      if (!ctx.hasUI) throw new Error("Starting a ticket needs the user's confirmation, and this pi session has no UI");
      const ok = await ctx.ui.confirm("Start ticket?", `${board.label}: ${ticket.id} ${ticket.title}\nWorkflow implement-ticket in a new worktree. You merge the result on the board.`);
      if (!ok) return { content: [{ type: "text", text: `The user declined to start ${ticket.id}.` }], details: undefined };
      const { run } = await withClient(board, (c) => c.startTicket(ticket.id));
      return { content: [{ type: "text", text: `Started run #${run.id} for ticket ${ticket.id} (${ticket.title}) on ${board.label}.` }], details: undefined };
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
