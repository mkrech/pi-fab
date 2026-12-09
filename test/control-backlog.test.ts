// The backlog over the control socket and in the pi extension: board_status shows tickets,
// board_start_ticket starts one after the user confirms. Real boards with git, fake pi.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import extension from "../extension/pi-fab.ts";
import { Backlog } from "../src/board/backlog.ts";
import { RunManager } from "../src/board/manager.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { type ControlServer, findTicket, startControlServer } from "../src/control/server.ts";
import type { Executors, RunState } from "../src/engine/types.ts";

interface Ctx {
  hasUI: boolean;
  cwd?: string;
  ui: { confirm(title: string, message: string): Promise<boolean> };
}
interface Tool {
  execute(id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: Ctx): Promise<{ content: { type: string; text: string }[] }>;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-ctl-backlog-")));
const sockets = join(root, "sockets");
const servers: ControlServer[] = [];
const managers: RunManager[] = [];
const tools: Record<string, Tool> = {};
const savedSocketDir = process.env.PI_FAB_SOCKET_DIR;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const ticket = (n: string, title: string, blockedBy: string, status = "ready-for-agent") =>
  `# ${n}: ${title}\n\n**What to build:** ${title}.\n\n**Blocked by:** ${blockedBy}\n\n**Status:** ${status}\n\n- [ ] ${title} works\n`;

/** pi that never finishes its first prompt: the run stays running, so the test can look at it */
const executors = (_run: RunState): Executors => ({
  async openSession() {
    return {
      prompt: () => new Promise(() => {}),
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

async function board(dir: string, files: Record<string, string>): Promise<{ repo: string; manager: RunManager; server: ControlServer }> {
  const repo = join(root, dir, "app");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  for (const [path, text] of Object.entries({ "README.md": "x\n", ...files })) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const manager = new RunManager({ repo, executors });
  managers.push(manager);
  const server = await startControlServer(manager, { path: socketPath(repo, sockets), backlog: new Backlog(repo) });
  servers.push(server);
  return { repo, manager, server };
}

const CALC = {
  ".scratch/calc/issues/01-add.md": ticket("01", "Add", "None"),
  ".scratch/calc/issues/02-multiply.md": ticket("02", "Multiply", "01"),
  ".scratch/calc/issues/03-readme.md": ticket("03", "Readme", "None", "ready-for-human"),
};
let work: Awaited<ReturnType<typeof board>>;
let other: Awaited<ReturnType<typeof board>>;

before(async () => {
  process.env.PI_FAB_SOCKET_DIR = sockets;
  extension({ on() {}, registerCommand() {}, registerTool: (t: Tool & { name: string }) => (tools[t.name] = t) } as never);
  work = await board("work", CALC);
  other = await board("private", { ".scratch/web/issues/01-page.md": ticket("01", "Page", "None") });
});

after(async () => {
  for (const m of managers) await m.shutdown();
  for (const s of servers) await s.close();
  if (savedSocketDir === undefined) delete process.env.PI_FAB_SOCKET_DIR;
  else process.env.PI_FAB_SOCKET_DIR = savedSocketDir;
  rmSync(root, { recursive: true, force: true });
});

const confirming = (answer: boolean, asked: string[] = [], cwd = root): Ctx => ({
  hasUI: true,
  cwd,
  ui: {
    async confirm(title, message) {
      asked.push(`${title} ${message}`);
      return answer;
    },
  },
});
const call = async (tool: string, params: Record<string, unknown>, ctx: Ctx = confirming(true)) =>
  (await tools[tool]!.execute("t", params, undefined, undefined, ctx)).content[0]!.text;

describe("findTicket", () => {
  const t = (feature: string, number: string) => ({ id: `${feature}/${number}`, feature, number, path: `.scratch/${feature}/issues/${number}-x.md` }) as never;
  it("finds by id, path, or a number only one feature has", () => {
    const all = [t("calc", "01"), t("calc", "02"), t("web", "01")];
    assert.equal((findTicket(all, "calc/02") as { id: string }).id, "calc/02");
    assert.equal((findTicket(all, ".scratch/web/issues/01-x.md") as { id: string }).id, "web/01");
    assert.equal((findTicket(all, "2") as { id: string }).id, "calc/02");
    assert.throws(() => findTicket(all, "01"), /several features: calc\/01, web\/01/);
    assert.throws(() => findTicket(all, "09"), /No ticket 09/);
  });
});

describe("backlog over the control socket", () => {
  it("lists open tickets with state, blockers and whether they can start", async () => {
    const client = await BoardClient.connect(work.server.path);
    try {
      const tickets = await client.backlog();
      assert.deepEqual(tickets.map((t) => `${t.id}:${t.state}`), ["calc/01:ready", "calc/03:waiting", "calc/02:blocked"]);
      assert.equal(tickets[0]!.startBlocker, undefined);
      assert.match(tickets[1]!.startBlocker!, /ready-for-human/);
      assert.deepEqual(tickets[2]!.blockedBy, ["01"]);
      assert.equal(tickets[0]!.text, undefined, "the list has no texts");
      const [one] = await client.backlog("calc/02");
      assert.match(one!.text!, /# 02: Multiply/);
    } finally {
      client.close();
    }
  });
});

describe("pi extension with the backlog", () => {
  it("board_status shows the backlog of each board", async () => {
    const out = await call("board_status", {});
    assert.match(out, /pi-fab work\/app[\s\S]*Backlog:[\s\S]*ticket calc\/01 Add \(ready-for-agent, startable\)/);
    assert.match(out, /ticket calc\/02 Multiply \(blocked by 01\)/);
    assert.match(out, /pi-fab private\/app[\s\S]*ticket web\/01 Page/);
  });

  it("board_status with ticket reads one ticket in full", async () => {
    const out = await call("board_status", { ticket: "calc/02" });
    assert.match(out, /^pi-fab work\/app · ticket calc\/02 Multiply \(blocked by 01\)/);
    assert.match(out, /cannot start: Ticket 02 is blocked by 01/);
    assert.match(out, /\*\*What to build:\*\* Multiply\./);
  });

  it("board_start_ticket refuses a ticket on several boards, a blocked one, and starts nothing when the user declines", async () => {
    await assert.rejects(call("board_start_ticket", { ticket: "01" }), /exists on several boards: .*work\/app \(calc\/01 Add\).*private\/app \(web\/01 Page\)|exists on several boards: .*private\/app.*work\/app/);
    await assert.rejects(call("board_start_ticket", { ticket: "calc/02" }), /blocked by 01/);
    const asked: string[] = [];
    assert.match(await call("board_start_ticket", { ticket: "calc/01" }, confirming(false, asked)), /declined/);
    assert.equal(asked.length, 1);
    assert.match(asked[0]!, /Start ticket\? work\/app: calc\/01 Add/);
    assert.equal(work.manager.list().length, 0, "no run started");
  });

  it("board_start_ticket refuses without a UI to confirm", async () => {
    await assert.rejects(call("board_start_ticket", { ticket: "calc/01" }, { hasUI: false, ui: { confirm: async () => true } }), /needs the user's confirmation/);
  });

  it("board_start_ticket starts implement-ticket after the user confirms, and the ticket shows its run", async () => {
    const out = await call("board_start_ticket", { ticket: "calc/01" });
    assert.match(out, /^Started run #\w+ for ticket calc\/01 \(Add\) on work\/app\.$/);
    const [run] = work.manager.list();
    assert.equal(run!.workflowName, "ImplementTicket");
    assert.deepEqual(run!.inputs, { task: "01: Add", ticket: ".scratch/calc/issues/01-add.md" });
    assert.equal(run!.title, "01: Add");
    assert.match(readFileSync(join(run!.worktree, ".scratch/calc/issues/01-add.md"), "utf8"), /# 01: Add/, "the worktree has the ticket");

    const status = await call("board_status", { board: "work/app" });
    assert.match(status, /ticket calc\/01 Add \(run #\w+ running\)/);
    await assert.rejects(call("board_start_ticket", { ticket: "calc/01" }), /already has run/);
    assert.equal(other.manager.list().length, 0, "the other board is untouched");
  });
});

describe("board_create_ticket", () => {
  it("asks which board when several run and pi is in none of them", async () => {
    await assert.rejects(call("board_create_ticket", { title: "Power" }), /Several pi-fab boards are running: .*Ask the user which one/);
  });

  it("writes nothing when the user declines", async () => {
    const asked: string[] = [];
    const out = await call("board_create_ticket", { title: "Power", board: "work/app", criteria: ["pow 2 3 prints 8"] }, confirming(false, asked));
    assert.match(out, /declined/);
    assert.match(asked[0]!, /^Create ticket\? work\/app\nTitle: Power\n.*\n- \[ \] pow 2 3 prints 8/s);
    assert.equal(git(work.repo, "log", "-1", "--format=%s"), "init");
  });

  it("creates and commits a ticket in the backlog's format at the next number of the feature", async () => {
    const out = await call("board_create_ticket", {
      title: "Power operation (x^y)",
      what: "Add a pow command",
      criteria: ["pow 2 3 prints 8", "negative exponents work"],
      blockedBy: ["02"],
      board: "work/app",
    });
    assert.match(out, /^Created ticket calc\/04 \(Power operation \(x\^y\)\) on work\/app: \.scratch\/calc\/issues\/04-power-operation-x-y\.md, committed; cannot start yet: Ticket 04 is blocked by 02: merge those first\.$/);
    const text = readFileSync(join(work.repo, ".scratch/calc/issues/04-power-operation-x-y.md"), "utf8");
    assert.equal(text, "# 04: Power operation (x^y)\n\n**What to build:** Add a pow command\n\n**Blocked by:** 02\n\n**Status:** ready-for-agent\n\n- [ ] pow 2 3 prints 8\n- [ ] negative exponents work\n");
    assert.equal(git(work.repo, "log", "-1", "--format=%s"), "pi-fab: add ticket calc/04: Power operation (x^y)");
    assert.match(await call("board_status", { board: "work/app" }), /ticket calc\/04 Power operation \(x\^y\) \(blocked by 02\)/);
  });

  it("takes the board pi runs in, and a new feature folder", async () => {
    const out = await call("board_create_ticket", { title: "Footer", feature: "Site Footer" }, confirming(true, [], join(other.repo, "src")));
    assert.match(out, /^Created ticket site-footer\/01 \(Footer\) on private\/app: .*committed; ready to start\.$/);
  });

  it("refuses blockers that are not ticket numbers, and a missing title", async () => {
    await assert.rejects(call("board_create_ticket", { title: "X", blockedBy: ["calc/02"], board: "work/app" }), /blockedBy takes ticket numbers/);
    await assert.rejects(call("board_create_ticket", { title: "  ", board: "work/app" }), /needs a title/);
  });

  it("refuses without a UI to confirm", async () => {
    await assert.rejects(call("board_create_ticket", { title: "X", board: "work/app" }, { hasUI: false, cwd: root, ui: { confirm: async () => true } }), /needs the user's confirmation/);
  });
});
