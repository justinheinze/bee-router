#!/usr/bin/env node
import { main } from "../src/cli.mjs";

const code = await main(process.argv.slice(2));
if (code != null) {
  process.exitCode = code;
  // A connection kept open after a delivery would hold the process for a few seconds:
  // leave as soon as the output is written.
  process.stdout.write("", () => process.exit(code));
}
