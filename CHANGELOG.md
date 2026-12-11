# Changelog

What changed in each release of pi-fab. pi shows the entries newer than your installed version after `pi update`.

## [Unreleased]

## [0.6.1] - 2026-12-11

- Docs: the README describes the daemon: runs keep going when the board closes, `pi-fab status` and `pi-fab stop`, pi without an open board, and what its control socket allows

## [0.6.0] - 2026-12-11

- Added: the runs of a repo live in a daemon. `pi-fab` starts it on demand and connects; `q` or closing the terminal only closes the board, and the runs keep going. `Q` on the board or `pi-fab stop` stops it (active runs are saved as interrupted), `pi-fab status` shows it, `pi-fab serve` runs it in the foreground. It logs to `.board/daemon.log` and stops after 10 idle minutes (`PI_FAB_IDLE_MINUTES`). `--no-daemon` (or `PI_FAB_DAEMON=0`) keeps the runs in the board's process as before
- Added: the pi extension starts the daemon of the repo pi runs in (a repo with `.board/`) when `board_status`, `/board`, `board_start_ticket` or `board_create_ticket` need it; `PI_FAB_AUTOSTART=0` turns that off
- Changed: control protocol 2; a second `pi-fab` on the same repo opens a second board instead of being refused
- Docs: the condition language in `docs/workflows.md`, with how backslashes in quoted values are read
- Upgrading: quit boards of 0.5 first (they hold the repo's lock), and update the pi extension too (`pi update`): older ones talk to the daemon but cannot start it

## [0.5.8] - 2026-12-11

- Fixed: a stray `{` followed by an unmatched `"` in an agent's answer or a command's output (a compiler error, say) hid the routing directive after it, so a command node with `output_schema="routing"` failed with "no routing directive"
- Focused unit tests for the DOT parser, conditions, routing and validation

## [0.5.7] - 2026-12-11

- Fixed: a run cancelled right after a command started kept that command running until the SIGKILL 5 seconds later; the cancel now reaches it at once
- CI on GitHub Actions: typecheck, tests and build on Node 22.18 and 24 for every push and pull request
- `CONTRIBUTING.md`, templates for issues and pull requests, and this changelog in the npm package

## [0.5.6] - 2026-12-11

- Fixed: the workflow picture and the links into `docs/` were broken on pi.dev and npm; the README now uses absolute GitHub URLs
- Fixed: the SVG pictures have a fixed size instead of shrinking to a small default
- The implement-plan workflow picture is drawn on a dark background

## [0.5.5] - 2026-12-11

- Shorter README with a demo recording (pi-fab and pi side by side in Herdr) and a workflow picture; the details moved into `docs/`
- Preview image and video for the pi.dev package gallery
- "From spec to code" names `N` (new run) instead of `n`

## [0.5.4] - 2026-12-11

- `pi-fab --demo` starts from a backlog: done, ready, blocked and waiting tickets, three of them started the way `s` does; `m` on a ticket run resolves its ticket

## [0.5.3] - 2026-12-11

- The backlog shows the last 20 done tickets instead of five

## [0.5.2] - 2026-12-11

- A `── done ──` line separates done tickets from open ones in the backlog

## [0.5.1] - 2026-12-11

- Done tickets get flat cards (number, status, title)

## [0.5.0] - 2026-12-11

- Done tickets stay in the backlog, below the open ones, most recently done first; `t` shows all of them
- `s` refuses done tickets
- A run delivered as a pull/merge request is recognised as delivered once its ticket is resolved in the main checkout, on any forge; `d` finishes it and removes worktree and local branch

## [0.4.1] - 2026-12-09

- README starts with `pi-fab init` and creating tickets from pi

## [0.4.0] - 2026-12-09

- Workflows use the `.dot` extension; `.fabro` files are still read

## [0.3.0] - 2026-12-09

- pi can add tickets to the backlog with the tool `board_create_ticket`, like `n` on the board

## [0.2.2] - 2026-12-09

- Packaging only

## [0.2.1] - 2026-12-09

- Workflows are described as Graphviz DOT graphs that follow Fabro's conventions

## [0.2.0] - 2026-12-09

- `pi-fab init` guides through the setup step by step: git repo, project skeleton, workflows, `check.sh`, commit
- Fabro is credited once; pi-fab is described on its own

## [0.1.2] - 2026-12-09

- Packaging only

## [0.1.1] - 2026-12-09

- Packaging only

## [0.1.0] - 2026-12-09

- First release on npm: the board with backlog, runs in worktrees, human gates, merge and PR/MR delivery, the pi extension, and the example workflows
