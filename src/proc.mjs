// Running other programs: the Bee CLI, a classifier, a command destination.
// Always an argument list, never a shell, so text from a conversation can't become a command.

import { spawn, spawnSync } from "node:child_process";
import { readdirSync, existsSync, accessSync, statSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join, sep, delimiter, resolve, normalize } from "node:path";

export class ProcessError extends Error {
  constructor(message, { code = null, stdout = "", stderr = "", timedOut = false, notFound = false } = {}) {
    super(message);
    this.name = "ProcessError";
    Object.assign(this, { code, stdout, stderr, timedOut, notFound });
  }
}

/** A path is named by its last part; a long argument is cut. */
const shortName = (s) => {
  const v = String(s);
  const name = /[\\/]/.test(v) ? v.split(/[\\/]/).filter(Boolean).at(-1) ?? v : v;
  return name.length > 40 ? `${name.slice(0, 39)}…` : name;
};

/**
 * Runs a program to the end and returns what it printed.
 * Rejects with a ProcessError when it can't start, exits with a code other than 0, or runs too long.
 */
export function run(cmd, args = [], { input = "", timeoutMs = 180_000, env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let p;
    try {
      p = spawn(cmd, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"], env: env ? { ...process.env, ...env } : process.env, cwd });
    } catch (e) {
      reject(new ProcessError(`couldn't start ${cmd}: ${e.message}`));
      return;
    }
    let out = "", err = "", settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    // Too long: stopped, and said at once. Waiting for its output to end would wait for whatever
    // it started as well (the Bee CLI is a launcher in front of the real program), which is left
    // holding that output and may be the very thing that hangs.
    const timer = setTimeout(() => {
      stopProcess(p);
      for (const io of [p.stdin, p.stdout, p.stderr]) io?.destroy();
      done(reject, new ProcessError(`${shortName(cmd)} took longer than ${Math.round(timeoutMs / 1000)} seconds`, { stdout: out, stderr: err, timedOut: true }));
    }, timeoutMs);
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("error", (e) => done(reject, new ProcessError(
      e.code === "ENOENT" ? `${shortName(cmd)} isn't installed, or isn't on the PATH` : `couldn't start ${shortName(cmd)}: ${e.message}`,
      { notFound: e.code === "ENOENT" },
    )));
    p.on("close", (code) => {
      if (code === 0) return done(resolve, out);
      const said = (err.trim() || out.trim()).slice(0, 400);
      // "node classify.mjs exited 3", not the whole path to each: the reason is shown to people.
      const called = [cmd, ...args.slice(0, 2)].map(shortName).join(" ").trim();
      done(reject, new ProcessError(`${called} exited ${code}${said ? `: ${said}` : ""}`, { code, stdout: out, stderr: err }));
    });
    p.stdin.on("error", () => {});   // the program closed its input early: its exit code says the rest
    p.stdin.end(input);
  });
}

/** On Windows the launcher may still be waiting for a child that owns the pipes. */
export function stopProcess(p) {
  if (!p?.pid || p.exitCode !== null || p.signalCode !== null) return;
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot, "System32", "taskkill.exe");
    if (spawnSync(taskkill, ["/pid", String(p.pid), "/t", "/f"], { windowsHide: true, timeout: 5000 }).status === 0) return;
  }
  try { p.kill("SIGKILL"); } catch {}
}

/** "~/x" → "/home/me/x" */
export const expandHome = (p) => (typeof p === "string" && (p === "~" || p.startsWith("~/") || (sep === "\\" && p.startsWith("~\\"))) ? join(homedir(), p.slice(1)) : p);

/**
 * A path with "{latest}" in it picks the newest version folder: ~/tools/bridge/{latest}/index.js
 * becomes ~/tools/bridge/1.4.2/index.js. For programs that install each version beside the last.
 */
export function resolveLatest(path) {
  const p = expandHome(path);
  if (typeof p !== "string" || !p.includes("{latest}")) return p;
  const parts = normalize(p).split(sep);
  const i = parts.indexOf("{latest}");
  if (i < 0) throw new Error(`${path}: {latest} has to be a whole folder name`);
  const dir = parts.slice(0, i).join(sep) || sep;
  const rest = parts.slice(i + 1);
  let versions = [];
  try {
    versions = readdirSync(dir).filter((v) => /^v?\d+(\.\d+)*$/.test(v) && existsSync(join(dir, v, ...rest)));
  } catch {
    throw new Error(`${path}: there is no folder ${dir}`);
  }
  if (!versions.length) throw new Error(`${path}: no version folder in ${dir} has ${rest.join(sep) || "anything"}`);
  const key = (v) => v.replace(/^v/, "").split(".").map((n) => n.padStart(8, "0")).join(".");
  versions.sort((a, b) => key(a).localeCompare(key(b)));
  return join(dir, versions.at(-1), ...rest);
}

/** Where a program is, or null: looked up on the PATH unless it is written as a path. */
export function findProgram(cmd, { pathEnv = process.env.PATH ?? "", cwd = process.cwd() } = {}) {
  const runnable = (p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
  const names = process.platform === "win32" && !/\.exe$/i.test(cmd) ? [cmd + ".exe", cmd] : [cmd];
  const dirs = cmd.includes("/") || cmd.includes(sep) ? [cwd] : pathEnv.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const path = resolve(cwd, dir, name);
      if (runnable(path)) return path;
    }
  }
  return null;
}

/** A command from the config, ready to run: ~ and {latest} filled in. Accepts "bee" or ["node", "x.mjs"]. */
export function commandLine(value) {
  const list = Array.isArray(value) ? value : [value];
  if (!list.length || list.some((x) => typeof x !== "string") || !list[0]) throw new Error("a command is a program name, or a list that starts with one");
  const [cmd, ...args] = list.map(resolveLatest);
  return { cmd, args };
}
