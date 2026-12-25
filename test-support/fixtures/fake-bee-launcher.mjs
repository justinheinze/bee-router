#!/usr/bin/env node
// The real Bee CLI is two programs: a small launcher that starts the real one and waits for it.
// Stopping the launcher does not stop what it started, which goes on holding the launcher's
// output open. This stands in for that launcher, in front of the pretend CLI.
//
//   node fake-bee-launcher.mjs --world world.json conversations list --json

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const result = spawnSync(process.execPath, [fileURLToPath(new URL("./fake-bee.mjs", import.meta.url)), ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status ?? 1);
