import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runShell } from "../src/exec/local.ts";

// Unique sleep duration per test (20 s: long enough to notice, short enough that a
// regression fails via the per-test timeout instead of hanging the suite) so leftover processes can be found with pgrep
function marker(): string {
  return `20.${Math.floor(Math.random() * 1_000_000)}`;
}

function leftover(secs: string): number {
  try {
    return execFileSync("pgrep", ["-f", `sleep ${secs}`]).toString().trim().split("\n").filter(Boolean).length;
  } catch {
    return 0; // pgrep exits 1 when nothing matches
  }
}

async function run(script: string, opts: { timeoutMs?: number; abortAfterMs?: number }) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-fab-shell-"));
  const ac = new AbortController();
  if (opts.abortAfterMs !== undefined) setTimeout(() => ac.abort(), opts.abortAfterMs);
  const t0 = Date.now();
  const result = await runShell({
    cwd,
    script,
    language: "shell",
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    signal: ac.signal,
    onOutput: () => {},
  });
  return { result, ms: Date.now() - t0 };
}

const T = { timeout: 10_000 };

describe("runShell stops the whole command", () => {
  it("timeout ends a multi-line script and its children", T, async () => {
    const s = marker();
    const { result, ms } = await run(`echo start\nsleep ${s}\necho end`, { timeoutMs: 300 });
    assert.equal(result.timedOut, true);
    assert.ok(ms < 3000, `took ${ms} ms`);
    assert.equal(leftover(s), 0);
  });

  it("timeout ends a nested shell (like scripts/check.sh → sh .board/check.sh)", T, async () => {
    const s = marker();
    const { result, ms } = await run(`if true; then\n  sh -c 'sleep ${s}; echo inner'\n  exit $?\nfi`, { timeoutMs: 300 });
    assert.equal(result.timedOut, true);
    assert.ok(ms < 3000, `took ${ms} ms`);
    assert.equal(leftover(s), 0);
  });

  it("cancel (abort signal) ends the command promptly", T, async () => {
    const s = marker();
    const { result, ms } = await run(`echo a\nsleep ${s}\necho b`, { abortAfterMs: 300 });
    assert.equal(result.timedOut, false);
    assert.ok(ms < 3000, `took ${ms} ms`);
    assert.equal(leftover(s), 0);
  });

  it("an already aborted signal stops the command immediately", T, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-fab-shell-"));
    const ac = new AbortController();
    ac.abort();
    const t0 = Date.now();
    await runShell({ cwd, script: `sleep ${marker()}`, language: "shell", signal: ac.signal, onOutput: () => {} });
    assert.ok(Date.now() - t0 < 3000);
  });

  it("escalates to SIGKILL when the script ignores SIGTERM", T, async () => {
    const s = marker();
    const { result, ms } = await run(`trap '' TERM\nsleep ${s}`, { timeoutMs: 300 });
    assert.equal(result.timedOut, true);
    assert.ok(ms < 8000, `took ${ms} ms`);
    assert.equal(leftover(s), 0);
  });

  it("normal commands are unaffected", T, async () => {
    const { result } = await run("echo hello; exit 3", {});
    assert.equal(result.exitCode, 3);
    assert.equal(result.timedOut, false);
    assert.match(result.output, /hello/);
  });
});
