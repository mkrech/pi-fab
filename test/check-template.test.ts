import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { checkTemplate, detectStack, type Stack } from "../src/board/check-template.ts";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-board-check-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

/** Run the template in a repo; returns the exit code */
function run(dir: string, stack: Stack, env: Record<string, string> = {}): number {
  writeFileSync(join(dir, "check.sh"), checkTemplate(stack));
  // NODE_TEST_CONTEXT of this test runner would make an inner node --test report to it
  const { PI_BOARD_ALLOW_NO_TESTS: _, NODE_TEST_CONTEXT: __, ...base } = process.env;
  return spawnSync("/bin/sh", ["check.sh"], { cwd: dir, env: { ...base, ...env }, encoding: "utf8" }).status ?? -1;
}

const PASSING = "import unittest\nclass T(unittest.TestCase):\n    def test_ok(self):\n        pass\n";
const FAILING = "import unittest\nclass T(unittest.TestCase):\n    def test_red(self):\n        self.fail('red')\n";

describe("check.sh templates", () => {
  it("detects the stack", () => {
    assert.equal(detectStack(repo({ "package.json": "{}", "uv.lock": "" })), "node");
    assert.equal(detectStack(repo({ "uv.lock": "", "pyproject.toml": "" })), "python-uv");
    assert.equal(detectStack(repo({ "pyproject.toml": "" })), "python");
    assert.equal(detectStack(repo({ "test_calc.py": "" })), "python");
    assert.equal(detectStack(repo({ "Cargo.toml": "" })), "rust");
    assert.equal(detectStack(repo({ "go.mod": "" })), "go");
    assert.equal(detectStack(repo({ "README.md": "" })), "unknown");
  });

  it("every template is an sh script with set -e and states the convention", () => {
    for (const stack of ["node", "python-uv", "python", "rust", "go", "unknown"] as const) {
      const text = checkTemplate(stack);
      assert.match(text, /^#!\/bin\/sh\n/, stack);
      assert.match(text, /\nset -e\n/, stack);
      assert.match(text, /PI_BOARD_ALLOW_NO_TESTS=1/, stack);
    }
  });

  it("Node (node --test): green with tests, red on a red test, red without tests unless PI_BOARD_ALLOW_NO_TESTS=1", () => {
    const pkg = JSON.stringify({ type: "module", scripts: { test: "node --test" } });
    const passing = 'import { test } from "node:test";\ntest("a", () => {});\n';
    const failing = 'import { test } from "node:test";\nimport assert from "node:assert";\ntest("a", () => assert.fail("red"));\n';
    assert.equal(run(repo({ "package.json": pkg, "a.test.js": passing }), "node"), 0);
    assert.equal(run(repo({ "package.json": pkg, "a.test.js": failing }), "node"), 1);
    const empty = repo({ "package.json": pkg, "calc.js": "export const add = (a, b) => a + b;\n" });
    assert.equal(run(empty, "node"), 1, "node --test alone would be green here");
    assert.equal(run(empty, "node", { PI_BOARD_ALLOW_NO_TESTS: "1" }), 0);
  });

  it("an unknown stack fails until the template is adapted", () => {
    assert.equal(run(repo({}), "unknown"), 1);
  });

  const hasPytest = spawnSync("python3", ["-c", "import pytest"]).status === 0;
  it("Python: green with tests, red on a red test, red without tests unless PI_BOARD_ALLOW_NO_TESTS=1", { skip: hasPytest && "pytest installed, the template would use pytest" }, () => {
    assert.equal(run(repo({ "tests/test_a.py": PASSING }), "python"), 0);
    assert.equal(run(repo({ "test_a.py": PASSING }), "python"), 0, "tests in the root directory");
    assert.equal(run(repo({ "tests/test_a.py": FAILING }), "python"), 1);
    const empty = repo({ "tests/__init__.py": "" });
    assert.equal(run(empty, "python"), 1);
    assert.equal(run(empty, "python", { PI_BOARD_ALLOW_NO_TESTS: "1" }), 0);
  });
});
