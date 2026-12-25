#!/usr/bin/env node
// A stand-in program for the "command" destination: writes what it was given to the file named by
// ECHO_OUT, prints ECHO_SAY (or two lines), and exits with ECHO_EXIT.
import { writeFileSync } from "node:fs";
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("BEE_ROUTER_") || k.startsWith("ECHO_") || k === "API_KEY"));
  if (process.env.ECHO_OUT) writeFileSync(process.env.ECHO_OUT, JSON.stringify({ argv: process.argv.slice(2), env, stdin: input, cwd: process.cwd() }));
  if (process.env.ECHO_EXIT) { console.error(process.env.ECHO_SAY ?? "it broke"); process.exit(Number(process.env.ECHO_EXIT)); }
  console.log(process.env.ECHO_SAY ?? "working…\nfiled as NOTE-7");
});
