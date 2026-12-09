// Control server: serves a RunManager on a Unix socket (see protocol.ts). Runs inside the pi-fab
// process next to the TUI; both act on the same manager, so the board shows every change at once.

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { type Backlog, TICKET_WORKFLOW, type Ticket, ticketStartBlocker } from "../board/backlog.ts";
import type { RunManager } from "../board/manager.ts";
import { DEFAULT_FEATURE, createTicket, ticketFeatures } from "../board/new-ticket.ts";
import type { QuestionAnswer } from "../engine/types.ts";
import {
  type AnswerParams,
  type BoardInfo,
  type CreateTicketParams,
  type CreateTicketResult,
  PROTOCOL_VERSION,
  type RunSummary,
  type StartTicketParams,
  lineReader,
  socketDir,
  socketPath,
  summarizeRun,
  summarizeTicket,
} from "./protocol.ts";

/** Minimum gap between two "runs" events; the stats of a streaming run change many times a second */
const PUSH_INTERVAL_MS = 250;

export interface ControlServer {
  readonly path: string;
  close(): Promise<void>;
}

export interface ControlServerOptions {
  demo?: boolean;
  /** Socket path; default socketPath(manager.repo) */
  path?: string;
  /** The board's backlog; without it backlog returns no tickets and start_ticket is refused */
  backlog?: Backlog;
}

/** A ticket by id ("calc/03"), path, or number when only one feature has it ("03", "3") */
export function findTicket(tickets: readonly Ticket[], query: string): Ticket {
  const q = query.trim().replace(/^#/, "");
  const exact = tickets.find((t) => t.id === q || t.path === q);
  if (exact) return exact;
  const num = /^\d{1,4}$/.test(q) ? q.padStart(2, "0") : undefined;
  const byNumber = num ? tickets.filter((t) => t.number === num) : [];
  if (byNumber.length === 1) return byNumber[0]!;
  if (byNumber.length > 1) throw new Error(`Ticket ${q} exists in several features: ${byNumber.map((t) => t.id).join(", ")}; name one`);
  throw new Error(`No ticket ${q} in the backlog`);
}

/** Start the workflow implement-ticket for a ticket, as s on the board does with ⏎ */
const stringList = (value: unknown, name: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new Error(`create_ticket: ${name} must be a list of strings`);
  return (value as string[]).map((v) => v.trim()).filter(Boolean);
};

/**
 * A new backlog ticket, written and committed as n on the board does it. The feature defaults to
 * the most recently changed ticket folder, else "backlog"; blockers are numbers of that feature.
 */
export async function createTicketOnBoard(
  manager: RunManager,
  backlog: Backlog,
  params: CreateTicketParams,
  options: { demo?: boolean } = {},
): Promise<CreateTicketResult> {
  if (typeof params.title !== "string" || !params.title.trim()) throw new Error("create_ticket needs a title");
  for (const key of ["feature", "what"] as const) {
    if (params[key] !== undefined && typeof params[key] !== "string") throw new Error(`create_ticket: ${key} must be a string`);
  }
  const blockedBy = stringList(params.blockedBy, "blockedBy")?.map((b) => b.replace(/^#/, ""));
  for (const b of blockedBy ?? []) {
    if (!/^\d+$/.test(b)) throw new Error(`create_ticket: blockedBy takes ticket numbers of the same feature (e.g. "02"), not "${b}"`);
  }
  const feature = params.feature?.trim() || ticketFeatures(manager.repo)[0] || DEFAULT_FEATURE;
  const created = await createTicket(
    manager.repo,
    { feature, title: params.title, what: params.what, criteria: stringList(params.criteria, "criteria"), blockedBy },
    { noGit: options.demo },
  );
  await backlog.refresh();
  const ticket = findTicket(backlog.all(), created.id);
  const runs = manager.list();
  return {
    ticket: summarizeTicket(ticket, runs, ticketStartBlocker(ticket, runs), true),
    committed: created.committed,
    ...(created.notCommittedReason ? { notCommittedReason: created.notCommittedReason } : {}),
  };
}

export async function startTicket(manager: RunManager, backlog: Backlog, query: string): Promise<{ run: RunSummary; ticket: Ticket }> {
  await backlog.refresh();
  const ticket = findTicket(backlog.all(), query);
  const blocker = ticketStartBlocker(ticket, manager.list());
  if (blocker) throw new Error(blocker);
  const workflow = manager.listWorkflows().find((w) => w.name === TICKET_WORKFLOW && !w.load.diagnostics.some((d) => d.level === "error"));
  if (!workflow) throw new Error(`Workflow ${TICKET_WORKFLOW} not found or invalid`);
  const title = `${ticket.number}: ${ticket.title}`;
  const state = await manager.createRun(workflow.path, title, { task: title, ticket: ticket.path });
  return { run: summarizeRun(state), ticket };
}

/** Is something listening on the socket? (false for a file left over from a crash) */
function socketAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/** Turn an answer from a client into the board's answer for the open question */
export function resolveAnswer(manager: RunManager, params: AnswerParams): QuestionAnswer {
  const run = manager.get(params.run);
  if (!run) throw new Error(`No run ${params.run} on this board`);
  const q = run.state.pending;
  if (!q) throw new Error(`Run ${params.run} has no open question (status: ${run.state.status})`);
  if (params.question && params.question !== q.id) throw new Error(`Run ${params.run} has a newer question: ${q.title}`);
  const text = params.text?.trim() || undefined;
  const choice = params.choice?.trim();
  const list = q.options.map((o) => (o.key ? `[${o.key}] ${o.text}` : o.text)).join(", ");
  if (choice) {
    const lower = choice.toLowerCase();
    const option =
      q.options.find((o) => o.key !== undefined && o.key === choice.toUpperCase()) ??
      q.options.find((o) => o.text.toLowerCase() === lower) ??
      q.options.find((o) => o.value.toLowerCase() === lower);
    if (!option) throw new Error(`"${choice}" is not an option of "${q.title}". Options: ${list || "none (free text)"}`);
    return { value: option.value, ...(text ? { text } : {}) };
  }
  if (!text) throw new Error(`Give a choice${q.freeform ? " or a text" : ""} for "${q.title}"${list ? `. Options: ${list}` : ""}`);
  if (!q.freeform && q.options.length > 0) throw new Error(`"${q.title}" needs a choice: ${list}`);
  return { text };
}

export async function startControlServer(manager: RunManager, options: ControlServerOptions = {}): Promise<ControlServer> {
  const path = options.path ?? socketPath(manager.repo);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // some systems (BSD, macOS) ignore a socket's own mode on connect: the directory is what protects it
  if (dir === socketDir()) chmodSync(dir, 0o700);
  if (existsSync(path)) {
    // the repo lock keeps a second board away; a live socket here means the lock was bypassed
    if (await socketAlive(path)) throw new Error(`Another pi-fab already serves ${manager.repo} (${path})`);
    unlinkSync(path);
  }

  const info: BoardInfo = {
    protocol: PROTOCOL_VERSION,
    repo: manager.repo,
    // the demo's repo is a temporary directory; its name says nothing
    repoName: options.demo ? "demo" : manager.repoName,
    pid: process.pid,
    startedAt: Date.now(),
    demo: options.demo ?? false,
  };
  const runs = (): RunSummary[] => manager.list().filter((s) => !s.merged).map(summarizeRun);

  const subscribers = new Set<Socket>();
  const connections = new Set<Socket>();
  const send = (socket: Socket, msg: unknown) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(msg)}\n`);
  };

  // ---- events: at most one per PUSH_INTERVAL_MS, only when something changed
  let lastPushed = "";
  let pushTimer: NodeJS.Timeout | undefined;
  let lastPushAt = 0;
  const push = () => {
    pushTimer = undefined;
    lastPushAt = Date.now();
    if (subscribers.size === 0) return;
    const event = JSON.stringify({ event: "runs", runs: runs() });
    if (event === lastPushed) return;
    lastPushed = event;
    for (const s of subscribers) if (!s.destroyed) s.write(`${event}\n`);
  };
  const unsubscribe = manager.subscribe(() => {
    if (pushTimer) return;
    pushTimer = setTimeout(push, Math.max(0, PUSH_INTERVAL_MS - (Date.now() - lastPushAt)));
  });

  const handle = (socket: Socket, msg: { id?: unknown; method?: unknown; params?: unknown }) => {
    const id = typeof msg.id === "number" ? msg.id : 0;
    try {
      switch (msg.method) {
        case "hello":
          return send(socket, { id, result: info });
        case "list":
          return send(socket, { id, result: runs() });
        case "subscribe":
          subscribers.add(socket);
          send(socket, { id, result: true });
          return send(socket, { event: "runs", runs: runs() });
        case "backlog": {
          const backlog = options.backlog;
          if (!backlog) return send(socket, { id, result: [] });
          const which = (msg.params as { ticket?: string } | undefined)?.ticket;
          void backlog.refresh().then(
            () => {
              const runs = manager.list();
              const tickets = which ? [findTicket(backlog.all(), which)] : backlog.open();
              send(socket, { id, result: tickets.map((t) => summarizeTicket(t, runs, ticketStartBlocker(t, runs), which !== undefined)) });
            },
          ).catch((err: Error) => send(socket, { id, error: { message: err.message } }));
          return;
        }
        case "start_ticket": {
          const backlog = options.backlog;
          if (!backlog) throw new Error("This board has no backlog");
          const params = (msg.params ?? {}) as StartTicketParams;
          if (typeof params.ticket !== "string") throw new Error("start_ticket needs params.ticket");
          void startTicket(manager, backlog, params.ticket).then(
            ({ run, ticket }) => send(socket, { id, result: { run, ticket: summarizeTicket(ticket, manager.list(), undefined) } }),
            (err: Error) => send(socket, { id, error: { message: err.message } }),
          );
          return;
        }
        case "create_ticket": {
          const backlog = options.backlog;
          if (!backlog) throw new Error("This board has no backlog");
          void createTicketOnBoard(manager, backlog, (msg.params ?? {}) as CreateTicketParams, { demo: options.demo }).then(
            (result) => send(socket, { id, result }),
            (err: Error) => send(socket, { id, error: { message: err.message } }),
          );
          return;
        }
        case "answer": {
          const params = (msg.params ?? {}) as AnswerParams;
          if (typeof params.run !== "string") throw new Error("answer needs params.run");
          const answer = resolveAnswer(manager, params);
          if (!manager.answer(params.run, answer)) throw new Error(`Run ${params.run} no longer waits for an answer`);
          return send(socket, { id, result: { ok: true } });
        }
        default:
          throw new Error(`Unknown method: ${String(msg.method)}`);
      }
    } catch (err) {
      send(socket, { id, error: { message: (err as Error).message } });
    }
  };

  const server: Server = createServer((socket) => {
    connections.add(socket);
    socket.setEncoding("utf8");
    socket.on(
      "data",
      lineReader(
        (msg) => handle(socket, (msg ?? {}) as Record<string, unknown>),
        () => send(socket, { id: 0, error: { message: "Invalid JSON" } }),
      ),
    );
    socket.on("close", () => {
      subscribers.delete(socket);
      connections.delete(socket);
    });
    socket.on("error", () => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  chmodSync(path, 0o600);

  // on process.exit without close(): remove the socket, so clients do not find a dead board
  const removeOnExit = () => {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  };
  process.on("exit", removeOnExit);

  let closed = false;
  return {
    path,
    async close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      if (pushTimer) clearTimeout(pushTimer);
      process.off("exit", removeOnExit);
      for (const s of connections) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      removeOnExit();
    },
  };
}
