# Workflows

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
| `diamond` (conditional) | evaluates `condition=`; see [Conditions](#conditions) |
| `house` + `stack.child_workflow="file.dot"` | sub-workflow: runs another workflow inside this run; see [Sub-workflows](#sub-workflows) |
| `thread_id` + `fidelity="full"` | one pi session across several nodes; follow-up nodes get "New since your last stage" (e.g. the check output) |
| `model_stylesheet`, `model`, `provider`, `reasoning_effort` | `--model`, `--provider`, `--thinking`; see [Models](#models) |
| `output_schema="routing"` | routing JSON at the end of the response, with correction rounds; on command nodes the last JSON line of the output. If the command fails (exit ≠ 0), the JSON can still choose the edge (`preferred_next_label`, `suggested_next_ids`, `context_updates`), the outcome stays `failed` |
| `max_visits`, `max_node_visits`, `max_retries`, `on_failure`, `retry_target`, `goal_gate`, `timeout` | limits, retries and failure routing per node or graph |
| `{{ goal }}`, `{{ inputs.X }}` | placeholders; every `inputs.X` except `task` becomes its own field in the "New Run" dialog |
| `prompt="@file.md"`, `script="@file.sh"` | file relative to the workflow file, read in at load time; in scripts, placeholders are shell-quoted, so write them without quotes (`spec={{ inputs.spec }}`, not `"{{ inputs.spec }}"`); `pi-fab check` warns about quoted ones |
| `phase="plan"`, `"work"`, `"verify"` (pi-fab) | column while the node runs: `plan` and `work` in Working, `verify` in Verify; from the first `verify` the card stays in Verify, except for `plan`. Without it: command nodes are `verify`, all others `work` |
| `pull_request=true` on the graph (pi-fab) | after a successful run, deliver it as a pull/merge request automatically; see [Pull requests](pull-requests.md) |
| `delivery=true` on the graph (pi-fab) | marks a sub-workflow as a delivery as PR/MR, like `lib/deliver-pr.dot`; a workflow that contains one delivers itself, so `pull_request=true` does not deliver it again |
| `update=true` on the graph (pi-fab) | marks `lib/update.dot`, the building block for `u`; see [Updating a run](board.md#updating-a-run) |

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
| `implement-ticket` | implement → checks ⇄ fix → review against the acceptance criteria → resolve (sets the ticket's `Status:` to `resolved`); no gate, started with `s` on a [backlog](backlog.md) ticket | task, `ticket` |
| `forge-pr` | `create-plan-from-task` → accept plan → `implement-plan` → push gate → `lib/deliver-pr` (PR/MR → wait for CI ⇄ fix CI), all three as sub-workflows; see [Pull requests](pull-requests.md) | task |

What the planning and implementation workflows do in detail:

- **`create-plan`** stops immediately if the spec does not exist, and suggests committed files with the same name. The plan contains a summary, files, steps with acceptance criteria, tests, checks and open points. `check_plan` requires exactly one `plan.md`, `.board/build.sh` and `.board/check.sh`; new checks must be green on the current state, existing ones stay unchanged, code must not change.
- **`create-plan-from-task`** shares prompt and check script with `create-plan`. Without a spec, nobody asks questions: the assumptions are in the plan under "Open points", read them at merge time.
- **`implement-plan`** stops right at `toolchain` without `.board/check.sh`. `.board/build.sh` and `.board/lint.sh` are optional; without them the preflight checks are skipped. `verify` first merges in the base branch (on conflicts it aborts, `fixup` resolves them), then build, lint and check. The two simplify rounds use the same prompt; which models they use is set in the stylesheet.

You can validate a workflow with `pi-fab check <file>`; errors are also shown in the "New Run" dialog, which then refuses to start. Known gaps (e.g. parallel nodes) and design decisions are in [docs/decisions.md](decisions.md).

## Conditions

Edges choose the next stage with `condition=`, e.g. `checks -> exit [condition="outcome=succeeded"]`; `manager.stop_condition` on a [sub-workflow](#sub-workflows) uses the same language.

| Part | Meaning |
|---|---|
| `key op value` | compare a key with a value |
| `key` | true if the key is set and not empty, `false` or `0` |
| `!`, `&&`, `\|\|` | not, and, or; `&&` binds tighter than `\|\|`; there are no parentheses |
| `outcome`, `preferred_label` | outcome and chosen label of the previous stage |
| `context.KEY` (or `KEY`) | a value in the run's context, e.g. set by `context_updates` |
| `internal.*` | budget and versions, see [Versions and time budget](#versions-and-time-budget) |

| Operator | Compares |
|---|---|
| `=`, `!=` | as numbers if both sides are numbers, otherwise as text |
| `>`, `<`, `>=`, `<=` | numbers only; false if a side is not a number |
| `contains` | text contains the value; on a list, one element equals it |
| `matches` | JavaScript regular expression; false if the expression is invalid |

A value ends at the next space, `&&` or `||`. A value with spaces or operators goes in double quotes, written `\"` inside the DOT attribute: `condition="context.status=\"needs review\""`.

**Backslashes are read twice.** The DOT string turns `\\` into `\` and `\"` into `"` and keeps other pairs such as `\d` as they are. Then, inside a quoted condition value, every backslash escapes the next character and is dropped, so `\d` becomes `d`. This matters for `matches`:

| In the `.dot` file | Regular expression | Matches `v12`? |
|---|---|---|
| `condition="v matches ^v\d+$"` | `^v\d+$` | yes: unquoted values keep their backslashes |
| `condition="v matches \"^v\d+$\""` | `^vd+$` | no: the quotes drop the backslash |
| `condition="v matches \"^v\\\\d+$\""` | `^v\d+$` | yes: four backslashes, two for DOT, two for the quotes |

Leave regular expressions without spaces unquoted.

## Sub-workflows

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

## Checks

The example workflows check with `.board/check.sh` in the run's worktree (via `scripts/check.sh`). What a project checks is thus in the repo, not in the workflow. Without the file, `npm test` still runs when `package.json` exists; otherwise the check fails with "No check configured".

Convention for `check.sh`:

- exit code non-zero if build or tests fail
- also an error if **no tests are found**, unless `PI_FAB_ALLOW_NO_TESTS=1` is set; `create-plan` sets it to check new checks on the still-empty state. Note: `python3 -m unittest` and pytest exit with code 5 when there are no tests

This is how the file is created:

- `pi-fab init` creates a template matching the detected stack (Node, Python with uv, Python, Rust, Go); an existing `check.sh` is left untouched
- `create-plan` and `create-plan-from-task` create it together with the plan if it is missing, plus `build.sh` and, if a linter runs (also via `uvx`/`npx`), `lint.sh`. This helps with an empty repo where there is nothing to detect yet. Check before merging with `D`: the agent writes the yardstick for the implementation here

The agent nodes should not modify `check.sh` afterwards. This is not enforced, so watch for it in the diff before merging.

## Versions and time budget

For "ship a small v1 early, then improve version by version":

| Attribute | Where | Effect |
|---|---|---|
| `budget="20m"` | graph | time budget of the run; counts only runtime, no pauses between interruption and resume. Changeable during the run with `b` |
| `budget_steer=true` | graph | if the budget runs out during an LLM stage (or a stop arrives), the agent is told once via steer |
| `version=true` | node | after success: commit changes, tag `run/<id>/v<n>`; no new tag if nothing changed since the last version |

Conditions can use `internal.remaining_min`, `internal.elapsed_min`, `internal.budget_exhausted`, `internal.stop_requested` and `internal.version_count`. Agents see the remaining budget and versions in the "Delivery status" block.

When merging (`m`), runs with versions take **the last published version**, not work started later; this works even if the run failed or was cancelled afterwards. The tags remain after the merge; on discard (`d`) they are deleted. Card: `v2 · ⏱12m`, detail view: budget and version list.

## Models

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

## pi resources per run or node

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
