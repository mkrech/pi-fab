// The pi extension against real control servers, loaded with a stand-in for pi's ExtensionAPI.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/pi-board.ts";
import { RunManager } from "../src/board/manager.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";

interface Tool {
  execute(id: string, params: Record<string, unknown>): Promise<{ content: { type: string; text: string }[] }>;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-ext-")));
const sockets = join(root, "sockets");
const servers: ControlServer[] = [];
const tools: Record<string, Tool> = {};
const savedSocketDir = process.env.PI_BOARD_SOCKET_DIR;

/** A board for repo <root>/<dir>/app with one finished run of the given id (loaded from .board/runs) */
async function board(dir: string, runId: string, title: string): Promise<void> {
  const repo = join(root, dir, "app");
  mkdirSync(join(repo, ".board", "runs"), { recursive: true });
  const now = Date.now();
  const state = {
    id: runId,
    title,
    workflowPath: "x.fabro",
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
  process.env.PI_BOARD_SOCKET_DIR = sockets;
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
  if (savedSocketDir === undefined) delete process.env.PI_BOARD_SOCKET_DIR;
  else process.env.PI_BOARD_SOCKET_DIR = savedSocketDir;
  rmSync(root, { recursive: true, force: true });
});

const text = async (tool: string, params: Record<string, unknown>) => (await tools[tool]!.execute("t", params)).content[0]!.text;

describe("pi extension", () => {
  it("names repos with the same name by their parent directory", async () => {
    const out = await text("board_status", {});
    assert.match(out, /pi-board work\/app · /);
    assert.match(out, /pi-board private\/app · /);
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
    await assert.rejects(text("board_answer", { run: "abc123", choice: "A", board: "nope" }), /No running pi-board matches "nope"\. Running: .*work\/app/);
  });
});
