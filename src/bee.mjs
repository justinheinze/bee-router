// The Bee CLI: questions it answers in JSON, and its live stream of events.
//
// How the CLI behaves is taken from watching it (0.9.0) against a made-up server:
//   - A command that fails gives its reason on stderr, then prints how the command is used on
//     stdout, and exits 1. The reason is usually one line; it is many when Bee's servers answer
//     with an error page.
//   - `bee stream --json` prints one line of JSON an event. On connecting it prints what the
//     server's hello carries, which is a blank line when that is nothing. A stream that can't be
//     opened, or breaks, fails like any command: its usage text arrives where the events do.
//   - The `bee` on the PATH is a launcher that starts the real program and waits for it.
//     Stopping the launcher leaves that program running, and holding the launcher's output open.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { run, commandLine, ProcessError, stopProcess } from "./proc.mjs";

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

const isJson = (line) => { try { JSON.parse(line); return true; } catch { return false; } };

// npm creates a bee.cmd shim on Windows. Launch the native binary directly, so
// neither arguments nor transcript text need to pass through a command shell.
export function windowsBee(pathEnv, arch = process.arch) {
  for (const dir of pathEnv.split(";")) {
    if (!isAbsolute(dir)) continue;
    const direct = join(dir, "bee.exe");
    if (existsSync(direct)) return direct;
    const binary = join(dir, "node_modules", "@beeai", "cli", "dist", "platforms", `windows-${arch}`, "bee.exe");
    if (existsSync(binary)) return binary;
  }
  return null;
}

function beeCommand(value) {
  const line = commandLine(value);
  if (process.platform === "win32" && line.cmd === "bee") {
    line.cmd = process.env.BEE_CLI_BINARY || windowsBee(process.env.PATH ?? "");
    if (!line.cmd) throw new Error("Can't find bee.exe. Run npm.cmd install -g @beeai/cli or set bee.command to the path of bee.exe.");
  }
  return line;
}

/**
 * getCommand: how the CLI is run, read each time ("bee", or ["node", "/path/to/bee.js"]).
 * aliveMs: how long a stream has to go on after a line that isn't an event, for that line to count.
 */
export function createBee(getCommand = () => "bee", { runner = run, cwd = undefined, aliveMs = 1000 } = {}) {
  return {
    /** Runs `bee <args> --json` and returns the parsed answer. */
    async json(...args) {
      const { cmd, args: base } = runner === run ? beeCommand(getCommand()) : commandLine(getCommand());
      const what = `bee ${args.slice(0, 2).join(" ")}`;
      let out;
      try { out = await runner(cmd, [...base, ...args.map(String), "--json"], { timeoutMs: 60_000, cwd }); }
      catch (e) { throw refusal(what, e); }
      try { return JSON.parse(out); }
      catch { throw new Error(`${what} didn't answer with JSON: ${firstLine(out, 120)}`); }
    },

    /**
     * Starts `bee stream` and says what comes of it:
     *   onLine(line)    a sign of life: an event, or the line printed on connecting
     *   onStderr(line)  what the CLI had to say, one line a time it spoke
     *   onError(e)      it couldn't be started
     *   onClose(code)   it is over
     * Returns { kill() }, which stops the CLI and what it started.
     */
    stream(types, { onLine, onStderr, onError, onClose } = {}) {
      let line;
      try { line = beeCommand(getCommand()); }
      catch (e) {
        queueMicrotask(() => onError?.(e));
        return { kill() {} };
      }
      const { cmd, args } = line;
      // In a process group of its own, so that the launcher and the program it starts are stopped together.
      const grouped = process.platform !== "win32";
      const p = spawn(cmd, [...args, "stream", "--types", types.join(","), "--json"], { stdio: ["ignore", "pipe", "pipe"], cwd, detached: grouped, windowsHide: true });
      let over = false, held = null;
      const kill = () => {
        if (over) return;
        if (!grouped) return stopProcess(p);
        try { if (grouped && p.pid) { process.kill(-p.pid, "SIGTERM"); return; } } catch {}
        try { p.kill(); } catch {}
      };
      const end = () => { over = true; clearTimeout(held); process.off("exit", kill); };
      process.on("exit", kill);   // the router going down any other way than stop() takes the stream with it

      createInterface({ input: p.stdout }).on("line", (line) => {
        if (isJson(line)) { onLine?.(line); return; }
        // Not an event. Either the line printed on connecting, or the usage text of a stream that
        // failed, and those are told apart by what happens next: a stream that failed is gone at
        // once. So this counts only if the stream is still going a moment from now.
        if (held || over) return;
        held = setTimeout(() => { held = null; if (!over) onLine?.(line); }, aliveMs);
      });
      let quietUntil = 0;
      createInterface({ input: p.stderr }).on("line", (line) => {
        const said = firstLine(line);
        if (!said) return;
        const t = Date.now();
        if (t >= quietUntil) onStderr?.(said);
        quietUntil = t + 250;   // what follows at once is the rest of the same message
      });
      p.on("error", (e) => { end(); onError?.(e); });
      p.on("close", (code) => { end(); onClose?.(code); });
      return { pid: p.pid, kill };
    },
  };
}
