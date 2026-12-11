# The board

Keys, updating runs with their base branch, resuming after a restart, and the status for the terminal.

## Controls

| Key | Effect |
|---|---|
| `←→` `↑↓` (or `hjkl`) | select column and card (the first column is the [backlog](backlog.md)) |
| `n` | new ticket in the [backlog](backlog.md): title, what to build, criteria (separated by `;`), blocked by, feature; `⏎` creates and commits it, `ctrl+s` also starts it |
| `N` | new run without a ticket: choose workflow (`←→`), enter task and further fields (e.g. `spec` for `create-plan`, `plan` for `implement-plan`); `esc` cancels |
| `s` on a ticket | start a run for it (see [Backlog](backlog.md)) |
| `⏎` | details: execution path, stage outputs, gate answers (✎ = with note); on a ticket in the backlog: the ticket |
| `w` / `s` | watch: live stream from pi. Input is sent with `⏎` as steer, toggled with `tab` as follow-up |
| `a` | answer an open question (human gate or dialog of a pi extension), optionally with a note via `tab` |
| `D` | diff of the run against the base |
| `m` | merge a successfully finished run (`--no-ff`), remove worktree and branch; if the base branch moved since the run started, it offers `u` first; on conflicts, or if the run creates a file that is unversioned in the repo (e.g. an old `.board/check.sh`), nothing is changed |
| `u` | update a finished run with its base branch: merge the base in, an agent resolves conflicts, checks and review run again, see [Updating a run](#updating-a-run) |
| `p` | deliver a successfully finished run as a pull/merge request instead of `m`: push, open the request, wait for CI ⇄ fix CI; also tries a failed delivery again. See [Pull requests](pull-requests.md) |
| `d` | discard a finished run (deletes worktree and branch); on a delivered run whose ticket is resolved: finish it (`✓ delivered`, see [Pull requests](pull-requests.md)) |
| `t` in the backlog | show all done tickets, or only the last 20 again |
| `x` | cancel a running run (worktree is kept) |
| `/` | filter cards and tickets |
| `r` | resume an interrupted or cancelled run at the current node |
| `f` | finish: stop after the running version (soft stop; `x` cancels immediately) |
| `b` | change the time budget, absolute (`45m`) or relative (`+15m`) |
| `c` | check the workflows' models again (after renewing a login; the board checks them once when it starts) |
| `q` | close the board; the runs keep going in the repo's daemon (see [Runs in the background](#runs-in-the-background)) |
| `Q` | stop the daemon; active runs are cancelled after confirmation and shown as "interrupted" on the next start |

In the answer dialog, details, diff and ticket view: `⇧↑↓` and `ctrl+u/d` scroll half a page (`ctrl+u/d` not while typing a note), `PgUp`/`PgDn` a page; diff and ticket view also `space`/`b` and `g`/`G` (top/bottom). Agent responses (plans, reviews) show as Markdown; command output stays plain text.

If a command node fails and its output contains a line `FAIL: …`, `ERROR: …` or `Fehler: …`, the card shows that line instead of just `exit 1`.

When the board starts, it sends one tiny prompt to each model its workflows use (repo and bundled ones, each model once, in the background), so an expired login, a quota or an unknown model ID shows in the header (`✗ kiro/…: 403 Forbidden  c check again`). While a model failed, a new run checks again first and is refused if it still fails, before a worktree is created; `c` checks again by hand, e.g. after renewing a login. Runs themselves start without a check. If a model call fails during a run (e.g. `403 Forbidden` from the provider), the stage fails after its retries and the run stops with the provider's error, instead of the empty answer counting as done and the checks failing until a visit limit.

## Updating a run

Runs started from the same base branch may change the same files, e.g. tickets 02, 03 and 04 that all extend the table ticket 01 created. Once one of them is merged, the others are behind the base, and merging them could conflict or break what landed. The board checks every finished run against the base after each merge (git merge-tree, nothing is touched):

| Card | Meaning |
|---|---|
| `⚠ main moved (+2): update first` | the base has new commits; merging would work, but the run's checks and review did not see them |
| `⚠ conflicts with main: calc/cli.py` | merging now would conflict in these files |

`u` (or `m` on such a run, which asks first) runs `lib/update.dot` in the run's worktree: merge the base in (a merge, not a rebase, so checkpoints and version tags stay), on conflicts an agent resolves them keeping both sides' behaviour (it reads the run's task and the commits that landed), a script checks that no conflict markers are left and commits the merge, then the checks with fix loop and a review that the run's change still works and nothing from the base was lost. The run goes back through Verify into Merge; `D` shows the diff including the merge, `m` merges it. If the update fails (e.g. the conflict could not be resolved in three rounds), the run fails with the merge left in its worktree: resolve it there by hand and `m`, or `u` again, which starts afresh. Runs with versions merge their last version as it was and are not updated; delivered runs are updated on the forge. The repo's `.board/workflows/lib/update.dot` overrides the bundled one.

## Runs in the background

The runs of a repo live in its daemon, not in the board. `pi-fab` starts the daemon when none runs for the repo and connects to it; `q` or closing the terminal only closes the board, and the runs keep going. `pi-fab` opens them again, also in a second terminal at the same time. The [pi extension](control-from-pi.md) talks to the same daemon, so gates can be answered from pi while no board is open; in a repo with `.board/` it starts the daemon itself when needed.

| Command | Effect |
|---|---|
| `pi-fab status [repo]` | is a daemon running, its version, PID and runs |
| `pi-fab stop [repo]` or `Q` on the board | stop the daemon: active runs are saved as interrupted, resume them with `r` |
| `pi-fab serve [repo]` | run the daemon in the foreground, e.g. in a herdr pane or under launchd (log on stderr) |
| `pi-fab --no-daemon` | the runs live in the board's process and end when it quits, as before 0.6 (also `PI_FAB_DAEMON=0`) |

The daemon logs to `.board/daemon.log` and stops by itself after 10 minutes without an active run and without an open board (`PI_FAB_IDLE_MINUTES`, `0` = never). After an update of pi-fab the board refuses a daemon of the old version: `pi-fab stop`, then `pi-fab`. The status for Herdr (below) comes from the board, so it shows only while a board is open.

## Resuming after a restart

If the daemon is stopped or crashes while runs are active, it offers to resume them on the next start; individually, use `r` on the card (also for runs cancelled with `x`). It continues at the interrupted node, in the same worktree, with stored visits and context:

| Node | Resume |
|---|---|
| Human gate | question is asked again |
| Command | is run again |
| Agent without thread, prompt | starts fresh with preamble |
| Agent in thread (`thread_id` + `fidelity="full"`) | stored pi session is reopened (`pi --session`) and gets "New since your last stage"; if missing, a new session with a detailed summary |

The interrupted visit does not count twice against `max_visits`. The workflow is reloaded on resume; if the current node no longer exists, the run fails with a message.

Costs are shown as pi reports them. If a provider supplies no prices (e.g. Kiro or a custom gateway without prices in `models.json`), it shows "cost ?" or `+?` in the total.

## Status in the terminal (Herdr)

pi-fab reports the board as one program to terminals that support the Program Status Protocol (OSC 7501), such as the [Herdr](https://herdr.dev) desktop app, which lists it with its agents and sorts the ones that need you to the top:

| Board | Status | Terminal title |
|---|---|---|
| a run waits at a gate or a question | `blocked` ("needs you"), message `Gate: <run>` | `pi-fab · Gate: <run>`, with several `pi-fab · <n> gates: <run>, …` |
| a run failed during this session, as long as it stays failed: until you discard it with `d` (a failed delivery also until you retry it with `p` or merge with `m`) | `blocked`, message `Failed: <run>` (Herdr knows no error state), also while other runs are running | `pi-fab · Failed: <run>`, with several `pi-fab · <n> failed: <run>, …` |
| runs are running | `working` | `pi-fab · <run>` or `pi-fab · <n> runs` |
| a run succeeded and nothing else is going on | `done` (the terminal turns it into idle once you look; Herdr plays its sound) | `pi-fab` |
| nothing to do, also after runs you cancelled | `idle` | `pi-fab` |

Runs that had already failed or succeeded when pi-fab started are no news. The status goes only to terminals that answer the protocol's query, and is cleared when pi-fab quits. `PI_PROGRAM_STATUS=0` turns the status off, `=1` forces it on; the terminal title is set either way.
