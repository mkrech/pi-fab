// The daemon of a repo (pi-fab serve): owns its RunManager, the runners and their pi processes,
// and serves them on the repo's control socket, to the TUI (RemoteBoard) and the pi extension.
// Quitting a TUI only disconnects it; the runs keep going until the daemon stops (pi-fab stop,
// Q on the board, SIGTERM, or idle: no active run and no TUI for idleMs).

import { Backlog } from "./board/backlog.ts";
import { RunManager } from "./board/manager.ts";
import { type ControlServer, startControlServer } from "./control/server.ts";
import type { LockInfo } from "./board/lock.ts";

export const DEFAULT_IDLE_MS = 10 * 60_000;
const IDLE_CHECK_MS = 30_000;

export interface DaemonOptions {
  repo: string;
  piCommand?: string;
  worktreeDir?: string;
  /** Stop after this long without an active run and without a connected TUI; 0 = never */
  idleMs?: number;
  /** Socket path (tests); default: the repo's socket in ~/.pi-fab/boards */
  socket?: string;
  /** A RunManager to serve (tests); default: one for repo with the real executors */
  manager?: RunManager;
  log?: (message: string) => void;
}

export interface Daemon {
  readonly manager: RunManager;
  readonly control: ControlServer;
  /** Took over the lock of a crashed process with this PID */
  readonly tookOver: LockInfo | undefined;
  /** Interrupt and save the active runs, release the lock, close the socket */
  stop(reason: string): Promise<void>;
  /** Resolves once the daemon has stopped */
  readonly stopped: Promise<void>;
}

const isActive = (status: string) => status === "running" || status === "waiting";

/** Start the daemon for a repo; throws LockError when another pi-fab holds the repo */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const log = options.log ?? ((m: string) => console.error(`${new Date().toISOString()} ${m}`));
  const manager =
    options.manager ??
    new RunManager({
      repo: options.repo,
      ...(options.piCommand ? { piCommand: options.piCommand } : {}),
      ...(options.worktreeDir ? { worktreeDir: options.worktreeDir } : {}),
    });
  const tookOver = manager.lock();
  let stopping: Promise<void> | undefined;
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => (resolveStopped = resolve));
  let control: ControlServer | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const stop = (reason: string): Promise<void> => {
    stopping ??= (async () => {
      log(`stopping: ${reason}`);
      if (idleTimer) clearInterval(idleTimer);
      await manager.shutdown().catch((err: Error) => log(`shutdown: ${err.message}`));
      await control?.close().catch(() => {});
      log("stopped");
      resolveStopped();
    })();
    return stopping;
  };

  try {
    manager.loadPersisted();
    const backlog = new Backlog(manager.repo);
    control = await startControlServer(manager, {
      backlog,
      ...(options.socket ? { path: options.socket } : {}),
      daemon: { onShutdown: () => void stop("pi-fab stop") },
    });
  } catch (err) {
    manager.unlock();
    throw err;
  }
  log(`serving ${manager.repo} on ${control.path} (PID ${process.pid})`);
  // as the board did when it started: base status of finished runs, models of all workflows
  void manager.refreshBaseStatus();
  void manager.checkAllModels();

  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  if (idleMs > 0) {
    let idleSince = Date.now();
    idleTimer = setInterval(
      () => {
        const busy = control!.boardClients > 0 || manager.list().some((s) => isActive(s.status));
        if (busy) idleSince = Date.now();
        else if (Date.now() - idleSince >= idleMs) void stop(`idle for ${Math.round(idleMs / 60_000)} min`);
      },
      Math.min(IDLE_CHECK_MS, idleMs),
    );
    idleTimer.unref();
  }

  return { manager, control, tookOver, stop, stopped };
}
