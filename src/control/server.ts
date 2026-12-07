// Control server: serves a RunManager on a Unix socket (see protocol.ts). Runs inside the pi-board
// process next to the TUI; both act on the same manager, so the board shows every change at once.

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import type { RunManager } from "../board/manager.ts";
import type { QuestionAnswer } from "../engine/types.ts";
import {
  type AnswerParams,
  type BoardInfo,
  PROTOCOL_VERSION,
  type RunSummary,
  lineReader,
  socketDir,
  socketPath,
  summarizeRun,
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
    if (await socketAlive(path)) throw new Error(`Another pi-board already serves ${manager.repo} (${path})`);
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
