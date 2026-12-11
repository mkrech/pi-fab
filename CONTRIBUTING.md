# Contributing to pi-fab

Thanks for helping. Bug reports, ideas and pull requests are all welcome; for anything larger than a fix, open an issue first so we can agree on the direction before you build it.

## Set up

You need Node ≥ 22.18 (it runs the TypeScript sources directly) and git ≥ 2.38.

```bash
git clone https://github.com/mkrech/pi-fab.git
cd pi-fab
npm install
node bin/pi-fab.ts --demo        # the board with simulated runs: no pi, no tokens
node bin/pi-fab.ts ~/some-repo   # the board on a real repo (needs a configured pi)
pi install "$PWD"                # the pi extension from this checkout
```

`npm link` gives you a `pi-fab` command that runs the sources.

## Before you open a pull request

```bash
npm run typecheck
npm test
```

CI runs both, plus `npm run build`, on Node 22.18 and 24 for every pull request. For changes to the board, `node scripts/snapshot.ts` renders the TUI headless with demo data, so you can check the layout as text. Changes to the pi connection can be checked against a real pi with `node scripts/pi-smoke.ts` (few tokens) and `node scripts/e2e.ts` (a quick workflow in a throwaway repo).

How the code is laid out: [docs/development.md](docs/development.md). Where pi-fab deliberately differs from Fabro: [docs/decisions.md](docs/decisions.md).

## What a good pull request looks like

- **One change per pull request**, with tests for new behaviour and for the bug it fixes.
- **Commit messages** start with a verb in the imperative and say what changes for the user ("Show done tickets in the backlog", not "backlog.ts changes"); the body explains why.
- **Docs in the same pull request**: keys and behaviour the user sees go into the README or the matching page in `docs/`, and a line into `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- **Workflows** in `examples/workflows/` must pass `node bin/pi-fab.ts check <file>`.
- No new runtime dependencies without discussing them first; pi's own packages are peer dependencies.

## Releases

Maintainers only: `npm version patch|minor` (commit and tag), push both, `npm publish` (runs the tests, needs 2FA), then a GitHub release with the changelog entry. The `## [Unreleased]` heading becomes the new version first.

## Security

pi-fab runs agents and shell commands with your permissions. If you find a way to make it do that unexpectedly, please do not open a public issue: use [GitHub's private vulnerability reporting](https://github.com/mkrech/pi-fab/security/advisories/new) instead.
