#!/usr/bin/env node
// Entry point of the pi-fab command. Node does not strip TypeScript types in files under
// node_modules, so an installed package runs the build in dist/; a checkout (also through
// npm link, whose path Node resolves to the checkout) runs the sources directly.
const installed = import.meta.url.includes("/node_modules/");
await import(installed ? "../dist/bin/pi-fab.js" : "./pi-fab.ts");
