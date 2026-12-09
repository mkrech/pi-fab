// Lock per repo: only one pi-fab instance may manage a repo's .board/runs and worktrees.
// File .board/lock with process ID, host and start time. Multiple runs within one instance are
// not affected.

import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export interface LockInfo {
  pid: number;
  host: string;
  startedAt: number;
}

export class LockError extends Error {
  readonly holder: LockInfo;
  constructor(holder: LockInfo, path: string, message?: string) {
    const since = new Date(holder.startedAt).toLocaleString();
    super(
      message ??
        `pi-fab is already running for this repo (PID ${holder.pid} on ${holder.host}, since ${since}).\n` +
          `Use that instance or quit it. If it crashed, delete ${path}.`,
    );
    this.name = "LockError";
    this.holder = holder;
  }
}

export function lockPath(boardDir: string): string {
  return join(boardDir, "lock");
}

export function readLock(path: string): LockInfo | undefined {
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as Partial<LockInfo>;
    if (typeof data.pid !== "number" || typeof data.host !== "string") return undefined;
    return { pid: data.pid, host: data.host, startedAt: Number(data.startedAt) || 0 };
  } catch {
    return undefined;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** An unreadable lock this young may still be in the middle of being written */
const UNREADABLE_GRACE_MS = 2_000;

/** A takeover guard older than this is left over from a crash during a takeover */
const GUARD_STALE_MS = 10_000;

function sameHolder(a: LockInfo, b: LockInfo): boolean {
  return a.pid === b.pid && a.host === b.host && a.startedAt === b.startedAt;
}

function youngerThan(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs < ms;
  } catch {
    return false;
  }
}

export function takeoverGuardPath(lockFile: string): string {
  return `${lockFile}.takeover`;
}

/**
 * Create the takeover guard (O_EXCL). Only the instance holding it may remove an existing lock
 * file; creating a lock where none exists (wx) needs no guard. This serialises takeovers: with
 * several instances finding the same orphaned lock, a plain unlink by path could delete the
 * fresh lock another instance had just written, and more than one would believe it holds the
 * lock. Returns false if another instance is taking over right now.
 */
function tryTakeoverGuard(guard: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(guard, `${JSON.stringify({ pid: process.pid, host: hostname(), startedAt: Date.now() })}\n`, { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // a takeover takes milliseconds; an old guard is left over from a crash
      if (youngerThan(guard, GUARD_STALE_MS)) return false;
      try {
        unlinkSync(guard);
      } catch {
        // removed concurrently
      }
    }
  }
  return false;
}

/**
 * Remove the lock file if, read again under the guard, it still is the stale lock seen before
 * (`stale`; undefined = unreadable). Returns true if it was removed.
 */
function removeStaleLockGuarded(path: string, stale: LockInfo | undefined): boolean {
  const current = readLock(path);
  const still = stale
    ? current !== undefined && sameHolder(current, stale)
    : current === undefined && existsSync(path) && !youngerThan(path, UNREADABLE_GRACE_MS);
  if (!still) return false;
  try {
    unlinkSync(path);
  } catch {
    return false;
  }
  return true;
}

function startingError(path: string): LockError {
  return new LockError(
    { pid: 0, host: "unknown", startedAt: Date.now() },
    path,
    `Another pi-fab instance is just starting for this repo (${path} is being written or taken over). Try again in a moment.`,
  );
}

/**
 * Acquire the lock. An orphaned lock (process on this host has ended) is taken over.
 * If another host holds the lock, its state cannot be checked; it then counts as active.
 * Returns a function to release it.
 */
export function acquireLock(boardDir: string): { release: () => void; tookOver?: LockInfo } {
  const path = lockPath(boardDir);
  mkdirSync(dirname(path), { recursive: true });
  const me: LockInfo = { pid: process.pid, host: hostname(), startedAt: Date.now() };
  let tookOver: LockInfo | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // wx: fails if the file exists (atomic)
      writeFileSync(path, `${JSON.stringify(me)}\n`, { flag: "wx" });
      const release = () => {
        const current = readLock(path);
        if (current && current.pid === me.pid && current.host === me.host) {
          try {
            unlinkSync(path);
          } catch {
            // already gone
          }
        }
      };
      return tookOver ? { release, tookOver } : { release };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const holder = readLock(path);
      // unreadable and very young: another instance is probably still writing it
      if (!holder && youngerThan(path, UNREADABLE_GRACE_MS)) throw startingError(path);
      const stale = !holder || (holder.host === me.host && !processAlive(holder.pid));
      if (!stale) throw new LockError(holder, path);
      const guard = takeoverGuardPath(path);
      if (!tryTakeoverGuard(guard)) throw startingError(path);
      try {
        if (removeStaleLockGuarded(path, holder) && holder) tookOver = holder;
      } finally {
        try {
          unlinkSync(guard);
        } catch {
          // already gone
        }
      }
    }
  }
  const holder = readLock(path);
  if (holder) throw new LockError(holder, path);
  throw new Error(`Could not acquire lock ${path}`);
}
