import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { DaemonVersionError, RemoteBoard } from "../src/control/remote-board.ts";
import { startControlServer } from "../src/control/server.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import type { Executors } from "../src/engine/types.ts";
import { VERSION } from "../src/version.ts";

const roots: string[] = [];
const daemons: Daemon[] = [];
after(async () => {
  for (const d of daemons) await d.stop("test end");
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(d);
  return d;
}

const GATE_WORKFLOW = `digraph Gate {
  graph [goal="{{ inputs.task }}"]
  start [shape=Mdiamond]
  exit [shape=Msquare]
  work [prompt="Work on it"]
  approve [shape=hexagon, label="Accept plan?"]
  start -> work -> approve
  approve -> exit [label="[A] Accept"]
}`;

/** pi that streams a little text and is done */
const executors = (): Executors => ({
  async openSession(options) {
    return {
      async prompt() {
        for (const part of ["Reading ", "the ", "code"]) options.onLog({ kind: "text", text: part, append: true });
        return { text: "done", aborted: false };
      },
      async steer() {},
      async followUp() {},
      async abort() {},
      async close() {},
    };
  },
  async runCommand() {
    return { exitCode: 0, output: "", timedOut: false };
  },
});

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("Timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A daemon (no git, fake pi) for a repo with the gate workflow, on a socket of its own */
async function daemon(idleMs = 0) {
  const repo = tempDir("pi-fab-daemon-");
  const dir = tempDir("pi-fab-sock-");
  const workflow = join(repo, "gate.dot");
  writeFileSync(workflow, GATE_WORKFLOW);
  const manager = new RunManager({ repo, noGit: true, executors });
  const d = await startDaemon({ repo, manager, socket: socketPath(repo, dir), idleMs, log: () => {} });
  daemons.push(d);
  return { d, manager, workflow, path: d.control.path };
}

describe("daemon and RemoteBoard", () => {
  it("mirrors the runs, takes actions and streams the log of a watched run", async () => {
    const { manager, workflow, path } = await daemon();
    const board = await RemoteBoard.connect(path, { version: VERSION });
    try {
      assert.equal(board.info.daemon, true);
      const state = await board.createRun(workflow, "Add rate limiting", { task: "Add rate limiting" });
      await waitFor(() => board.get(state.id)?.state.status === "waiting");
      assert.equal(board.get(state.id)?.state.pending?.title, "Accept plan?");
      assert.deepEqual(board.list().map((s) => s.id), manager.list().map((s) => s.id));

      // checks that look at the run answer from the daemon
      assert.equal(await board.mergeBlocker(state.id), "The run is still active");
      assert.equal(await board.setBudget(state.id, "45m"), 45 * 60_000);
      await waitFor(() => board.get(state.id)?.state.budgetMs === 45 * 60_000);
      assert.equal(board.mergeTarget(state.id)?.ref, state.branch);

      // the log arrives only while watched
      assert.deepEqual(board.get(state.id)?.log, []);
      const stop = board.watch(state.id);
      const daemonLog = () => manager.get(state.id)!.log.map((e) => e.text).join("|");
      await waitFor(() => board.get(state.id)!.log.length > 0 && board.get(state.id)!.log.map((e) => e.text).join("|") === daemonLog());
      assert.match(daemonLog(), /Reading the code/);
      stop();

      assert.equal(await board.answer(state.id, { value: board.get(state.id)!.state.pending!.options[0]!.value }), true);
      await waitFor(() => board.get(state.id)?.state.status === "succeeded");
    } finally {
      board.close();
    }
  });

  it("keeps the runs going when the board disconnects", async () => {
    const { d, manager, workflow, path } = await daemon();
    const first = await RemoteBoard.connect(path);
    const state = await first.createRun(workflow, "Keep going", { task: "Keep going" });
    await waitFor(() => first.get(state.id)?.state.status === "waiting");
    first.close();
    await waitFor(() => d.control.boardClients === 0);
    assert.equal(manager.get(state.id)?.state.status, "waiting");

    const second = await RemoteBoard.connect(path);
    try {
      assert.equal(second.get(state.id)?.state.status, "waiting");
      assert.ok(await second.answer(state.id, { value: second.get(state.id)!.state.pending!.options[0]!.value }));
      await waitFor(() => second.get(state.id)?.state.status === "succeeded");
    } finally {
      second.close();
    }
  });

  it("refuses unknown calls, other versions and boards that are no daemon", async () => {
    const { path } = await daemon();
    const client = await BoardClient.connect(path);
    try {
      await assert.rejects(client.request("call", { name: "shutdown", args: [] }), /Unknown board call: shutdown/);
      await assert.rejects(client.request("call", { name: "lock" }), /Unknown board call/);
    } finally {
      client.close();
    }
    await assert.rejects(RemoteBoard.connect(path, { version: "0.0.1" }), (err) => err instanceof DaemonVersionError && /pi-fab stop/.test(err.message));

    const repo = tempDir("pi-fab-tui-");
    const server = await startControlServer(new RunManager({ repo, noGit: true, executors }), { path: socketPath(repo, tempDir("pi-fab-sock-")) });
    try {
      await assert.rejects(RemoteBoard.connect(server.path), /open in a pi-fab board without a daemon/);
      const raw = await BoardClient.connect(server.path);
      await assert.rejects(raw.request("subscribe_board"), /only served by pi-fab serve/);
      raw.close();
    } finally {
      await server.close();
    }
  });

  it("stops on request: active runs are saved as interrupted, the lock and socket are gone", async () => {
    const { d, manager, workflow, path } = await daemon();
    const board = await RemoteBoard.connect(path);
    const state = await board.createRun(workflow, "Stop me", { task: "Stop me" });
    await waitFor(() => board.get(state.id)?.state.status === "waiting");
    await board.shutdown();
    await d.stopped;
    // as saved for the next start (the cancelled runner may still change the state in memory)
    const saved = JSON.parse(readFileSync(join(manager.repo, ".board", "runs", `${state.id}.json`), "utf8")) as { status: string };
    assert.equal(saved.status, "interrupted");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(join(manager.repo, ".board", "lock")), false);
  });

  it("stops by itself when idle, but not while a board is connected", async () => {
    const { d, path } = await daemon(60);
    const board = await RemoteBoard.connect(path);
    let stopped = false;
    void d.stopped.then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(stopped, false);
    board.close();
    await waitFor(() => stopped, 2000);
  });
});

describe("pi-fab serve, status and stop", () => {
  it("serves a git repo until pi-fab stop", { timeout: 30_000 }, async () => {
    const repo = tempDir("pi-fab-serve-");
    const sockets = tempDir("pi-fab-sock-");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const env = { ...process.env, PI_FAB_SOCKET_DIR: sockets, PI_FAB_IDLE_MINUTES: "0" };
    const bin = join(import.meta.dirname, "..", "bin", "pi-fab.ts");
    const child = spawn(process.execPath, [bin, "serve", repo, "--pi", "false"], { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    await waitFor(() => /serving /.test(stderr), 15_000);

    const status = execFileSync(process.execPath, [bin, "status", repo], { env, encoding: "utf8" });
    assert.match(status, new RegExp(`pi-fab ${VERSION.replace(/\./g, "\\.")} daemon for .*PID ${child.pid}`));
    assert.match(status, /no runs/);

    execFileSync(process.execPath, [bin, "stop", repo], { env, stdio: "ignore" });
    assert.equal(await exited, 0);
    assert.match(stderr, /stopping: pi-fab stop/);
    assert.equal(existsSync(socketPath(repo, sockets)), false);
    assert.throws(() => execFileSync(process.execPath, [bin, "status", repo], { env, stdio: "pipe" }), /No pi-fab daemon runs/);
  });
});
