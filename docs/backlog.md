# Backlog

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
2. **Plan:** `N` → `create-plan`, field `spec` = path relative to the repo (e.g. `.scratch/<feature>/spec.md`). Without a spec: `create-plan-from-task` with a description in the task field. Result: `plan.md` and missing checks (`.board/build.sh`, `.board/check.sh`, `.board/lint.sh`, if a linter runs).
3. **Approval:** card in Merge, read plan and checks with `D`, accept with `m`. The merge is the approval; `d` discards the plan.
4. **Implementation:** `N` → `implement-plan`, field `plan` = path to `plan.md`. Review the result after the run with `D`, merge with `m`.

For small tasks without a plan, `quick` or `feature` suffice (they plan themselves, with a gate).
