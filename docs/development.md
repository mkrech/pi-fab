# Development

How pi-fab is built and how to work on it.

## Architecture

![pi-fab architecture](architecture.svg)

The RunManager loads the workflow, creates the worktree and starts a `WorkflowRunner` per run. The TUI and the control socket (`src/control/`, client: the pi extension in `extension/`) both act on the same RunManager, which also reads the backlog (`src/board/backlog.ts`). The runner does not know `src/exec/`. It works only against the `Executors` interface from `engine/types.ts`, which the RunManager passes in: normally `createLocalExecutors` (pi over RPC, shell, git), in demo mode simulated executors from `src/demo.ts`.

## Working on pi-fab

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
| `docs/` | the documentation (linked from the README), `decisions.md` (deviations from Fabro), `ideas.md` (ideas without order), `architecture.svg`, `implement-plan.svg` |
