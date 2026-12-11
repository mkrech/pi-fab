// The pi extension against real control servers, loaded with a stand-in for pi's ExtensionAPI.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/pi-fab.ts";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { boardRunning } from "../src/control/start.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";

interface Tool {
  execute(id: string, params: Record<string, unknown>, signal?: unknown, onUpdate?: unknown, ctx?: unknown): Promise<{ content: { type: string; text: string }[] }>;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-ext-")));
const sockets = join(root, "sockets");
const servers: ControlServer[] = [];
const tools: Record<string, Tool> = {};
const savedSocketDir = process.env.PI_FAB_SOCKET_DIR;

/** A board for repo <root>/<dir>/app with one finished run of the given id (loaded from .board/runs) */
async function board(dir: string, runId: string, title: string): Promise<void> {
  const repo = join(root, dir, "app");
  mkdirSync(join(repo, ".board", "runs"), { recursive: true });
  const now = Date.now();
  const state = {
    id: runId,
    title,
    workflowPath: "x.dot",
    workflowName: "Quick",
    repo,
    repoName: "app",
    worktree: repo,
    branch: `run/${runId}`,
    baseBranch: "main",
    inputs: {},
    goal: title,
    status: "succeeded",
    verifyStarted: true,
    history: [],
    visits: {},
    context: {},
    stats: { tokens: 0, cost: 0 },
    createdAt: now,
    updatedAt: now,
  };
  writeFileSync(join(repo, ".board", "runs", `${runId}.json`), JSON.stringify(state));
  const manager = new RunManager({ repo, noGit: true });
  manager.loadPersisted();
  servers.push(await startControlServer(manager, { path: socketPath(repo, sockets) }));
}

before(async () => {
  process.env.PI_FAB_SOCKET_DIR = sockets;
  const pi = {
    on() {},
    registerCommand() {},
    registerTool(tool: Tool & { name: string }) {
      tools[tool.name] = tool;
    },
  };
  extension(pi as never);
  await board("work", "abc123", "Work run");
  await board("private", "abc123", "Private run");
});

after(async () => {
  for (const s of servers) await s.close();
  if (savedSocketDir === undefined) delete process.env.PI_FAB_SOCKET_DIR;
  else process.env.PI_FAB_SOCKET_DIR = savedSocketDir;
  rmSync(root, { recursive: true, force: true });
});

const text = async (tool: string, params: Record<string, unknown>) => (await tools[tool]!.execute("t", params)).content[0]!.text;

describe("pi extension", () => {
  it("names repos with the same name by their parent directory", async () => {
    const out = await text("board_status", {});
    assert.match(out, /pi-fab work\/app · /);
    assert.match(out, /pi-fab private\/app · /);
  });

  it("narrows board_status to the board named", async () => {
    const out = await text("board_status", { board: "private/app" });
    assert.match(out, /Private run/);
    assert.doesNotMatch(out, /Work run/);
  });

  it("refuses to answer a run id that exists on several boards and names them", async () => {
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A" }), /exists on several boards: .*work\/app \(Work run\).*private\/app \(Private run\)|exists on several boards: .*private\/app \(Private run\).*work\/app \(Work run\)/);
  });

  it("answers on the board named (here refused by that board: its run has no question)", async () => {
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A", board: "work/app" }), /Run abc123 has no open question/);
  });

  it("names the running boards when board matches none", async () => {
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A", board: "nope" }), /No running pi-fab matches "nope"\. Running: .*work\/app/);
  });
});

describe("pi extension starts the daemon of pi's repo", () => {
  const env = { idle: process.env.PI_FAB_IDLE_MINUTES, pi: process.env.PI_FAB_PI, autostart: process.env.PI_FAB_AUTOSTART };
  const started: string[] = [];
  before(() => {
    // the daemon inherits these: no idle stop during the test, no real pi for its model check
    process.env.PI_FAB_IDLE_MINUTES = "0";
    process.env.PI_FAB_PI = "false";
  });
  after(async () => {
    for (const repo of started) {
      const client = await BoardClient.connect(socketPath(repo, sockets));
      const closed = new Promise<void>((resolve) => client.onClose(resolve));
      await client.request("shutdown");
      await closed;
    }
    for (const [key, value] of [["PI_FAB_IDLE_MINUTES", env.idle], ["PI_FAB_PI", env.pi], ["PI_FAB_AUTOSTART", env.autostart]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  /** A git repo under root; with .board/ when set up for pi-fab */
  const gitRepo = (name: string, board: boolean) => {
    const repo = join(root, name);
    mkdirSync(join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    if (board) mkdirSync(join(repo, ".board"));
    return repo;
  };
  const ctx = (cwd: string, notes: string[]) => ({ cwd, hasUI: true, ui: { notify: (m: string) => notes.push(m) } });

  it("starts it once for board_status in a repo set up for pi-fab, from a subdirectory too", { timeout: 30_000 }, async () => {
    const repo = gitRepo("calc", true);
    const notes: string[] = [];
    const first = (await tools.board_status!.execute("t", {}, undefined, undefined, ctx(join(repo, "src"), notes))).content[0]!.text;
    started.push(repo);
    assert.match(first, new RegExp(`Started the pi-fab daemon for ${repo}`));
    assert.match(first, /pi-fab calc/);
    assert.deepEqual(notes, [`pi-fab: started the daemon for ${repo}`]);
    assert.equal(await boardRunning(repo), true);

    const again = (await tools.board_status!.execute("t", {}, undefined, undefined, ctx(repo, notes))).content[0]!.text;
    assert.doesNotMatch(again, /Started the pi-fab daemon/);
    assert.equal(notes.length, 1);
  });

  it("starts nothing in a repo without .board, for another board named, or with PI_FAB_AUTOSTART=0", { timeout: 30_000 }, async () => {
    const plain = gitRepo("plain", false);
    const named = gitRepo("named", true);
    const notes: string[] = [];
    await tools.board_status!.execute("t", {}, undefined, undefined, ctx(plain, notes));
    await tools.board_status!.execute("t", { board: "work/app" }, undefined, undefined, ctx(named, notes));
    process.env.PI_FAB_AUTOSTART = "0";
    try {
      await tools.board_status!.execute("t", {}, undefined, undefined, ctx(named, notes));
    } finally {
      delete process.env.PI_FAB_AUTOSTART;
    }
    assert.deepEqual(notes, []);
    assert.equal(await boardRunning(plain), false);
    assert.equal(await boardRunning(named), false);
  });
});
