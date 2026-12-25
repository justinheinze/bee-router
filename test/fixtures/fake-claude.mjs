#!/usr/bin/env node
// A stand-in for `claude -p --output-format json --json-schema …`: answers in the shape Claude Code prints.
// It records its arguments and stdin in the file named by FAKE_CLAUDE_LOG.
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv, input }) + "\n");
  const schema = JSON.parse(argv[argv.indexOf("--json-schema") + 1]);
  let structured_output;
  if (schema.properties.noise) structured_output = { noise: input.includes("[noise]"), confident: true };
  else {
    const names = schema.properties.space.enum;
    const pick = input.includes("[noise]") ? "Nothing" : input.includes("[work]") ? "Work" : input.includes("[home]") ? "Personal" : names[0];
    structured_output = { space: pick, confident: !input.includes("[unsure]") };
  }
  console.log(JSON.stringify({ type: "result", is_error: false, result: "", structured_output }));
});
