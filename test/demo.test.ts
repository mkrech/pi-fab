import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { backlogTickets, isDone, loadTickets } from "../src/board/backlog.ts";
import { demoExecutors, resolveDemoTicket, seedDemoBacklog } from "../src/demo.ts";
import type { RunState } from "../src/engine/types.ts";

const dirs: string[] = [];
const tempRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fab-demo-test-"));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("demo backlog", () => {
  it("seeds done, ready, blocked and waiting tickets, and names the ones the demo starts", async () => {
    const repo = tempRepo();
    const starts = seedDemoBacklog(repo, Date.UTC(2026, 0, 10));
    const tickets = await loadTickets(repo, { noGit: true });
    assert.equal(tickets.length, 10);
    // done ones newest first, by their file times
    assert.equal(tickets.filter(isDone).length, 3);
    assert.deepEqual(backlogTickets(tickets).slice(-3).map((t) => t.id), ["cli/01", "rate-limiting/02", "rate-limiting/01"]);
    assert.equal(tickets.find((t) => t.id === "rate-limiting/04")?.state, "blocked");
    assert.equal(tickets.find((t) => t.id === "cli/05")?.state, "waiting");
    assert.deepEqual(starts.map((s) => s.path), [
      ".scratch/rate-limiting/issues/03-rate-limit-middleware-for-the-auth-endpo.md",
      ".scratch/cli/issues/02-add-verbose-flag-to-the-run-command.md",
      ".scratch/cli/issues/03-fix-config-parsing-for-nested-values.md",
    ]);
    for (const s of starts) assert.equal(tickets.find((t) => t.path === s.path)?.state, "ready");
    // tickets left for s: ready and not started by the demo
    const startable = tickets.filter((t) => t.state === "ready" && !starts.some((s) => s.path === t.path));
    assert.deepEqual(startable.map((t) => t.id), ["cli/04", "rate-limiting/05"]);
  });

  it("a merge resolves the ticket the way resolve.sh does", async () => {
    const repo = tempRepo();
    const [first] = seedDemoBacklog(repo);
    resolveDemoTicket(join(repo, first!.path));
    const text = readFileSync(join(repo, first!.path), "utf8");
    assert.match(text, /^\*\*Status:\*\* resolved$/m);
    const ticket = (await loadTickets(repo, { noGit: true })).find((t) => t.path === first!.path);
    assert.equal(ticket?.status, "resolved");
    assert.deepEqual(ticket?.criteria, { done: 2, total: 2 });
  });

  it("the resolve node answers without the simulated test output", async () => {
    const script = readFileSync(join(import.meta.dirname, "../examples/workflows/scripts/ticket/resolve.sh"), "utf8");
    const exec = demoExecutors({ inputs: { ticket: ".scratch/x/issues/01-a.md" } } as unknown as RunState);
    const result = await exec.runCommand({ cwd: "/tmp", language: "shell", script, signal: new AbortController().signal, onOutput: () => {} });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /01-a\.md: Status resolved/);
    assert.doesNotMatch(result.output, /npm test/);
  });
});
