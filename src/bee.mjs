// The Bee CLI: questions it answers in JSON, and its live stream of events.
//
// How the CLI behaves is taken from watching it (0.9.0) against a made-up server:
//   - A command that fails gives its reason on stderr, then prints how the command is used on
//     stdout, and exits 1. The reason is usually one line; it is many when Bee's servers answer
//     with an error page.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { run, commandLine, ProcessError } from "./proc.mjs";

/** Node's own warnings, which come before anything a program run by Node says for itself. */
const NODE_WARNING = /^\(node:\d+\) |^\(Use `node --trace-/;

/** The first line of what a program said that says something: "" when it said nothing. */
export function firstLine(text, max = 240) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const s = line.trim();
    if (s && !NODE_WARNING.test(s)) return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }
  return "";
}

/** All that was said about a failure, for telling its kind: the message is only its first line. */
const allOf = (e) => `${e?.message ?? e}\n${typeof e?.stderr === "string" ? e.stderr.slice(0, 400) : ""}`;
/** True when an error from the Bee CLI means "log in again". */
export const isLoginError = (e) => /not logged in|unauthori[sz]ed|\b401\b|log ?in|expired/i.test(allOf(e));
/** True when an error from the Bee CLI means "Bee doesn't have that". */
export const isGone = (e) => /\bnot found\b|\b404\b/i.test(allOf(e));

/**
 * A failed command, in one line: the first line of the reason the CLI gave. What it printed on
 * stdout is how the command is used, never why it failed, so none of that is quoted. Everything
 * it printed stays on the error.
 */
function refusal(what, e) {
  if (typeof e?.code !== "number" || typeof e?.stderr !== "string") return e;   // it never ran, or ran too long: said in one line already
  const why = firstLine(e.stderr);
  return new ProcessError(`${what} exited ${e.code}${why ? `: ${why}` : ", and didn't say why"}`, { code: e.code, stdout: e.stdout ?? "", stderr: e.stderr });
}

/** getCommand: how the CLI is run, read each time ("bee", or ["node", "/path/to/bee.js"]). */
export function createBee(getCommand = () => "bee", { runner = run, cwd = undefined } = {}) {
  return {
    /** Runs `bee <args> --json` and returns the parsed answer. */
    async json(...args) {
      const { cmd, args: base } = commandLine(getCommand());
      const what = `bee ${args.slice(0, 2).join(" ")}`;
      let out;
      try { out = await runner(cmd, [...base, ...args.map(String), "--json"], { timeoutMs: 60_000, cwd }); }
      catch (e) { throw refusal(what, e); }
      try { return JSON.parse(out); }
      catch { throw new Error(`${what} didn't answer with JSON: ${firstLine(out, 120)}`); }
    },
    stream(types, { onLine, onStderr, onError, onClose } = {}) {
      const { cmd, args } = commandLine(getCommand());
      const p = spawn(cmd, [...args, "stream", "--types", types.join(","), "--json"], { stdio: ["ignore", "pipe", "pipe"], cwd });
      createInterface({ input: p.stdout }).on("line", (line) => { if (line.trim()) onLine?.(line); });
      p.stderr.on("data", (d) => onStderr?.(String(d)));
      p.on("error", (e) => onError?.(e));
      p.on("close", (code) => onClose?.(code));
      return p;
    },
  };
}
