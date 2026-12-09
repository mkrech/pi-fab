// pi-fab init: set up a repo for pi-fab, step by step.
//
// 1. Is there a git repo? If not, create one (with a project skeleton for an empty directory),
//    and make sure it has a first commit.
// 2. Copy the bundled workflows to .board/workflows/ and write a template .board/check.sh.
// 3. Show check.sh, which decides whether a run's checks pass.
// 4. Commit .board/ (only .board/, other changes in the repo stay as they are).
//
// Every question has a default. With `yes` the defaults are taken without asking; without a
// terminal and without `yes`, pi-fab neither creates a repo nor commits, as before.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { checkTemplate, detectStack } from "./check-template.ts";
import { BUNDLED_WORKFLOWS } from "./manager.ts";
import { git, hasCommits } from "../exec/git.ts";

export type ProjectStack = "node" | "python" | "plain";
export const PROJECT_STACKS: readonly ProjectStack[] = ["node", "python", "plain"];

export interface Prompter {
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  choose<T extends string>(question: string, options: readonly T[], defaultOption: T): Promise<T>;
}

export interface SetupOptions {
  dir: string;
  /** project skeleton for a new, empty repo */
  stack?: ProjectStack;
  /** take every default without asking */
  yes?: boolean;
  /** questions can be asked (a terminal) */
  interactive?: boolean;
  prompt?: Prompter;
  log?: (line: string) => void;
}

/** Answers every question with its default: for --yes */
const defaults: Prompter = {
  confirm: async (_question, defaultYes) => defaultYes,
  choose: async (_question, _options, defaultOption) => defaultOption,
};

async function gitTopLevel(dir: string): Promise<string | undefined> {
  try {
    return (await git(dir, ["rev-parse", "--show-toplevel"])).trim();
  } catch {
    return undefined;
  }
}

async function hasAuthor(repo: string): Promise<boolean> {
  try {
    await git(repo, ["config", "user.name"]);
    await git(repo, ["config", "user.email"]);
    return true;
  } catch {
    return false;
  }
}

/** Commit with the configured author; pi-fab only as a fallback, without changing the config */
async function commit(repo: string, message: string, options: { paths?: string[]; allowEmpty?: boolean } = {}): Promise<void> {
  const author = (await hasAuthor(repo)) ? [] : ["-c", "user.name=pi-fab", "-c", "user.email=pi-fab@localhost"];
  const empty = options.allowEmpty ? ["--allow-empty"] : [];
  const only = options.paths ? ["--only", "--", ...options.paths] : [];
  await git(repo, [...author, "commit", "-q", "--no-verify", ...empty, "-m", message, ...only]);
}

function writeSkeleton(dir: string, stack: ProjectStack): void {
  const name = basename(dir);
  writeFileSync(join(dir, "README.md"), `# ${name}\n\nProject run with pi-fab.\n`);
  if (stack === "python") {
    writeFileSync(join(dir, ".gitignore"), "__pycache__/\n*.pyc\n.venv/\n.pytest_cache/\n");
    writeFileSync(join(dir, "pyproject.toml"), `[project]\nname = "${name}"\nversion = "0.0.0"\nrequires-python = ">=3.10"\n`);
  } else if (stack === "node") {
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    const pkg = { name, version: "0.0.0", private: true, type: "module", scripts: { test: "node --test" } };
    writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  } else {
    writeFileSync(join(dir, ".gitignore"), "");
  }
}

/** Copy the bundled workflows and write the check.sh template; existing files are left untouched */
export function installBoardFiles(repo: string, log: (line: string) => void): void {
  const target = join(repo, ".board", "workflows");
  mkdirSync(target, { recursive: true });
  let created = 0;
  let skipped = 0;
  // recursive so prompt files (prompts/…) come along
  const copyTree = (src: string, dest: string) => {
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      const from = join(src, entry.name);
      const to = join(dest, entry.name);
      if (entry.isDirectory()) {
        mkdirSync(to, { recursive: true });
        copyTree(from, to);
      } else if (existsSync(to) || existsSync(to.replace(/\.dot$/, ".fabro"))) {
        // a repo set up before the .dot extension has the same workflow as .fabro: keep that one
        skipped++;
      } else {
        copyFileSync(from, to);
        created++;
      }
    }
  };
  copyTree(BUNDLED_WORKFLOWS, target);
  log(`  .board/workflows/: ${created} file(s) created${skipped > 0 ? `, ${skipped} kept (exist already)` : ""}`);

  const checkFile = join(repo, ".board", "check.sh");
  if (existsSync(checkFile)) {
    log("  .board/check.sh: kept (exists already)");
  } else {
    const stack = detectStack(repo);
    writeFileSync(checkFile, checkTemplate(stack), { mode: 0o755 });
    log(`  .board/check.sh: created (template for ${stack === "unknown" ? "an unknown stack, adapt it" : stack})`);
  }
}

/** Returns the exit code */
export async function setupRepo(options: SetupOptions): Promise<number> {
  const log = options.log ?? ((line: string) => console.log(line));
  const canAsk = options.yes === true || options.interactive === true;
  const prompt = options.yes ? defaults : (options.prompt ?? defaults);
  const dir = resolve(options.dir);

  // ---- 1. git repo
  log("1. Git repository");
  let repo = existsSync(dir) ? await gitTopLevel(dir) : undefined;
  if (repo) {
    log(`  found: ${repo}${repo !== resolve(dir) ? ` (the repo of ${dir})` : ""}`);
    if (!(await hasCommits(repo))) {
      if (!canAsk || !(await prompt.confirm("The repo has no commit yet. Commit the files that are there as the first commit?", true))) {
        log("  pi-fab needs at least one commit. Commit something first, then run pi-fab init again.");
        return 1;
      }
      await git(repo, ["add", "-A"]);
      await commit(repo, "init", { allowEmpty: true });
      log("  created the first commit");
    }
  } else {
    if (!canAsk) {
      log(`  no git repository in ${dir}. Run pi-fab init in a terminal to create one, or pass --yes.`);
      return 1;
    }
    if (!(await prompt.confirm(`No git repository in ${dir}. Create one there?`, true))) {
      log("  nothing changed.");
      return 1;
    }
    mkdirSync(dir, { recursive: true });
    const empty = readdirSync(dir).length === 0;
    let stack: ProjectStack | undefined;
    if (empty) {
      stack = options.stack ?? (await prompt.choose("Project type for the skeleton (project file, README, .gitignore)", PROJECT_STACKS, "plain"));
    } else if (!(await prompt.confirm("The directory has files. Commit them as the first commit?", true))) {
      log("  nothing changed.");
      return 1;
    }
    await git(dir, ["init", "-q", "-b", "main"]);
    if (stack) writeSkeleton(dir, stack);
    await git(dir, ["add", "-A"]);
    await commit(dir, "init");
    repo = dir;
    log(`  created: ${dir} (branch main${stack ? `, ${stack} skeleton` : ", existing files"}, first commit)`);
  }

  // ---- 2. workflows and check.sh
  log("2. pi-fab files");
  installBoardFiles(repo, log);

  // ---- 3. check.sh
  const checkFile = join(repo, ".board", "check.sh");
  log("3. .board/check.sh: every run's checks call it; it fails without tests. Adapt it to your project:");
  log("  ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄");
  for (const line of readFileSync(checkFile, "utf8").trimEnd().split("\n")) log(`  ${line}`);
  log("  ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄");

  // ---- 4. commit .board/
  log("4. Commit");
  await git(repo, ["add", "--", ".board"]);
  const staged = (await git(repo, ["diff", "--cached", "--name-only", "--", ".board"])).trim() !== "";
  if (!staged) {
    log("  nothing new in .board/ to commit.");
  } else if (canAsk && (await prompt.confirm("Commit .board/ now? Runs only see committed files.", true))) {
    await commit(repo, "Set up pi-fab", { paths: [".board"] });
    log("  committed .board/ (only .board/, nothing else in the repo).");
  } else {
    log("  not committed. Before the first run: git add .board && git commit -m \"Set up pi-fab\"");
  }

  log("");
  log("Ready. Next:");
  log(`  pi-fab ${repo}`);
  log("      open the board (n: new ticket, N: new run)");
  log("  pi install npm:pi-fab");
  log("      optional: see and answer the board from pi");
  return 0;
}
