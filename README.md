# pi-fab

**Your tickets go in. Reviewed, mergeable code comes out. You go to bed.**

pi-fab is a Kanban board in the terminal that runs your tickets through workflows powered by the pi coding agent. Every run gets its own git worktree and its own pi processes. You watch the cards move from Backlog to Merge, step in where a human decision is needed, and merge the result or open it as a PR. Everything else happens without you.

```
 ◆ pi-fab  ~/tmp/calc                                                                                                 1 running · 1 waiting · $0.31
 ● Backlog 2                   ● Working 1                   ● Pending 1                   ● Verify 0                    ● Merge 1
┌▶──────────────────────────┐ ┌───────────────────────────┐ ┌───────────────────────────┐   –                           ┌───────────────────────────┐
│calc-cli · 03         ☐ 0/5│ │calc #b061f6         2m 00s│ │api #43bafa          6m 00s│                               │calc #7266af         1h 04m│
│divide, with a clear error │ │02: subtract and multiply  │ │Add rate limiting to auth  │                               │04: Result formatting      │
│● ready-for-agent          │ │ImplementTicket › implement│ │Feature › approve          │                               │ImplementTicket › exit     │
│                           │ │⠧ pi · 41k tok · $0.31     │ │? Accept plan?             │                               │⚠ conflicts with main: cal…│
│           [⏎] show [s]tart│ │±0          [w]atch [s]teer│ │±0                 [a]nswer│                               │+5… [u]pdate [p]r [d]iscard│
└───────────────────────────┘ └───────────────────────────┘ └───────────────────────────┘                               └───────────────────────────┘
```

## What you get

- **A backlog that starts work.** The board reads Markdown tickets from `.scratch/<feature>/issues/`. One key starts a run for a ticket.
- **Workflows as graphs.** You describe each process as a Graphviz DOT graph: agent stages, shell checks, branches, loops, sub-workflows and human gates. Every stage can use its own model.
- **Isolated, parallel runs.** Each run works in its own worktree, so several tickets can be in progress at once without getting in each other's way.
- **You stay in control.** You can watch any run live, steer it, answer its questions, look at the diff, and merge, discard or cancel it.
- **From run to PR.** Finished runs are merged with `--no-ff` or delivered as GitHub PRs or GitLab MRs. The board waits for CI and fixes failures.
- **Built for unattended operation.** Runs have time budgets, can be resumed after a restart and are versioned (`v1`, `v2`, …). Status goes to herdr.
- **Control from pi.** The pi extension lets you check boards, answer gates and start tickets from inside a pi chat.

pi-fab follows the *dark software factory* model: humans own the specs, the gates and the verification, and the factory handles the steps in between.

### Inspired by Fabro

Workflows are Graphviz DOT graphs whose node shapes and attributes follow the conventions of [Fabro](https://docs.fabro.sh), an open-source workflow engine for coding agents. If you know Fabro, most of your workflows will look familiar. pi-fab is an independent project and not affiliated with Fabro. It runs on pi instead of Fabro's own agent and adds the Kanban board, the ticket backlog, and the PR and CI delivery. Where pi-fab intentionally differs from Fabro is listed in [docs/decisions.md](docs/decisions.md).

## Quick start

You need Node ≥ 22.18, git ≥ 2.38 (for `git merge-tree --write-tree`), and a configured pi (`pi` in PATH; another command with `--pi <command>` or `PI_FAB_PI`).

```bash
npm install -g pi-fab           # the pi-fab command
pi install npm:pi-fab           # optional: control running boards from pi, see Control from pi

pi-fab --demo                   # look around first: simulated runs, no pi, no tokens
```

The demo opens with a backlog of tickets and starts three of them itself, the way `s` does; start the ready ones with `s`, merge finished runs with `m` and watch their tickets move below `── done ──`.

### Your first project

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

On the board, `n` writes a ticket to the backlog and `s` starts a run for it; from pi you can ask for the same (see [Control from pi](#control-from-pi)). The keys are listed under [Controls](#controls).

Requirements in the repo:

- at least one commit; in the main checkout, the branch you want to merge into is checked out
- workflows, specs, plans and `.board/check.sh` are **committed**: runs work in the worktree and only see committed files
- checks: the examples call `.board/check.sh`; without the file they fall back to `npm test` (when `package.json` exists), otherwise they fail; see [Checks](#checks)

### pi packages

pi-fab itself needs no pi extension, only a pi with at least one usable model. Its own extension lets pi control running boards, see [Control from pi](#control-from-pi). For the example workflows these packages are useful (all user-wide; `pi list` shows what is installed):

| Package | Install | Purpose | Required? |
|---|---|---|---|
| Provider of your choice, e.g. [pi-provider-kiro](https://www.npmjs.com/package/pi-provider-kiro) | `pi install npm:pi-provider-kiro` | models via Kiro (`kiro/claude-sonnet-5-5` …); without the extension, the built-in providers or your own in `~/.pi/agent/models.json` work | one provider yes, which one doesn't matter |
| [pi-subagents](https://github.com/nicobailon/pi-subagents) | `pi install npm:pi-subagents` | `subagent` tool: the simplify rounds in `implement-plan` run in parallel with three `reviewer` subagents | no, without it they run sequentially |
| [Matt Pocock's Skills](https://github.com/mattpocock/skills) | `pi install git:github.com/mattpocock/skills` | develop the spec in the pi chat (`/skill:grill-with-docs`, `/skill:to-spec`), see [From spec to code](#from-spec-to-code) | no, `create-plan-from-task` works without a spec too |

The default model and thinking level live in `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`), see [Models](#models). If a workflow restricts `pi.extensions`, the provider and subagent extensions must be in the list.

Only one pi-fab instance runs per repo (lock `.board/lock`); within it, any number of runs can run in parallel. For continuous operation or access from another machine, start pi-fab in a herdr pane.

### Where the worktrees live

By default each run gets a worktree next to the repo (`../<repo>-run-<id>`). To keep the parent directory clean, choose another directory with `--worktrees <dir>` or the environment variable `PI_FAB_WORKTREES` (the option wins):

```bash
pi-fab ~/my-repo --worktrees ~/worktrees           # ~/worktrees/my-repo-run-<id>
PI_FAB_WORKTREES=.worktrees pi-fab ~/my-repo         # inside the repo
```

Relative paths are relative to the repo; `--worktrees=<dir>` works too. A directory inside the repo is added to the repo's `info/exclude` (for `.` the pattern `/<repo>-run-*/`), so it does not appear as untracked. The setting applies to new runs; existing runs keep their worktree.

## Controls

| Key | Effect |
|---|---|
| `←→` `↑↓` (or `hjkl`) | select column and card (the first column is the [backlog](#backlog)) |
| `n` | new ticket in the [backlog](#backlog): title, what to build, criteria (separated by `;`), blocked by, feature; `⏎` creates and commits it, `ctrl+s` also starts it |
| `N` | new run without a ticket: choose workflow (`←→`), enter task and further fields (e.g. `spec` for `create-plan`, `plan` for `implement-plan`); `esc` cancels |
| `s` on a ticket | start a run for it (see [Backlog](#backlog)) |
| `⏎` | details: execution path, stage outputs, gate answers (✎ = with note); on a ticket in the backlog: the ticket |
| `w` / `s` | watch: live stream from pi. Input is sent with `⏎` as steer, toggled with `tab` as follow-up |
| `a` | answer an open question (human gate or dialog of a pi extension), optionally with a note via `tab` |
| `D` | diff of the run against the base |
| `m` | merge a successfully finished run (`--no-ff`), remove worktree and branch; if the base branch moved since the run started, it offers `u` first; on conflicts, or if the run creates a file that is unversioned in the repo (e.g. an old `.board/check.sh`), nothing is changed |
| `u` | update a finished run with its base branch: merge the base in, an agent resolves conflicts, checks and review run again, see [Updating a run](#updating-a-run) |
| `p` | deliver a successfully finished run as a pull/merge request instead of `m`: push, open the request, wait for CI ⇄ fix CI; also tries a failed delivery again. See [Pull requests](#pull-and-merge-requests) |
| `d` | discard a finished run (deletes worktree and branch); on a delivered run whose ticket is resolved: finish it (`✓ delivered`, see [Pull requests](#pull-and-merge-requests)) |
| `t` in the backlog | show all done tickets, or only the last 20 again |
| `x` | cancel a running run (worktree is kept) |
| `/` | filter cards and tickets |
| `r` | resume an interrupted or cancelled run at the current node |
| `f` | finish: stop after the running version (soft stop; `x` cancels immediately) |
| `b` | change the time budget, absolute (`45m`) or relative (`+15m`) |
| `c` | check the workflows' models again (after renewing a login; the board checks them once when it starts) |
| `q` | quit; active runs are cancelled after confirmation and shown as "interrupted" on the next start |

In the answer dialog, details, diff and ticket view: `⇧↑↓` and `ctrl+u/d` scroll half a page (`ctrl+u/d` not while typing a note), `PgUp`/`PgDn` a page; diff and ticket view also `space`/`b` and `g`/`G` (top/bottom). Agent responses (plans, reviews) show as Markdown; command output stays plain text.

If a command node fails and its output contains a line `FAIL: …`, `ERROR: …` or `Fehler: …`, the card shows that line instead of just `exit 1`.

When the board starts, it sends one tiny prompt to each model its workflows use (repo and bundled ones, each model once, in the background), so an expired login, a quota or an unknown model ID shows in the header (`✗ kiro/…: 403 Forbidden  c check again`). While a model failed, a new run checks again first and is refused if it still fails, before a worktree is created; `c` checks again by hand, e.g. after renewing a login. Runs themselves start without a check. If a model call fails during a run (e.g. `403 Forbidden` from the provider), the stage fails after its retries and the run stops with the provider's error, instead of the empty answer counting as done and the checks failing until a visit limit.

### Updating a run

Runs started from the same base branch may change the same files, e.g. tickets 02, 03 and 04 that all extend the table ticket 01 created. Once one of them is merged, the others are behind the base, and merging them could conflict or break what landed. The board checks every finished run against the base after each merge (git merge-tree, nothing is touched):

| Card | Meaning |
|---|---|
| `⚠ main moved (+2): update first` | the base has new commits; merging would work, but the run's checks and review did not see them |
| `⚠ conflicts with main: calc/cli.py` | merging now would conflict in these files |

`u` (or `m` on such a run, which asks first) runs `lib/update.dot` in the run's worktree: merge the base in (a merge, not a rebase, so checkpoints and version tags stay), on conflicts an agent resolves them keeping both sides' behaviour (it reads the run's task and the commits that landed), a script checks that no conflict markers are left and commits the merge, then the checks with fix loop and a review that the run's change still works and nothing from the base was lost. The run goes back through Verify into Merge; `D` shows the diff including the merge, `m` merges it. If the update fails (e.g. the conflict could not be resolved in three rounds), the run fails with the merge left in its worktree: resolve it there by hand and `m`, or `u` again, which starts afresh. Runs with versions merge their last version as it was and are not updated; delivered runs are updated on the forge. The repo's `.board/workflows/lib/update.dot` overrides the bundled one.

### Resuming after a restart

If pi-fab is quit or crashes while runs are active, it offers to resume them on the next start; individually, use `r` on the card (also for runs cancelled with `x`). It continues at the interrupted node, in the same worktree, with stored visits and context:

| Node | Resume |
|---|---|
| Human gate | question is asked again |
| Command | is run again |
| Agent without thread, prompt | starts fresh with preamble |
| Agent in thread (`thread_id` + `fidelity="full"`) | stored pi session is reopened (`pi --session`) and gets "New since your last stage"; if missing, a new session with a detailed summary |

The interrupted visit does not count twice against `max_visits`. The workflow is reloaded on resume; if the current node no longer exists, the run fails with a message.

Costs are shown as pi reports them. If a provider supplies no prices (e.g. Kiro or a custom gateway without prices in `models.json`), it shows "cost ?" or `+?` in the total.

### Status in the terminal (Herdr)

pi-fab reports the board as one program to terminals that support the Program Status Protocol (OSC 7501), such as the [Herdr](https://herdr.dev) desktop app, which lists it with its agents and sorts the ones that need you to the top:

| Board | Status | Terminal title |
|---|---|---|
| a run waits at a gate or a question | `blocked` ("needs you"), message `Gate: <run>` | `pi-fab · Gate: <run>`, with several `pi-fab · <n> gates: <run>, …` |
| a run failed during this session, as long as it stays failed: until you discard it with `d` (a failed delivery also until you retry it with `p` or merge with `m`) | `blocked`, message `Failed: <run>` (Herdr knows no error state), also while other runs are running | `pi-fab · Failed: <run>`, with several `pi-fab · <n> failed: <run>, …` |
| runs are running | `working` | `pi-fab · <run>` or `pi-fab · <n> runs` |
| a run succeeded and nothing else is going on | `done` (the terminal turns it into idle once you look; Herdr plays its sound) | `pi-fab` |
| nothing to do, also after runs you cancelled | `idle` | `pi-fab` |

Runs that had already failed or succeeded when pi-fab started are no news. The status goes only to terminals that answer the protocol's query, and is cleared when pi-fab quits. `PI_PROGRAM_STATUS=0` turns the status off, `=1` forces it on; the terminal title is set either way.

### Control from pi

A running pi-fab can be read and answered from any pi session on the same machine, for example with the board in an upper pane and pi below it. The package includes a pi extension for this:

```bash
pi install npm:pi-fab        # once, user-wide (from a checkout: pi install ./pi-fab; to try it: pi -e ./pi-fab/extension/pi-fab.ts)
```

| In pi | Effect |
|---|---|
| footer | `◆ <repo>: 2 running · 1 waiting` for the running boards |
| notification | every new question: `pi-fab <repo> #<run> waits: Accept plan? (<title>)` |
| `/board [repo]` | one line per run of the running boards, waiting runs first with their question, then the [backlog](#backlog) (● = startable) |
| tool `board_status` | the same for the model, with the backlog; with `run` the full context of a question (e.g. the plan), with `ticket` one ticket in full |
| tool `board_answer` | answer a run's open question: `choice` (shortcut or option text) and/or `text` (free text, or a note along with the choice) |
| tool `board_start_ticket` | start a run for a ready ticket (`calc/03`, `03` or its path), like `s` on the board; pi asks you to confirm first |
| tool `board_create_ticket` | add a ticket to the backlog, like `n` on the board: title, what to build, acceptance criteria, blockers (numbers), feature; pi-fab writes the format, takes the next number and commits only that file; pi asks you to confirm first |

Boards are named after their repo; repos with the same name get as many parent directories as it takes (`work/app`, `private/app`), demo boards are `demo`, `demo 2`, … The tools' `board` parameter takes that name, the repo name or the path. A run id that exists on two boards is not answered until you name the board.

So you can write in the chat "accept the plan of the React Router run, note: routes first" or "start the next free ticket". The model only answers gates and starts tickets you asked for, and a ticket starts only after you confirm it in pi. The answer reaches the board at once, the same as `a` on the card.

Each board serves its runs on a Unix socket in `~/.pi-fab/boards/` (directory `0700`, socket `0600`; another directory with `PI_FAB_SOCKET_DIR`, off with `PI_FAB_CONTROL=0`). The socket exists while the board runs; a socket left behind by a crash is removed by the next board or client. The pi sessions pi-fab starts for its runs do not load the extension's tools.

## Backlog

The first column shows the repo's tickets: Markdown files in `.scratch/<feature>/issues/<NN>-<slug>.md`, as [Matt Pocock's](https://github.com/mattpocock/skills) `/to-tickets` writes them for the local tracker (`/setup-matt-pocock-skills`, "Local markdown"). pi-fab reads each file's `# NN: Title`, the `Blocked by:` line (numbers or titles, `None`) and the `Status:` line, plain or bold, and counts the acceptance criteria (`- [ ]` / `- [x]`).

| Card | Meaning |
|---|---|
| `● ready-for-agent` | nothing blocks it, ready to be worked on |
| `◌ ready-for-human`, `needs-info`, … | open, but not for an agent now |
| `⛔ blocked by 01, 02` (gray) | a ticket it depends on is still open |

`s` on a ready ticket starts a run for it: the new-run dialog opens with the workflow `implement-ticket`, the ticket's title as task and its path in the field `ticket`; `⏎` starts it, or choose another workflow with `←→` (fields of the same name keep the values). `implement-ticket` has no gate: implement (reads the ticket, spec and blocking tickets, ticks the criteria it met), checks with fix loop, review against the acceptance criteria, then a script sets the ticket's `Status:` to `resolved`, in the run's branch. The ticket card shows the run (`▶ run #… · running`) while it is on the board. The approval is the merge: with `m` the resolved ticket reaches the main branch and frees the tickets it blocked. Discarding the run with `d` leaves the ticket open. `s` refuses tickets that are blocked, not ready-for-agent, not committed, or already have a run.

`n` creates a ticket on the board in the same format, at the next free number of its feature: the selected ticket's feature, else the folder whose tickets changed last, else `.scratch/backlog/`; `←→` in the Feature field goes through the existing ones, a new name makes a new folder. The board commits only that file (`git commit --only`, with your git author), so other changes in the main checkout stay as they are; while a merge or rebase is in progress there, it writes the file but does not commit it. Criteria and blockers are optional; longer text can be added to the Markdown file afterwards, the board reads it again.

From pi, ask for a ticket in your own words ("add a ticket: pow command, depends on 02"): the tool `board_create_ticket` fills in title, what to build, acceptance criteria and blockers, shows the ticket for you to confirm, and the running board writes and commits it exactly as `n` does. Several dependent tickets are created in order, each naming the numbers of the earlier ones as blockers. Tickets from Matt Pocock's `/to-tickets` land in the same place; commit them before a run.

Tickets with `Status: resolved`, `done`, `closed` or `wontfix` are done: they no longer block others and move to the bottom of the backlog below a line `── done ──`, on flat cards (number, status, title), dimmed with `✓ resolved` (`✗ wontfix`), the most recently committed first. The backlog shows the last 20 of them (header `Backlog 3 ✓20`: three open, 20 done shown); `t` shows all of them or the recent ones again. They can be read with `⏎`, not started. Ready tickets come first, then waiting ones, then blocked ones, each by feature and number. `⏎` shows a ticket as Markdown with its blockers, `/` filters tickets too. A card marked "not committed" is new or changed in the main checkout: runs work in worktrees and see only committed files, so commit tickets before working on them. The board reads the files again every two seconds.

## From spec to code

For larger tasks, the examples separate planning from implementation. In between you approve plan and checks:

```
Spec in the pi chat      Plan run                          Approval          Implementation run
(optional)               create-plan / -from-task          D to read, m      implement-plan
grill-with-docs ──▶ spec.md ──▶ plan.md + .board/*.sh ──▶ in main ──▶ Code, tests ──▶ m
to-spec
```

1. **Spec (optional):** in the pi chat `/skill:grill-with-docs` and `/skill:to-spec`, with a local tracker (`/skill:setup-matt-pocock-skills`, "Local markdown"). Result: `.scratch/<feature>/spec.md`. Commit it.
2. **Plan:** `n` → `create-plan`, field `spec` = path relative to the repo (e.g. `.scratch/<feature>/spec.md`). Without a spec: `create-plan-from-task` with a description in the task field. Result: `plan.md` and missing checks (`.board/build.sh`, `.board/check.sh`, `.board/lint.sh`, if a linter runs).
3. **Approval:** card in Merge, read plan and checks with `D`, accept with `m`. The merge is the approval; `d` discards the plan.
4. **Implementation:** `n` → `implement-plan`, field `plan` = path to `plan.md`. Review the result after the run with `D`, merge with `m`.

For small tasks without a plan, `quick` or `feature` suffice (they plan themselves, with a gate).

## Workflows

Workflows are `.dot` files in `.board/workflows/` (`.fabro`, the extension of earlier versions, is read too). pi-fab re-reads them on every `N` (and `s` on a ticket); active runs keep their graph. The bundled examples appear in the dialog with "(example)", but only as long as the repo has no file with the same name; `pi-fab init` copies them along with `prompts/` and `scripts/` into the repo, where you can adapt them. Workflows are [Graphviz DOT](https://graphviz.org/doc/info/lang.html) graphs (`digraph`), so any DOT tool can draw them, e.g. `dot -Tsvg feature.dot -o feature.svg`. Node shapes and attributes follow [Fabro's conventions](https://docs.fabro.sh/reference/dot-language), with a few pi-fab extensions (marked "pi-fab" below):

```dot
digraph Quick {
    graph [goal="{{ inputs.task }}", max_node_visits=4]
    start [shape=Mdiamond]
    exit  [shape=Msquare]

    subgraph cluster_impl {
        label = "Implementation"
        node [thread_id="impl", fidelity="full"]
        implement [prompt="Implement: {{ goal }}"]
        fix       [prompt="The checks are failing. Fix the root cause."]
    }
    checks [script="@scripts/check.sh"]

    start -> implement -> checks
    checks -> exit [condition="outcome=succeeded"]
    checks -> fix
    fix -> checks
}
```

| In the workflow | In pi-fab |
|---|---|
| `box` (agent) | pi with tools in the worktree |
| `tab` (prompt) | pi with `--no-tools`, own session |
| `parallelogram` / `script=` | shell in the worktree, exit code 0 = `succeeded` |
| `hexagon` (human) | Pending card; options from edge labels (`[A] Approve`), `freeform=true` for free text |
| `diamond` (conditional) | evaluates `condition=` |
| `house` + `stack.child_workflow="file.dot"` | sub-workflow: runs another workflow inside this run; see [Sub-workflows](#sub-workflows) |
| `thread_id` + `fidelity="full"` | one pi session across several nodes; follow-up nodes get "New since your last stage" (e.g. the check output) |
| `model_stylesheet`, `model`, `provider`, `reasoning_effort` | `--model`, `--provider`, `--thinking`; see [Models](#models) |
| `output_schema="routing"` | routing JSON at the end of the response, with correction rounds; on command nodes the last JSON line of the output. If the command fails (exit ≠ 0), the JSON can still choose the edge (`preferred_next_label`, `suggested_next_ids`, `context_updates`), the outcome stays `failed` |
| `max_visits`, `max_node_visits`, `max_retries`, `on_failure`, `retry_target`, `goal_gate`, `timeout` | limits, retries and failure routing per node or graph |
| `{{ goal }}`, `{{ inputs.X }}` | placeholders; every `inputs.X` except `task` becomes its own field in the "New Run" dialog |
| `prompt="@file.md"`, `script="@file.sh"` | file relative to the workflow file, read in at load time; in scripts, placeholders are shell-quoted, so write them without quotes (`spec={{ inputs.spec }}`, not `"{{ inputs.spec }}"`); `pi-fab check` warns about quoted ones |
| `phase="plan"`, `"work"`, `"verify"` (pi-fab) | column while the node runs: `plan` and `work` in Working, `verify` in Verify; from the first `verify` the card stays in Verify, except for `plan`. Without it: command nodes are `verify`, all others `work` |
| `pull_request=true` on the graph (pi-fab) | after a successful run, deliver it as a pull/merge request automatically; see [Pull requests](#pull-and-merge-requests) |
| `delivery=true` on the graph (pi-fab) | marks a sub-workflow as a delivery as PR/MR, like `lib/deliver-pr.dot`; a workflow that contains one delivers itself, so `pull_request=true` does not deliver it again |
| `update=true` on the graph (pi-fab) | marks `lib/update.dot`, the building block for `u`; see [Updating a run](#updating-a-run) |

Command nodes and pi see the environment variables `PI_FAB=1`, `PI_FAB_RUN_ID`, `PI_FAB_TITLE`, `PI_FAB_BRANCH` and `PI_FAB_BASE_BRANCH`. Because pi-fab commits a checkpoint after every stage, a plain `git diff` is usually empty; the changes of a run are shown by `git diff "$PI_FAB_BASE_BRANCH"...HEAD`.

Bundled in `examples/workflows/`:

| Workflow | Flow | Fields |
|---|---|---|
| `quick` | implement → checks ⇄ fix | task |
| `bugfix` | diagnose → Gate → repair → checks ⇄ again | task |
| `feature` | plan → Gate → implement → checks ⇄ fix → review (Approve/Changes) | task |
| `create-plan` | check_spec → write_plan ⇄ check_plan; writes `plan.md` next to the spec, creates missing checks, changes no code | task, `spec` |
| `create-plan-from-task` | write_plan ⇄ check_plan; like `create-plan` but from the description in the task field, plan under `.scratch/<short-name>/plan.md` | task |
| `implement-plan` | toolchain → preflight compile → preflight lint ⇄ fix → implement (TDD) → simplify ×2 → verify ⇄ fixup; port of [Fabro's implement-plan](https://github.com/fabro-sh/fabro/tree/main/.fabro/workflows/implement-plan), deviations in the file header | task, `plan` |
| `versions` | next → checks ⇄ fix (green = version vN) → audit → next version until the goal is reached, budget is used up or stop (`f`); see [below](#versions-and-time-budget) | task |
| `goal` | work ⇄ Completion Audit (Done/Continue) → verify ⇄ fixup; from [Fabro](https://github.com/fabro-sh/fabro/tree/main/.fabro/workflows/goal), the audit runs in its own session (`#audit` in the stylesheet) | task |
| `implement-ticket` | implement → checks ⇄ fix → review against the acceptance criteria → resolve (sets the ticket's `Status:` to `resolved`); no gate, started with `s` on a [backlog](#backlog) ticket | task, `ticket` |
| `forge-pr` | `create-plan-from-task` → accept plan → `implement-plan` → push gate → `lib/deliver-pr` (PR/MR → wait for CI ⇄ fix CI), all three as sub-workflows; see [Pull requests](#pull-and-merge-requests) | task |

What the planning and implementation workflows do in detail:

- **`create-plan`** stops immediately if the spec does not exist, and suggests committed files with the same name. The plan contains a summary, files, steps with acceptance criteria, tests, checks and open points. `check_plan` requires exactly one `plan.md`, `.board/build.sh` and `.board/check.sh`; new checks must be green on the current state, existing ones stay unchanged, code must not change.
- **`create-plan-from-task`** shares prompt and check script with `create-plan`. Without a spec, nobody asks questions: the assumptions are in the plan under "Open points", read them at merge time.
- **`implement-plan`** stops right at `toolchain` without `.board/check.sh`. `.board/build.sh` and `.board/lint.sh` are optional; without them the preflight checks are skipped. `verify` first merges in the base branch (on conflicts it aborts, `fixup` resolves them), then build, lint and check. The two simplify rounds use the same prompt; which models they use is set in the stylesheet.

You can validate a workflow with `pi-fab check <file>`; errors are also shown in the "New Run" dialog, which then refuses to start. Known gaps (e.g. parallel nodes) and design decisions are in [docs/decisions.md](docs/decisions.md).

### Sub-workflows

A node with `shape=house` runs another workflow as a step. This lets you wrap an existing workflow such as `implement-plan` without copying it:

```dot
implement [shape=house, stack.child_workflow="implement-plan.dot", inputs.plan="{{ context.plan_path }}"]
```

| Attribute | Effect |
|---|---|
| `stack.child_workflow` | child workflow file, relative to this file (also `@file`); alternatively `stack.child_dot_source` with the DOT source inline |
| `inputs.NAME` | input of the child; may use `{{ inputs.X }}`, `{{ vars.X }}` and `{{ context.KEY }}`. Without it the child sees the inputs of the run |
| `manager.stop_condition` | condition checked after every stage of the child; when true the child ends early and the house node succeeds |
| `manager.max_cycles` | at most this many stages per run of the child (its start is not counted; default 1000), then the house node fails |

The child runs in the same run, worktree and branch; its stages appear as `implement/verify` on the card and in the detail view. It keeps its own graph settings (goal, `default_fidelity`, threads, `max_node_visits`, `default_max_retries`, `retry_target`, `on_failure`, stylesheet, also with placeholders, `pi.*`) and never falls back to the parent graph's; its pi sessions are never shared with the parent. Every start of the child begins fresh: visit counters, thread sessions and goal gates of an earlier run of the same child do not count (the history stays); `max_visits` on the house node limits how often the child runs (checked before each new start). Gates, retries, steer and resume work inside the child as usual. Outcome of the house node:

- **succeeded** when the child reaches its exit (after its goal gates are met) or the stop condition applies
- **failed** when a stage of the child fails without a matching edge, hits a visit limit, reaches the exit over a failed stage (e.g. `implement-plan` without `.board/check.sh`), a goal gate stays unmet (a `retry_target` at the child's start or exit means no retry) or `manager.max_cycles` is exceeded

Then the parent's edges decide, e.g. `implement -> publish [condition="outcome=succeeded"]`. An edge back to the house node starts the child again. Context changes of the child stay visible to the parent. Children can be nested up to 3 levels; cycles are rejected by `pi-fab check`.

### Pull and merge requests

Any run can be delivered as a pull request (GitHub) or merge request (GitLab) instead of a local merge. This is not a node of the workflow graph but a step after the run (switched on with `pull_request=true` or `p`): the same `quick` or `feature` run ends either with `m` or as a PR/MR. There are three ways:

- **`p` on a finished run** in the Merge column, after reviewing it with `D`. Works for successful runs of any workflow
- **`pull_request=true`** in the graph of the workflow you start: after a successful run, the delivery follows automatically, without asking. Ignored in sub-workflows and in workflows that deliver themselves (like `forge-pr`, so its "Keep local" stays local; `pi-fab check` warns)
- **as a sub-workflow** where a workflow wants it, e.g. `forge-pr` after its push gate

Not delivered, neither with `p` nor automatically: runs with versions (merge those with `m`; a PR/MR would also contain the work after the last version), runs that reached the exit after a failed stage, and runs without changes against the base branch (`pull_request=true` skips them and notes it in the log, `p` refuses them). There is no `force` for unsuccessful runs: a run that did not succeed is resumed, fixed or discarded, not delivered. The delivery runs without the run's time budget and soft stop. Requests are opened ready for review, not as drafts, and without auto-merge.

A workflow that delivers itself, like `forge-pr`, contains a sub-workflow marked with `graph [delivery=true]` (as `lib/deliver-pr.dot` is, also as an inline copy); `pull_request=true` does not deliver it a second time. This is decided from the graph, not from the path a run takes: a delivery on a branch the run did not take still counts.

All three run the building block `lib/deliver-pr.dot` in the run's worktree and branch; its stages appear as `deliver/…` on the card (in `forge-pr`, `p` uses `deliver_pr/…`, because `forge-pr` has a node `deliver` of its own). The "New Run" dialog does not list it. pi-fab uses `.board/workflows/lib/deliver-pr.dot` of the repo if it exists (`pi-fab init` copies it), otherwise the bundled one; without a usable file `p` says so before asking, and the dialog refuses workflows with `pull_request=true`. If the delivery fails, the run fails with the reason; fix the cause (e.g. `gh auth login`) and press `p` again, the delivery starts afresh and an open request of the branch is reused. As long as no request was opened, `m` still merges the run locally.

`forge-pr` plans first and implements the plan:

1. `plan`: `create-plan-from-task` writes `plan.md` and missing checks; `find_plan` puts its path into the context
2. gate "Accept plan?": `[A] Accept`, or `[R] Revise` with a note
3. `implement`: `implement-plan` with the plan from step 1
4. gate "Push and open PR/MR?": `[P] Push` continues with `deliver`, `[K] Keep local` ends the run (then `m`, or `p` later)

What `deliver-pr` does:

5. `pr`: pushes `run/<id>` to `origin` and opens the request against the base branch (title = run title, body = the run's `plan.md` if there is one); an open request of the branch is reused
6. `ci`: waits for the checks (GitHub) or the pipeline (GitLab), at most 60 minutes; red → `fix_ci` reads the logs, fixes, and it goes back to `pr`. Only a red CI goes to `fix_ci` (`ci-wait.sh` sets the label `ci_red`, edge `condition="preferred_label=ci_red"`); a missing or logged-out `gh`/`glab`, an API error or the 60-minute timeout end the run with their `FAIL:` line (on GitHub, when `gh pr checks --watch` fails, the script reads the checks again and labels only failed or canceled checks as `ci_red`). The PR/MR stays open

Prerequisites: `origin` points to GitHub or GitLab (detected from the URL; for self-hosted instances set `PI_FAB_FORGE=github` or `gitlab` in the environment of pi-fab), and `gh` or `glab` is installed and logged in (`gh auth login`, `glab auth login`). pi-fab itself handles no tokens and pushes only after the gate. A missing or logged-out CLI fails the step with a `FAIL:` line, and so do API errors once their retries are used up (`PI_FAB_CI_RETRIES`, see below); only a branch without any CI (nothing shows up within about a minute) counts as green, as do GitLab pipelines that are skipped or wait for a manual job.

Further environment variables of pi-fab for the scripts: `PR_TITLE` (title of the request instead of the run title), `PI_FAB_CI_POLL` (seconds between CI polls, default 15), `PI_FAB_CI_APPEAR` (polls of 5 s to wait for CI to show up, default 12), `PI_FAB_CI_RETRIES` (retries after a read error of the GitHub/GitLab API, e.g. "GraphQL: Something went wrong", default 3) and `PI_FAB_CI_RETRY_WAIT` (seconds between them, default 10). When the run is finished, the card shows `✓ PR <url>`; `m` is blocked, merge the request on GitHub/GitLab. A run on a [ticket](#backlog) notices the merge without asking the forge: once the main checkout is pulled and the ticket is resolved there (`implement-ticket` resolves it on the run's branch, so it arrives with the merge, a squash merge included), the card shows `✓ delivered · 01 resolved` and `d` finishes it: it removes worktree and local branch, the request and the pushed branch stay as they are. A run without a ticket is removed with `d` after the merge. The scripts are in `examples/workflows/scripts/forge/` and can be used in your own workflows: a command node with `output_schema="routing"` that sets `pr_url` in the context is all the card needs. GitLab support is tested against a fake `glab` only.

### Checks

The example workflows check with `.board/check.sh` in the run's worktree (via `scripts/check.sh`). What a project checks is thus in the repo, not in the workflow. Without the file, `npm test` still runs when `package.json` exists; otherwise the check fails with "No check configured".

Convention for `check.sh`:

- exit code non-zero if build or tests fail
- also an error if **no tests are found**, unless `PI_FAB_ALLOW_NO_TESTS=1` is set; `create-plan` sets it to check new checks on the still-empty state. Note: `python3 -m unittest` and pytest exit with code 5 when there are no tests

This is how the file is created:

- `pi-fab init` creates a template matching the detected stack (Node, Python with uv, Python, Rust, Go); an existing `check.sh` is left untouched
- `create-plan` and `create-plan-from-task` create it together with the plan if it is missing, plus `build.sh` and, if a linter runs (also via `uvx`/`npx`), `lint.sh`. This helps with an empty repo where there is nothing to detect yet. Check before merging with `D`: the agent writes the yardstick for the implementation here

The agent nodes should not modify `check.sh` afterwards. This is not enforced, so watch for it in the diff before merging.

### Versions and time budget

For "ship a small v1 early, then improve version by version":

| Attribute | Where | Effect |
|---|---|---|
| `budget="20m"` | graph | time budget of the run; counts only runtime, no pauses between interruption and resume. Changeable during the run with `b` |
| `budget_steer=true` | graph | if the budget runs out during an LLM stage (or a stop arrives), the agent is told once via steer |
| `version=true` | node | after success: commit changes, tag `run/<id>/v<n>`; no new tag if nothing changed since the last version |

Conditions can use `internal.remaining_min`, `internal.elapsed_min`, `internal.budget_exhausted`, `internal.stop_requested` and `internal.version_count`. Agents see the remaining budget and versions in the "Delivery status" block.

When merging (`m`), runs with versions take **the last published version**, not work started later; this works even if the run failed or was cancelled afterwards. The tags remain after the merge; on discard (`d`) they are deleted. Card: `v2 · ⏱12m`, detail view: budget and version list.

### Models

Which model a node gets is decided in this order (the first wins):

1. `model`, `provider`, `reasoning_effort` on the node
2. `model_stylesheet` in the graph
3. pi's default from `~/.pi/agent/settings.json` (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`)

```dot
graph [goal="{{ inputs.task }}", max_node_visits=4,
       model_stylesheet="* { model: kiro/claude-sonnet-5-5; reasoning_effort: medium; } .implementation { reasoning_effort: high; }"]
```

Selectors: `*` < shape (`box`, `tab`) < `.class` (also from subgraph labels, `"Implementation"` → `.implementation`) < `#node-id`. Models always with a provider prefix; available ones are shown by `pi --list-models`.

- Nodes in the same thread keep the model of the first node; a different model needs its own session.
- `implement-plan` sets `reasoning_effort="xhigh"` or `"max"` on its nodes; this wins over stylesheet and default. For a different level, copy the file into the repo with `pi-fab init` and change it there. High levels make runs noticeably slower and more expensive.

### pi resources per run or node

Without specifying anything, pi loads all installed extensions, skills and MCP servers in every run. This can be restricted on the graph (for all nodes) or on an individual agent or prompt node:

```dot
graph [goal="{{ inputs.task }}", pi.extensions=none, pi.mcp=false]
implement [prompt="…", pi.skills="./skills/tdd"]
review    [prompt="…", pi.extensions="builtin:mcp, ./ext/guard.ts"]
```

| Attribute | Values | pi arguments |
|---|---|---|
| `pi.extensions` | `all` (default), `none`, list of paths or `builtin:<name>` | `--no-extensions`, per entry `-e` |
| `pi.skills` | `all` (default), `none`, list of paths | `--no-skills`, per entry `--skill` |
| `pi.mcp` | `true` (default), `false` | `--no-mcp` |

Paths are relative to the worktree, i.e. to the repo. In a thread, nodes share one pi session; the setting of the first executed node applies. Note: if the provider or the subagent tool comes from an extension (e.g. `pi-provider-kiro`, `pi-subagents`), it must be listed under `pi.extensions`.

## Files in the repo

| Path | Content | in git |
|---|---|---|
| `.board/workflows/` | own workflows including `prompts/` and `scripts/` | yes |
| `.board/check.sh` | tests ([convention](#checks)) | yes |
| `.board/build.sh`, `.board/lint.sh` | optional preflight checks of `implement-plan` | yes |
| `.scratch/<feature>/spec.md`, `plan.md` | spec and plan (convention of Matt's local tracker and `create-plan`) | yes |
| `.scratch/<feature>/issues/<NN>-<slug>.md` | tickets for the [backlog](#backlog) (`/to-tickets`) | yes |
| `.board/runs/<id>.json` | state of the runs | no |
| `.board/sessions/<id>/` | pi sessions of the runs (with subagent results) | no |
| `.board/lock` | lock of the running instance | no |
| `../<repo>-run-<id>/` | worktree of a run, branch `run/<id>`; elsewhere with `--worktrees` (see [Where the worktrees live](#where-the-worktrees-live)) | own branch |
| `~/.pi-fab/boards/<repo>-<hash>.sock` | control socket of the running board, for the [pi extension](#control-from-pi) (outside the repo) | – |

pi-fab excludes the local entries (`runs/`, `sessions/`, `lock`, `lock.takeover` and a worktree directory inside the repo) via `.git/info/exclude`; the repo's `.gitignore` stays unchanged.

## Architecture

![pi-fab architecture](docs/architecture.svg)

The RunManager loads the workflow, creates the worktree and starts a `WorkflowRunner` per run. The TUI and the control socket (`src/control/`, client: the pi extension in `extension/`) both act on the same RunManager, which also reads the backlog (`src/board/backlog.ts`). The runner does not know `src/exec/`. It works only against the `Executors` interface from `engine/types.ts`, which the RunManager passes in: normally `createLocalExecutors` (pi over RPC, shell, git), in demo mode simulated executors from `src/demo.ts`.

## Development

From a checkout of this repo: `npm install`, then `node bin/pi-fab.ts` instead of `pi-fab` (or `npm link` for the command, which then runs the sources), and `pi install ./pi-fab` for the extension.

```bash
npm test                    # node --test: parser, engine, workflows, scripts and merges with real git, backlog, update, control socket, extension, TUI views
npm run typecheck           # tsc
npm run build               # tsc into dist/, for the published package (npm pack and npm publish run it)
node scripts/snapshot.ts    # render the TUI headless with demo data as text
node scripts/pi-smoke.ts    # verify the real pi RPC connection (few tokens), further pi arguments possible
node scripts/e2e.ts         # quick workflow with real pi in a throwaway repo
```

| Path | Content |
|---|---|
| `src/dot/parse.ts` | DOT parser for the supported subset |
| `src/workflow/` | loading (incl. `@file` and sub-workflows), model, validation, conditions, edge selection, stylesheet, templates, human gates, routing JSON, pi resources |
| `src/engine/runner.ts` | execution of a run |
| `src/exec/` | pi RPC client, shell, git (worktrees, merge with conflict and collision checks) |
| `src/board/` | RunManager (worktrees, state, logs, base check, model check), column mapping, lock, templates for `check.sh`, backlog (tickets, creating them) |
| `src/tui/` | board, detail, watch, diff, ticket view, dialogs, Markdown, scroll keys |
| `src/control/` | control socket: protocol, server (in the board process), client |
| `bin/pi-fab.js` | the `pi-fab` command: runs `dist/` when installed from npm (Node strips no types under `node_modules`), the sources in a checkout |
| `extension/` | pi extension: `board_status`, `board_answer`, `board_start_ticket`, `board_create_ticket`, `/board`, footer and notifications |
| `scripts/new-repo.sh` | older script version of `pi-fab init --yes` for a checkout (`scripts/new-repo.sh ~/calc --python`) |
| `examples/workflows/` | example workflows, `prompts/`, `scripts/` and the building blocks `lib/deliver-pr.dot` (delivery) and `lib/update.dot` (update with the base) |
| `docs/` | `decisions.md` (deviations from Fabro), `ideas.md` (ideas without order), `architecture.svg` |

## Security

pi runs with your normal permissions in the worktree; command nodes execute shell commands from the workflow. Both can read and write outside the worktree, e.g. in the home directory. Only start workflows you trust; a sub-workflow runs with the same rights as its parent. The delivery as PR/MR pushes to `origin` and opens requests with your `gh`/`glab` login: after `p` and its confirmation, after the push gate of `forge-pr`, or automatically in workflows with `pull_request=true`. Isolation (own VM, microVM per run) is described in [docs/ideas.md](docs/ideas.md).
