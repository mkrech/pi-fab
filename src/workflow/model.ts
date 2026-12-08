// Workflow model: node types and typed attributes derived from the DOT graph.

import type { Attrs, DotGraph } from "../dot/parse.ts";
import { type ConditionAst, parseCondition } from "./condition.ts";
import type { Subflow } from "./subflow.ts";

export type NodeType =
  | "start"
  | "exit"
  | "agent"
  | "prompt"
  | "command"
  | "human"
  | "conditional"
  | "parallel"
  | "parallel.fan_in"
  | "wait"
  | "stack.manager_loop";

/** Node types that pi-board can execute in version 1 */
export const SUPPORTED_TYPES: ReadonlySet<NodeType> = new Set([
  "start",
  "exit",
  "agent",
  "prompt",
  "command",
  "human",
  "conditional",
  "stack.manager_loop",
]);

const SHAPE_TO_TYPE: Record<string, NodeType> = {
  Mdiamond: "start",
  Msquare: "exit",
  box: "agent",
  rect: "agent",
  rectangle: "agent",
  tab: "prompt",
  parallelogram: "command",
  hexagon: "human",
  diamond: "conditional",
  component: "parallel",
  tripleoctagon: "parallel.fan_in",
  insulator: "wait",
  house: "stack.manager_loop",
};

const TYPE_TO_SHAPE: Record<NodeType, string> = {
  start: "Mdiamond",
  exit: "Msquare",
  agent: "box",
  prompt: "tab",
  command: "parallelogram",
  human: "hexagon",
  conditional: "diamond",
  parallel: "component",
  "parallel.fan_in": "tripleoctagon",
  wait: "insulator",
  "stack.manager_loop": "house",
};

const KNOWN_TYPES = new Set<string>(Object.keys(TYPE_TO_SHAPE));

export type OnFailure = "route" | "exit" | "succeed";

export interface WorkflowNode {
  id: string;
  type: NodeType;
  /** Shape for stylesheet selectors (explicit or derived from the type) */
  shape: string;
  label: string;
  classes: string[];
  attrs: Attrs;
  line: number;
  /** Raw value of the type attribute if unknown (for validation) */
  unknownType?: string;
  /** House nodes this node is nested in, outermost first (only for nodes of sub-workflows) */
  scope?: string[];
  /** ID in its own workflow file (only for nodes of sub-workflows) */
  localId?: string;
}

export interface WorkflowEdge {
  from: string;
  to: string;
  label?: string;
  conditionText?: string;
  condition?: ConditionAst;
  conditionError?: string;
  weight: number;
  freeform: boolean;
  fidelity?: string;
  threadId?: string;
  line: number;
  attrs: Attrs;
}

export interface Workflow {
  name: string;
  attrs: Attrs;
  nodes: Map<string, WorkflowNode>;
  edges: WorkflowEdge[];
  undeclared: Map<string, number>;
  sourcePath?: string;
  /** Expanded sub-workflows by house node ID */
  subflows?: Map<string, Subflow>;
  /**
   * House node of the attached delivery (lib/deliver-pr.fabro), only in workflows loaded for a
   * run (loadRunWorkflow). Not reachable from the start: the runner enters it after the exit
   * (pull_request=true) or when a finished run is delivered with p.
   */
  delivery?: string;
  /**
   * House node of the attached update (lib/update.fabro): merges the base branch into the run,
   * resolves conflicts, checks and reviews. Like the delivery not reachable from the start; the
   * runner enters it when a finished run is brought up to date (key u, or m on a stale run).
   */
  update?: string;
}

export function str(attrs: Attrs, key: string): string | undefined {
  return attrs[key]?.text;
}

export function int(attrs: Attrs, key: string): number | undefined {
  const v = attrs[key]?.text;
  if (v === undefined || !/^[+-]?\d+$/.test(v.trim())) return undefined;
  return Number.parseInt(v, 10);
}

export function bool(attrs: Attrs, key: string): boolean | undefined {
  const v = attrs[key]?.text?.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "900s", "15m", "250ms" -> milliseconds; a plain number counts as seconds */
export function parseDuration(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/.exec(value);
  if (!m) return undefined;
  return Number(m[1]) * DURATION_UNITS[m[2] ?? "s"]!;
}

function resolveType(id: string, attrs: Attrs): { type: NodeType; unknownType?: string } {
  const explicit = str(attrs, "type");
  if (explicit !== undefined) {
    if (KNOWN_TYPES.has(explicit)) return { type: explicit as NodeType };
    return { type: "agent", unknownType: explicit };
  }
  const shape = str(attrs, "shape");
  if (shape !== undefined) return { type: SHAPE_TO_TYPE[shape] ?? "agent" };
  if (id === "start" || id === "Start") return { type: "start" };
  if (["exit", "Exit", "end", "End"].includes(id)) return { type: "exit" };
  if (attrs.script !== undefined) return { type: "command" };
  return { type: "agent" };
}

export function buildWorkflow(graph: DotGraph): Workflow {
  const nodes = new Map<string, WorkflowNode>();
  for (const dn of graph.nodes.values()) {
    const { type, unknownType } = resolveType(dn.id, dn.attrs);
    const classAttr = str(dn.attrs, "class") ?? "";
    const classes = [
      ...classAttr.split(/[\s,]+/).filter(Boolean),
      ...dn.subgraphClasses,
    ];
    nodes.set(dn.id, {
      id: dn.id,
      type,
      shape: str(dn.attrs, "shape") ?? TYPE_TO_SHAPE[type],
      label: str(dn.attrs, "label") ?? dn.id,
      classes: [...new Set(classes)],
      attrs: dn.attrs,
      line: dn.line,
      ...(unknownType !== undefined ? { unknownType } : {}),
    });
  }

  const edges: WorkflowEdge[] = graph.edges.map((de) => {
    const conditionText = str(de.attrs, "condition");
    let condition: ConditionAst | undefined;
    let conditionError: string | undefined;
    if (conditionText !== undefined && conditionText.trim() !== "") {
      try {
        condition = parseCondition(conditionText);
      } catch (err) {
        conditionError = (err as Error).message;
      }
    }
    const edge: WorkflowEdge = {
      from: de.from,
      to: de.to,
      weight: int(de.attrs, "weight") ?? 0,
      freeform: bool(de.attrs, "freeform") ?? false,
      line: de.line,
      attrs: de.attrs,
    };
    const label = str(de.attrs, "label");
    if (label !== undefined) edge.label = label;
    if (conditionText !== undefined && conditionText.trim() !== "") edge.conditionText = conditionText;
    if (condition) edge.condition = condition;
    if (conditionError) edge.conditionError = conditionError;
    const fidelity = str(de.attrs, "fidelity");
    if (fidelity !== undefined) edge.fidelity = fidelity;
    const threadId = str(de.attrs, "thread_id");
    if (threadId !== undefined) edge.threadId = threadId;
    return edge;
  });

  return { name: graph.name, attrs: graph.attrs, nodes, edges, undeclared: graph.undeclared };
}

/**
 * Graph-level default for a node. Nodes of sub-workflows never fall back to the parent graph:
 * their own graph's defaults were copied onto them when the child was expanded.
 */
export function graphAttrs(workflow: Workflow, node: WorkflowNode | undefined): Attrs {
  return node?.scope ? {} : workflow.attrs;
}

export function outgoing(workflow: Workflow, nodeId: string): WorkflowEdge[] {
  return workflow.edges.filter((e) => e.from === nodeId);
}

export function startNode(workflow: Workflow): WorkflowNode | undefined {
  return [...workflow.nodes.values()].find((n) => n.type === "start" && !n.scope);
}

export function isLlmNode(node: WorkflowNode): boolean {
  return node.type === "agent" || node.type === "prompt";
}
