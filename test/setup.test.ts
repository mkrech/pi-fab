import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { type Prompter, setupRepo } from "../src/board/setup.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-fab-setup-")));
after(() => rmSync(root, { recursive: true, force: true }));
const BIN = resolve(import.meta.dirname, "../bin/pi-fab.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const author = ["-c", "user.name=t", "-c", "user.email=t@t"];

/** Answers in order; records the questions */
function scripted(...answers: Array<boolean | string>): Prompter & { asked: string[] } {
  const asked: string[] = [];
  const next = (question: string) => {
    asked.push(question);
    if (answers.length === 0) throw new Error(`unexpected question: ${question}`);
    return answers.shift()!;
  };
  return {
    asked,
    confirm: async (question) => next(question) as boolean,
    choose: async (question) => next(question) as never,
  };
}

async function setup(dir: string, options: { yes?: boolean; prompt?: Prompter; interactive?: boolean; stack?: "node" | "python" | "plain" } = {}) {
  const lines: string[] = [];
  const code = await setupRepo({ dir, log: (l) => lines.push(l), interactive: options.interactive ?? Boolean(options.prompt), ...options });
  return { code, out: lines.join("\n") };
}

describe("pi-fab init (guided setup)", () => {
  it("creates a repo with a skeleton in an empty directory, shows check.sh and commits .board/", async () => {
    const dir = join(root, "calc");
    const prompt = scripted(true, "python", true);
    const r = await setup(dir, { prompt });
    assert.equal(r.code, 0, r.out);
    assert.equal(prompt.asked.length, 3);
    assert.match(prompt.asked[0]!, /No git repository/);
    assert.match(readFileSync(join(dir, "pyproject.toml"), "utf8"), /name = "calc"/);
    assert.ok(existsSync(join(dir, ".board", "workflows", "feature.fabro")));
    assert.match(r.out, /3\. \.board\/check\.sh/);
    assert.match(r.out, /unittest/, "the content of check.sh is shown");
    assert.equal(git(dir, "log", "--format=%s"), "Set up pi-fab\ninit");
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "branch", "--show-current"), "main");
  });

  it("in an existing repo commits only .board/ and leaves other changes alone", async () => {
    const dir = join(root, "existing");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "hi\n");
    git(dir, "add", "-A");
    git(dir, ...author, "commit", "-qm", "first");
    writeFileSync(join(dir, "a.txt"), "changed\n");
    writeFileSync(join(dir, "b.txt"), "new\n");
    git(dir, "add", "b.txt");
    const prompt = scripted(true);
    const r = await setup(dir, { prompt });
    assert.equal(r.code, 0, r.out);
    assert.match(prompt.asked[0]!, /Commit \.board\//);
    assert.equal(git(dir, "log", "--format=%s"), "Set up pi-fab\nfirst");
    assert.ok(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").every((f) => f.startsWith(".board/")));
    // a.txt stays changed but unstaged, b.txt stays staged: neither went into the commit
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }), " M a.txt\nA  b.txt\n");
  });

  it("asks nothing and commits nothing when .board/ is complete already", async () => {
    const dir = join(root, "existing");
    const r = await setup(dir, { prompt: scripted() });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /nothing new in \.board\//);
  });

  it("leaves .board/ uncommitted when the person says no", async () => {
    const dir = join(root, "no-commit");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, ...author, "commit", "-q", "--allow-empty", "-m", "first");
    const r = await setup(dir, { prompt: scripted(false) });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /not committed/);
    assert.equal(git(dir, "log", "--format=%s"), "first");
    assert.ok(existsSync(join(dir, ".board", "check.sh")));
  });

  it("commits the files of a directory that is not a repo yet as the first commit", async () => {
    const dir = join(root, "files");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), '{"name":"files","scripts":{"test":"node --test"}}\n');
    const r = await setup(dir, { yes: true });
    assert.equal(r.code, 0, r.out);
    assert.equal(git(dir, "log", "--format=%s"), "Set up pi-fab\ninit");
    assert.match(git(dir, "show", "--name-only", "--format=", "HEAD~1"), /package\.json/);
    assert.match(readFileSync(join(dir, ".board", "check.sh"), "utf8"), /npm test/);
  });

  it("gives a repo without commits its first commit", async () => {
    const dir = join(root, "no-commits");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    const r = await setup(dir, { yes: true });
    assert.equal(r.code, 0, r.out);
    assert.equal(git(dir, "log", "--format=%s"), "Set up pi-fab\ninit");
  });

  it("--yes with --node: skeleton without questions", async () => {
    const dir = join(root, "node-yes");
    const r = await setup(dir, { yes: true, stack: "node" });
    assert.equal(r.code, 0, r.out);
    assert.match(readFileSync(join(dir, "package.json"), "utf8"), /"test": "node --test"/);
  });

  it("without a terminal and without --yes: creates no repo", async () => {
    const dir = join(root, "plain-dir");
    mkdirSync(dir);
    const r = await setup(dir, { interactive: false });
    assert.equal(r.code, 1);
    assert.match(r.out, /no git repository/);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  it("stops without changes when the person does not want a repo", async () => {
    const dir = join(root, "declined");
    const r = await setup(dir, { prompt: scripted(false) });
    assert.equal(r.code, 1);
    assert.equal(existsSync(join(dir, ".git")), false);
  });

  it("the command: pi-fab init --yes --python <dir>", () => {
    const dir = join(root, "cli");
    const r = spawnSync(process.execPath, [BIN, "init", "--yes", "--python", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(existsSync(join(dir, "pyproject.toml")));
    assert.equal(git(dir, "log", "--format=%s"), "Set up pi-fab\ninit");
    const bad = spawnSync(process.execPath, [BIN, "init", "--rust", dir], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  });
});
