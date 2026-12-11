# Getting started

Setting up a repo for pi-fab, what it needs, and where its files go.

## Install

You need Node ≥ 22.18, git ≥ 2.38 (for `git merge-tree --write-tree`), and a configured pi (`pi` in PATH; another command with `--pi <command>` or `PI_FAB_PI`).

```bash
npm install -g pi-fab           # the pi-fab command
pi install npm:pi-fab           # optional: control running boards from pi, see Control from pi

pi-fab --demo                   # look around first: simulated runs, no pi, no tokens
```

## Your first project

```bash
pi-fab init ~/calc              # set up the repo step by step (creates it if needed)
pi-fab ~/calc                   # open the board
```

`pi-fab init` walks through the setup and asks before it changes anything:

```
1. Git repository
  ? No git repository in /Users/you/calc. Create one there? [Y/n]
  ? Project type for the skeleton (project file, README, .gitignore)
    1) node  2) python  3) plain (default): 2
  created: /Users/you/calc (branch main, python skeleton, first commit)
2. pi-fab files
  .board/workflows/: 31 file(s) created
  .board/check.sh: created (template for python)
3. .board/check.sh: every run's checks call it; it fails without tests. Adapt it to your project:
  …
4. Commit
  ? Commit .board/ now? Runs only see committed files. [Y/n]
  committed .board/ (only .board/, nothing else in the repo).
```

1. **Git repository**: uses the repo it finds, or offers to create one (`git init`, branch `main`). An empty directory gets a project skeleton (`node`, `python` or `plain`), a directory with files gets them as the first commit, and a repo without commits gets its first one.
2. **pi-fab files**: copies the example workflows to `.board/workflows/` and writes a template `.board/check.sh` for the detected stack (Node, Python, Rust, Go). Files that exist are kept, so running `init` again only adds what is missing.
3. **check.sh**: shows the template. Every run's checks call it, and it fails without tests, so adapt it to your project.
4. **Commit**: commits `.board/` and nothing else; other changes in the repo stay as they are.

`pi-fab init --yes` takes every default without asking, `--node`, `--python` or `--plain` choose the skeleton, e.g. `pi-fab init --yes --python ~/calc`. Without a terminal and without `--yes`, `init` only copies the files into an existing repo.

On the board, `n` writes a ticket to the backlog and `s` starts a run for it; from pi you can ask for the same (see [Control from pi](control-from-pi.md)). The keys are listed under [Controls](board.md#controls).

Requirements in the repo:

- at least one commit; in the main checkout, the branch you want to merge into is checked out
- workflows, specs, plans and `.board/check.sh` are **committed**: runs work in the worktree and only see committed files
- checks: the examples call `.board/check.sh`; without the file they fall back to `npm test` (when `package.json` exists), otherwise they fail; see [Checks](workflows.md#checks)

## pi packages

pi-fab itself needs no pi extension, only a pi with at least one usable model. Its own extension lets pi control running boards, see [Control from pi](control-from-pi.md). For the example workflows these packages are useful (all user-wide; `pi list` shows what is installed):

| Package | Install | Purpose | Required? |
|---|---|---|---|
| Provider of your choice, e.g. [pi-provider-kiro](https://www.npmjs.com/package/pi-provider-kiro) | `pi install npm:pi-provider-kiro` | models via Kiro (`kiro/claude-sonnet-5-5` …); without the extension, the built-in providers or your own in `~/.pi/agent/models.json` work | one provider yes, which one doesn't matter |
| [pi-subagents](https://github.com/nicobailon/pi-subagents) | `pi install npm:pi-subagents` | `subagent` tool: the simplify rounds in `implement-plan` run in parallel with three `reviewer` subagents | no, without it they run sequentially |
| [Matt Pocock's Skills](https://github.com/mattpocock/skills) | `pi install git:github.com/mattpocock/skills` | develop the spec in the pi chat (`/skill:grill-with-docs`, `/skill:to-spec`), see [From spec to code](backlog.md#from-spec-to-code) | no, `create-plan-from-task` works without a spec too |

The default model and thinking level live in `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`), see [Models](workflows.md#models). If a workflow restricts `pi.extensions`, the provider and subagent extensions must be in the list.

The runs of a repo live in one daemon per repo (lock `.board/lock`), which `pi-fab` starts on demand; within it, any number of runs can run in parallel, and closing the board leaves them running (see [Runs in the background](board.md#runs-in-the-background)). For access from another machine, start pi-fab in a herdr pane.

## Where the worktrees live

By default each run gets a worktree next to the repo (`../<repo>-run-<id>`). To keep the parent directory clean, choose another directory with `--worktrees <dir>` or the environment variable `PI_FAB_WORKTREES` (the option wins):

```bash
pi-fab ~/my-repo --worktrees ~/worktrees           # ~/worktrees/my-repo-run-<id>
PI_FAB_WORKTREES=.worktrees pi-fab ~/my-repo         # inside the repo
```

Relative paths are relative to the repo; `--worktrees=<dir>` works too. A directory inside the repo is added to the repo's `info/exclude` (for `.` the pattern `/<repo>-run-*/`), so it does not appear as untracked. The setting applies to new runs; existing runs keep their worktree.

## Files in the repo

| Path | Content | in git |
|---|---|---|
| `.board/workflows/` | own workflows including `prompts/` and `scripts/` | yes |
| `.board/check.sh` | tests ([convention](workflows.md#checks)) | yes |
| `.board/build.sh`, `.board/lint.sh` | optional preflight checks of `implement-plan` | yes |
| `.scratch/<feature>/spec.md`, `plan.md` | spec and plan (convention of Matt's local tracker and `create-plan`) | yes |
| `.scratch/<feature>/issues/<NN>-<slug>.md` | tickets for the [backlog](backlog.md) (`/to-tickets`) | yes |
| `.board/runs/<id>.json` | state of the runs | no |
| `.board/sessions/<id>/` | pi sessions of the runs (with subagent results) | no |
| `.board/lock` | lock of the repo's daemon | no |
| `.board/daemon.log` | log of the daemon | no |
| `../<repo>-run-<id>/` | worktree of a run, branch `run/<id>`; elsewhere with `--worktrees` (see [Where the worktrees live](#where-the-worktrees-live)) | own branch |
| `~/.pi-fab/boards/<repo>-<hash>.sock` | control socket of the repo's daemon, for the board and the [pi extension](control-from-pi.md) (outside the repo) | – |

pi-fab excludes the local entries (`runs/`, `sessions/`, `lock`, `lock.takeover`, `daemon.log` and a worktree directory inside the repo) via `.git/info/exclude`; the repo's `.gitignore` stays unchanged.
