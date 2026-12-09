// Load a workflow file: parse, resolve @file references, validate.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { DotParseError, parseDot } from "../dot/parse.ts";
import { parseCondition } from "./condition.ts";
import { type Workflow, type WorkflowNode, bool, buildWorkflow } from "./model.ts";
import { expandSubflows, inlineSubflow, isDeliverySubflow } from "./subflow.ts";
import { type Diagnostic, hasErrors, validateWorkflow } from "./validate.ts";

/** Extensions of workflow files: .dot, and .fabro from earlier versions of pi-fab */
export const WORKFLOW_EXTENSIONS = [".dot", ".fabro"] as const;

/**
 * The workflow file at path, or the same name with the other extension when only that exists:
 * a repo set up with .fabro files keeps working when a workflow names its child "x.dot", and
 * the other way round.
 */
export function workflowFile(path: string): string {
  if (existsSync(path)) return path;
  const ext = WORKFLOW_EXTENSIONS.find((e) => path.endsWith(e));
  if (!ext) return path;
  for (const other of WORKFLOW_EXTENSIONS) {
    const candidate = path.slice(0, -ext.length) + other;
    if (other !== ext && existsSync(candidate)) return candidate;
  }
  return path;
}

export interface LoadResult {
  workflow?: Workflow;
  diagnostics: Diagnostic[];
}

/** Attributes whose value may point with @ to a file relative to the workflow file */
const FILE_REF_ATTRS = ["prompt", "script", "output_schema"];

function resolveRef(ref: string, baseDir: string): string {
  const path = ref.slice(1);
  if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
  return resolve(baseDir, path);
}

/**
 * Parse, resolve @file references, validate and expand sub-workflows.
 * `chain` holds the workflow files that include this one (sub-workflows).
 */
export function loadWorkflowSource(source: string, sourcePath?: string, chain: string[] = [], baseDirOverride?: string): LoadResult {
  let graph;
  try {
    graph = parseDot(source);
  } catch (err) {
    if (err instanceof DotParseError) {
      return { diagnostics: [{ level: "error", message: err.message, line: err.line }] };
    }
    throw err;
  }
  const workflow = buildWorkflow(graph);
  if (sourcePath) workflow.sourcePath = sourcePath;
  const diagnostics: Diagnostic[] = [];

  const baseDir = baseDirOverride ?? (sourcePath ? dirname(sourcePath) : process.cwd());
  for (const node of workflow.nodes.values()) {
    for (const key of FILE_REF_ATTRS) {
      const value = node.attrs[key];
      if (!value || !value.text.startsWith("@")) continue;
      if (key === "output_schema" && value.text === "routing") continue;
      const file = resolveRef(value.text, baseDir);
      if (!existsSync(file)) {
        diagnostics.push({ level: "error", message: `"${node.id}": file ${value.text} not found`, line: node.line });
        continue;
      }
      node.attrs[key] = { text: readFileSync(file, "utf8"), quoted: true };
    }
  }

  diagnostics.push(...validateWorkflow(workflow));
  if (!hasErrors(diagnostics)) {
    const nextChain = sourcePath ? [...chain, sourcePath] : chain;
    diagnostics.push(
      ...expandSubflows(
        workflow,
        (ref) => workflowFile(ref.startsWith("~/") ? resolve(homedir(), ref.slice(2)) : resolve(baseDir, ref)),
        nextChain,
        (path, c) => (existsSync(path) && statSync(path).isFile() ? loadWorkflowFile(path, c) : { diagnostics: [] }),
        (src, dir, c) => loadWorkflowSource(src, undefined, c, dir),
        baseDir,
      ),
    );
    // only after expansion are deliveries in sub-workflows and inline copies known; only for the
    // workflow a run starts: in a sub-workflow, pull_request is ignored anyway (expandSubflows warns)
    const own = [...(workflow.subflows?.values() ?? [])].find(isDeliverySubflow);
    if (own && chain.length === 0 && bool(workflow.attrs, "pull_request")) {
      diagnostics.push({
        level: "warning",
        message: `pull_request=true is ignored: "${own.houseId}" delivers the run itself (a "Keep local" before it stays local; p still works)`,
        ...(workflow.nodes.get(own.houseId)?.line ? { line: workflow.nodes.get(own.houseId)!.line } : {}),
      });
    }
  }
  return { workflow, diagnostics };
}

export function loadWorkflowFile(path: string, chain: string[] = []): LoadResult {
  const absolute = resolve(path);
  return loadWorkflowSource(readFileSync(absolute, "utf8"), absolute, chain);
}

/** Is path an existing regular file (not a directory)? */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Start of the diagnostic when no delivery could be attached: "Delivery as PR/MR unavailable: <reason>" */
export const DELIVERY_UNAVAILABLE = "Delivery as PR/MR unavailable";

/** Label of the delivery node on the card and in the detail view */
export const DELIVERY_LABEL = "Deliver as PR/MR";

/**
 * Why loadRunWorkflow attached no delivery (without the DELIVERY_UNAVAILABLE prefix), or
 * undefined if it did. Errors of the workflow itself come first: then nothing was attached.
 */
export function deliveryUnavailableReason(load: LoadResult): string | undefined {
  const errors = load.diagnostics.filter((d) => d.level === "error").map((d) => d.message);
  if (!load.workflow || errors.length > 0) return `the workflow has errors: ${errors.join("; ") || "it does not load"}`;
  if (load.workflow.delivery) return undefined;
  const prefix = `${DELIVERY_UNAVAILABLE}: `;
  const note = load.diagnostics.find((d) => d.message.startsWith(prefix));
  return note ? note.message.slice(prefix.length) : "no delivery file given";
}

/**
 * Load a workflow for a run: like loadWorkflowFile, plus the delivery (`deliveryPath`, usually
 * lib/deliver-pr.dot) attached with attachDelivery. Without deliveryPath, or if the workflow
 * has errors, the result is that of loadWorkflowFile.
 */
export function loadRunWorkflow(path: string, deliveryPath?: string, updatePath?: string): LoadResult {
  const load = loadWorkflowFile(path);
  if (!load.workflow || hasErrors(load.diagnostics)) return load;
  const diagnostics = [...load.diagnostics];
  if (deliveryPath) diagnostics.push(...attachDelivery(load.workflow, deliveryPath));
  if (updatePath) diagnostics.push(...attachUpdate(load.workflow, updatePath));
  return { workflow: load.workflow, diagnostics };
}

/** Start of the diagnostic when no update could be attached */
export const UPDATE_UNAVAILABLE = "Update with the base branch unavailable";
/** Label of the update node on the card and in the detail view */
export const UPDATE_LABEL = "Update with base";

/**
 * Attach the update sub-workflow (lib/update.dot) as a house node "update" (update_2 … if the
 * name is taken), like attachDelivery: unreachable from the start, with an edge to the exit on
 * success; the runner enters it for u. Errors in the file are a warning, then u is unavailable.
 */
export function attachUpdate(workflow: Workflow, updatePath: string): Diagnostic[] {
  if (workflow.update) return [];
  const exit = [...workflow.nodes.values()].find((n) => n.type === "exit" && !n.scope);
  if (!exit) return [];
  const child = isFile(updatePath) ? loadWorkflowFile(updatePath, workflow.sourcePath ? [workflow.sourcePath] : []) : undefined;
  if (!child?.workflow || hasErrors(child.diagnostics)) {
    const why = child ? child.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ") : "file not found";
    return [{ level: "warning", message: `${UPDATE_UNAVAILABLE}: ${updatePath}: ${why}` }];
  }
  const candidates = ["update", ...Array.from({ length: 98 }, (_, i) => `update_${i + 2}`)];
  const id = candidates.find((c) => !workflow.nodes.has(c) && ![...workflow.nodes.keys()].some((k) => k.startsWith(`${c}/`)));
  if (!id) return [{ level: "warning", message: `${UPDATE_UNAVAILABLE}: no free node ID (update, update_2 … are all taken)` }];
  const text = (value: string) => ({ text: value, quoted: true });
  const house: WorkflowNode = {
    id,
    type: "stack.manager_loop",
    shape: "house",
    label: UPDATE_LABEL,
    classes: [],
    // the child gets the run's task and base branch
    attrs: {
      shape: text("house"),
      label: text(UPDATE_LABEL),
      "stack.child_workflow": text(updatePath),
      "inputs.task": text("{{ inputs.task }}"),
      "inputs.base": text("{{ context.update_base }}"),
    },
    line: 0,
  };
  workflow.nodes.set(id, house);
  workflow.edges.push({
    from: id,
    to: exit.id,
    conditionText: "outcome=succeeded",
    condition: parseCondition("outcome=succeeded"),
    weight: 0,
    freeform: false,
    line: 0,
    attrs: {},
  });
  inlineSubflow(workflow, house, child.workflow, resolve(updatePath));
  workflow.update = id;
  return [];
}

/**
 * Attach the delivery sub-workflow to a loaded workflow: a house node "deliver" (or deliver_pr,
 * deliver_pr_2 … if the workflow has a node of that name) with the child expanded and an edge
 * to the exit on success. No edge leads into it; the runner enters it after the exit
 * (pull_request=true) or for p. Errors in the delivery file are reported as diagnostics; then
 * nothing is attached and the workflow runs as before, only p is unavailable.
 */
export function attachDelivery(workflow: Workflow, deliveryPath: string): Diagnostic[] {
  if (workflow.delivery) return [];
  const exit = [...workflow.nodes.values()].find((n) => n.type === "exit" && !n.scope);
  if (!exit) return [];
  // the workflow's own file counts towards nesting depth and cycles, as for its other sub-workflows
  const child = isFile(deliveryPath) ? loadWorkflowFile(deliveryPath, workflow.sourcePath ? [workflow.sourcePath] : []) : undefined;
  if (!child?.workflow || hasErrors(child.diagnostics)) {
    const why = child ? child.diagnostics.filter((d) => d.level === "error").map((d) => d.message).join("; ") : "file not found";
    return [{ level: "warning", message: `${DELIVERY_UNAVAILABLE}: ${deliveryPath}: ${why}` }];
  }
  const notes: Diagnostic[] = [];
  if (bool(child.workflow.attrs, "pull_request")) {
    notes.push({ level: "warning", message: `pull_request=true in ${deliveryPath} is ignored; it only applies to the workflow a run starts` });
  }
  const candidates = ["deliver", "deliver_pr", ...Array.from({ length: 98 }, (_, i) => `deliver_pr_${i + 2}`)];
  const id = candidates.find((c) => !workflow.nodes.has(c) && ![...workflow.nodes.keys()].some((k) => k.startsWith(`${c}/`)));
  if (!id) return [{ level: "warning", message: `${DELIVERY_UNAVAILABLE}: no free node ID (deliver, deliver_pr, deliver_pr_2 … are all taken)` }];
  const text = (value: string) => ({ text: value, quoted: true });
  const house: WorkflowNode = {
    id,
    type: "stack.manager_loop",
    shape: "house",
    label: DELIVERY_LABEL,
    classes: [],
    attrs: { shape: text("house"), label: text(DELIVERY_LABEL), "stack.child_workflow": text(deliveryPath) },
    line: 0,
  };
  workflow.nodes.set(id, house);
  workflow.edges.push({
    from: id,
    to: exit.id,
    conditionText: "outcome=succeeded",
    condition: parseCondition("outcome=succeeded"),
    weight: 0,
    freeform: false,
    line: 0,
    attrs: {},
  });
  inlineSubflow(workflow, house, child.workflow, resolve(deliveryPath));
  workflow.delivery = id;
  // No second validateWorkflow here: it would report the delivery node as unreachable, which is
  // intended (the runner enters it directly). The child was validated when it was loaded.
  return notes;
}
