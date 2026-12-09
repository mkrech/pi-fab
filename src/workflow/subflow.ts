// Sub-workflows (Fabro: shape=house, stack.child_workflow).
//
// pi-fab expands a child workflow into the parent graph at load time. Child nodes get the
// prefix "<house>/" and keep their own graph defaults (fidelity, threads, visit and retry limits,
// stylesheet, pi resources). Edges into the house node lead to the child's start; edges into the
// child's exit lead back to the house node, which then routes with the parent's edges. This way
// gates, retries, threads, checkpoints and resume work inside the child unchanged.
// The runner maps child failures, manager.stop_condition and manager.max_cycles to the house node.

import type { Attrs } from "../dot/parse.ts";
import { type ConditionAst, parseCondition } from "./condition.ts";
import { type Workflow, type WorkflowEdge, type WorkflowNode, bool, int, str } from "./model.ts";
import { parseStylesheet, resolveStyle } from "./stylesheet.ts";
import type { Diagnostic } from "./validate.ts";

/** Maximum nesting depth of sub-workflows */
export const MAX_SUBFLOW_DEPTH = 3;

/**
 * Does this sub-workflow deliver the run as a PR/MR? Marked with graph [delivery=true]; a file
 * named deliver-pr.dot (or .fabro) counts too (copies made before the marker existed). Inline copies
 * (stack.child_dot_source) are recognised by the marker only.
 */
export function isDeliverySubflow(sub: Subflow): boolean {
  return sub.delivery === true || /(^|[\\/])deliver-pr\.(dot|fabro)$/.test(sub.source);
}

export interface Subflow {
  /** ID of the house node (with the prefixes of enclosing sub-workflows) */
  houseId: string;
  /** ID of the child's start node in the expanded graph */
  entry: string;
  /** Child workflow file (absolute) or "inline" */
  source: string;
  /** The child is a delivery as PR/MR (graph attribute delivery=true, e.g. lib/deliver-pr.dot) */
  delivery?: true;
  /** Name of the child graph */
  name: string;
  /** goal attribute of the child graph (template, rendered with the child's inputs) */
  goal?: string;
  /** model_stylesheet of the child with placeholders (rendered when the child starts); static ones are applied at load time */
  stylesheet?: string;
  /** inputs.NAME attributes of the house node (templates, rendered when the child starts) */
  inputs: Record<string, string>;
  stopCondition?: ConditionAst;
  maxCycles?: number;
}

/** Load function for child files (injected by load.ts to avoid an import cycle) */
export type LoadChild = (path: string, chain: string[]) => { workflow?: Workflow; diagnostics: Diagnostic[] };
export type LoadChildSource = (source: string, baseDir: string, chain: string[]) => { workflow?: Workflow; diagnostics: Diagnostic[] };

/** Graph attributes of the child that become node attributes (if the node does not set them itself) */
const NODE_DEFAULTS: Array<[graphKey: string, nodeKey: string]> = [
  ["max_node_visits", "max_visits"],
  ["default_max_retries", "max_retries"],
  ["retry_target", "retry_target"],
  ["fallback_retry_target", "fallback_retry_target"],
  ["on_failure", "on_failure"],
  ["pi.extensions", "pi.extensions"],
  ["pi.skills", "pi.skills"],
  ["pi.mcp", "pi.mcp"],
];

/** Node attributes that name another node of the same graph */
const NODE_REF_ATTRS = ["retry_target", "fallback_retry_target", "human.default_choice"];

const text = (value: string) => ({ text: value, quoted: true });

export function houseSource(node: WorkflowNode): { kind: "file"; ref: string } | { kind: "inline"; source: string } | undefined {
  const file = str(node.attrs, "stack.child_workflow");
  if (file !== undefined) return { kind: "file", ref: file.startsWith("@") ? file.slice(1) : file };
  const inline = str(node.attrs, "stack.child_dot_source");
  if (inline !== undefined) return { kind: "inline", source: inline };
  return undefined;
}

/**
 * Expand all house nodes of `workflow` in place. `chain` holds the files on the way here
 * (for cycle detection and depth). Returns diagnostics of the child files.
 */
export function expandSubflows(
  workflow: Workflow,
  resolvePath: (ref: string) => string,
  chain: string[],
  loadChild: LoadChild,
  loadChildSource: LoadChildSource,
  baseDir: string,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  workflow.subflows ??= new Map();
  const houses = [...workflow.nodes.values()].filter((n) => n.type === "stack.manager_loop" && !n.scope);
  for (const house of houses) {
    const src = houseSource(house);
    if (!src) continue; // reported by validate
    const where = `"${house.id}"`;
    if (chain.length > MAX_SUBFLOW_DEPTH) {
      out.push({ level: "error", message: `${where}: sub-workflows nested deeper than ${MAX_SUBFLOW_DEPTH} levels`, line: house.line });
      continue;
    }
    let load: { workflow?: Workflow; diagnostics: Diagnostic[] };
    let source: string;
    if (src.kind === "file") {
      source = resolvePath(src.ref);
      if (chain.includes(source)) {
        out.push({ level: "error", message: `${where}: sub-workflow cycle (${[...chain, source].map(shortName).join(" → ")})`, line: house.line });
        continue;
      }
      load = loadChild(source, chain);
      if (!load.workflow && load.diagnostics.length === 0) {
        out.push({ level: "error", message: `${where}: file ${src.ref} not found`, line: house.line });
        continue;
      }
    } else {
      // inline children count towards the depth like files (marker per house node)
      source = "inline";
      load = loadChildSource(src.source, baseDir, [...chain, `inline:${house.id}`]);
    }
    for (const d of load.diagnostics) {
      out.push({ level: d.level, message: `${where} › ${src.kind === "file" ? src.ref : "inline child"}${d.line ? ` line ${d.line}` : ""}: ${d.message}`, line: house.line });
    }
    if (!load.workflow || load.diagnostics.some((d) => d.level === "error")) continue;
    if (bool(load.workflow.attrs, "pull_request")) {
      out.push({ level: "warning", message: `${where}: pull_request=true of the sub-workflow is ignored; it only applies to the workflow a run starts`, line: house.line });
    }
    inlineSubflow(workflow, house, load.workflow, source);
  }
  return out;
}

function shortName(path: string): string {
  return path.split("/").at(-1) ?? path;
}

/** Expand `child` into `parent` at the (already added) house node; also used for the delivery node */
export function inlineSubflow(parent: Workflow, house: WorkflowNode, child: Workflow, source: string): void {
  parent.subflows ??= new Map();
  const prefix = `${house.id}/`;
  const id = (childId: string) => `${prefix}${childId}`;
  const childStart = [...child.nodes.values()].find((n) => n.type === "start" && !n.scope);
  const childExit = [...child.nodes.values()].find((n) => n.type === "exit" && !n.scope);
  if (!childStart || !childExit) return; // validate reported it

  // Child stylesheet applied at load time (node attributes win, as at runtime)
  const sheetText = str(child.attrs, "model_stylesheet");
  let sheet: ReturnType<typeof parseStylesheet> = [];
  if (sheetText && !sheetText.includes("{{")) {
    try {
      sheet = parseStylesheet(sheetText);
    } catch {
      sheet = [];
    }
  }
  const childFidelity = str(child.attrs, "default_fidelity");
  const childThread = str(child.attrs, "default_thread");

  for (const node of child.nodes.values()) {
    if (node === childExit) continue;
    const attrs: Attrs = { ...node.attrs };
    if (!node.scope) {
      for (const [graphKey, nodeKey] of NODE_DEFAULTS) {
        const v = child.attrs[graphKey];
        if (v !== undefined && attrs[nodeKey] === undefined) attrs[nodeKey] = v;
      }
      const style = resolveStyle(sheet, { id: node.id, shape: node.shape, classes: node.classes });
      for (const key of ["model", "provider", "reasoning_effort"]) {
        if (attrs[key] === undefined && style[key] !== undefined) attrs[key] = text(style[key]!);
      }
      // Child nodes keep their own fidelity and threads; they never share a session with the parent
      if (node.type === "agent" || node.type === "prompt") {
        const fidelity = str(attrs, "fidelity") ?? childFidelity ?? "compact";
        attrs.fidelity = text(fidelity);
        if (node.type === "agent" && fidelity === "full") attrs.thread_id = text(id(str(attrs, "thread_id") ?? childThread ?? "__run__"));
      }
    } else if (str(attrs, "thread_id") !== undefined) {
      attrs.thread_id = text(id(str(attrs, "thread_id")!));
    }
    for (const key of NODE_REF_ATTRS) {
      const ref = str(attrs, key);
      if (ref === undefined) continue;
      if (!node.scope && ref === childExit.id) {
        // a gate default to the exit ends the child; a retry target at the exit means no retry
        if (key === "human.default_choice") attrs[key] = text(house.id);
        else delete attrs[key];
        continue;
      }
      attrs[key] = text(id(ref));
    }
    const copy: WorkflowNode = {
      ...node,
      id: id(node.id),
      attrs,
      scope: [house.id, ...(node.scope ?? []).map(id)],
      localId: node.localId ?? node.id,
    };
    parent.nodes.set(copy.id, copy);
  }

  const redirect = (to: string) => (to === childExit.id ? house.id : id(to));
  for (const edge of child.edges) {
    if (!child.nodes.has(edge.from)) continue;
    const copy: WorkflowEdge = { ...edge, from: id(edge.from), to: redirect(edge.to) };
    if (edge.threadId !== undefined) copy.threadId = id(edge.threadId);
    parent.edges.push(copy);
  }
  for (const edge of parent.edges) {
    if (edge.to === house.id && !edge.from.startsWith(prefix)) edge.to = id(childStart.id);
  }

  const inputs: Record<string, string> = {};
  for (const [key, value] of Object.entries(house.attrs)) {
    if (key.startsWith("inputs.")) inputs[key.slice("inputs.".length)] = value.text;
  }
  const stopText = str(house.attrs, "manager.stop_condition");
  let stopCondition: ConditionAst | undefined;
  if (stopText !== undefined && stopText.trim() !== "") {
    try {
      stopCondition = parseCondition(stopText);
    } catch {
      stopCondition = undefined; // validate reported it
    }
  }
  const maxCycles = int(house.attrs, "manager.max_cycles");
  const goal = str(child.attrs, "goal");
  parent.subflows!.set(house.id, {
    houseId: house.id,
    entry: id(childStart.id),
    source,
    name: child.name,
    ...(bool(child.attrs, "delivery") ? { delivery: true as const } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(sheetText?.includes("{{") ? { stylesheet: sheetText } : {}),
    inputs,
    ...(stopCondition ? { stopCondition } : {}),
    ...(maxCycles !== undefined ? { maxCycles } : {}),
  });
  for (const [key, sub] of child.subflows ?? []) {
    parent.subflows!.set(id(key), { ...sub, houseId: id(sub.houseId), entry: id(sub.entry) });
  }
}

/** Innermost sub-workflow of a node, or undefined at the top level */
export function innermostHouse(node: WorkflowNode): string | undefined {
  return node.scope?.at(-1);
}
