import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type LlmSessionOptions, ModelError } from "../src/engine/types.ts";
import { PiRpcProcess, PiSession, checkModel } from "../src/exec/pi-rpc.ts";

// A fake `pi --mode rpc`: answers commands as JSON lines. FAKE_PI_MODE decides how it answers a
// prompt, FAKE_PI_SLEEP starts a `sleep` child like a dev server started by pi's bash tool.
const FAKE_PI = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const mode = process.env.FAKE_PI_MODE ?? "ok";
if (process.env.FAKE_PI_SLEEP) spawn("sleep", [process.env.FAKE_PI_SLEEP], { stdio: "ignore" });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = JSON.parse(line);
  const ok = (data) => send({ type: "response", id: cmd.id, success: true, data });
  switch (cmd.type) {
    case "get_state":
      return ok({ piBoard: process.env.PI_BOARD });
    case "prompt":
      if (mode === "fail") return send({ type: "response", id: cmd.id, success: false, error: "boom" });
      if (mode === "handled") return ok({ disposition: "handled" });
      ok({});
      if (mode === "model-error") {
        send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "403 Forbidden" } });
      }
      return send({ type: "agent_settled", aborted: false });
    case "get_last_assistant_text":
      return ok({ text: "done" });
    default:
      return ok({});
  }
});
`;

let dir: string;
let fakePi: string;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "pi-board-rpc-"));
  fakePi = join(dir, "fake-pi.mjs");
  writeFileSync(fakePi, FAKE_PI);
  chmodSync(fakePi, 0o755);
});

function sessionOptions(env: Record<string, string>): LlmSessionOptions {
  return {
    runId: "r1",
    nodeId: "n1",
    kind: "agent",
    cwd: dir,
    env,
    sessionName: "test",
    onLog: () => {},
    onStats: () => {},
    onUiRequest: async () => ({ cancelled: true }),
  };
}

function leftover(secs: string): number {
  try {
    return execFileSync("pgrep", ["-f", `sleep ${secs}`]).toString().trim().split("\n").filter(Boolean).length;
  } catch {
    return 0; // pgrep exits 1 when nothing matches
  }
}

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

const T = { timeout: 15_000 };

describe("PiSession.prompt leaves no unhandled rejection", () => {
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  before(() => process.on("unhandledRejection", onRejection));
  after(() => process.off("unhandledRejection", onRejection));

  async function settle() {
    await new Promise((r) => setTimeout(r, 200));
  }

  it("when the prompt request fails and the session is closed afterwards", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "fail" }), dir, fakePi);
    await assert.rejects(session.prompt("hello"), /boom/);
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("when pi handles the prompt itself and the session is closed afterwards", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "handled" }), dir, fakePi);
    assert.deepEqual(await session.prompt("/command"), { text: "", aborted: false });
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("a normal prompt still returns the last assistant text", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({}), dir, fakePi);
    assert.deepEqual(await session.prompt("hello"), { text: "done", aborted: false });
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });

  it("a failed model call (stopReason error) rejects with ModelError instead of an empty success", T, async () => {
    rejections.length = 0;
    const session = await PiSession.open(sessionOptions({ FAKE_PI_MODE: "model-error" }), dir, fakePi);
    await assert.rejects(session.prompt("hello"), (err: Error) => err instanceof ModelError && /403 Forbidden/.test(err.message));
    await session.close();
    await settle();
    assert.deepEqual(rejections, []);
  });
});

describe("checkModel", () => {
  it("passes when the model answers", T, async () => {
    await checkModel({ cwd: dir, provider: "kiro", model: "m", command: fakePi });
  });

  it("rejects with the provider's error message", T, async () => {
    process.env.FAKE_PI_MODE = "model-error";
    try {
      await assert.rejects(checkModel({ cwd: dir, command: fakePi }), (err: Error) => err instanceof ModelError && /403 Forbidden/.test(err.message));
    } finally {
      delete process.env.FAKE_PI_MODE;
    }
  });
});

describe("PiRpcProcess", () => {
  it("stop() also ends processes pi started", T, async () => {
    const secs = `20.${Math.floor(Math.random() * 1_000_000)}`;
    const proc = new PiRpcProcess({ command: fakePi, cwd: dir, args: [], env: { FAKE_PI_SLEEP: secs } });
    await proc.start();
    assert.ok(await waitFor(() => leftover(secs) > 0), "fake pi did not start its child");
    await proc.stop();
    assert.ok(await waitFor(() => leftover(secs) === 0), "child of pi still running after stop()");
  });

  it("PI_BOARD=1 cannot be overridden through env", T, async () => {
    const proc = new PiRpcProcess({ command: fakePi, cwd: dir, args: [], env: { PI_BOARD: "0" } });
    await proc.start();
    const state = (await proc.request({ type: "get_state" })) as { piBoard?: string };
    await proc.stop();
    assert.equal(state.piBoard, "1");
  });
});
