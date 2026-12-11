# Pull and merge requests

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

Further environment variables of pi-fab for the scripts: `PR_TITLE` (title of the request instead of the run title), `PI_FAB_CI_POLL` (seconds between CI polls, default 15), `PI_FAB_CI_APPEAR` (polls of 5 s to wait for CI to show up, default 12), `PI_FAB_CI_RETRIES` (retries after a read error of the GitHub/GitLab API, e.g. "GraphQL: Something went wrong", default 3) and `PI_FAB_CI_RETRY_WAIT` (seconds between them, default 10). When the run is finished, the card shows `✓ PR <url>`; `m` is blocked, merge the request on GitHub/GitLab. A run on a [ticket](backlog.md) notices the merge without asking the forge: once the main checkout is pulled and the ticket is resolved there (`implement-ticket` resolves it on the run's branch, so it arrives with the merge, a squash merge included), the card shows `✓ delivered · 01 resolved` and `d` finishes it: it removes worktree and local branch, the request and the pushed branch stay as they are. A run without a ticket is removed with `d` after the merge. The scripts are in `examples/workflows/scripts/forge/` and can be used in your own workflows: a command node with `output_schema="routing"` that sets `pr_url` in the context is all the card needs. GitLab support is tested against a fake `glab` only.
