import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import { LockError, acquireLock, lockPath, readLock, takeoverGuardPath } from "../src/board/lock.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function boardDir(): string {
  const d = mkdtempSync(join(tmpdir(), "pi-fab-lock-"));
  dirs.push(d);
  return join(d, ".board");
}

/** PID of a process that is guaranteed to have exited */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

describe("lock per repo", () => {
  it("acquires and releases the lock", () => {
    const dir = boardDir();
    const { release, tookOver } = acquireLock(dir);
    assert.equal(tookOver, undefined);
    const info = readLock(lockPath(dir));
    assert.equal(info?.pid, process.pid);
    assert.equal(info?.host, hostname());
    release();
    assert.ok(!existsSync(lockPath(dir)));
  });

  it("refuses a second lock while the holder is alive", () => {
    const dir = boardDir();
    const first = acquireLock(dir);
    assert.throws(() => acquireLock(dir), (err: unknown) => {
      assert.ok(err instanceof LockError);
      assert.match(err.message, new RegExp(`PID ${process.pid}`));
      return true;
    });
    first.release();
  });

  it("takes over an orphaned lock", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    const stale = { pid: deadPid(), host: hostname(), startedAt: 1 };
    writeFileSync(lockPath(dir), JSON.stringify(stale));
    const { release, tookOver } = acquireLock(dir);
    assert.equal(tookOver?.pid, stale.pid);
    assert.equal(readLock(lockPath(dir))?.pid, process.pid);
    release();
  });

  it("takes over a broken lock file", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    writeFileSync(lockPath(dir), "not json");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath(dir), old, old);
    const { release } = acquireLock(dir);
    assert.equal(readLock(lockPath(dir))?.pid, process.pid);
    release();
  });

  it("respects a lock from another host", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), host: "other-host", startedAt: 1 }));
    assert.throws(() => acquireLock(dir), /other-host/);
  });

  it("does not release a foreign lock", () => {
    const dir = boardDir();
    const { release } = acquireLock(dir);
    writeFileSync(lockPath(dir), JSON.stringify({ pid: 1, host: "foreign", startedAt: 1 }));
    release();
    assert.equal(readLock(lockPath(dir))?.host, "foreign");
  });
  it("does not take over an unreadable lock that is still being written", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    writeFileSync(lockPath(dir), ""); // just created with wx, content not yet written
    assert.throws(() => acquireLock(dir), (err: unknown) => err instanceof LockError && /just starting/.test(err.message));
  });

  it("does not take over while another instance holds the takeover guard", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    const stale = { pid: deadPid(), host: hostname(), startedAt: 1 };
    writeFileSync(lockPath(dir), JSON.stringify(stale));
    writeFileSync(takeoverGuardPath(lockPath(dir)), "{}"); // another instance is taking over
    assert.throws(() => acquireLock(dir), (err: unknown) => err instanceof LockError && /just starting/.test(err.message));
    assert.deepEqual(readLock(lockPath(dir)), stale);
  });

  it("ignores a takeover guard left over from a crash", () => {
    const dir = boardDir();
    acquireLock(dir).release();
    writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), host: hostname(), startedAt: 1 }));
    const guard = takeoverGuardPath(lockPath(dir));
    writeFileSync(guard, "{}");
    const old = new Date(Date.now() - 60_000);
    utimesSync(guard, old, old);
    const { release } = acquireLock(dir);
    assert.equal(readLock(lockPath(dir))?.pid, process.pid);
    assert.deepEqual(readdirSync(dir), ["lock"]);
    release();
  });

  it("only one of several instances starting together gets an orphaned lock", { timeout: 60_000 }, async () => {
    // The old takeover (unlink by path, then wx) let 2-3 of 8 instances hold the lock at once
    const lockModule = pathToFileURL(resolve("src/board/lock.ts")).href;
    for (let round = 0; round < 5; round++) {
      const dir = boardDir();
      acquireLock(dir).release();
      writeFileSync(lockPath(dir), JSON.stringify({ pid: deadPid(), host: hostname(), startedAt: 1 }));
      const startAt = Date.now() + 700;
      const worker = `
        const { acquireLock } = await import(${JSON.stringify(lockModule)});
        while (Date.now() < ${startAt}) {}
        try {
          const { release } = acquireLock(${JSON.stringify(dir)});
          process.stdout.write("HELD");
          await new Promise((r) => setTimeout(r, 400));
          release();
        } catch { process.stdout.write("NO"); }`;
      const outputs = await Promise.all(
        Array.from({ length: 8 }, () => new Promise<string>((done) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", worker]);
          let out = "";
          child.stdout.on("data", (d) => (out += d));
          child.on("close", () => done(out));
        })),
      );
      assert.equal(outputs.filter((o) => o === "HELD").length, 1, `round ${round}: ${outputs.join(",")}`);
    }
  });
});
