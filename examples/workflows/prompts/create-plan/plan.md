# Write an implementation plan

Goal: {{ goal }}

## Source and location

- **If the goal names a spec** (file or folder, e.g. `.scratch/<feature>/spec.md`): read it, and in a folder all Markdown files, including tickets under `issues/`. Put the plan as `plan.md` in the spec's folder, i.e. next to the file or in the folder itself.
- **If the goal is a free description:** it is the only source. Put the plan as `.scratch/<short-name>/plan.md`, `<short-name>` in lowercase with hyphens from the description (e.g. `cli-calculator`). Take the description verbatim as the first section "Task" into the plan; whatever it leaves open belongs under "Open points".
- If there is already a `plan.md` at this location, revise it. Create exactly one `plan.md` or change exactly one.

Also read the affected places in the code, `GLOSSARY.md` and ADRs under `docs/adr/`, if they exist, and use their terms.

The plan must be so concrete that another agent can implement it **without knowing the spec or description**. It contains:

1. **Summary:** what is built and why, in a few sentences.
2. **Files:** which files are created or changed, each with its task.
3. **Steps:** numbered, in a sensible order, each step small enough for a red/green cycle. For each step the acceptance criteria from the spec or description.
4. **Tests:** which tests are created or adjusted, and how to run them.
5. **Checks:** with which commands build, lint and tests are checked (for `.board/build.sh`, `.board/lint.sh` and `.board/check.sh`), and which tools you found for that on this machine.
6. **Open points:** what the spec or description leaves open, and which assumption you make for it.

## Creating checks

The implementation is later checked against `.board/check.sh` (`implement-plan` stops immediately without the file).

- **If `.board/check.sh`, `.board/build.sh` or `.board/lint.sh` already exist, leave them unchanged.** If the plan says something different under "Checks", name the deviation there.
- **If `.board/check.sh` is missing, create it**, matching the "Checks" section: a POSIX `sh` script with `set -e` that runs in the repo root and executes all tests.
  - **Red** if a test fails.
  - **Red** if no tests are found, **unless** `PI_FAB_ALLOW_NO_TESTS=1` is set. Watch the tool's behavior: `python3 -m unittest` exits with code 5 from Python 3.12 when there are no tests, older versions with 0 and "Ran 0 tests"; pytest exits with 5.
  - Capture the output before `set -e` takes effect, otherwise the check for missing tests never runs.
- **If `.board/build.sh` is missing, create it:** the syntax or compile check of the language that works without extra tools, e.g. `python3 -m compileall -q .`, `cargo check`, `go build ./...`, `npx tsc --noEmit` or the project's build script. It must also be green in a still-empty repo.
- **If `.board/lint.sh` is missing, create it if a linter is available.** Development tools (linter, formatter, type checker) are not runtime dependencies; "standard library only" or "no dependencies" in the spec does not exclude them.
  - Check yourself what actually runs here, not just what is in PATH: a call like `ruff --version` must exit 0 (pyenv shims without an installed version do not).
  - Order of choice: what the repo already configures (e.g. `[tool.ruff]`, `.eslintrc`), then an installed linter, then one via an available runner (`uvx ruff check .`, `npx eslint .`); a runner downloads the tool on first call from the network, which is fine.
  - Only check what makes sense without much configuration (e.g. `ruff check .` with default rules), and let `lint.sh` run green on the empty or current state.
  - If none of this works, leave `lint.sh` out and justify it under "Checks".
- Try each created script once (`sh .board/build.sh`, `sh .board/lint.sh`, `PI_FAB_ALLOW_NO_TESTS=1 sh .board/check.sh`) and name the result under "Checks".
- Write the scripts so a human understands them in a minute. They are approved together with the plan.

Rules:

- **Do not change any code**, including tests. Only `plan.md`, `GLOSSARY.md`, new ADRs under `docs/adr/` and the missing scripts under `.board/` are allowed (see above).
- Do not invent requirements. What you assume is under "Open points".

At the end, respond with the path of the plan file, a summary in two or three sentences and one sentence stating which scripts under `.board/` you created or that the existing ones apply.
