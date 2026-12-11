# Control from pi

The runs of a repo can be read and answered from any pi session on the same machine, for example with the board in an upper pane and pi below it. pi talks to the repo's daemon, so this works while no board is open too (see [Runs in the background](board.md#runs-in-the-background)). When pi runs in a repo set up for pi-fab (it has `.board/`) whose daemon is not running, `board_status`, `/board`, `board_start_ticket` and `board_create_ticket` start it first and say so; like opening the board, that checks the workflows' models once. `PI_FAB_AUTOSTART=0` turns this off. Other repos' daemons are not started from pi: open their board once, or run `pi-fab serve`. The package includes a pi extension for this:

```bash
pi install npm:pi-fab        # once, user-wide (from a checkout: pi install ./pi-fab; to try it: pi -e ./pi-fab/extension/pi-fab.ts)
```

| In pi | Effect |
|---|---|
| footer | `◆ <repo>: 2 running · 1 waiting` for the running boards |
| notification | every new question: `pi-fab <repo> #<run> waits: Accept plan? (<title>)` |
| `/board [repo]` | one line per run of the running boards, waiting runs first with their question, then the [backlog](backlog.md) (● = startable) |
| tool `board_status` | the same for the model, with the backlog; with `run` the full context of a question (e.g. the plan), with `ticket` one ticket in full |
| tool `board_answer` | answer a run's open question: `choice` (shortcut or option text) and/or `text` (free text, or a note along with the choice) |
| tool `board_start_ticket` | start a run for a ready ticket (`calc/03`, `03` or its path), like `s` on the board; pi asks you to confirm first |
| tool `board_create_ticket` | add a ticket to the backlog, like `n` on the board: title, what to build, acceptance criteria, blockers (numbers), feature; pi-fab writes the format, takes the next number and commits only that file; pi asks you to confirm first |

Boards are named after their repo; repos with the same name get as many parent directories as it takes (`work/app`, `private/app`), demo boards are `demo`, `demo 2`, … The tools' `board` parameter takes that name, the repo name or the path. A run id that exists on two boards is not answered until you name the board.

So you can write in the chat "accept the plan of the React Router run, note: routes first" or "start the next free ticket". The model only answers gates and starts tickets you asked for, and a ticket starts only after you confirm it in pi. The answer reaches the board at once, the same as `a` on the card.

Each board serves its runs on a Unix socket in `~/.pi-fab/boards/` (directory `0700`, socket `0600`; another directory with `PI_FAB_SOCKET_DIR`, off with `PI_FAB_CONTROL=0`). The socket exists while the board runs; a socket left behind by a crash is removed by the next board or client. The pi sessions pi-fab starts for its runs do not load the extension's tools.
