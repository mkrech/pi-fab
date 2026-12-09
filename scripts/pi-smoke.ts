// Checks the real pi connection over RPC with a short prompt (uses few tokens).
//   node scripts/pi-smoke.ts [agent|prompt]

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSession } from "../src/exec/pi-rpc.ts";

//   node scripts/pi-smoke.ts prompt --no-extensions --no-skills   (further pi arguments)
const kind = (process.argv[2] ?? "prompt") as "agent" | "prompt";
const resourceArgs = process.argv.slice(3);
const dir = mkdtempSync(join(tmpdir(), "pi-fab-smoke-"));
const started = Date.now();
const session = await PiSession.open(
  {
    runId: "smoke",
    nodeId: "smoke",
    kind,
    cwd: dir,
    sessionName: "pi-fab smoke",
    ...(resourceArgs.length > 0 ? { resourceArgs } : {}),
    onLog: (e) => {
      if (e.kind !== "text" && e.kind !== "thinking") console.log(`[${e.kind}] ${e.text}`);
    },
    onStats: (s) => console.log(`[stats] ${s.tokens} tok, $${s.cost.toFixed(4)}`),
    onUiRequest: async (r) => {
      console.log(`[ui] ${r.method}: ${r.title}`);
      return { cancelled: true };
    },
  },
  join(dir, "sessions"),
);
console.log(`pi started after ${Date.now() - started} ms`);
const prompt =
  kind === "agent"
    ? 'Create the file hello.txt with the content "hi" and then reply with {"outcome": "succeeded"}.'
    : 'Reply with only this JSON and nothing else: {"outcome": "succeeded", "preferred_next_label": "Approve"}';
const result = await session.prompt(prompt);
console.log(`Response (${Date.now() - started} ms, aborted=${result.aborted}):\n${result.text}`);
await session.close();
console.log(`closed, directory ${dir}`);
process.exit(0);
