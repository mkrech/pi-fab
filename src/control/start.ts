// Start the daemon of a repo (pi-fab serve) as a process of its own, for the board (bin/pi-fab.ts)
// and the pi extension: in its own session, so closing the terminal or pi does not end it, nor the
// pi processes of its runs; output to .board/daemon.log. Resolves once its socket answers.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BOARD_DIR } from "../board/manager.ts";
import { socketPath } from "./protocol.ts";
import { socketAlive } from "./server.ts";

/** The pi-fab command of this package: bin/pi-fab.js, or dist/bin/pi-fab.js in the build */
export const PI_FAB_BIN = fileURLToPath(new URL("../../bin/pi-fab.js", import.meta.url));

const START_TIMEOUT_MS = 15_000;

export interface StartOptions {
  piCommand?: string;
  worktreeDir?: string;
}

/** Node for the daemon: this one, unless it is not node (e.g. a program with a bundled runtime) */
function nodeCommand(): string {
  return basename(process.execPath).startsWith("node") ? process.execPath : "node";
}

function tail(file: string, lines: number): string {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

/** Is the repo's daemon (or a board) listening on its socket? */
export function boardRunning(repo: string): Promise<boolean> {
  return socketAlive(socketPath(repo));
}

/** Start the repo's daemon unless something already serves the repo; waits until it listens */
export async function startDaemonProcess(repo: string, options: StartOptions = {}): Promise<void> {
  if (await boardRunning(repo)) return;
  const logFile = join(repo, BOARD_DIR, "daemon.log");
  mkdirSync(dirname(logFile), { recursive: true });
  const out = openSync(logFile, "a");
  const args = [
    PI_FAB_BIN,
    "serve",
    repo,
    ...(options.piCommand ? ["--pi", options.piCommand] : []),
    ...(options.worktreeDir ? ["--worktrees", options.worktreeDir] : []),
  ];
  const child = spawn(nodeCommand(), args, { cwd: repo, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  let exitCode: number | null | undefined;
  let failed: Error | undefined;
  child.once("exit", (code) => (exitCode = code));
  child.once("error", (err) => (failed = err));
  child.unref();
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    await delay(150);
    if (await boardRunning(repo)) return;
    if (failed || exitCode !== undefined || Date.now() > deadline) {
      const why = failed ? failed.message : exitCode !== undefined ? `it exited with code ${exitCode}` : `no answer within ${START_TIMEOUT_MS / 1000} s`;
      throw new Error(`The pi-fab daemon for ${repo} did not start (${why}). Last lines of ${logFile}:\n${tail(logFile, 10)}`);
    }
  }
}
