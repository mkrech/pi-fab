// pi extension (pi-fab.ts): control running pi-fab boards from a pi session.
//   board_status        tool: the boards, their runs, the questions waiting for an answer, the backlog
//   board_answer        tool: answer a run's open question (human gate or dialog of a pi extension)
//   board_start_ticket  tool: start a run for a backlog ticket, after the user confirms it in pi
//   /board              command: the same overview as board_status, one line per run and ticket
// While the session runs, the footer shows the boards' state, and every new question is announced.
// Boards are found through their control sockets (src/control/), so any pi-fab started anywhere
// on this machine is reachable. When pi runs in a repo set up for pi-fab (it has .board/) whose
// daemon is not running, board_status, /board, board_start_ticket and board_create_ticket start
// it first (PI_FAB_AUTOSTART=0 turns that off).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { Type } from "typebox";
import { BoardClient, type FoundBoard, findBoards } from "../src/control/client.ts";
import { type BoardInfo, type RunSummary, type TicketSummary, boardLabels, matchesBoard, socketDir } from "../src/control/protocol.ts";
import { startDaemonProcess } from "../src/control/start.ts";
import { repoRoot } from "../src/exec/git.ts";

const SCAN_INTERVAL_MS = 3000;
const STATUS_KEY = "pi-fab";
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
  return `pi-fab ${label} · ${where} · ${runs.length} run(s), ${running} running, ${waiting} waiting`;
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

const NO_BOARD = "No pi-fab is running. Start one in another terminal: pi-fab <repo> (or pi-fab --demo).";

/** Where pi runs, to start the daemon of its repo when needed; with notify, the user hears of it */
interface Here {
  cwd: string;
  notify?: (message: string) => void;
}

/**
 * The repo pi runs in, when it is set up for pi-fab (has .board/), no board serves it and the
 * query (if any) names it: start its daemon. Returns the repo when it started one.
 */
async function startDaemonHere(here: Here | undefined, found: readonly FoundBoard[], query?: string): Promise<string | undefined> {
  if (!here || process.env.PI_FAB_AUTOSTART === "0") return undefined;
  let repo: string;
  try {
    repo = await repoRoot(here.cwd);
  } catch {
    return undefined;
  }
  if (!existsSync(join(repo, ".board")) || found.some((b) => b.info.repo === repo)) return undefined;
  const name = basename(repo);
  if (query && !matchesBoard({ repo, repoName: name } as BoardInfo, name, query)) return undefined;
  await startDaemonProcess(repo);
  here.notify?.(`pi-fab: started the daemon for ${repo}`);
  return repo;
}

/**
 * The running boards with their names, narrowed to the ones matching query (if given). With
 * here, the daemon of pi's repo is started first if it is not running (see startDaemonHere).
 */
async function boardsWithLabels(query?: string, here?: Here): Promise<{ boards: (FoundBoard & { label: string })[]; error?: string; started?: string }> {
  let found = await findBoards();
  const started = await startDaemonHere(here, found, query);
  if (started) found = await findBoards();
  const result = await labelled(found, query);
  return started ? { ...result, started } : result;
}

async function labelled(found: FoundBoard[], query?: string): Promise<{ boards: (FoundBoard & { label: string })[]; error?: string }> {
  if (found.length === 0) return { boards: [], error: NO_BOARD };
  const labels = boardLabels(found.map((b) => b.info));
  const all = found.map((b) => ({ ...b, label: labels.get(b.info.repo) ?? b.info.repoName }));
  if (!query) return { boards: all };
  // an exact name wins: "demo" means the board named demo, not also "demo 2" (whose repo name is demo too)
  const q = query.trim().replace(/\/+$/, "").toLowerCase();
  const exact = all.filter((b) => b.label.toLowerCase() === q);
  const boards = exact.length > 0 ? exact : all.filter((b) => matchesBoard(b.info, b.label, query));
  if (boards.length > 0) return { boards };
  return { boards, error: `No running pi-fab matches "${query}". Running: ${all.map((b) => b.label).join(", ")}` };
}

/** Where a tool or command runs; the tests call tools without a context */
function hereOf(ctx: ExtensionContext | undefined): Here | undefined {
  if (!ctx?.cwd) return undefined;
  return { cwd: ctx.cwd, ...(ctx.hasUI ? { notify: (m: string) => ctx.ui.notify(m, "info") } : {}) };
}

const startedNote = (repo: string | undefined) => (repo ? ` (started the pi-fab daemon for ${repo} first)` : "");

export default function (pi: ExtensionAPI) {
  // pi sessions started by pi-fab itself (the agents of a run) must not control the board
  if (process.env.PI_FAB === "1") return;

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
      uiCtx?.ui.notify(`pi-fab ${labelOf(w)} #${r.id} waits: ${r.question!.title} (${r.title})`, "info");
    } else if (fresh.length > 1) {
      const list = fresh.map((r) => `#${r.id} ${r.question!.title} (${r.title})`).join("; ");
      uiCtx?.ui.notify(`pi-fab ${labelOf(w)}: ${fresh.length} questions wait: ${list}`, "info");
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

  async function overview(boardQuery?: string, run?: string, compact = false, here?: Here): Promise<string> {
    const { boards, error, started } = await boardsWithLabels(boardQuery, here);
    const note = started ? `Started the pi-fab daemon for ${started}; it stops after 10 minutes without a run and without an open board.\n\n` : "";
    if (error) return note + error;
    const parts = await Promise.all(
      boards.map(async (b) => {
        try {
          const [runs, tickets] = await withClient(b, async (c) => [await c.list(), await backlogOf(c)] as const);
          if (run && !runs.some((r) => r.id === run)) return undefined;
          return compact ? formatBoardCompact(b.info, b.label, runs, tickets) : formatBoard(b.info, b.label, runs, run, tickets);
        } catch (err) {
          return `pi-fab ${b.label}: ${(err as Error).message}`;
        }
      }),
    );
    const text = parts.filter((p) => p !== undefined).join("\n\n");
    return note + (text || `No run #${run} on the running boards.`);
  }

  pi.registerTool({
    name: "board_status",
    label: "Board status",
    description:
      "Show the running pi-fab boards (Kanban boards that run workflows with pi): their runs, the column " +
      "(Working, Pending, Verify, Merge), the open questions with the options to answer them, and the backlog " +
      "(open tickets: ready, blocked by other tickets, or waiting for a human). " +
      "Pass run to see one run with the full context of its question, or ticket to read one ticket in full.",
    promptSnippet: "Show pi-fab runs, the questions waiting for an answer and the backlog of tickets",
    promptGuidelines: [
      "Use board_status when the user asks about pi-fab, its runs, gates, tickets or what waits for them.",
    ],
    parameters: Type.Object({
      board: Type.Optional(Type.String({ description: "Board name as shown (e.g. app, work/app, demo 2), repo name or path; default: all running boards" })),
      run: Type.Optional(Type.String({ description: "Run id (e.g. a3d7d8) to show one run in full" })),
      ticket: Type.Optional(Type.String({ description: "Ticket id (calc/03), number (03) or path to read one ticket in full" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const here = hereOf(ctx);
      if (params.ticket) return { content: [{ type: "text", text: await ticketText(params.ticket, params.board, here) }], details: undefined };
      const run = params.run?.replace(/^#/, "");
      return { content: [{ type: "text", text: await overview(params.board, run, false, here) }], details: undefined };
    },
  });

  pi.registerTool({
    name: "board_answer",
    label: "Board answer",
    description:
      "Answer the open question of a pi-fab run: a human gate of the workflow (e.g. \"Accept plan?\") or a " +
      "dialog of a pi extension. Give choice (shortcut key, option text) and/or text (free text, or a note " +
      "along with the choice that the run passes on).",
    promptSnippet: "Answer a pi-fab run's open question (gate)",
    promptGuidelines: [
      "Use board_answer only with the answer the user asked for; never decide a pi-fab gate on your own.",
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
  async function findTicketBoard(
    query: string,
    boardQuery?: string,
    here?: Here,
  ): Promise<{ board: FoundBoard & { label: string }; ticket: TicketSummary; started?: string }> {
    const { boards, error, started } = await boardsWithLabels(boardQuery, here);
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
    return started ? { ...hits[0]!, started } : hits[0]!;
  }

  async function ticketText(query: string, boardQuery?: string, here?: Here): Promise<string> {
    const { board, ticket } = await findTicketBoard(query, boardQuery, here);
    const head = [`pi-fab ${board.label} · ${formatTicket(ticket).trim()}`, `  file: ${ticket.path}`];
    if (ticket.startBlocker) head.push(`  cannot start: ${ticket.startBlocker}`);
    return `${head.join("\n")}\n\n${ticket.text ?? ""}`;
  }

  pi.registerTool({
    name: "board_start_ticket",
    label: "Board start ticket",
    description:
      "Start a run for a ticket in a pi-fab's backlog: the workflow implement-ticket implements it, runs the checks, " +
      "reviews it against the acceptance criteria and marks it resolved; the user merges it on the board. " +
      "Asks the user to confirm in pi first. Only tickets that are ready (not blocked, ready-for-agent, committed, no run yet) can start.",
    promptSnippet: "Start a run for a pi-fab backlog ticket (asks the user first)",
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
      const { board, ticket, started } = await findTicketBoard(params.ticket, params.board, hereOf(ctx));
      if (ticket.startBlocker) throw new Error(ticket.startBlocker);
      // starting a run costs tokens and changes a worktree: the person decides, not the model
      if (!ctx.hasUI) throw new Error("Starting a ticket needs the user's confirmation, and this pi session has no UI");
      const ok = await ctx.ui.confirm("Start ticket?", `${board.label}: ${ticket.id} ${ticket.title}\nWorkflow implement-ticket in a new worktree. You merge the result on the board.`);
      if (!ok) return { content: [{ type: "text", text: `The user declined to start ${ticket.id}.` }], details: undefined };
      const { run } = await withClient(board, (c) => c.startTicket(ticket.id));
      return { content: [{ type: "text", text: `Started run #${run.id} for ticket ${ticket.id} (${ticket.title}) on ${board.label}${startedNote(started)}.` }], details: undefined };
    },
  });

  /** The board a new ticket goes to: the one named, the only one running, or the one pi runs in */
  async function boardForNewTicket(boardQuery: string | undefined, ctx: ExtensionContext): Promise<FoundBoard & { label: string; started?: string }> {
    const { boards, error, started } = await boardsWithLabels(boardQuery, hereOf(ctx));
    if (error) throw new Error(error);
    const cwd = ctx.cwd;
    const pick = (b: FoundBoard & { label: string }) => (started ? { ...b, started } : b);
    if (boards.length === 1) return pick(boards[0]!);
    const here = boards.filter((b) => cwd === b.info.repo || cwd.startsWith(`${b.info.repo}/`));
    if (here.length === 1) return pick(here[0]!);
    throw new Error(`Several pi-fab boards are running: ${boards.map((b) => b.label).join(", ")}. Ask the user which one and pass it as board.`);
  }

  pi.registerTool({
    name: "board_create_ticket",
    label: "Board create ticket",
    description:
      "Add a ticket to a running pi-fab board's backlog, as the key n on the board does: pi-fab writes it in the backlog's " +
      "format (.scratch/<feature>/issues/<NN>-<title>.md: title, What to build, Blocked by, Status ready-for-agent, " +
      "acceptance criteria as checkboxes) at the next free number of its feature and commits only that file. " +
      "A ticket is one run of the implement-ticket workflow: it implements the ticket, runs the checks and reviews the result " +
      "against the acceptance criteria. Asks the user to confirm in pi first. Returns the new ticket's id (feature/NN).",
    promptSnippet: "Add a ticket to a pi-fab board's backlog (asks the user first)",
    promptGuidelines: [
      "Use board_create_ticket when the user asks to add, create or write tickets for the pi-fab backlog; never write ticket files under .scratch yourself.",
      "Keep each ticket small enough for one run: one behaviour or change, with acceptance criteria that a reviewer can check (observable behaviour, a command and its output, a test that passes).",
      "For several dependent tickets, create them in order and pass the numbers returned for earlier tickets in blockedBy.",
      "Do not start tickets after creating them unless the user asks; board_start_ticket does that.",
    ],
    parameters: Type.Object({
      title: Type.String({ description: "Short title, e.g. \"Power operation (x^y)\"" }),
      what: Type.Optional(Type.String({ description: "What to build: the behaviour or change, in one to a few sentences; the title when missing" })),
      criteria: Type.Optional(Type.Array(Type.String(), { description: "Acceptance criteria, one checkable statement each" })),
      blockedBy: Type.Optional(Type.Array(Type.String(), { description: "Numbers of tickets of the same feature that must be resolved first, e.g. [\"02\"]" })),
      feature: Type.Optional(
        Type.String({ description: "Feature folder under .scratch (lowercase, hyphens), e.g. calc; default: the most recently changed one, else backlog" }),
      ),
      board: Type.Optional(
        Type.String({ description: "Board name as shown (e.g. app, work/app), repo name or path; needed when several boards run and pi is in none of their repos" }),
      ),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const board = await boardForNewTicket(params.board, ctx);
      // a ticket is a commit in the person's repo: they decide, not the model
      if (!ctx.hasUI) throw new Error("Creating a ticket needs the user's confirmation, and this pi session has no UI");
      const lines = [
        `${board.label}${params.feature ? ` · feature ${params.feature}` : ""}`,
        `Title: ${params.title}`,
        ...(params.what ? [`What to build: ${params.what}`] : []),
        `Blocked by: ${params.blockedBy?.length ? params.blockedBy.join(", ") : "None"}`,
        ...(params.criteria ?? []).map((c) => `- [ ] ${c}`),
        "",
        "pi-fab writes the ticket and commits only that file.",
      ];
      const ok = await ctx.ui.confirm("Create ticket?", lines.join("\n"));
      if (!ok) return { content: [{ type: "text", text: `The user declined to create the ticket "${params.title}".` }], details: undefined };
      const result = await withClient(board, (c) =>
        c.createTicket({
          title: params.title,
          ...(params.what ? { what: params.what } : {}),
          ...(params.criteria ? { criteria: params.criteria } : {}),
          ...(params.blockedBy ? { blockedBy: params.blockedBy } : {}),
          ...(params.feature ? { feature: params.feature } : {}),
        }),
      );
      const t = result.ticket;
      const state = t.startBlocker ? `cannot start yet: ${t.startBlocker}` : "ready to start";
      const commit = result.committed ? "committed" : `not committed: ${result.notCommittedReason}`;
      const text = `Created ticket ${t.id} (${t.title}) on ${board.label}${startedNote(board.started)}: ${t.path}, ${commit}; ${state}.`;
      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerCommand("board", {
    description: "pi-fab: runs and open questions of the running boards",
    handler: async (args, ctx) => {
      const text = await overview(args.trim() || undefined, undefined, true, hereOf(ctx));
      ctx.ui.notify(text, "info");
    },
  });
}
