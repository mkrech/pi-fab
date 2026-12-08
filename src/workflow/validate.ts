// Validation following Fabro's rules plus pi-board v1 limits.

import { type Workflow, SUPPORTED_TYPES, bool, int, isLlmNode, outgoing, parseDuration, str } from "./model.ts";
import { PHASES } from "../engine/types.ts";
import { PI_RESOURCE_ATTRS } from "./pi-resources.ts";
import { parseStylesheet } from "./stylesheet.ts";
import { parseCondition } from "./condition.ts";
import { placeholdersInShellQuotes } from "./template.ts";

export interface Diagnostic {
  level: "error" | "warning";
  message: string;
  line?: number;
}

const FIDELITIES = new Set(["full", "compact", "truncate", "summary:high", "summary:medium", "summary:low"]);

export function validateWorkflow(workflow: Workflow): Diagnostic[] {
  const out: Diagnostic[] = [];
  const error = (message: string, line?: number) => out.push({ level: "error", message, ...(line ? { line } : {}) });
  const warn = (message: string, line?: number) => out.push({ level: "warning", message, ...(line ? { line } : {}) });

  const nodes = [...workflow.nodes.values()];
  const starts = nodes.filter((n) => n.type === "start");
  const exits = nodes.filter((n) => n.type === "exit");
  if (starts.length !== 1) error(`Exactly one start node required (shape=Mdiamond), found: ${starts.length}`);
  if (exits.length !== 1) error(`Exactly one exit node required (shape=Msquare), found: ${exits.length}`);

  for (const [id, line] of workflow.undeclared) {
    error(`Node "${id}" is used in an edge but never declared`, line);
  }

  for (const edge of workflow.edges) {
    const from = workflow.nodes.get(edge.from);
    const to = workflow.nodes.get(edge.to);
    if (to?.type === "start") error(`Edge ${edge.from} -> ${edge.to}: the start node must not have incoming edges`, edge.line);
    if (from?.type === "exit") error(`Edge ${edge.from} -> ${edge.to}: the exit node must not have outgoing edges`, edge.line);
    if (edge.conditionError) error(edge.conditionError, edge.line);
    const fidelity = str(edge.attrs, "fidelity");
    if (fidelity !== undefined && !FIDELITIES.has(fidelity)) error(`Unknown fidelity "${fidelity}"`, edge.line);
    if (bool(edge.attrs, "loop_restart")) warn(`loop_restart is ignored in v1 (${edge.from} -> ${edge.to})`, edge.line);
  }

  // Reachability
  const start = starts[0];
  if (start) {
    const seen = new Set<string>([start.id]);
    const queue = [start.id];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const edge of outgoing(workflow, id)) {
        if (!seen.has(edge.to) && workflow.nodes.has(edge.to)) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
      // Retry targets count as reachable
      const node = workflow.nodes.get(id);
      for (const key of ["retry_target", "fallback_retry_target"]) {
        const target = node ? str(node.attrs, key) : undefined;
        if (target && !seen.has(target) && workflow.nodes.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
    for (const node of nodes) {
      if (!seen.has(node.id)) error(`Node "${node.id}" is not reachable from the start`, node.line);
    }
  }

  for (const node of nodes) {
    if (node.unknownType !== undefined) {
      error(`Unknown node type "${node.unknownType}" on "${node.id}"`, node.line);
      continue;
    }
    if (!SUPPORTED_TYPES.has(node.type)) {
      error(`Node type "${node.type}" (${node.id}) is not supported in pi-board v1`, node.line);
    }
    const hasPrompt = node.attrs.prompt !== undefined;
    const hasScript = node.attrs.script !== undefined;
    if (hasPrompt && hasScript) error(`"${node.id}" has both prompt and script; only one of them is allowed`, node.line);
    if (isLlmNode(node) && !hasPrompt) error(`LLM node "${node.id}" needs a prompt attribute`, node.line);
    if (node.type === "command" && !hasScript) error(`Command node "${node.id}" needs a script attribute`, node.line);
    if (hasScript && str(node.attrs, "language") !== "python") {
      const quoted = placeholdersInShellQuotes(str(node.attrs, "script") ?? "");
      if (quoted.length > 0) {
        warn(
          `"${node.id}": ${quoted.map((n) => `{{ ${n} }}`).join(", ")} stands inside quotes in the script. ` +
            "pi-board quotes placeholder values itself; inside '…' or \"…\" that no longer protects, so $(…) in the value would run. " +
            "Remove the quotes around the placeholder (e.g. spec={{ inputs.spec }}).",
          node.line,
        );
      }
    }

    const out = outgoing(workflow, node.id);
    if (node.type !== "exit" && out.length === 0) error(`Node "${node.id}" has no outgoing edge`, node.line);
    if (node.type === "conditional") {
      if (out.length < 2 || !out.some((e) => e.conditionText)) {
        error(`Conditional node "${node.id}" needs several outgoing edges with conditions`, node.line);
      }
    }
    if (node.type === "human") {
      const choices = out.filter((e) => !e.freeform && !e.conditionText);
      if (choices.length === 0 && !out.some((e) => e.freeform)) {
        error(`Human gate "${node.id}" needs at least one option (edge label) or a freeform edge`, node.line);
      }
      for (const edge of choices) {
        if (!edge.label) warn(`Edge ${edge.from} -> ${edge.to} at the human gate has no label`, edge.line);
      }
    }

    const fidelity = str(node.attrs, "fidelity");
    if (fidelity !== undefined && !FIDELITIES.has(fidelity)) error(`Unknown fidelity "${fidelity}" on "${node.id}"`, node.line);
    if (str(node.attrs, "thread_id") !== undefined && (fidelity ?? str(workflow.attrs, "default_fidelity")) !== "full") {
      error(`"${node.id}": thread_id requires fidelity="full"`, node.line);
    }
    for (const key of ["retry_target", "fallback_retry_target"]) {
      const target = str(node.attrs, key);
      if (target !== undefined && !workflow.nodes.has(target)) error(`${key} "${target}" on "${node.id}" does not exist`, node.line);
    }
    const phase = str(node.attrs, "phase");
    if (phase !== undefined && !PHASES.has(phase)) error(`Unknown phase "${phase}" on "${node.id}" (allowed: plan, work, verify)`, node.line);
    const schema = str(node.attrs, "output_schema");
    if (schema !== undefined && schema !== "routing") {
      error(`"${node.id}": output_schema="${schema}" is not supported in v1, only "routing"`, node.line);
    }
    if (str(node.attrs, "backend") === "acp") error(`"${node.id}": backend="acp" is not supported (pi is the backend)`, node.line);
    if (str(node.attrs, "selection") === "random") warn(`"${node.id}": selection="random" is treated deterministically in v1`, node.line);
    if (str(node.attrs, "version") !== undefined && bool(node.attrs, "version") === undefined) {
      error(`"${node.id}": version must be true or false`, node.line);
    }
    if (bool(node.attrs, "version") && (node.type === "human" || node.type === "conditional" || node.type === "start" || node.type === "exit")) {
      warn(`"${node.id}": version=true only has an effect on agent, prompt and command nodes`, node.line);
    }
    const mcp = str(node.attrs, "pi.mcp");
    if (mcp !== undefined && bool(node.attrs, "pi.mcp") === undefined) error(`"${node.id}": pi.mcp must be true or false`, node.line);
    if (!isLlmNode(node) && PI_RESOURCE_ATTRS.some((k) => node.attrs[k] !== undefined)) {
      warn(`"${node.id}": pi.extensions/pi.skills/pi.mcp only apply to agent and prompt nodes`, node.line);
    }
    if (node.type === "stack.manager_loop") {
      const file = str(node.attrs, "stack.child_workflow");
      const inline = str(node.attrs, "stack.child_dot_source");
      if (file === undefined && inline === undefined) {
        error(`Sub-workflow "${node.id}" needs stack.child_workflow (file) or stack.child_dot_source`, node.line);
      }
      if (file !== undefined && file.replace(/^@/, "").trim() === "") error(`"${node.id}": stack.child_workflow is empty`, node.line);
      if (inline !== undefined && inline.trim() === "") error(`"${node.id}": stack.child_dot_source is empty`, node.line);
      if (file !== undefined && inline !== undefined) error(`"${node.id}": stack.child_workflow and stack.child_dot_source are mutually exclusive`, node.line);
      const cycles = str(node.attrs, "manager.max_cycles");
      if (cycles !== undefined && !((int(node.attrs, "manager.max_cycles") ?? 0) > 0)) {
        error(`"${node.id}": manager.max_cycles must be a positive whole number`, node.line);
      }
      const stop = str(node.attrs, "manager.stop_condition");
      if (stop !== undefined && stop.trim() !== "") {
        try {
          parseCondition(stop);
        } catch (err) {
          error(`"${node.id}": manager.stop_condition: ${(err as Error).message}`, node.line);
        }
      }
      if (str(node.attrs, "manager.poll_interval") !== undefined) {
        warn(`"${node.id}": manager.poll_interval is ignored (pi-board runs the child inline, there is nothing to poll)`, node.line);
      }
    } else if (Object.keys(node.attrs).some((k) => k.startsWith("inputs.") || k.startsWith("stack.") || k.startsWith("manager."))) {
      warn(`"${node.id}": inputs.*, stack.* and manager.* only apply to sub-workflow nodes (shape=house)`, node.line);
    }
    if (bool(node.attrs, "goal_gate") && !str(node.attrs, "retry_target") && !str(workflow.attrs, "retry_target")) {
      error(`Goal gate "${node.id}" needs a retry_target (on the node or the graph)`, node.line);
    }
  }

  for (const key of ["retry_target", "fallback_retry_target"]) {
    const target = str(workflow.attrs, key);
    if (target !== undefined && !workflow.nodes.has(target)) error(`Graph ${key} "${target}" does not exist`);
  }
  const fidelity = str(workflow.attrs, "default_fidelity");
  if (fidelity !== undefined && !FIDELITIES.has(fidelity)) error(`Unknown default_fidelity "${fidelity}"`);
  if (str(workflow.attrs, "pi.mcp") !== undefined && bool(workflow.attrs, "pi.mcp") === undefined) {
    error("Graph attribute pi.mcp must be true or false");
  }
  const budget = str(workflow.attrs, "budget");
  if (budget !== undefined && !parseDuration(budget)) error(`budget "${budget}" is not a duration (e.g. 20m, 1h)`);
  if (str(workflow.attrs, "pull_request") !== undefined && bool(workflow.attrs, "pull_request") === undefined) {
    error("Graph attribute pull_request must be true or false");
  }
  if (str(workflow.attrs, "delivery") !== undefined && bool(workflow.attrs, "delivery") === undefined) {
    error("Graph attribute delivery must be true or false");
  }
  if (str(workflow.attrs, "update") !== undefined && bool(workflow.attrs, "update") === undefined) {
    error("Graph attribute update must be true or false");
  }
  // pull_request=true together with an own delivery node is reported in load.ts, after expansion
  if (str(workflow.attrs, "budget_steer") !== undefined && bool(workflow.attrs, "budget_steer") === undefined) {
    error("Graph attribute budget_steer must be true or false");
  }
  if (budget === undefined && workflowUsesBudgetKeys(workflow)) {
    warn("Conditions use internal.remaining_min/budget_exhausted, but the graph has no budget");
  }

  // Nodes of a thread share one pi session; only the first node's resources take effect
  const threads = new Map<string, string[]>();
  for (const node of nodes) {
    const t = node.type === "agent" && str(node.attrs, "fidelity") === "full" ? str(node.attrs, "thread_id") : undefined;
    if (!t) continue;
    const key = PI_RESOURCE_ATTRS.map((k) => str(node.attrs, k) ?? "").join("|");
    threads.set(t, [...(threads.get(t) ?? []), key]);
  }
  for (const [t, keys] of threads) {
    if (new Set(keys).size > 1) {
      warn(`Thread "${t}": nodes have different pi.extensions/pi.skills/pi.mcp; the setting of the first executed node applies`);
    }
  }

  const stylesheet = str(workflow.attrs, "model_stylesheet");
  if (stylesheet !== undefined && !stylesheet.includes("{{")) {
    try {
      parseStylesheet(stylesheet);
    } catch (err) {
      error((err as Error).message);
    }
  }

  return out;
}

function workflowUsesBudgetKeys(workflow: Workflow): boolean {
  return workflow.edges.some((e) => /internal\.(remaining_min|budget_exhausted)/.test(e.conditionText ?? ""));
}

export function hasErrors(diagnostics: Diagnostic[]): boolean {
  return diagnostics.some((d) => d.level === "error");
}
