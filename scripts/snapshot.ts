// Renders the TUI headless with demo data and prints the screens as text (without ANSI).
// Useful for checking the layout without a real terminal:  node scripts/snapshot.ts [width] [height]

import type { Terminal, TUI } from "@earendil-works/pi-tui";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { createDemoManager } from "../src/demo.ts";
import { BoardApp } from "../src/tui/app.ts";

const width = Number(process.argv[2] ?? 140);
const height = Number(process.argv[3] ?? 40);
const manager = createDemoManager();
const terminal = { rows: height, columns: width } as unknown as Terminal;
const tui = { requestRender() {} } as unknown as TUI;
const app = new BoardApp({ manager, tui, terminal, demo: true, onQuit: () => {} });

const show = (label: string) => {
  const lines = app.render(width);
  console.log(`\n===== ${label} (${lines.length} lines) =====`);
  for (const line of lines) {
    const plain = stripTerminalSequences(line);
    console.log(`|${plain}|`);
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const press = (keys: string) => app.handleInput(keys);

app.render(width); // starts reading the backlog
await sleep(9000);
show("Board");
press("\u001b[C"); // right
const pending = manager.list().find((r) => r.status === "waiting");
show("Board, column 2");
if (pending) {
  press("a");
  show("Gate dialog");
  press("\u001b"); // esc
}
press("\r");
show("Detail");
press("w");
show("Watch");
press("\u001b");
press("n");
show("New run");
process.exit(0);
