// Demo mode: simulated pi sessions and commands, so you can try the board without tokens. The demo
// repo has a backlog; the board starts some of its tickets the way s does, and one run without a ticket.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKLOG_DIR, TICKET_WORKFLOW } from "./board/backlog.ts";
import { BUNDLED_WORKFLOWS, RunManager } from "./board/manager.ts";
import { ticketMarkdown, titleSlug } from "./board/new-ticket.ts";
import type { Executors, LlmSession, LlmSessionOptions, RunState } from "./engine/types.ts";

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

const rand = (min: number, max: number) => min + Math.floor(Math.random() * (max - min + 1));

const FILES = ["src/middleware/rateLimit.ts", "src/routes/auth.ts", "src/lib/redis.ts", "test/rateLimit.test.ts", "src/config.ts"];

function answerFor(prompt: string, nodeId: string): string {
  if (prompt.includes("## Routing")) {
    const approve = Math.random() < 0.65;
    return approve
      ? `The changes cover the plan, tests are in place.\n\n{"outcome": "succeeded", "preferred_next_label": "Approve"}`
      : `Two things are still missing: the Retry-After header and a test for the edge case.\n\n{"outcome": "succeeded", "preferred_next_label": "Changes", "context_updates": {"review_notes": "Retry-After header missing; test for exactly reaching the limit missing"}}`;
  }
  if (nodeId === "plan") {
    return "1. Create rateLimit middleware in src/middleware\n2. Limits per IP and per user, values from the configuration\n3. Redis as storage, in-memory fallback for tests\n4. Tests for boundary values and the 429 response\n\nOpen question: should the limit be configurable per route?";
  }
  if (nodeId === "diagnose") {
    return "Cause: parseConfig loses nested values because Object.assign only copies shallowly. Reproduction: test/config.nested.test.ts fails. Plan: use deepMerge.";
  }
  return "Done. Changes are in the worktree, the tests pass locally.";
}

class DemoSession implements LlmSession {
  private readonly options: LlmSessionOptions;
  private abortController = new AbortController();
  private tokens = 0;
  private cost = 0;

  constructor(options: LlmSessionOptions) {
    this.options = options;
  }

  async prompt(text: string) {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    const log = this.options.onLog;
    const steps = this.options.kind === "agent" ? rand(2, 4) : 0;
    log({ kind: "text", text: "" });
    const intro = this.options.kind === "agent" ? "I will look at the existing code first and then implement the task." : "Let me summarize the plan.";
    for (const word of intro.split(" ")) {
      if (signal.aborted) return { text: "", aborted: true };
      log({ kind: "text", text: `${word} `, append: true });
      await sleep(rand(20, 70), signal);
    }
    for (let i = 0; i < steps; i++) {
      if (signal.aborted) return { text: "", aborted: true };
      const file = FILES[rand(0, FILES.length - 1)]!;
      const tool = ["read", "edit", "bash"][i % 3]!;
      log({ kind: "tool", text: tool === "bash" ? "bash  npm test -- rateLimit" : `${tool}  ${file}` });
      await sleep(rand(500, 1500), signal);
      log({ kind: "tool_end", text: tool === "bash" ? `✓ ${rand(6, 20)} passed` : tool === "edit" ? `✓ +${rand(4, 40)} -${rand(0, 8)}` : "✓" });
      this.tokens += rand(3000, 9000);
      this.cost += 0.01 * rand(1, 6);
      this.options.onStats({ tokens: this.tokens, cost: this.cost });
    }
    const answer = answerFor(text, this.options.nodeId);
    log({ kind: "text", text: "" });
    for (const word of answer.split(/(?<= )/)) {
      if (signal.aborted) return { text: "", aborted: true };
      log({ kind: "text", text: word, append: true });
      await sleep(rand(15, 45), signal);
    }
    this.tokens += rand(800, 2500);
    this.cost += 0.01;
    this.options.onStats({ tokens: this.tokens, cost: this.cost });
    return { text: answer, aborted: false };
  }

  async steer(text: string) {
    this.options.onLog({ kind: "info", text: `(demo) steer received: ${text}` });
  }

  async followUp(text: string) {
    this.options.onLog({ kind: "info", text: `(demo) follow-up queued: ${text}` });
  }

  async abort() {
    this.abortController.abort();
  }

  async close() {}
}

/** Simulated executors of the demo (exported for tests) */
export function demoExecutors(run: RunState): Executors {
  let commandRuns = 0;
  return {
    async openSession(options) {
      await sleep(300);
      return new DemoSession({ ...options, model: options.model ?? "claude-sonnet-4-5" });
    },
    async runCommand(options) {
      // the delivery as PR/MR (p): pretend to push, open a request and see a green CI
      // recognised by the forge commands in the script (GitHub or GitLab)
      const delivery = /gh pr create|glab mr create/.test(options.script)
        ? "pr"
        : /gh pr checks|glab api "projects\/:id\/pipelines/.test(options.script)
          ? "ci"
          : undefined;
      if (delivery) {
        const url = `https://github.com/example/${run.repoName}/pull/${rand(10, 99)}`;
        const lines =
          delivery === "pr"
            ? [`> git push -u origin ${run.branch}`, `> gh pr create --base ${run.baseBranch}`, `Request: ${url} (demo, nothing pushed)`]
            : ["> gh pr checks --watch", "✓ test", "✓ lint", "CI green"];
        let output = "";
        for (const line of lines) {
          if (options.signal.aborted) break;
          output += `${line}\n`;
          options.onOutput(`${line}\n`);
          await sleep(rand(300, 700), options.signal);
        }
        const routing = delivery === "pr" ? { outcome: "succeeded", context_updates: { pr_url: url } } : { outcome: "succeeded" };
        output += `${JSON.stringify(routing)}\n`;
        return { exitCode: 0, output, timedOut: false };
      }
      // implement-ticket's resolve node: the demo has no branch, so the ticket changes with the merge (m)
      if (/Status resolved/.test(options.script) && run.inputs.ticket) {
        const output = `Ticket ${run.inputs.ticket}: Status resolved (demo: written when you merge with m)\n`;
        options.onOutput(output);
        return { exitCode: 0, output, timedOut: false };
      }
      commandRuns++;
      const fail = commandRuns === 1 && Math.random() < 0.6;
      const lines = [
        "> npm test",
        "",
        "  rateLimit",
        "    ✓ lets requests under the limit through",
        fail ? "    ✗ responds with 429 over the limit" : "    ✓ responds with 429 over the limit",
        fail ? "      Expected status 429, received 200" : "    ✓ sets Retry-After",
        "",
        fail ? "  1 failing, 11 passing" : "  12 passing",
      ];
      let output = "";
      for (const line of lines) {
        if (options.signal.aborted) break;
        output += `${line}\n`;
        options.onOutput(`${line}\n`);
        await sleep(rand(150, 400), options.signal);
      }
      return { exitCode: fail ? 1 : 0, output, timedOut: false };
    },
    async checkpoint() {
      const d = run.diff ?? { files: 0, added: 0, removed: 0 };
      run.diff = { files: d.files + rand(0, 2), added: d.added + rand(10, 120), removed: d.removed + rand(0, 30) };
      return true;
    },
  };
}

interface DemoTicket {
  feature: string;
  title: string;
  what: string;
  criteria: string[];
  status?: string;
  blockedBy?: string[];
  /** Done this many days ago (status resolved) */
  doneDaysAgo?: number;
  /** Started by the demo itself, this many ms after the board opens */
  startAfter?: number;
}

/**
 * The demo repo's backlog: done tickets, tickets the demo starts with implement-ticket (as s does),
 * ready ones left for s, one blocked and one waiting. Numbers follow the order within the feature.
 */
const TICKETS: DemoTicket[] = [
  {
    feature: "rate-limiting",
    title: "Redis client with in-memory fallback",
    what: "A small client for counters with expiry; tests use the in-memory version.",
    criteria: ["incr with expiry", "in-memory fallback when REDIS_URL is unset"],
    doneDaysAgo: 3,
  },
  {
    feature: "rate-limiting",
    title: "Limits per IP and per user in the config",
    what: "Read the limits from the configuration, with defaults.",
    criteria: ["limits.perIp and limits.perUser", "defaults documented"],
    doneDaysAgo: 2,
  },
  {
    feature: "rate-limiting",
    title: "Rate limit middleware for the auth endpoints",
    what: "Count requests per IP and per user and answer 429 over the limit.",
    criteria: ["429 over the limit", "tests for exactly reaching the limit"],
    startAfter: 0,
  },
  {
    feature: "rate-limiting",
    title: "Retry-After header on 429 responses",
    what: "Tell clients when they may try again.",
    criteria: ["Retry-After in seconds", "test for the header"],
    blockedBy: ["03"],
  },
  {
    feature: "rate-limiting",
    title: "Document the limits in the API reference",
    what: "A section on the limits and the 429 response.",
    criteria: ["section in docs/api.md"],
  },
  {
    feature: "cli",
    title: "Read the config from XDG_CONFIG_HOME",
    what: "Look for the config in $XDG_CONFIG_HOME/cli-tools before the home directory.",
    criteria: ["XDG path first", "home directory as fallback"],
    doneDaysAgo: 1,
  },
  {
    feature: "cli",
    title: "Add --verbose flag to the run command",
    what: "Print each step of the run command with --verbose.",
    criteria: ["--verbose and -v", "test for the output"],
    startAfter: 700,
  },
  {
    feature: "cli",
    title: "Fix config parsing for nested values",
    what: "Nested values in the config are lost when it is merged with the defaults.",
    criteria: ["nested values survive the merge", "regression test"],
    startAfter: 1400,
  },
  {
    feature: "cli",
    title: "Export utility type helpers",
    what: "Export the type helpers from the package's entry point.",
    criteria: ["exported from index.ts"],
  },
  {
    feature: "cli",
    title: "Shell completion for zsh and bash",
    what: "Generate completion scripts from the command definitions.",
    criteria: ["cli completion zsh", "cli completion bash"],
    status: "needs-triage",
  },
];

/** A run without a ticket, so the board also shows a gate (Pending) */
const FREE_RUN = { workflow: "feature.dot", title: "Migrate to React Router v7", delay: 2100 };

const DAY = 24 * 60 * 60 * 1000;

/** Write the demo tickets into the repo; returns the paths (relative) of those to start, with their delay */
export function seedDemoBacklog(repo: string, now = Date.now()): { path: string; title: string; startAfter: number }[] {
  const numbers = new Map<string, number>();
  const starts: { path: string; title: string; startAfter: number }[] = [];
  for (const t of TICKETS) {
    const n = (numbers.get(t.feature) ?? 0) + 1;
    numbers.set(t.feature, n);
    const number = String(n).padStart(2, "0");
    const dir = join(repo, BACKLOG_DIR, t.feature, "issues");
    mkdirSync(dir, { recursive: true });
    const path = join(BACKLOG_DIR, t.feature, "issues", `${number}-${titleSlug(t.title)}.md`);
    let text = ticketMarkdown(number, { feature: t.feature, title: t.title, what: t.what, criteria: t.criteria, ...(t.blockedBy ? { blockedBy: t.blockedBy } : {}) });
    const status = t.doneDaysAgo !== undefined ? "resolved" : t.status;
    if (status) text = text.replace("**Status:** ready-for-agent", `**Status:** ${status}`);
    if (t.doneDaysAgo !== undefined) text = text.replaceAll("- [ ]", "- [x]");
    writeFileSync(join(repo, path), text);
    if (t.doneDaysAgo !== undefined) {
      const at = new Date(now - t.doneDaysAgo * DAY);
      utimesSync(join(repo, path), at, at);
    }
    if (t.startAfter !== undefined) starts.push({ path, title: `${number}: ${t.title}`, startAfter: t.startAfter });
  }
  return starts;
}

/** Set a ticket's Status to resolved, as scripts/ticket/resolve.sh does in a real run */
export function resolveDemoTicket(file: string): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(/^(\*\*Status:\*\*)[^\n]*/m, "$1 resolved").replaceAll("- [ ]", "- [x]"));
}

/**
 * The demo has no git: a merge of an implement-ticket run sets its ticket to resolved here, which
 * a real run does on its branch (resolve node) and the merge brings into the base branch.
 */
class DemoManager extends RunManager {
  override async merge(id: string): Promise<void> {
    const state = this.list().find((r) => r.id === id);
    await super.merge(id);
    if (state?.workflowName === TICKET_WORKFLOW && state.inputs.ticket) resolveDemoTicket(join(this.repo, state.inputs.ticket));
  }
}

export function createDemoManager(): RunManager {
  // named like a repo, since run cards and the board show the repo's name
  const repo = join(mkdtempSync(join(tmpdir(), "pi-fab-demo-")), "api-server");
  mkdirSync(repo);
  const starts = seedDemoBacklog(repo);
  const manager = new DemoManager({ repo, noGit: true, executors: demoExecutors });
  const ticketWorkflow = join(BUNDLED_WORKFLOWS, "implement-ticket.dot");
  for (const s of starts) {
    setTimeout(() => void manager.createRun(ticketWorkflow, s.title, { task: s.title, ticket: s.path }), s.startAfter);
  }
  setTimeout(() => void manager.createRun(join(BUNDLED_WORKFLOWS, FREE_RUN.workflow), FREE_RUN.title, { task: FREE_RUN.title }), FREE_RUN.delay);
  return manager;
}
