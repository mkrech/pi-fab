#!/usr/bin/env node
// pi-fab: Kanban TUI that runs workflows (DOT graphs) with the pi coding agent.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ProcessTerminal, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { Backlog } from "../src/board/backlog.ts";
import type { Board } from "../src/board/board.ts";
import { LockError } from "../src/board/lock.ts";
import { BOARD_DIR, RunManager } from "../src/board/manager.ts";
import { PROJECT_STACKS, type ProjectStack, type Prompter, setupRepo } from "../src/board/setup.ts";
import { BoardClient } from "../src/control/client.ts";
import { socketPath } from "../src/control/protocol.ts";
import { RemoteBoard } from "../src/control/remote-board.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import { DEFAULT_IDLE_MS, startDaemon } from "../src/daemon.ts";
import { createDemoManager } from "../src/demo.ts";
import { GitError, checkGitVersion, repoRoot } from "../src/exec/git.ts";
import { BoardApp } from "../src/tui/app.ts";
import { VERSION } from "../src/version.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

const HELP = `pi-fab – a Kanban board that runs your workflows with pi

Usage:
  pi-fab [repo]            open the board for a git repo (default: current directory). The runs
                           live in the repo's daemon, which starts on demand: q only closes the
                           board and the runs keep going; Q on the board stops the daemon
  pi-fab --demo            board with a backlog and simulated runs (no pi, no tokens)
  pi-fab serve [repo]      run the repo's daemon in the foreground (log on stderr)
  pi-fab stop [repo]       stop the repo's daemon: active runs are saved as interrupted
  pi-fab status [repo]     is a daemon running for the repo, and which runs does it have
  pi-fab check <file…>     validate workflow files
  pi-fab init [dir]        set up a repo step by step: create it if needed (git init, first
                           commit), copy the example workflows to .board/workflows/, create
                           .board/check.sh, show it and commit .board/
    -y, --yes              take every default without asking
    --node, --python, --plain
                           project skeleton when init creates a new repo (default: asks, plain)

Daemon: it serves the runs on a socket in ~/.pi-fab/boards (PI_FAB_SOCKET_DIR), to the board and
to the pi extension of this package, logs to .board/daemon.log, and stops after
PI_FAB_IDLE_MINUTES (default ${DEFAULT_IDLE_MS / 60_000}, 0 = never) without an active run and without an open board.

Options:
  --pi <command>             pi command (default: pi, or PI_FAB_PI)
  --worktrees <dir>          directory for the worktrees of new runs, absolute or relative to the
                             repo (default: next to the repo, or PI_FAB_WORKTREES)
  --no-daemon                runs live in the board's process and end when it quits (as before
                             0.6; also PI_FAB_DAEMON=0). PI_FAB_CONTROL=0 implies it and turns
                             the control socket off
  -h, --help                 this help
`;

/**
 * Remove every `--name value` / `--name=value` from args and return the last value (later
 * occurrences win, as usual for CLI options). Values must not start with "-".
 */
function takeOption(args: string[], name: string): string | undefined {
  let result: string | undefined;
  for (;;) {
    const i = args.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (i === -1) return result;
    const arg = args[i]!;
    const inline = arg.startsWith(`${name}=`);
    const value = inline ? arg.slice(name.length + 1) : args[i + 1];
    if (!value || value.startsWith("-")) throw new Error(`${name} needs a value`);
    args.splice(i, inline ? 1 : 2);
    result = value;
  }
}

function check(files: string[]): number {
  if (files.length === 0) {
    console.error("Please specify at least one workflow file.");
    return 2;
  }
  let failed = false;
  for (const file of files) {
    const { workflow, diagnostics } = loadWorkflowFile(file);
    const errors = diagnostics.filter((d) => d.level === "error");
    const status = errors.length > 0 ? "✗" : "✓";
    const summary = workflow ? `${workflow.name}, ${workflow.nodes.size} nodes, ${workflow.edges.length} edges` : "unreadable";
    console.log(`${status} ${file} (${summary})`);
    for (const d of diagnostics) console.log(`  ${d.level === "error" ? "error" : "warning"}${d.line ? ` line ${d.line}` : ""}: ${d.message}`);
    if (errors.length > 0) failed = true;
  }
  return failed ? 1 : 0;
}

/** Questions on the terminal; an empty answer takes the default */
function terminalPrompter(): Prompter {
  const ask = async (question: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  return {
    async confirm(question, defaultYes) {
      for (;;) {
        const answer = (await ask(`  ? ${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `)).toLowerCase();
        if (answer === "") return defaultYes;
        if (["y", "yes", "j", "ja"].includes(answer)) return true;
        if (["n", "no", "nein"].includes(answer)) return false;
      }
    },
    async choose(question, options, defaultOption) {
      for (;;) {
        const list = options.map((o, i) => `${i + 1}) ${o}${o === defaultOption ? " (default)" : ""}`).join("  ");
        const answer = await ask(`  ? ${question}\n    ${list}: `);
        if (answer === "") return defaultOption;
        const byNumber = options[Number(answer) - 1];
        if (byNumber) return byNumber;
        const byName = options.find((o) => o === answer.toLowerCase());
        if (byName) return byName;
      }
    },
  };
}

async function init(args: string[]): Promise<number> {
  let dir: string | undefined;
  let stack: ProjectStack | undefined;
  let yes = false;
  for (const arg of args) {
    if (arg === "-y" || arg === "--yes") yes = true;
    else if (arg.startsWith("--") && PROJECT_STACKS.includes(arg.slice(2) as ProjectStack)) stack = arg.slice(2) as ProjectStack;
    else if (arg.startsWith("-")) {
      console.error(`Unknown option for init: ${arg} (see pi-fab --help)`);
      return 2;
    } else if (dir === undefined) dir = arg;
    else {
      console.error(`init takes one directory, got ${dir} and ${arg}`);
      return 2;
    }
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return setupRepo({ dir: dir ?? process.cwd(), stack, yes, interactive, prompt: terminalPrompter() });
}

/** Serve the board on its control socket; the board works without it, so failures only warn */
async function startControl(manager: RunManager, demo: boolean, backlog: Backlog): Promise<ControlServer | undefined> {
  if (process.env.PI_FAB_CONTROL === "0") return undefined;
  try {
    return await startControlServer(manager, { demo, backlog });
  } catch (err) {
    console.error(`Note: control socket not available: ${(err as Error).message}`);
    return undefined;
  }
}

interface TuiSetup {
  board: Board;
  demo: boolean;
  backlog: Backlog;
  /** q, SIGTERM, SIGHUP; returns a message to print once the screen is restored */
  quit: () => Promise<string | void>;
  /** Q: stop the daemon (only for a daemon's board) */
  stop?: () => Promise<string | void>;
}

/** Show the board; returns how to leave it from outside (the daemon went away) */
function startTui(setup: TuiSetup): { exit: (message: string, code: number) => void } {
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  let leaving = false;
  const leave = (message: string | void, code: number) => {
    tui.stop();
    if (message) console.error(message);
    process.exit(code);
  };
  const finish = async (action: () => Promise<string | void>) => {
    if (leaving) return;
    leaving = true;
    try {
      leave(await action(), 0);
    } catch (err) {
      leave(`pi-fab: ${(err as Error).message}`, 1);
    }
  };
  const app = new BoardApp({
    manager: setup.board,
    tui,
    terminal,
    demo: setup.demo,
    backlog: setup.backlog,
    onQuit: () => void finish(setup.quit),
    ...(setup.stop ? { onStop: () => void finish(setup.stop!) } : {}),
  });
  tui.setLayoutRoot(new VStack([{ component: app, basis: 0, grow: 1, minSize: 1 }]));
  tui.setFocus(app);
  if (!setup.demo) app.offerResume();
  setup.board.subscribe(() => tui.requestRender());
  setInterval(() => tui.requestRender(), 200).unref();
  process.on("SIGTERM", () => void finish(setup.quit));
  process.on("SIGHUP", () => void finish(setup.quit));
  tui.start();
  return {
    exit(message, code) {
      if (leaving) return;
      leaving = true;
      leave(message, code);
    },
  };
}

/** The board in this process: its runs end when it quits (demo, --no-daemon) */
async function runLocalTui(manager: RunManager, demo: boolean): Promise<void> {
  // one backlog for the board and the control socket
  const backlog = new Backlog(manager.repo, { noGit: demo });
  const control = await startControl(manager, demo, backlog);
  startTui({
    board: manager,
    demo,
    backlog,
    quit: async () => {
      await manager.shutdown().catch(() => {});
      await control?.close().catch(() => {});
    },
  });
}

const activeRuns = (board: Board) => board.list().filter((r) => r.status === "running" || r.status === "waiting").length;

/** The board of the repo's daemon: q disconnects, the runs keep going */
function runRemoteTui(board: RemoteBoard): void {
  const ui = startTui({
    board,
    demo: false,
    backlog: new Backlog(board.repo),
    quit: async () => {
      const active = activeRuns(board);
      board.close();
      if (active > 0) return `${active} run(s) keep running in the background. pi-fab opens them again; pi-fab stop ends them.`;
    },
    stop: async () => {
      await board.shutdown();
      return "Stopped the pi-fab daemon of this repo.";
    },
  });
  board.onClose(() => ui.exit(`The pi-fab daemon of this repo stopped; see ${join(board.repo, BOARD_DIR, "daemon.log")}.`, 1));
}

const notListening = (err: unknown) => ["ENOENT", "ECONNREFUSED"].includes((err as NodeJS.ErrnoException).code ?? "");

function tail(file: string, lines: number): string {
  try {
    return readFileSync(file, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

/** Connect to the repo's daemon; start it first if none is running */
async function connectDaemon(repo: string, options: { piCommand?: string; worktreeDir?: string }): Promise<RemoteBoard> {
  const path = socketPath(repo);
  const connect = () => RemoteBoard.connect(path, { version: VERSION });
  try {
    return await connect();
  } catch (err) {
    if (!notListening(err)) throw err;
  }
  const logFile = join(repo, BOARD_DIR, "daemon.log");
  mkdirSync(dirname(logFile), { recursive: true });
  const out = openSync(logFile, "a");
  const args = [
    ...process.execArgv,
    process.argv[1]!,
    "serve",
    repo,
    ...(options.piCommand ? ["--pi", options.piCommand] : []),
    ...(options.worktreeDir ? ["--worktrees", options.worktreeDir] : []),
  ];
  // its own session: closing this terminal does not end it, nor the pi processes it starts
  const child = spawn(process.execPath, args, { cwd: repo, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  let exitCode: number | null | undefined;
  child.once("exit", (code) => (exitCode = code));
  child.unref();
  const deadline = Date.now() + 15_000;
  for (;;) {
    await delay(150);
    try {
      return await connect();
    } catch (err) {
      if (!notListening(err)) throw err;
      if (exitCode !== undefined || Date.now() > deadline) {
        const why = exitCode !== undefined ? `it exited with code ${exitCode}` : "no answer within 15 s";
        throw new Error(`The pi-fab daemon did not start (${why}). Last lines of ${logFile}:\n${tail(logFile, 10)}`);
      }
    }
  }
}

/** pi-fab serve: the daemon in the foreground, until stop, SIGTERM, ^C or idle */
async function serve(repo: string, options: { piCommand?: string; worktreeDir?: string }): Promise<number> {
  const idle = process.env.PI_FAB_IDLE_MINUTES;
  const idleMs = idle !== undefined && idle !== "" && Number.isFinite(Number(idle)) ? Number(idle) * 60_000 : DEFAULT_IDLE_MS;
  let daemon;
  try {
    daemon = await startDaemon({ repo, ...options, idleMs });
  } catch (err) {
    if (err instanceof LockError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  if (daemon.tookOver) console.error(`Note: took over orphaned lock from PID ${daemon.tookOver.pid}.`);
  // a crash too must not leave the lock behind
  process.on("exit", () => daemon.manager.unlock());
  process.on("SIGTERM", () => void daemon.stop("SIGTERM"));
  process.on("SIGINT", () => void daemon.stop("SIGINT"));
  // a closed terminal must not end the runs: that is what the daemon is for
  process.on("SIGHUP", () => {});
  await daemon.stopped;
  return 0;
}

/** A connection to the repo's daemon, or undefined (after saying so) when none runs */
async function daemonClient(repo: string): Promise<BoardClient | undefined> {
  try {
    const client = await BoardClient.connect(socketPath(repo));
    const info = await client.hello();
    if (info.daemon) return client;
    client.close();
    console.error(`${repo} is open in a pi-fab board without a daemon (pid ${info.pid}); quit it there.`);
    return undefined;
  } catch (err) {
    if (!notListening(err)) throw err;
    console.error(`No pi-fab daemon runs for ${repo}.`);
    return undefined;
  }
}

async function stopCommand(repo: string): Promise<number> {
  const client = await daemonClient(repo);
  if (!client) return 1;
  const closed = new Promise<void>((resolve) => client.onClose(resolve));
  await client.request("shutdown");
  await closed;
  console.error(`Stopped the pi-fab daemon for ${repo}.`);
  return 0;
}

async function statusCommand(repo: string): Promise<number> {
  const client = await daemonClient(repo);
  if (!client) return 1;
  try {
    const info = await client.hello();
    const runs = await client.list();
    const since = new Date(info.startedAt).toLocaleString();
    console.log(`pi-fab ${info.version ?? "?"} daemon for ${info.repo}, PID ${info.pid}, since ${since}`);
    if (info.version !== VERSION) console.log(`  this pi-fab is ${VERSION}: pi-fab stop, then pi-fab, to run it`);
    if (runs.length === 0) console.log("  no runs");
    for (const r of runs) console.log(`  ${r.id}  ${r.status.padEnd(11)} ${r.title}${r.question ? `  (waits: ${r.question.title})` : ""}`);
    return 0;
  } finally {
    client.close();
  }
}

/** The repo for a path argument, or undefined after saying why not */
async function findRepo(arg: string | undefined): Promise<string | undefined> {
  try {
    await checkGitVersion();
  } catch (err) {
    if (err instanceof GitError) {
      console.error(err.message);
      return undefined;
    }
    throw err;
  }
  try {
    return await repoRoot(resolve(arg ?? process.cwd()));
  } catch {
    console.error(`Not a git repo: ${resolve(arg ?? process.cwd())}\nTip: pi-fab init sets one up, or try pi-fab --demo`);
    return undefined;
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  let piCommand: string | undefined;
  let worktreeDir = process.env.PI_FAB_WORKTREES || undefined;
  try {
    piCommand = takeOption(args, "--pi") ?? piCommand;
    worktreeDir = takeOption(args, "--worktrees") ?? worktreeDir;
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  if (args[0] === "check") return check(args.slice(1));
  if (args[0] === "init") return init(args.slice(1));

  const noDaemon = args.includes("--no-daemon") || process.env.PI_FAB_DAEMON === "0" || process.env.PI_FAB_CONTROL === "0";
  const rest = args.filter((a) => a !== "--no-daemon");
  if (rest.includes("--demo")) {
    await runLocalTui(createDemoManager(), true);
    return -1;
  }

  const command = ["serve", "stop", "status"].includes(rest[0] ?? "") ? rest.shift() : undefined;
  if (rest.length > 1) {
    console.error(`Too many arguments: ${rest.join(" ")} (see pi-fab --help)`);
    return 2;
  }
  const repo = await findRepo(rest[0]);
  if (!repo) return 1;
  const options = { ...(piCommand ? { piCommand } : {}), ...(worktreeDir ? { worktreeDir } : {}) };
  if (command === "serve") return serve(repo, options);
  if (command === "stop") return stopCommand(repo);
  if (command === "status") return statusCommand(repo);

  if (!noDaemon) {
    runRemoteTui(await connectDaemon(repo, options));
    return -1;
  }

  const manager = new RunManager({ repo, ...options });
  try {
    const tookOver = manager.lock();
    if (tookOver) console.error(`Note: took over orphaned lock from PID ${tookOver.pid}.`);
  } catch (err) {
    if (err instanceof LockError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }
  // release the lock on unexpected exit too (crash, process.exit)
  process.on("exit", () => manager.unlock());
  manager.loadPersisted();
  // finished runs: is the base branch ahead of them, would they conflict? (cards show it)
  void manager.refreshBaseStatus();
  // the models of all workflows, once in the background: the header shows a failure, and runs are
  // refused while it lasts (c checks again)
  void manager.checkAllModels();
  await runLocalTui(manager, false);
  return -1;
}

main().then(
  (code) => {
    if (code >= 0) process.exit(code);
  },
  (err: Error) => {
    console.error(err.message);
    process.exit(1);
  },
);
