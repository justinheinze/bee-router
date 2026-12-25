// The Bee CLI, as this router uses it: JSON commands, and the live stream.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { run, commandLine } from "./proc.mjs";

/** True when an error from the Bee CLI means "log in again". */
export const isLoginError = (e) => /not logged in|unauthori[sz]ed|\b401\b|log ?in|expired/i.test(String(e?.message ?? e));

/**
 * getCommand() returns bee.command from the config ("bee", or a path, or a list).
 * It is asked every time, so a change to the config applies at once.
 * cwd: the folder a relative path in the command starts at (the config's folder).
 */
export function createBee(getCommand = () => "bee", { runner = run, cwd = undefined } = {}) {
  return {
    /** Runs `bee <args> --json` and returns the parsed answer. */
    async json(...args) {
      const { cmd, args: base } = commandLine(getCommand());
      const out = await runner(cmd, [...base, ...args.map(String), "--json"], { timeoutMs: 60_000, cwd });
      try { return JSON.parse(out); }
      catch { throw new Error(`bee ${args.slice(0, 2).join(" ")} didn't answer with JSON: ${out.trim().split(/\r?\n/)[0]?.slice(0, 120) ?? ""}`); }
    },

    /**
     * Starts `bee stream --types … --json`. onLine gets each line it prints; onClose its exit code.
     * Returns the child process (kill() it to stop).
     */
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
