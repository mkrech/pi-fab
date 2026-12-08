// git helpers: worktrees per run, checkpoints, diffstat, merge. All calls without a shell (execFile).

import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { DiffStat } from "../engine/types.ts";

const execFileAsync = promisify(execFile);

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

export async function git(cwd: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args.join(" ")}: ${(e.stderr || e.message).trim()}`);
  }
}

/** Oldest git that pi-board supports: mergeConflicts needs `git merge-tree --write-tree` (2.38) */
export const MIN_GIT_VERSION: readonly [number, number] = [2, 38];

/** Parse `git --version` output ("git version 2.43.0", "git version 2.39.3 (Apple Git-146)") */
export function parseGitVersion(text: string): [number, number] | undefined {
  const m = /git version (\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Throws a GitError with a clear message if git is missing or older than MIN_GIT_VERSION */
export async function checkGitVersion(): Promise<void> {
  let text: string;
  try {
    text = (await execFileAsync("git", ["--version"])).stdout;
  } catch {
    throw new GitError("git was not found in PATH");
  }
  const version = parseGitVersion(text);
  if (!version) return; // unknown format: do not block, merge errors still explain themselves
  if (!isSupportedGitVersion(version)) {
    const [minMajor, minMinor] = MIN_GIT_VERSION;
    throw new GitError(`pi-board needs git ≥ ${minMajor}.${minMinor} (for git merge-tree --write-tree), found ${version.join(".")}. Please update git.`);
  }
}

export function isSupportedGitVersion([major, minor]: readonly [number, number]): boolean {
  const [minMajor, minMinor] = MIN_GIT_VERSION;
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

export async function repoRoot(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "--show-toplevel"])).trim();
}

export async function currentBranch(repo: string): Promise<string> {
  const name = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (name === "HEAD") throw new GitError("The repo is in detached HEAD state; please check out a branch");
  return name;
}

export async function hasCommits(repo: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** No changes to tracked files; untracked files (e.g. .board/) do not interfere with a merge */
export async function isClean(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain", "--untracked-files=no"])).trim() === "";
}

/**
 * Worktree of a run: `<dir>/<repo>-run-<id>`. dir defaults to the repo's parent directory;
 * the repo name stays in the folder name, so one directory can hold runs of several repos.
 */
export function worktreePathFor(repo: string, runId: string, dir?: string): string {
  return join(dir ?? dirname(repo), `${basename(repo)}-run-${runId}`);
}

export async function createWorktree(repo: string, path: string, branch: string, base: string): Promise<void> {
  if (existsSync(path)) throw new GitError(`Path already exists: ${path}`);
  await git(repo, ["worktree", "add", "-b", branch, path, base]);
}

/** Commit all changes; false if there was nothing to commit */
export async function commitAll(cwd: string, message: string): Promise<boolean> {
  // a merge in progress (e.g. the update stopped at conflicts) is left alone: adding everything
  // would commit the conflict markers as a resolved merge; the stage resolving it commits it
  if (await mergeInProgress(cwd)) return false;
  await git(cwd, ["add", "-A"]);
  if ((await git(cwd, ["diff", "--cached", "--name-only"])).trim() === "") return false;
  await git(cwd, ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost", "commit", "-q", "--no-verify", "-m", message]);
  return true;
}

/** Is a merge in progress in the worktree (MERGE_HEAD exists)? */
export async function mergeInProgress(cwd: string): Promise<boolean> {
  try {
    await git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return true;
  } catch {
    return false;
  }
}

export function parseShortstat(text: string): DiffStat {
  const num = (re: RegExp) => Number(re.exec(text)?.[1] ?? 0);
  return {
    files: num(/(\d+) files? changed/),
    added: num(/(\d+) insertions?\(\+\)/),
    removed: num(/(\d+) deletions?\(-\)/),
  };
}

/** Diff of the worktree (including uncommitted changes) against the base branch */
export async function diffStat(worktree: string, base: string): Promise<DiffStat> {
  const mergeBase = (await git(worktree, ["merge-base", base, "HEAD"])).trim();
  // Untracked files are not counted: intent-to-add would be invasive, so only known files
  return parseShortstat(await git(worktree, ["diff", "--shortstat", mergeBase]));
}

/**
 * Does the run branch have committed changes against the base branch? What a pull/merge request
 * would contain (pr-create.sh pushes HEAD); uncommitted changes do not count.
 */
export async function hasCommittedChanges(worktree: string, base: string): Promise<boolean> {
  const mergeBase = (await git(worktree, ["merge-base", base, "HEAD"])).trim();
  try {
    await execFileAsync("git", ["diff", "--quiet", mergeBase, "HEAD"], { cwd: worktree });
    return false;
  } catch (err) {
    if ((err as { code?: number }).code === 1) return true; // --quiet: 1 = differences
    throw err;
  }
}

/** hasCommittedChanges, synchronously (for checks the TUI makes before asking) */
export function hasCommittedChangesSync(worktree: string, base: string): boolean {
  const mergeBase = execFileSync("git", ["merge-base", base, "HEAD"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
    execFileSync("git", ["diff", "--quiet", mergeBase, "HEAD"], { cwd: worktree, stdio: "ignore" });
    return false;
  } catch (err) {
    if ((err as { status?: number }).status === 1) return true; // --quiet: 1 = differences
    throw err;
  }
}

export async function diffText(worktree: string, base: string): Promise<string> {
  const mergeBase = (await git(worktree, ["merge-base", base, "HEAD"])).trim();
  return git(worktree, ["diff", "--stat", "--patch", "--no-color", mergeBase]);
}

/**
 * Merge the run branch into the base branch. Prerequisite: the base branch is checked out in the
 * main checkout and there are no pending changes.
 */
/** Files that would conflict when merging branch into base (without touching the working directory) */
export async function mergeConflicts(repo: string, base: string, branch: string): Promise<string[]> {
  try {
    await execFileAsync("git", ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, branch], { cwd: repo });
    return [];
  } catch (err) {
    // Exit code 1 = conflicts; stdout: tree OID, then the conflicting files
    const e = err as { code?: number; stdout?: string; stderr?: string; message: string };
    if (e.code === 1 && typeof e.stdout === "string" && e.stdout.trim()) {
      return e.stdout.trim().split("\n").slice(1).filter(Boolean);
    }
    throw new GitError(`git merge-tree: ${(e.stderr || e.message).trim()}`);
  }
}

/**
 * How a run branch stands against its base: how many commits of the base it lacks (0 = up to
 * date), and which files would conflict when merging it now (merge-tree, nothing is touched).
 */
export async function baseStatus(repo: string, base: string, branch: string): Promise<{ behind: number; conflicts: string[] }> {
  const behind = Number((await git(repo, ["rev-list", "--count", `${branch}..${base}`])).trim()) || 0;
  const conflicts = behind > 0 ? await mergeConflicts(repo, base, branch) : [];
  return { behind, conflicts };
}

export class MergeConflictError extends GitError {
  readonly files: string[];
  constructor(branch: string, base: string, files: string[]) {
    super(`Merge conflict between ${branch} and ${base} in: ${files.join(", ")}. Nothing changed.`);
    this.name = "MergeConflictError";
    this.files = files;
  }
}

/**
 * Untracked files in the main checkout that the branch creates relative to base. git merge would
 * not overwrite them and abort; merge-tree does not see the working directory.
 * git overwrites ignored files (.gitignore, .git/info/exclude) without asking, so they do not count.
 */
export async function untrackedCollisions(repo: string, base: string, branch: string): Promise<string[]> {
  const untracked = new Set(lines(await git(repo, ["ls-files", "--others", "--exclude-standard"])));
  if (untracked.size === 0) return [];
  const added = lines(await git(repo, ["diff", "--name-only", "--no-renames", "--diff-filter=A", base, branch]));
  return added.filter((f) => untracked.has(f));
}

function lines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter(Boolean);
}

export class UntrackedCollisionError extends GitError {
  readonly files: string[];
  constructor(files: string[]) {
    super(
      `Untracked in the repo, but the run creates them: ${files.join(", ")}. ` +
        "git would overwrite them, so nothing was changed. Please move or delete them and merge again.",
    );
    this.name = "UntrackedCollisionError";
    this.files = files;
  }
}

export async function mergeRun(repo: string, branch: string, base: string, message: string): Promise<void> {
  const head = await currentBranch(repo);
  if (head !== base) throw new GitError(`"${head}" is checked out in the repo, not the base branch "${base}"`);
  if (!(await isClean(repo))) throw new GitError("The repo has uncommitted changes to tracked files; please commit or stash them first");
  const collisions = await untrackedCollisions(repo, base, branch);
  if (collisions.length > 0) throw new UntrackedCollisionError(collisions);
  const conflicts = await mergeConflicts(repo, base, branch);
  if (conflicts.length > 0) throw new MergeConflictError(branch, base, conflicts);
  try {
    await git(repo, ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost", "merge", "--no-ff", "--no-edit", "-m", message, branch]);
  } catch (err) {
    await git(repo, ["merge", "--abort"]).catch(() => {});
    throw new GitError(`Merge failed and aborted: ${(err as Error).message}`);
  }
}

export async function headCommit(cwd: string): Promise<string> {
  return (await git(cwd, ["rev-parse", "HEAD"])).trim();
}

/** Set an annotated tag on HEAD (does not overwrite); returns the commit */
export async function tagHead(cwd: string, name: string, message: string): Promise<string> {
  await git(cwd, ["-c", "user.name=pi-board", "-c", "user.email=pi-board@localhost", "tag", "-a", name, "-m", message]);
  return headCommit(cwd);
}

/** Delete all tags with this prefix (e.g. run/<id>/) */
export async function deleteTags(repo: string, prefix: string): Promise<string[]> {
  const tags = (await git(repo, ["tag", "-l", `${prefix}*`])).split("\n").map((t) => t.trim()).filter(Boolean);
  if (tags.length > 0) await git(repo, ["tag", "-d", ...tags]);
  return tags;
}

export async function removeWorktree(repo: string, path: string, branch: string, deleteBranch: boolean): Promise<void> {
  if (existsSync(path)) await git(repo, ["worktree", "remove", "--force", path]);
  else await git(repo, ["worktree", "prune"]).catch(() => {});
  if (deleteBranch) await git(repo, ["branch", "-D", branch]).catch(() => {});
}
