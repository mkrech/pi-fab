// Which pi resources (extensions, skills, MCP) an LLM node gets. pi-fab's own attributes,
// not a Fabro standard:
//
//   pi.extensions = "all" | "none" | "<path>, builtin:<name>, …"
//   pi.skills     = "all" | "none" | "<path>, …"
//   pi.mcp        = true | false
//
// Precedence: node attribute, then graph attribute, otherwise "all" or true (pi default).
// Lists replace the automatic discovery: only the listed entries are loaded.

import type { Attrs } from "../dot/parse.ts";
import { bool, str } from "./model.ts";

export type ResourceSelection = "all" | "none" | string[];

export interface PiResources {
  extensions: ResourceSelection;
  skills: ResourceSelection;
  mcp: boolean;
}

export const PI_RESOURCE_ATTRS = ["pi.extensions", "pi.skills", "pi.mcp"] as const;

export function parseSelection(value: string | undefined): ResourceSelection | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "none") return "none";
  if (trimmed === "all") return "all";
  return trimmed.split(",").map((s) => s.trim()).filter(Boolean);
}

export function resolvePiResources(node: Attrs, graph: Attrs): PiResources {
  const pick = (key: string) => parseSelection(str(node, key) ?? str(graph, key));
  return {
    extensions: pick("pi.extensions") ?? "all",
    skills: pick("pi.skills") ?? "all",
    mcp: bool(node, "pi.mcp") ?? bool(graph, "pi.mcp") ?? true,
  };
}

/** pi command-line arguments for a selection */
export function piResourceArgs(r: PiResources): string[] {
  const args: string[] = [];
  if (r.extensions !== "all") {
    args.push("--no-extensions");
    if (Array.isArray(r.extensions)) for (const e of r.extensions) args.push("-e", e);
  }
  if (r.skills !== "all") {
    args.push("--no-skills");
    if (Array.isArray(r.skills)) for (const s of r.skills) args.push("--skill", s);
  }
  if (!r.mcp) args.push("--no-mcp");
  return args;
}

/** Short form for log and detail view, empty for the pi default */
export function describePiResources(r: PiResources): string {
  const part = (label: string, s: ResourceSelection) => (s === "all" ? "" : `${label}: ${s === "none" ? "none" : s.join(", ")}`);
  return [part("Extensions", r.extensions), part("Skills", r.skills), r.mcp ? "" : "no MCP"].filter(Boolean).join(" · ");
}
