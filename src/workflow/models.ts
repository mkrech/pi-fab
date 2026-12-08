// Which pi models a workflow uses: the (provider, model) pairs of its agent and prompt nodes,
// resolved like WorkflowRunner.resolveModel does (node attributes before the stylesheet).
// Used by the model check before a run starts.

import { type Workflow, str } from "./model.ts";
import { parseStylesheet, resolveStyle, type StyleRule } from "./stylesheet.ts";
import { render, type TemplateScope } from "./template.ts";

export interface ModelRef {
  provider?: string;
  model?: string;
}

export function modelKey(ref: ModelRef): string {
  return `${ref.provider ?? ""}/${ref.model ?? ""}`;
}

export function describeModel(ref: ModelRef): string {
  if (!ref.provider && !ref.model) return "pi default model";
  return [ref.provider, ref.model].filter(Boolean).join("/");
}

/**
 * Distinct models of the nodes a run reaches from its start. The attached delivery and update are
 * left out (they only run later, on p/u or with pull_request=true). Stylesheets of sub-workflows
 * with placeholders need the child's inputs, which only exist at run time: those nodes count with
 * their own attributes.
 */
export function workflowModels(workflow: Workflow, scope: TemplateScope): ModelRef[] {
  const attached = [workflow.delivery, workflow.update].filter((h): h is string => !!h);
  let sheet: StyleRule[] = [];
  const source = str(workflow.attrs, "model_stylesheet");
  if (source) {
    try {
      sheet = parseStylesheet(render(source, scope));
    } catch {
      // the runner reports a broken stylesheet; here the nodes count without it
    }
  }
  const seen = new Map<string, ModelRef>();
  for (const node of workflow.nodes.values()) {
    if (node.type !== "agent" && node.type !== "prompt") continue;
    if (node.scope?.some((h) => attached.includes(h))) continue;
    const style = node.scope ? {} : resolveStyle(sheet, { id: node.id, shape: node.shape, classes: node.classes });
    const model = str(node.attrs, "model") ?? style.model;
    const provider = str(node.attrs, "provider") ?? style.provider;
    const ref: ModelRef = { ...(provider ? { provider } : {}), ...(model ? { model } : {}) };
    seen.set(modelKey(ref), ref);
  }
  return [...seen.values()];
}
