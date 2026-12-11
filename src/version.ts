// The version of this package, from its package.json (sources: ../, build in dist/: ../../).

import { existsSync, readFileSync } from "node:fs";

function readVersion(): string {
  for (const rel of ["../package.json", "../../package.json"]) {
    const url = new URL(rel, import.meta.url);
    if (!existsSync(url)) continue;
    try {
      const pkg = JSON.parse(readFileSync(url, "utf8")) as { name?: string; version?: string };
      if (pkg.name === "pi-fab" && pkg.version) return pkg.version;
    } catch {
      // try the next one
    }
  }
  return "unknown";
}

export const VERSION = readVersion();
