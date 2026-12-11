import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient, findBoards } from "../src/control/client.ts";
import { type BoardInfo, PROTOCOL_VERSION, type RunSummary, boardLabels, matchesBoard, socketPath } from "../src/control/protocol.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import type { Executors } from "../src/engine/types.ts";

const roots: string[] = [];
const servers: ControlServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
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
  approve [shape=hexagon, label="Accept plan?"]
  revise [prompt="Revise"]
  start -> approve
  approve -> exit [label="[A] Accept"]
  approve -> revise [label="[R] Revise"]
  revise -> exit
}`;

/** pi that answers at once; the gate is what the tests act on */
const executors = (): Executors => ({
  async openSession() {
    return {
      async prompt() {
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

/** A board (no git) with one run waiting at the gate, served on a socket in its own directory */
async function boardWithGate() {
  const repo = tempDir("pi-fab-control-");
  const dir = tempDir("pi-fab-sock-");
  const workflow = join(repo, "gate.dot");
  writeFileSync(workflow, GATE_WORKFLOW);
  const manager = new RunManager({ repo, noGit: true, executors });
  const server = await startControlServer(manager, { path: socketPath(repo, dir) });
  servers.push(server);
  const state = await manager.createRun(workflow, "Add rate limiting", { task: "Add rate limiting" });
  await waitFor(() => manager.get(state.id)?.state.status === "waiting");
  return { manager, server, dir, runId: state.id };
}

describe("control socket", () => {
  it("serves hello and the runs with their open question", async () => {
    const { server, runId } = await boardWithGate();
    assert.equal(statSync(server.path).mode & 0o777, 0o600);
    const client = await BoardClient.connect(server.path);
    try {
      const info = await client.hello();
      assert.equal(info.protocol, PROTOCOL_VERSION);
      assert.equal(info.daemon, false);
      assert.equal(info.pid, process.pid);
      const runs = await client.list();
      assert.equal(runs.length, 1);
      const run = runs[0]!;
      assert.equal(run.id, runId);
      assert.equal(run.column, "pending");
      assert.equal(run.question?.title, "Accept plan?");
      assert.deepEqual(run.question?.options, [
        { key: "A", text: "Accept" },
        { key: "R", text: "Revise" },
      ]);
    } finally {
      client.close();
    }
  });

  it("answers a gate by shortcut, passes the note on, and pushes the change", async () => {
    const { manager, server, runId } = await boardWithGate();
    const client = await BoardClient.connect(server.path);
    const events: RunSummary[][] = [];
    try {
      await client.subscribe((e) => events.push(e.runs));
      await waitFor(() => events.length >= 1);
      assert.equal(events[0]![0]!.status, "waiting");

      await client.answer({ run: runId, choice: "a", text: "Redis optional" });
      await waitFor(() => manager.get(runId)?.state.status === "succeeded");
      const gate = manager.get(runId)!.state.history.find((s) => s.nodeId === "approve");
      assert.match(gate?.summary ?? "", /Accept/);
      assert.match(gate?.summary ?? "", /Redis optional/);
      await waitFor(() => events.at(-1)?.[0]?.status === "succeeded");
      assert.equal(events.at(-1)![0]!.question, undefined);
    } finally {
      client.close();
    }
  });

  it("answers by option text", async () => {
    const { manager, server, runId } = await boardWithGate();
    const client = await BoardClient.connect(server.path);
    try {
      await client.answer({ run: runId, choice: "revise" });
      await waitFor(() => manager.get(runId)?.state.status === "succeeded");
      assert.ok(manager.get(runId)!.state.history.some((s) => s.nodeId === "revise"));
    } finally {
      client.close();
    }
  });

  it("rejects answers that do not fit and names the options", async () => {
    const { manager, server, runId } = await boardWithGate();
    const client = await BoardClient.connect(server.path);
    try {
      await assert.rejects(client.answer({ run: runId, choice: "maybe" }), /not an option.*\[A\] Accept, \[R\] Revise/);
      await assert.rejects(client.answer({ run: runId, text: "just text" }), /needs a choice/);
      await assert.rejects(client.answer({ run: runId }), /Give a choice/);
      await assert.rejects(client.answer({ run: "nope", choice: "A" }), /No run nope/);
      await assert.rejects(client.answer({ run: runId, choice: "A", question: "old-question" }), /newer question/);
      await assert.rejects(client.request("drop_tables"), /Unknown method/);
      assert.equal(manager.get(runId)!.state.status, "waiting");

      await client.answer({ run: runId, choice: "A" });
      await waitFor(() => manager.get(runId)?.state.status === "succeeded");
      await assert.rejects(client.answer({ run: runId, choice: "A" }), /no open question/);
    } finally {
      client.close();
    }
  });

  it("finds running boards and removes sockets left over from a crash", async () => {
    const { dir, server } = await boardWithGate();
    const stale = join(dir, "crashed-0000000000.sock");
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(stale)}, () => console.log("up"))`]);
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    assert.ok(existsSync(stale));

    const boards = await findBoards(dir);
    assert.deepEqual(
      boards.map((b) => b.path),
      [server.path],
    );
    assert.ok(!existsSync(stale));
  });

  it("names a demo board demo instead of its temporary directory", async () => {
    const repo = tempDir("pi-fab-demo-");
    const dir = tempDir("pi-fab-sock-");
    const manager = new RunManager({ repo, noGit: true, executors });
    const server = await startControlServer(manager, { demo: true, path: socketPath(repo, dir) });
    servers.push(server);
    const [board] = await findBoards(dir);
    assert.equal(board?.info.repoName, "demo");
    assert.equal(board?.info.demo, true);
  });

  it("refuses a second server on a live socket, replaces a stale one, and removes it on close", async () => {
    const { manager, server } = await boardWithGate();
    await assert.rejects(startControlServer(manager, { path: server.path }), /already serves/);

    await server.close();
    assert.ok(!existsSync(server.path));

    // a leftover file (crash) is replaced
    writeFileSync(server.path, "");
    const again = await startControlServer(manager, { path: server.path });
    servers.push(again);
    const client = await BoardClient.connect(again.path);
    assert.equal((await client.list()).length, 1);
    client.close();
  });
});

describe("board names", () => {
  const board = (repo: string, extra: Partial<BoardInfo> = {}): BoardInfo => ({
    protocol: 1,
    repo,
    repoName: repo.split("/").pop()!,
    pid: 1,
    startedAt: 0,
    demo: false,
    ...extra,
  });
  const names = (boards: BoardInfo[]) => boards.map((b) => boardLabels(boards).get(b.repo));

  it("uses the repo name while it is unique", () => {
    assert.deepEqual(names([board("/u/work/api"), board("/u/work/web")]), ["api", "web"]);
  });

  it("adds parent directories until repos with the same name differ", () => {
    assert.deepEqual(names([board("/u/work/app"), board("/u/private/app"), board("/u/work/web")]), ["work/app", "private/app", "web"]);
    assert.deepEqual(names([board("/u/a/x/app"), board("/u/b/x/app")]), ["a/x/app", "b/x/app"]);
  });

  it("numbers demo boards in the order they started", () => {
    const demos = [board("/tmp/d2", { demo: true, repoName: "demo", startedAt: 2 }), board("/tmp/d1", { demo: true, repoName: "demo", startedAt: 1 })];
    assert.deepEqual(names(demos), ["demo 2", "demo"]);
  });

  it("keeps a repo called demo apart from the demo board", () => {
    assert.deepEqual(names([board("/tmp/x", { demo: true, repoName: "demo" }), board("/u/work/demo")]), ["demo", "work/demo"]);
  });

  it("matches a board by name, repo name, path or the end of the path", () => {
    const b = board("/u/work/app");
    for (const q of ["work/app", "app", "APP", "/u/work/app", "u/work/app/"]) assert.ok(matchesBoard(b, "work/app", q), q);
    for (const q of ["private/app", "ap", "", "work"]) assert.ok(!matchesBoard(b, "work/app", q), q);
  });
});
