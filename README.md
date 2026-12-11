# pi-fab

**Your tickets go in. Reviewed, mergeable code comes out. You go to bed.**

pi-fab is a Kanban board in the terminal that runs your tickets through workflows powered by the pi coding agent. Every run gets its own git worktree and its own pi processes. You watch the cards move from Backlog to Merge, step in where a human decision is needed, and merge the result or open it as a PR. Everything else happens without you, also after you close the board: the runs belong to a daemon per repo.

[![pi-fab demo in Herdr: the board above with a plan gate open, a pi session below that is told about the gate](https://raw.githubusercontent.com/mkrech/pi-fab/main/docs/demo.gif)](https://raw.githubusercontent.com/mkrech/pi-fab/main/docs/demo.mp4)

*`pi-fab --demo` in [Herdr](https://herdr.dev): the board above, a pi session below. The two work together: pi announces the gate "Accept plan?" and shows `demo: 3 running · 1 waiting` in its footer, and you can answer gates or start tickets from the chat ("Please start ticket 02"), see [Control from pi](https://github.com/mkrech/pi-fab/blob/main/docs/control-from-pi.md).*

## What you get

- **A backlog that starts work.** The board reads Markdown tickets from `.scratch/<feature>/issues/`. One key starts a run for a ticket.
- **Workflows as graphs.** You describe each process as a Graphviz DOT graph: agent stages, shell checks, branches, loops, sub-workflows and human gates. Every stage can use its own model.
- **Isolated, parallel runs.** Each run works in its own worktree, so several tickets can be in progress at once without getting in each other's way.
- **You stay in control.** You can watch any run live, steer it, answer its questions, look at the diff, and merge, discard or cancel it.
- **From run to PR.** Finished runs are merged with `--no-ff` or delivered as GitHub PRs or GitLab MRs. The board waits for CI and fixes failures.
- **Built for unattended operation.** Runs live in a daemon per repo and keep going when you close the board or the terminal. They have time budgets, can be resumed after a restart and are versioned (`v1`, `v2`, …). Status goes to herdr.
- **Control from pi.** The pi extension lets you check boards, answer gates and start tickets from inside a pi chat, also while no board is open; it starts the daemon of the repo pi runs in when needed.

pi-fab follows the *dark software factory* model: humans own the specs, the gates and the verification, and the factory handles the steps in between.

### Inspired by Fabro

Workflows are Graphviz DOT graphs whose node shapes and attributes follow the conventions of [Fabro](https://docs.fabro.sh), an open-source workflow engine for coding agents. If you know Fabro, most of your workflows will look familiar. pi-fab is an independent project and not affiliated with Fabro. It runs on pi instead of Fabro's own agent and adds the Kanban board, the ticket backlog, and the PR and CI delivery. Where pi-fab intentionally differs from Fabro is listed in [docs/decisions.md](https://github.com/mkrech/pi-fab/blob/main/docs/decisions.md).

## Quick start

You need Node ≥ 22.18, git ≥ 2.38 and a configured [pi](https://pi.dev) (`pi` in PATH).

```bash
npm install -g pi-fab           # the pi-fab command
pi install npm:pi-fab           # optional: control the board from pi

pi-fab --demo                   # look around first: simulated runs, no pi, no tokens
```

The demo opens with a backlog of tickets and starts three of them itself, the way `s` does; start the ready ones with `s`, merge finished runs with `m` and watch their tickets move below `── done ──`.

Then on your own repo:

```bash
pi-fab init ~/calc              # set up the repo step by step (creates it if needed)
pi-fab ~/calc                   # open the board; q closes it, the runs keep going
pi-fab status ~/calc            # the repo's daemon and its runs
pi-fab stop ~/calc              # stop the daemon (or Q on the board)
```

`pi-fab init` asks before it changes anything: it creates the repo if needed, copies the example workflows to `.board/workflows/`, writes a `.board/check.sh` for your stack and commits `.board/`. Runs work in worktrees and see only committed files, so commit tickets, specs and workflows before a run. Details in [Getting started](https://github.com/mkrech/pi-fab/blob/main/docs/getting-started.md).

The runs live in a daemon per repo, which `pi-fab` starts on demand. The board only shows them: close it or the terminal, and they keep going; `pi-fab` opens it again, from a second terminal too. The daemon stops after 10 minutes without an active run and without an open board, or with `pi-fab stop`, which saves active runs as interrupted. More in [Runs in the background](https://github.com/mkrech/pi-fab/blob/main/docs/board.md#runs-in-the-background).

## How it works

1. **Write tickets.** `n` on the board, `/to-tickets` from [Matt Pocock's skills](https://github.com/mattpocock/skills), or ask pi. They are Markdown files in `.scratch/<feature>/issues/` and show up in the backlog.
2. **Start a run.** `s` on a ready ticket runs `implement-ticket` in its own worktree: implement, checks with fix loop, review against the acceptance criteria. `N` starts any other workflow without a ticket. Close the board whenever you like; the run goes on.
3. **Step in where needed.** Gates and questions wait in Pending (`a` answers), `w` watches a run live and steers it, `D` shows its diff.
4. **Merge or deliver.** `m` merges a finished run into your branch, `p` opens it as a GitHub PR or GitLab MR and waits for CI. `implement-ticket` resolves the ticket on the run's branch, so it moves below `── done ──` once the run is merged.

| Key | Effect |
|---|---|
| `←→` `↑↓` | select column and card |
| `n` / `N` | new ticket / new run without a ticket |
| `s` | start a ticket; on a run: watch and steer |
| `⏎` | details of a run or ticket |
| `a` | answer a gate or question |
| `D` | diff of a run |
| `m` / `p` | merge / deliver as PR or MR |
| `u` | update a finished run with its base branch |
| `d` / `x` / `r` | discard / cancel / resume a run |
| `q` / `Q` | close the board, the runs keep going / stop the daemon and its runs |

All keys are in [The board](https://github.com/mkrech/pi-fab/blob/main/docs/board.md).

## Workflows

A workflow is a Graphviz DOT graph: agent stages run pi in the run's worktree, script stages run shell checks, edges branch on the outcome and loop back for fixes. This is the bundled [`implement-plan`](https://github.com/mkrech/pi-fab/blob/main/examples/workflows/implement-plan.dot), which implements a `plan.md` written by `create-plan`:

![The implement-plan workflow: preflight checks, implement, two simplify rounds, verify with a fixup loop](https://raw.githubusercontent.com/mkrech/pi-fab/main/docs/implement-plan.svg)

pi-fab ships ten such workflows (`quick`, `feature`, `bugfix`, `implement-ticket`, `forge-pr`, …); `pi-fab init` copies them into `.board/workflows/`, where you adapt them. Syntax and the full list: [Workflows](https://github.com/mkrech/pi-fab/blob/main/docs/workflows.md).

## Documentation

| | |
|---|---|
| [Getting started](https://github.com/mkrech/pi-fab/blob/main/docs/getting-started.md) | install, `pi-fab init`, requirements in the repo, pi packages, where worktrees live, files in the repo |
| [The board](https://github.com/mkrech/pi-fab/blob/main/docs/board.md) | all keys, runs in the background (daemon, `pi-fab status`/`stop`/`serve`), updating a run with its base branch, resuming after a restart, status for Herdr |
| [Backlog](https://github.com/mkrech/pi-fab/blob/main/docs/backlog.md) | ticket format, starting and creating tickets, done tickets, from spec to code |
| [Workflows](https://github.com/mkrech/pi-fab/blob/main/docs/workflows.md) | DOT syntax, bundled workflows, sub-workflows, checks, versions and time budget, models, pi resources |
| [Pull and merge requests](https://github.com/mkrech/pi-fab/blob/main/docs/pull-requests.md) | delivering runs as PR/MR, CI wait and fix, `forge-pr` |
| [Control from pi](https://github.com/mkrech/pi-fab/blob/main/docs/control-from-pi.md) | the pi extension: board status, answering gates, starting and creating tickets from a pi chat |
| [Development](https://github.com/mkrech/pi-fab/blob/main/docs/development.md) | architecture, tests, source layout |
| [Decisions](https://github.com/mkrech/pi-fab/blob/main/docs/decisions.md) | where pi-fab differs from Fabro, and why |

## Security

pi runs with your normal permissions in the worktree; command nodes execute shell commands from the workflow. Both can read and write outside the worktree, e.g. in the home directory. Only start workflows you trust; a sub-workflow runs with the same rights as its parent. The daemon's control socket (`~/.pi-fab/boards`, readable only by your user) can start and merge runs: whoever can use it can run your workflows. The delivery as PR/MR pushes to `origin` and opens requests with your `gh`/`glab` login: after `p` and its confirmation, after the push gate of `forge-pr`, or automatically in workflows with `pull_request=true`. Isolation (own VM, microVM per run) is described in [docs/ideas.md](https://github.com/mkrech/pi-fab/blob/main/docs/ideas.md).
