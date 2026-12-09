// Placeholders in goal, prompt, script and model_stylesheet.
// Supports the Fabro subset {{ goal }}, {{ inputs.NAME }}, {{ vars.NAME }}; inputs.NAME of
// sub-workflow nodes (shape=house) may also read {{ context.KEY }}.
// Not a full MiniJinja: there are no filters, loops or conditions.

export interface TemplateScope {
  goal?: string;
  inputs: Record<string, string>;
  vars: Record<string, string>;
  /** Only when rendering inputs.NAME of a sub-workflow node */
  context?: Record<string, unknown>;
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_\-]*)?)\s*\}\}/g;

export class TemplateError extends Error {
  readonly missing: string[];
  constructor(missing: string[]) {
    super(`Unbound variables: ${missing.join(", ")}`);
    this.name = "TemplateError";
    this.missing = missing;
  }
}

function lookup(name: string, scope: TemplateScope): string | undefined {
  if (name === "goal") return scope.goal;
  const [ns, key] = name.split(".", 2);
  if (!key) return undefined;
  if (ns === "inputs") return scope.inputs[key];
  if (ns === "vars") return scope.vars[key];
  if (ns === "context" && scope.context) {
    const value = scope.context[key];
    if (value === undefined || value === null) return undefined;
    return typeof value === "string" ? value : JSON.stringify(value);
  }
  return undefined;
}

/** Names of all placeholders in a text */
export function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);
}

export function render(text: string, scope: TemplateScope, quote?: (value: string) => string): string {
  const missing: string[] = [];
  const out = text.replace(PLACEHOLDER_RE, (whole, name: string) => {
    const value = lookup(name, scope);
    if (value === undefined) {
      missing.push(name);
      return whole;
    }
    return quote ? quote(value) : value;
  });
  if (missing.length > 0) throw new TemplateError([...new Set(missing)]);
  return out;
}

const PLACEHOLDER_AT = new RegExp(PLACEHOLDER_RE.source, "y");

/**
 * Placeholders that stand inside '…' or "…" in a shell script. pi-fab quotes every placeholder
 * value itself (shellQuote); inside quotes that quoting is undone: in "…" the single quotes are
 * literal, and '{{ x }}' becomes ''value'', i.e. the value unquoted. $(…) in the value then runs.
 * A simple scanner for sh: quotes, backslash escapes and # comments; it does not know heredocs
 * or nested $(…) and may therefore warn about a placeholder that is in fact safe.
 */
export function placeholdersInShellQuotes(script: string): string[] {
  const found: string[] = [];
  let quote: "'" | '"' | undefined;
  let wordStart = true;
  let i = 0;
  while (i < script.length) {
    if (script.startsWith("{{", i)) {
      PLACEHOLDER_AT.lastIndex = i;
      const m = PLACEHOLDER_AT.exec(script);
      if (m) {
        if (quote) found.push(m[1]!);
        i += m[0].length;
        wordStart = false;
        continue;
      }
    }
    const ch = script[i]!;
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      wordStart = false;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = undefined;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      wordStart = false;
      i++;
      continue;
    }
    if (ch === "#" && wordStart) {
      const nl = script.indexOf("\n", i);
      i = nl === -1 ? script.length : nl;
      continue;
    }
    wordStart = /[\s;&|()<>]/.test(ch);
    i++;
  }
  return [...new Set(found)];
}

/** Quoting for sh: one argument in single quotes */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Python string literal (JSON strings are valid Python literals) */
export function pythonQuote(value: string): string {
  return JSON.stringify(value);
}
