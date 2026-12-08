// Minimal client for `pi --mode rpc` (https://pi.dev, docs/rpc.md).
// A custom client instead of the exported RpcClient: that one starts `node dist/cli.js`, we start the
// installed `pi` binary and additionally need the extension UI dialogs.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { type LlmResult, type LlmSession, type LlmSessionOptions, ModelError, type RunStats, type UiRequest } from "../engine/types.ts";
import { KILL_GRACE_MS, signalProcessGroup } from "./process-group.ts";

export interface PiRpcOptions {
  /** pi command, default "pi" (override with PI_BOARD_PI) */
  command?: string;
  cwd: string;
  args: string[];
  env?: Record<string, string>;
}

type Json = Record<string, unknown>;

interface Pending {
  resolve: (value: Json) => void;
  reject: (err: Error) => void;
}

/** Reads stdout line by line, split only at LF (not readline, see pi docs) */
function attachLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  });
  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer) onLine(buffer);
  });
}

export class PiRpcProcess {
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(event: Json) => void>();
  private nextId = 0;
  private stderr = "";
  private exitError: Error | undefined;
  private readonly options: PiRpcOptions;
  onUiRequest: ((request: UiRequest) => Promise<Record<string, unknown>>) | undefined;

  constructor(options: PiRpcOptions) {
    this.options = options;
  }

  start(): Promise<void> {
    const command = this.options.command ?? process.env.PI_BOARD_PI ?? "pi";
    const child = spawn(command, ["--mode", "rpc", ...this.options.args], {
      cwd: this.options.cwd,
      // PI_BOARD last: the marker cannot be overridden (same order as for commands in local.ts)
      env: { ...process.env, ...this.options.env, PI_BOARD: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      // own process group, so stop() also ends what pi's tools started (dev servers, watchers)
      detached: true,
    });
    this.child = child;
    child.stderr.on("data", (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-8000);
    });
    attachLineReader(child.stdout, (line) => this.handleLine(line));
    child.stdin.on("error", () => {});

    return new Promise((resolve, reject) => {
      let settled = false;
      child.once("error", (err) => {
        this.exitError = new Error(`pi could not be started (${command}): ${err.message}`);
        this.rejectAll(this.exitError);
        if (!settled) {
          settled = true;
          reject(this.exitError);
        }
      });
      child.once("exit", (code, signal) => {
        this.exitError = new Error(`pi exited (code ${code ?? "–"}${signal ? `, ${signal}` : ""})${this.stderr ? `: ${this.stderr.trim().slice(-500)}` : ""}`);
        this.rejectAll(this.exitError);
        for (const l of this.listeners) l({ type: "__exit" });
        if (!settled) {
          settled = true;
          reject(this.exitError);
        }
      });
      // pi is ready as soon as it answers a command
      this.send({ type: "get_state" }).then(
        () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        (err: Error) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        },
      );
    });
  }

  onEvent(listener: (event: Json) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  send(command: Json): Promise<Json> {
    if (this.exitError) return Promise.reject(this.exitError);
    const child = this.child;
    if (!child) return Promise.reject(new Error("pi is not running"));
    const id = `b${++this.nextId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  async request(command: Json): Promise<unknown> {
    const response = await this.send(command);
    if (response.success === false) throw new Error(String(response.error ?? `${String(command.type)} failed`));
    return response.data;
  }

  /**
   * End pi and everything in its process group (processes its tools started). Called when a
   * stage or run ends and on cancel; background processes of a session do not outlive it.
   */
  async stop(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const signal = (sig: NodeJS.Signals) => {
      if (!signalProcessGroup(child.pid, sig) && child.exitCode === null && child.signalCode === null) child.kill(sig);
    };
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          signal("SIGKILL");
          resolve();
        }, KILL_GRACE_MS);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        child.stdin.end();
        signal("SIGTERM");
      });
    } else {
      // pi is gone already, but processes its tools started may still run in its group
      signalProcessGroup(child.pid, "SIGTERM");
    }
    // whatever ignores SIGTERM is killed after the grace period (unref: does not delay quitting)
    const killTimer = setTimeout(() => signalProcessGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let record: Json;
    try {
      record = JSON.parse(line) as Json;
    } catch {
      return;
    }
    if (record.type === "response" && typeof record.id === "string") {
      const p = this.pending.get(record.id);
      if (p) {
        this.pending.delete(record.id);
        p.resolve(record);
      }
      return;
    }
    if (record.type === "extension_ui_request") {
      this.handleUiRequest(record);
      return;
    }
    for (const l of this.listeners) l(record);
  }

  private handleUiRequest(record: Json): void {
    const method = String(record.method);
    if (!["select", "confirm", "input", "editor"].includes(method)) return; // ignore notify, setStatus …
    const id = String(record.id);
    const request: UiRequest = {
      id,
      method: method as UiRequest["method"],
      title: String(record.title ?? "Question from pi"),
      ...(typeof record.message === "string" ? { message: record.message } : {}),
      ...(Array.isArray(record.options) ? { options: record.options.map(String) } : {}),
      ...(typeof record.placeholder === "string" ? { placeholder: record.placeholder } : {}),
      ...(typeof record.prefill === "string" ? { prefill: record.prefill } : {}),
    };
    const reply = (payload: Record<string, unknown>) => {
      this.child?.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...payload })}\n`);
    };
    if (!this.onUiRequest) {
      reply({ cancelled: true });
      return;
    }
    this.onUiRequest(request).then(reply, () => reply({ cancelled: true }));
  }

  private rejectAll(err: Error): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

function toolSummary(name: string, args: unknown): string {
  const a = (args ?? {}) as Record<string, unknown>;
  const main = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.url;
  return typeof main === "string" ? `${name}  ${main.split("\n")[0]}` : name;
}

function resultText(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] } | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content.filter((c) => c.type === "text" && c.text).map((c) => c.text).join("\n");
}

/** A pi session for an agent or prompt node (or a whole thread) */
export class PiSession implements LlmSession {
  private readonly proc: PiRpcProcess;
  private readonly options: LlmSessionOptions;
  private running = false;
  sessionFile: string | undefined;
  resumed = false;

  private constructor(proc: PiRpcProcess, options: LlmSessionOptions) {
    this.proc = proc;
    this.options = options;
  }

  static async open(options: LlmSessionOptions, sessionDir: string, command?: string): Promise<PiSession> {
    const resume = options.resumeSessionFile && existsSync(options.resumeSessionFile) ? options.resumeSessionFile : undefined;
    const args = ["--session-dir", sessionDir, "--name", options.sessionName];
    if (resume) args.push("--session", resume);
    if (options.kind === "prompt") args.push("--no-tools");
    if (options.provider) args.push("--provider", options.provider);
    if (options.model) args.push("--model", options.model);
    if (options.thinking) args.push("--thinking", options.thinking);
    if (options.resourceArgs) args.push(...options.resourceArgs);
    const proc = new PiRpcProcess({ cwd: options.cwd, args, ...(options.env ? { env: options.env } : {}), ...(command ? { command } : {}) });
    proc.onUiRequest = async (req) => ({ ...(await options.onUiRequest(req)) });
    await proc.start();
    const session = new PiSession(proc, options);
    proc.onEvent((event) => session.handleEvent(event));
    try {
      const state = (await proc.request({ type: "get_state" })) as { sessionFile?: string } | undefined;
      if (typeof state?.sessionFile === "string") session.sessionFile = state.sessionFile;
    } catch {
      // without a session file the thread just cannot be resumed
    }
    session.resumed = resume !== undefined && session.sessionFile !== undefined;
    return session;
  }

  private handleEvent(event: Json): void {
    const log = this.options.onLog;
    switch (event.type) {
      case "message_update": {
        const e = event.assistantMessageEvent as Json | undefined;
        if (e?.type === "text_delta" && typeof e.delta === "string") log({ kind: "text", text: e.delta, append: true });
        else if (e?.type === "thinking_delta" && typeof e.delta === "string") log({ kind: "thinking", text: e.delta, append: true });
        else if (e?.type === "text_start") log({ kind: "text", text: "" });
        break;
      }
      case "tool_execution_start":
        log({ kind: "tool", text: toolSummary(String(event.toolName), event.args) });
        break;
      case "tool_execution_end": {
        const text = resultText(event.result).split("\n").filter(Boolean);
        const tail = text.length > 3 ? [...text.slice(0, 2), `… (${text.length} lines)`] : text;
        log({ kind: "tool_end", text: `${event.isError ? "✗" : "✓"} ${tail.join(" ⏎ ").slice(0, 300)}` });
        break;
      }
      case "auto_retry_start": {
        // the cause right away, not only after pi gave up retrying
        const why = typeof event.errorMessage === "string" ? `: ${event.errorMessage}` : "";
        const count = typeof event.attempt === "number" && typeof event.maxAttempts === "number" ? ` ${event.attempt}/${event.maxAttempts}` : "";
        log({ kind: "error", text: `Model error, pi retries${count}${why}` });
        break;
      }
      case "message_end": {
        const message = event.message as Json | undefined;
        if (message?.role === "assistant" && message.stopReason === "error") {
          log({ kind: "error", text: `Model error: ${typeof message.errorMessage === "string" ? message.errorMessage : "unknown error"}` });
        }
        break;
      }
      case "compaction_start":
        log({ kind: "info", text: "compaction start" });
        break;
    }
  }

  async prompt(text: string): Promise<LlmResult> {
    if (this.running) throw new Error("Session is already busy");
    this.running = true;
    // Registered before the prompt request so no agent_settled is missed. If the request fails or
    // pi handles the prompt itself, settled is never awaited: the listener is removed in finally,
    // and the catch keeps a later rejection from becoming an unhandled rejection, which would end
    // the whole board process (the await below still sees the rejection).
    let off: () => void = () => {};
    // The last assistant message of this prompt: if the model call itself failed (auth, quota,
    // network), pi ends with stopReason "error" and an empty text. That must fail the stage,
    // otherwise the workflow treats the empty answer as success.
    let lastAssistant: Json | undefined;
    try {
      const settled = new Promise<{ aborted: boolean }>((resolve, reject) => {
        off = this.proc.onEvent((event) => {
          if (event.type === "message_end") {
            const message = event.message as Json | undefined;
            if (message?.role === "assistant") lastAssistant = message;
          } else if (event.type === "agent_settled") {
            off();
            resolve({ aborted: event.aborted === true });
          } else if (event.type === "__exit") {
            off();
            reject(new Error("pi exited during the stage"));
          }
        });
      });
      settled.catch(() => {});
      const data = (await this.proc.request({ type: "prompt", message: text })) as { disposition?: string } | undefined;
      if (data?.disposition === "handled") return { text: "", aborted: false };
      const { aborted } = await settled;
      if (!aborted && lastAssistant?.stopReason === "error") {
        await this.refreshStats();
        const reason = typeof lastAssistant.errorMessage === "string" ? lastAssistant.errorMessage : "unknown error";
        throw new ModelError(`Model call failed: ${reason}`);
      }
      const last = (await this.proc.request({ type: "get_last_assistant_text" }).catch(() => null)) as
        | { text?: string | null }
        | string
        | null;
      const lastText = typeof last === "string" ? last : (last?.text ?? "");
      await this.refreshStats();
      return { text: lastText ?? "", aborted };
    } finally {
      off();
      this.running = false;
    }
  }

  private async refreshStats(): Promise<void> {
    try {
      const stats = (await this.proc.request({ type: "get_session_stats" })) as {
        tokens?: { total?: number };
        cost?: number;
      };
      const s: RunStats = { tokens: stats.tokens?.total ?? 0, cost: stats.cost ?? 0 };
      this.options.onStats(s);
    } catch {
      // statistics are optional
    }
  }

  async steer(text: string): Promise<void> {
    await this.proc.request({ type: "steer", message: text });
  }

  async followUp(text: string): Promise<void> {
    await this.proc.request({ type: "follow_up", message: text });
  }

  async abort(): Promise<void> {
    await this.proc.request({ type: "abort" }).catch(() => {});
  }

  async close(): Promise<void> {
    await this.proc.stop();
  }
}

export interface ModelCheckOptions {
  cwd: string;
  provider?: string;
  model?: string;
  command?: string;
  timeoutMs?: number;
}

/**
 * Sends one tiny prompt to the model, so auth, quota or an unknown model fail before a run starts
 * and not in its first stage. pi has no RPC command that checks credentials, only a real request
 * shows them. No tools, no session file, no automatic retries: one quick answer or the error.
 * Throws a ModelError with pi's error message.
 */
export async function checkModel(options: ModelCheckOptions): Promise<void> {
  const args = ["--no-session", "--no-tools", "--no-skills", "--no-context-files"];
  if (options.provider) args.push("--provider", options.provider);
  if (options.model) args.push("--model", options.model);
  const proc = new PiRpcProcess({ cwd: options.cwd, args, ...(options.command ? { command: options.command } : {}) });
  const timeoutMs = options.timeoutMs ?? 60_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let off: () => void = () => {};
  try {
    try {
      await proc.start();
    } catch (err) {
      throw new ModelError(`pi could not start the model: ${(err as Error).message}`);
    }
    // pi accepts an unknown model ID as a "custom model id" (the Kiro provider then uses auto):
    // a typo in the stylesheet would pass the check and run with another model
    if (options.model) {
      const available = (await proc.request({ type: "get_available_models" }).catch(() => undefined)) as
        | { models?: { id?: string; provider?: string }[] }
        | undefined;
      const models = available?.models;
      if (Array.isArray(models) && models.length > 0 && !models.some((m) => m.id === options.model && (!options.provider || m.provider === options.provider))) {
        const wanted = [options.provider, options.model].filter(Boolean).join("/");
        throw new ModelError(`pi does not know the model ${wanted} (see pi --list-models)`);
      }
    }
    await proc.request({ type: "set_auto_retry", enabled: false }).catch(() => {});
    let lastAssistant: Json | undefined;
    const settled = new Promise<void>((resolve, reject) => {
      off = proc.onEvent((event) => {
        if (event.type === "message_end") {
          const message = event.message as Json | undefined;
          if (message?.role === "assistant") lastAssistant = message;
        } else if (event.type === "agent_settled") resolve();
        else if (event.type === "__exit") reject(new ModelError("pi exited during the model check"));
      });
      timer = setTimeout(() => reject(new ModelError(`no answer within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
    });
    settled.catch(() => {});
    try {
      await proc.request({ type: "prompt", message: "Reply with exactly: ok" });
    } catch (err) {
      throw new ModelError((err as Error).message);
    }
    await settled;
    if (lastAssistant?.stopReason === "error") {
      throw new ModelError(typeof lastAssistant.errorMessage === "string" ? lastAssistant.errorMessage : "unknown error");
    }
  } finally {
    if (timer) clearTimeout(timer);
    off();
    await proc.stop().catch(() => {});
  }
}
