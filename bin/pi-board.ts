#!/usr/bin/env node
// pi-board: Kanban TUI that runs Fabro workflows (DOT) with the pi coding agent.

import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ProcessTerminal, TuiAltScreen, VStack } from "@earendil-works/pi-tui";
import { Backlog } from "../src/board/backlog.ts";
import { LockError } from "../src/board/lock.ts";
import { checkTemplate, detectStack } from "../src/board/check-template.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "../src/board/manager.ts";
import { type ControlServer, startControlServer } from "../src/control/server.ts";
import { createDemoManager } from "../src/demo.ts";
import { GitError, checkGitVersion, repoRoot } from "../src/exec/git.ts";
import { BoardApp } from "../src/tui/app.ts";
import { loadWorkflowFile } from "../src/workflow/load.ts";

const HELP = `pi-board – run Fabro workflows with pi on a Kanban board

Usage:
  pi-board [repo]            open the board for a git repo (default: current directory)
  pi-board --demo            board with simulated runs (no pi, no tokens)
  pi-board check <file…>     validate workflow files
  pi-board init [repo]       copy example workflows to .board/workflows/, create template .board/check.sh

Control: a running board serves its runs on a socket in ~/.pi-board/boards (PI_BOARD_SOCKET_DIR),
so the pi extension of this package can show and answer them. PI_BOARD_CONTROL=0 turns it off.

Options:
  --pi <command>             pi command (default: pi, or PI_BOARD_PI)
  --worktrees <dir>          directory for the worktrees of new runs, absolute or relative to the
                             repo (default: next to the repo, or PI_BOARD_WORKTREES)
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

async function init(repoArg: string | undefined): Promise<number> {
  const repo = await repoRoot(resolve(repoArg ?? process.cwd()));
  const target = join(repo, ".board", "workflows");
  mkdirSync(target, { recursive: true });
  // recursive so prompt files (prompts/…) come along; existing files are left untouched
  const copyTree = (src: string, dest: string) => {
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, entry.name);
      const to = join(dest, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        copyTree(from, to);
      } else if (existsSync(to)) {
        console.log(`  skipped (exists): ${to}`);
      } else {
        copyFileSync(from, to);
        console.log(`  created: ${to}`);
      }
    }
  };
  copyTree(BUNDLED_WORKFLOWS, target);

  // template for the checks; an existing check.sh is left untouched
  const checkFile = join(repo, ".board", "check.sh");
  if (existsSync(checkFile)) {
    console.log(`  skipped (exists): ${checkFile}`);
  } else {
    const stack = detectStack(repo);
    writeFileSync(checkFile, checkTemplate(stack), { mode: 0o755 });
    console.log(`  created: ${checkFile} (template for ${stack === "unknown" ? "unknown stack" : stack})`);
  }
  console.log("Checks: review, adapt and commit .board/check.sh. Without the file the checks fail (exception: npm test when package.json exists).");
  return 0;
}

/** Serve the board on its control socket; the board works without it, so failures only warn */
async function startControl(manager: RunManager, demo: boolean, backlog: Backlog): Promise<ControlServer | undefined> {
  if (process.env.PI_BOARD_CONTROL === "0") return undefined;
  try {
    return await startControlServer(manager, { demo, backlog });
  } catch (err) {
    console.error(`Note: control socket not available: ${(err as Error).message}`);
    return undefined;
  }
}

async function runTui(manager: RunManager, demo: boolean): Promise<void> {
  // one backlog for the board and the control socket
  const backlog = new Backlog(manager.repo, { noGit: demo });
  const control = await startControl(manager, demo, backlog);
  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
  let quitting = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    await manager.shutdown().catch(() => {});
    await control?.close().catch(() => {});
    tui.stop();
    process.exit(0);
  };
  const app = new BoardApp({ manager, tui, terminal, demo, backlog, onQuit: () => void quit() });
  tui.setLayoutRoot(new VStack([{ component: app, basis: 0, grow: 1, minSize: 1 }]));
  tui.setFocus(app);
  if (!demo) app.offerResume();
  manager.subscribe(() => tui.requestRender());
  setInterval(() => tui.requestRender(), 200).unref();
  process.on("SIGTERM", () => void quit());
  process.on("SIGHUP", () => void quit());
  tui.start();
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    return 0;
  }
  let piCommand: string | undefined;
  let worktreeDir = process.env.PI_BOARD_WORKTREES || undefined;
  try {
    piCommand = takeOption(args, "--pi") ?? piCommand;
    worktreeDir = takeOption(args, "--worktrees") ?? worktreeDir;
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  if (args[0] === "check") return check(args.slice(1));
  if (args[0] === "init") return init(args[1]);

  if (args.includes("--demo")) {
    await runTui(createDemoManager(), true);
    return -1;
  }

  try {
    await checkGitVersion();
  } catch (err) {
    if (err instanceof GitError) {
      console.error(err.message);
      return 1;
    }
    throw err;
  }

  let repo: string;
  try {
    repo = await repoRoot(resolve(args[0] ?? process.cwd()));
  } catch {
    console.error(`Not a git repo: ${resolve(args[0] ?? process.cwd())}\nTip: git init && git commit --allow-empty -m init, or pi-board --demo`);
    return 1;
  }
  const manager = new RunManager({ repo, ...(piCommand ? { piCommand } : {}), ...(worktreeDir ? { worktreeDir } : {}) });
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
  await runTui(manager, false);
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
