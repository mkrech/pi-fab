// Dialogs: human gate or pi question, new run, confirmation.

import { Input, matchesKey } from "@earendil-works/pi-tui";
import type { WorkflowInfo } from "../board/manager.ts";
import type { PendingQuestion, QuestionAnswer, RunState } from "../engine/types.ts";
import { outgoing, startNode } from "../workflow/model.ts";
import { box, c, fit, sanitize, wrapText } from "./draw.ts";
import { renderMarkdown } from "./markdown.ts";
import { SCROLL_HINT, scrollKey, scrollLines } from "./scroll.ts";

export interface Dialog {
  render(width: number, height: number): string[];
  handleInput(data: string): void;
}

function dialogWidth(width: number, max: number): number {
  return Math.max(30, Math.min(max, width - 4));
}

function inputLine(input: Input, width: number): string {
  return input.render(Math.max(1, width))[0] ?? "";
}

/** Set an Input's value with the cursor at its end (Input.setValue keeps the old position) */
function setValueAtEnd(input: Input, value: string): void {
  input.setValue(value);
  input.handleInput("\x05"); // ctrl+e: end of line
}

function printable(data: string): boolean {
  return data.length === 1 && data >= " " && data !== "\u007f";
}

// ------------------------------------------------------------------ Gate / question

export class QuestionDialog implements Dialog {
  private readonly run: RunState;
  private readonly question: PendingQuestion;
  private readonly onSubmit: (answer: QuestionAnswer) => void;
  private readonly onClose: () => void;
  private readonly note = new Input({ prompt: "" });
  private selected = 0;
  private focus: "options" | "note";
  private detailScroll = 0;
  /** Lines of the details box at the last render: one page */
  private detailPage = 5;
  private readonly choices: { key?: string; text: string; value?: string; freeText?: boolean }[];

  constructor(run: RunState, question: PendingQuestion, onSubmit: (answer: QuestionAnswer) => void, onClose: () => void) {
    this.run = run;
    this.question = question;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    this.choices = question.options.map((o) => ({ ...(o.key ? { key: o.key } : {}), text: o.text, value: o.value }));
    if (question.freeform && this.choices.length > 0) this.choices.push({ text: "Send free text", freeText: true });
    this.focus = this.choices.length === 0 ? "note" : "options";
    if (question.kind === "extension" && question.method === "editor" && question.details) this.note.setValue(question.details);
  }

  private submit(): void {
    const note = this.note.getValue().trim();
    if (this.choices.length === 0) {
      this.onSubmit({ text: note });
      return;
    }
    const choice = this.choices[this.selected];
    if (!choice) return;
    if (choice.freeText) {
      if (!note) {
        this.focus = "note";
        return;
      }
      this.onSubmit({ text: note });
      return;
    }
    this.onSubmit({ value: choice.value!, ...(note ? { text: note } : {}) });
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      if (this.focus === "note" && this.choices.length > 0) {
        this.focus = "options";
        return;
      }
      this.onClose();
      return;
    }
    // ctrl+u/ctrl+d edit the note while it has the focus
    const step = scrollKey(data, { ctrl: this.focus !== "note" });
    if (step) {
      this.detailScroll = Math.max(0, this.detailScroll + scrollLines(step, this.detailPage));
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      if (this.choices.length > 0) this.focus = this.focus === "options" ? "note" : "options";
      return;
    }
    if (matchesKey(data, "enter")) {
      this.submit();
      return;
    }
    if (this.focus === "note") {
      this.note.handleInput(data);
      return;
    }
    if (matchesKey(data, "up")) {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }
    if (matchesKey(data, "down")) {
      this.selected = Math.min(this.choices.length - 1, this.selected + 1);
      return;
    }
    if (printable(data)) {
      const idx = this.choices.findIndex((ch) => ch.key === data.toUpperCase());
      if (idx !== -1) {
        this.selected = idx;
        return;
      }
      // Typing without a shortcut jumps to the note field
      this.focus = "note";
      this.note.handleInput(data);
    }
  }

  render(width: number, height: number): string[] {
    const w = dialogWidth(width, 96);
    const inner = w - 4;
    const q = this.question;
    const lines: string[] = [];
    const who = q.kind === "extension" ? c.orange("pi asks") : c.orange("Human gate");
    lines.push(`${who} ${c.gray(`· ${q.nodeId}`)}`);
    lines.push(...wrapText(c.bold(c.white(q.title)), inner));
    if (q.message) lines.push(...wrapText(q.message, inner));

    if (q.details && !(q.kind === "extension" && q.method === "editor")) {
      // an agent's response is Markdown (plans); command output and extension content stay plain
      const detailLines = q.detailsFormat === "markdown" ? renderMarkdown(q.details, inner - 2) : wrapText(sanitize(q.details.trim()), inner - 2);
      // as much of the window as the rest of the dialog leaves: plans are long
      const maxDetail = Math.max(3, Math.min(40, height - 16 - this.choices.length));
      this.detailPage = maxDetail;
      const maxScroll = Math.max(0, detailLines.length - maxDetail);
      this.detailScroll = Math.min(this.detailScroll, maxScroll);
      const shown = detailLines.slice(this.detailScroll, this.detailScroll + maxDetail);
      const label = q.kind === "gate" ? "Output of the previous stage" : "Content";
      lines.push("");
      lines.push(
        ...box(shown, inner, {
          border: c.darkGray,
          title: c.gray(label),
          ...(maxScroll > 0 ? { footer: c.gray(`${SCROLL_HINT} ${this.detailScroll + 1}-${this.detailScroll + shown.length}/${detailLines.length}`) } : {}),
        }),
      );
    }

    if (this.choices.length > 0) {
      lines.push("");
      this.choices.forEach((ch, i) => {
        const active = i === this.selected;
        const key = ch.key ? `${c.white(`[${ch.key}]`)} ` : ch.freeText ? c.gray("✎ ") : "    ";
        const text = active ? c.bold(c.white(ch.text)) : c.gray(ch.text);
        const marker = active ? (this.focus === "options" ? c.orange("▶ ") : c.gray("▶ ")) : "  ";
        lines.push(`${marker}${key}${text}`);
      });
    }

    lines.push("");
    const noteLabel = this.choices.length === 0 ? "Answer" : "Note";
    const field = this.focus === "note" ? inputLine(this.note, inner - noteLabel.length - 4) : c.gray(this.note.getValue() || "(optional, tab)");
    lines.push(`${this.focus === "note" ? c.orange("✎") : c.gray("✎")} ${c.gray(`${noteLabel}:`)} ${field}`);

    const footer = this.choices.length > 0 ? "shortcut/↑↓ select · tab note · ⏎ send · esc close" : "⏎ send · esc close";
    return box(lines.map((l) => ` ${l}`), w, { border: c.orange, title: c.white(`${this.run.repoName} · ${this.run.title}`), footer: c.gray(footer) });
  }
}

// ------------------------------------------------------------------ New run

export interface NewRunRequest {
  workflowPath: string;
  title: string;
  inputs: Record<string, string>;
}

function pathPreview(info: WorkflowInfo): string {
  const wf = info.load.workflow;
  if (!wf) return "";
  const start = startNode(wf);
  const seen = new Set<string>();
  const path: string[] = [];
  let id = start?.id;
  while (id && !seen.has(id) && path.length < 9) {
    seen.add(id);
    path.push(id);
    const next = outgoing(wf, id).find((e) => !seen.has(e.to));
    id = next?.to;
  }
  return path.join(" → ") + (id ? " → …" : "");
}

export class NewRunDialog implements Dialog {
  private readonly workflows: WorkflowInfo[];
  private readonly onSubmit: (req: NewRunRequest) => void;
  private readonly onClose: () => void;
  private wfIndex = 0;
  private field = 0;
  private readonly task = new Input({ prompt: "" });
  private extraInputs = new Map<string, Input>();
  private error: string | undefined;
  /** Submitted, the run is being started (model check, worktree): further keys except esc are ignored */
  private starting = false;
  /** Values to fill in for inputs of whichever workflow is chosen (e.g. the ticket of a backlog card) */
  private readonly preset: Record<string, string>;

  /**
   * `prefill`: start with this workflow (by name) and these values, e.g. for a ticket: the
   * implement-ticket workflow, its title as the task and its path in the ticket field. The person
   * can still change all of it, also choose another workflow; the values then fill in its fields of
   * the same name.
   */
  constructor(workflows: WorkflowInfo[], onSubmit: (req: NewRunRequest) => void, onClose: () => void, prefill?: { workflow?: string; inputs?: Record<string, string> }) {
    this.workflows = workflows;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    this.preset = { ...(prefill?.inputs ?? {}) };
    const valid = (w: WorkflowInfo) => !w.load.diagnostics.some((d) => d.level === "error");
    const wanted = prefill?.workflow ? workflows.findIndex((w) => valid(w) && w.name === prefill.workflow) : -1;
    this.wfIndex = wanted >= 0 ? wanted : Math.max(0, workflows.findIndex(valid));
    if (this.preset.task) this.task.setValue(this.preset.task);
    this.syncInputs();
    // with everything filled in, ⏎ starts: put the cursor on the last field
    if (this.preset.task) this.field = this.fieldCount - 1;
  }

  private get current(): WorkflowInfo | undefined {
    return this.workflows[this.wfIndex];
  }

  private syncInputs(): void {
    const names = (this.current?.inputs ?? []).filter((n) => n !== "task");
    const next = new Map<string, Input>();
    for (const name of names) {
      let input = this.extraInputs.get(name);
      if (!input) {
        input = new Input({ prompt: "" });
        const value = this.preset[name];
        if (value) input.setValue(value);
      }
      next.set(name, input);
    }
    this.extraInputs = next;
  }

  /** Fields: 0 = workflow, 1 = task, then further inputs */
  private get fieldCount(): number {
    return 2 + this.extraInputs.size;
  }

  private activeInput(): Input | undefined {
    if (this.field === 1) return this.task;
    if (this.field >= 2) return [...this.extraInputs.values()][this.field - 2];
    return undefined;
  }

  private submit(): void {
    const info = this.current;
    if (!info) return;
    if (info.load.diagnostics.some((d) => d.level === "error")) {
      this.error = "Workflow has errors (see above)";
      return;
    }
    const title = this.task.getValue().trim();
    if (!title) {
      this.error = "Please enter a task";
      this.field = 1;
      return;
    }
    const inputs: Record<string, string> = { task: title };
    for (const [name, input] of this.extraInputs) {
      const v = input.getValue().trim();
      if (!v) {
        this.error = `Please fill in ${name}`;
        this.field = 2 + [...this.extraInputs.keys()].indexOf(name);
        return;
      }
      inputs[name] = v;
    }
    // starting takes a few seconds (model check, worktree): a second ⏎ must not start a second run
    this.starting = true;
    this.error = undefined;
    this.onSubmit({ workflowPath: info.path, title, inputs });
  }

  /** The start failed: show why, and accept input again */
  setError(message: string): void {
    this.starting = false;
    this.error = message;
  }

  get isStarting(): boolean {
    return this.starting;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (this.starting) return;
    if (matchesKey(data, "tab") || matchesKey(data, "down")) {
      this.field = (this.field + 1) % this.fieldCount;
      return;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
      this.field = (this.field - 1 + this.fieldCount) % this.fieldCount;
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.field < this.fieldCount - 1) this.field++;
      else this.submit();
      return;
    }
    if (matchesKey(data, "ctrl+s")) {
      this.submit();
      return;
    }
    if (this.field === 0) {
      if (matchesKey(data, "left") || matchesKey(data, "right") || data === " ") {
        const dir = matchesKey(data, "left") ? -1 : 1;
        this.wfIndex = (this.wfIndex + dir + this.workflows.length) % Math.max(1, this.workflows.length);
        this.syncInputs();
        this.error = undefined;
      }
      return;
    }
    this.error = undefined;
    this.activeInput()?.handleInput(data);
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 90);
    const inner = w - 4;
    const labelW = 11;
    const info = this.current;
    const lines: string[] = [];
    const mark = (i: number) => (i === this.field ? c.orange("▶ ") : "  ");
    const label = (i: number, text: string) => (i === this.field ? c.white(fit(text, labelW)) : c.gray(fit(text, labelW)));

    if (!info) {
      lines.push(c.red("No workflows found."), c.gray("Create .fabro files in .board/workflows/ or use `pi-board init`."));
    } else {
      const source = info.bundled ? c.darkGray(" (example)") : "";
      const wfText = `${c.gray("◀")} ${c.bold(c.white(info.name))}${source} ${c.gray("▶")}  ${c.darkGray(`${this.wfIndex + 1}/${this.workflows.length}`)}`;
      lines.push(`${mark(0)}${label(0, "Workflow")} ${wfText}`);
      lines.push(`  ${" ".repeat(labelW)} ${c.gray(fit(pathPreview(info), inner - labelW - 3))}`);
      const fieldWidth = inner - labelW - 3;
      const taskField = this.field === 1 ? inputLine(this.task, fieldWidth) : this.task.getValue() || c.darkGray("e.g. Add rate limiting to auth endpoints");
      lines.push(`${mark(1)}${label(1, "Task")} ${taskField}`);
      let i = 2;
      for (const [name, input] of this.extraInputs) {
        const value = this.field === i ? inputLine(input, fieldWidth) : input.getValue() || c.darkGray("(required)");
        lines.push(`${mark(i)}${label(i, name)} ${value}`);
        i++;
      }
      lines.push("");
      const errors = info.load.diagnostics.filter((d) => d.level === "error");
      const warnings = info.load.diagnostics.filter((d) => d.level === "warning");
      if (errors.length > 0) {
        lines.push(c.red(`✗ ${errors.length} error(s) in the workflow:`));
        for (const d of errors.slice(0, 5)) lines.push(...wrapText(c.red(`  ${d.line ? `L${d.line} ` : ""}${d.message}`), inner));
      } else {
        const wf = info.load.workflow!;
        const nodes = [...wf.nodes.values()];
        const gates = nodes.filter((n) => n.type === "human").length;
        const llm = nodes.filter((n) => n.type === "agent" || n.type === "prompt").length;
        lines.push(c.green(`✓ Graph valid · ${nodes.length} nodes · ${llm} LLM stages · ${gates} human gates`));
      }
      for (const d of warnings.slice(0, 3)) lines.push(...wrapText(c.yellow(`  ⚠ ${d.message}`), inner));
    }
    if (this.error) lines.push("", c.red(this.error));
    lines.push("");
    if (this.starting) lines.push(c.orange("Starting … (creating the worktree)"));
    lines.push(c.gray(this.starting ? "esc close (the run still starts)" : "←→ select workflow · tab/↑↓ field · ⏎ next/start · esc cancel"));
    return box(lines.map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white("New run") });
  }
}

// ------------------------------------------------------------------ Input

// ------------------------------------------------------------------ New ticket

export interface NewTicketRequest {
  feature: string;
  title: string;
  what: string;
  /** Acceptance criteria as typed: separated by ";" */
  criteria: string;
  /** Blockers as typed: "03, 04" */
  blockedBy: string;
  /** ctrl+s: start implement-ticket right after creating it */
  start: boolean;
}

/**
 * n on the board: a new backlog ticket. One line per field; criteria are separated by ";".
 * Feature: ←→ through the repo's ticket folders, or type a new name. ⏎ on the last field creates
 * it; ctrl+s, in any field, creates and starts it.
 */
export class NewTicketDialog implements Dialog {
  private readonly features: string[];
  private readonly onSubmit: (req: NewTicketRequest) => void;
  private readonly onClose: () => void;
  private readonly fields = {
    title: new Input({ prompt: "" }),
    what: new Input({ prompt: "" }),
    criteria: new Input({ prompt: "" }),
    blockedBy: new Input({ prompt: "" }),
    feature: new Input({ prompt: "" }),
  };
  private readonly order = ["title", "what", "criteria", "blockedBy", "feature"] as const;
  private field = 0;
  private featureIndex: number;
  private error: string | undefined;
  private busy = false;

  /** `features`: existing ticket folders, most recent first; `feature`: the one to start with */
  constructor(features: string[], feature: string, onSubmit: (req: NewTicketRequest) => void, onClose: () => void) {
    this.features = features.length > 0 ? features : [feature];
    this.featureIndex = Math.max(0, this.features.indexOf(feature));
    setValueAtEnd(this.fields.feature, feature);
    this.onSubmit = onSubmit;
    this.onClose = onClose;
  }

  private get current(): (typeof this.order)[number] {
    return this.order[this.field]!;
  }

  private submit(start: boolean): void {
    const title = this.fields.title.getValue().trim();
    if (!title) {
      this.error = "Please enter a title";
      this.field = 0;
      return;
    }
    const feature = this.fields.feature.getValue().trim();
    if (!feature) {
      this.error = "Please enter a feature";
      this.field = this.order.indexOf("feature");
      return;
    }
    this.busy = true;
    this.error = undefined;
    this.onSubmit({
      feature,
      title,
      what: this.fields.what.getValue().trim(),
      criteria: this.fields.criteria.getValue(),
      blockedBy: this.fields.blockedBy.getValue(),
      start,
    });
  }

  /** Creating failed: show why, accept input again */
  setError(message: string): void {
    this.busy = false;
    this.error = message;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (this.busy) return;
    if (matchesKey(data, "ctrl+s")) {
      this.submit(true);
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "down")) {
      this.field = (this.field + 1) % this.order.length;
      return;
    }
    if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
      this.field = (this.field - 1 + this.order.length) % this.order.length;
      return;
    }
    if (matchesKey(data, "enter")) {
      if (this.field < this.order.length - 1) this.field++;
      else this.submit(false);
      return;
    }
    // feature: ←→ through the existing folders, typing a name makes a new one
    if (this.current === "feature" && (matchesKey(data, "left") || matchesKey(data, "right")) && this.features.length > 1) {
      const dir = matchesKey(data, "left") ? -1 : 1;
      this.featureIndex = (this.featureIndex + dir + this.features.length) % this.features.length;
      setValueAtEnd(this.fields.feature, this.features[this.featureIndex]!);
      return;
    }
    this.error = undefined;
    this.fields[this.current].handleInput(data);
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 90);
    const inner = w - 4;
    const labelW = 13;
    const fieldWidth = inner - labelW - 3;
    const labels: Record<(typeof this.order)[number], string> = {
      title: "Title",
      what: "What to build",
      criteria: "Criteria",
      blockedBy: "Blocked by",
      feature: "Feature",
    };
    const hints: Record<(typeof this.order)[number], string> = {
      title: "e.g. Power operation",
      what: "optional; the title if empty",
      criteria: "optional; separate with ;",
      blockedBy: "optional, e.g. 03, 04",
      feature: "",
    };
    const lines: string[] = [];
    this.order.forEach((key, i) => {
      const active = i === this.field;
      const mark = active ? c.orange("▶ ") : "  ";
      const label = active ? c.white(fit(labels[key], labelW)) : c.gray(fit(labels[key], labelW));
      const input = this.fields[key];
      let value: string;
      if (key === "feature") {
        // the name, the arrows to choose an existing one, and whether it exists
        const name = input.getValue().trim();
        const tag = name ? (this.features.includes(name) ? c.darkGray(" (existing)") : c.orange(" (new)")) : "";
        const arrows = active && this.features.length > 1;
        const room = Math.max(8, fieldWidth - (arrows ? 4 : 0) - 11);
        const shown = active ? inputLine(input, room) : name;
        value = arrows ? `${c.gray("◀")} ${shown} ${c.gray("▶")}${tag}` : `${shown}${tag}`;
      } else {
        value = active ? inputLine(input, fieldWidth) : input.getValue() || c.darkGray(hints[key]);
      }
      lines.push(`${mark}${label} ${value}`);
    });
    lines.push("");
    lines.push(c.gray(`Written as .scratch/${this.fields.feature.getValue().trim() || "…"}/issues/<NN>-<title>.md and committed, ready-for-agent.`));
    if (this.error) lines.push("", c.red(this.error));
    if (this.busy) lines.push("", c.orange("Creating the ticket …"));
    lines.push("");
    lines.push(c.gray(this.busy ? "esc close" : "tab/↑↓ field · ⏎ next/create · ctrl+s create and start · esc cancel"));
    return box(lines.map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white("New ticket") });
  }
}

export class InputDialog implements Dialog {
  private readonly title: string;
  private readonly message: string;
  private readonly onSubmit: (value: string) => string | undefined;
  private readonly onClose: () => void;
  private readonly input = new Input({ prompt: "" });
  private error: string | undefined;

  /** onSubmit returns an error message if the input is invalid */
  constructor(title: string, message: string, initial: string, onSubmit: (value: string) => string | undefined, onClose: () => void) {
    this.title = title;
    this.message = message;
    this.onSubmit = onSubmit;
    this.onClose = onClose;
    this.input.setValue(initial);
    this.input.focused = true;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.onClose();
      return;
    }
    if (matchesKey(data, "enter")) {
      this.error = this.onSubmit(this.input.getValue().trim());
      return;
    }
    this.error = undefined;
    this.input.handleInput(data);
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 70);
    const lines = [...wrapText(this.message, w - 4), "", `${c.orange("›")} ${inputLine(this.input, w - 8)}`];
    if (this.error) lines.push("", c.red(this.error));
    lines.push("", c.gray("⏎ apply · esc cancel"));
    return box(lines.map((l) => ` ${l}`), w, { border: c.lightBlue, title: c.white(this.title) });
  }
}

// ------------------------------------------------------------------ Confirmation

export class ConfirmDialog implements Dialog {
  private readonly title: string;
  private readonly message: string;
  private readonly onYes: () => void;
  private readonly onNo: () => void;
  private readonly danger: boolean;

  constructor(title: string, message: string, onYes: () => void, onNo: () => void, danger = false) {
    this.title = title;
    this.message = message;
    this.onYes = onYes;
    this.onNo = onNo;
    this.danger = danger;
  }

  handleInput(data: string): void {
    if (data === "y" || data === "Y" || data === "j" || data === "J") this.onYes();
    else if (data === "n" || data === "N" || matchesKey(data, "escape")) this.onNo();
  }

  render(width: number): string[] {
    const w = dialogWidth(width, 70);
    const lines = [...wrapText(this.message, w - 4), "", c.gray("y yes · n no")];
    return box(lines.map((l) => ` ${l}`), w, { border: this.danger ? c.red : c.lightBlue, title: c.white(this.title) });
  }
}
