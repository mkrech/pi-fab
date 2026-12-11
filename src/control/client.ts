// Control client: talks to a running pi-fab over its socket (see protocol.ts). Used by the pi
// extension; has no dependencies besides Node.

import { readdirSync, unlinkSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { type AnswerParams, type BoardInfo, type CreateTicketParams, type CreateTicketResult, type RunSummary, type RunsEvent, type TicketSummary, lineReader, socketDir } from "./protocol.ts";

const DEFAULT_TIMEOUT_MS = 3000;

export class BoardClient {
  readonly path: string;
  private readonly socket: Socket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly eventListeners = new Set<(e: RunsEvent) => void>();
  private readonly anyEventListeners = new Set<(e: { event: string }) => void>();
  private readonly closeListeners = new Set<() => void>();
  private closed = false;

  private constructor(path: string, socket: Socket) {
    this.path = path;
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on(
      "data",
      lineReader(
        (raw) => this.dispatch(raw as Record<string, unknown>),
        () => {},
      ),
    );
    socket.on("close", () => this.handleClose());
    socket.on("error", () => socket.destroy());
  }

  static connect(path: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<BoardClient> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`Timeout connecting to ${path}`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeAllListeners("error");
        resolve(new BoardClient(path, socket));
      });
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  private dispatch(msg: Record<string, unknown>): void {
    if (typeof msg.event === "string") {
      if (msg.event === "runs") for (const l of this.eventListeners) l(msg as unknown as RunsEvent);
      for (const l of this.anyEventListeners) l(msg as { event: string });
      return;
    }
    const id = typeof msg.id === "number" ? msg.id : -1;
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const error = msg.error as { message?: string } | undefined;
    if (error) p.reject(new Error(error.message ?? "Error from pi-fab"));
    else p.resolve(msg.result);
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("pi-fab closed the connection"));
    }
    this.pending.clear();
    for (const l of this.closeListeners) l();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request<T>(method: string, params?: unknown, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Connection to pi-fab is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi-fab did not answer ${method} in time`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.socket.write(`${JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}) })}\n`);
    });
  }

  hello(): Promise<BoardInfo> {
    return this.request("hello");
  }

  list(): Promise<RunSummary[]> {
    return this.request("list");
  }

  answer(params: AnswerParams): Promise<{ ok: true }> {
    return this.request("answer", params);
  }

  /** Open tickets of the board's backlog; with ticket: that one ticket, with its text */
  backlog(ticket?: string): Promise<TicketSummary[]> {
    return this.request("backlog", ticket ? { ticket } : undefined);
  }

  /** Start implement-ticket for a ticket (id, path or number), as s on the board does */
  startTicket(ticket: string): Promise<{ run: RunSummary; ticket: TicketSummary }> {
    return this.request("start_ticket", { ticket }, 15_000);
  }

  /** Write a new backlog ticket and commit it, as n on the board does */
  createTicket(params: CreateTicketParams): Promise<CreateTicketResult> {
    return this.request("create_ticket", params, 15_000);
  }

  /** Receive "runs" events; the board sends the current state right away and then on every change */
  async subscribe(listener: (e: RunsEvent) => void): Promise<void> {
    this.eventListeners.add(listener);
    await this.request("subscribe");
  }

  /** Receive every event (board, log, runs) */
  onEvent(listener: (e: { event: string }) => void): void {
    this.anyEventListeners.add(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  close(): void {
    this.socket.destroy();
    this.handleClose();
  }
}

export interface FoundBoard {
  path: string;
  info: BoardInfo;
}

/**
 * All running boards. A socket nobody listens on (left over from a crash) is removed, so it is not
 * found again.
 */
export async function findBoards(dir = socketDir()): Promise<FoundBoard[]> {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".sock"));
  } catch {
    return [];
  }
  const found = await Promise.all(
    files.map(async (f): Promise<FoundBoard | undefined> => {
      const path = join(dir, f);
      try {
        const client = await BoardClient.connect(path);
        try {
          return { path, info: await client.hello() };
        } finally {
          client.close();
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ECONNREFUSED") {
          try {
            unlinkSync(path);
          } catch {
            // removed concurrently
          }
        }
        return undefined;
      }
    }),
  );
  return found.filter((b): b is FoundBoard => b !== undefined);
}
