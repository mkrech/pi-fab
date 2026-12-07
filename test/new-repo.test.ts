import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

const SCRIPT = resolve(import.meta.dirname, "../scripts/new-repo.sh");
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-board-new-repo-")));
after(() => rmSync(root, { recursive: true, force: true }));

function run(...args: string[]) {
  const r = spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout + r.stderr };
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

describe("scripts/new-repo.sh", () => {
  it("creates a Python repo with the project file, pi-board's workflows and two commits", () => {
    const dir = join(root, "calc");
    const r = run(dir, "--python", "--description", "Calculator CLI");
    assert.equal(r.code, 0, r.out);
    assert.match(readFileSync(join(dir, "pyproject.toml"), "utf8"), /name = "calc"/);
    assert.match(readFileSync(join(dir, "README.md"), "utf8"), /Calculator CLI/);
    assert.ok(existsSync(join(dir, ".board", "workflows", "feature.fabro")));
    assert.match(readFileSync(join(dir, ".board", "check.sh"), "utf8"), /unittest/);
    assert.equal(git(dir, "log", "--format=%s"), "pi-board setup\ninit");
    assert.equal(git(dir, "status", "--porcelain"), "");
    assert.equal(git(dir, "branch", "--show-current"), "main");
    assert.match(r.out, /pi -e .*extension\/pi-board\.ts/);
  });

  it("adds only .board/ to an existing repo and is idempotent", () => {
    const dir = join(root, "existing");
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "hi\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first");

    assert.equal(run(dir).code, 0);
    assert.equal(git(dir, "log", "--format=%s"), "pi-board setup\nfirst");
    assert.ok(!existsSync(join(dir, "README.md")));

    const again = run(dir);
    assert.equal(again.code, 0);
    assert.match(again.out, /Nothing new in \.board\//);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "2");
  });

  it("refuses a dirty repo, a subdirectory of a repo and a non-empty directory", () => {
    const dir = join(root, "dirty");
    assert.equal(run(dir, "--plain").code, 0);
    writeFileSync(join(dir, "x.txt"), "");
    assert.match(run(dir).out, /uncommitted changes/);
    mkdirSync(join(dir, "sub"));
    assert.match(run(join(dir, "sub")).out, /inside the repo/);
    const stuff = join(root, "stuff");
    mkdirSync(stuff);
    writeFileSync(join(stuff, "a"), "");
    const r = run(stuff);
    assert.equal(r.code, 1);
    assert.match(r.out, /not empty/);
  });
});
