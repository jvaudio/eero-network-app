#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--record-pinned")) {
  console.error("Usage: node scripts/check-parity.mjs [--record-pinned]");
  process.exit(2);
}

const result = spawnSync(
  process.execPath,
  ["node_modules/vitest/vitest.mjs", "run", "test/parity/mesh-ui.test.ts"],
  {
    cwd: root,
    env: { ...process.env, EERO_PARITY_RECORD_PINNED: args[0] === "--record-pinned" ? "1" : "0" },
    stdio: "inherit",
  },
);
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
