// The command line. `main(argv)` returns the exit code, or null when the router keeps running.

import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { OPEN_PAGE, accessFor, askRouter, checkRouter, reach, ticketFor } from "./editor.mjs";
import { serveMcp } from "./config-mcp.mjs";
import { VERSION } from "./version.mjs";
import { locateConfig, loadConfig, normalize, inspect, writeJson, readPlainFile, saveSettings, CONFIG_NAME } from "./config.mjs";
import { createRouter } from "./router.mjs";
import { startConsole } from "./console.mjs";
import { isLoginError } from "./bee.mjs";
import { commandLine, findProgram, run } from "./proc.mjs";
import { references } from "./template.mjs";
import { routesFor } from "./rules.mjs";
import { catalog, stage, tryRoute } from "./setup.mjs";
import { ADAPTER_TYPES } from "./destinations/index.mjs";
import { serviceFile, installService, uninstallService, serviceStatus } from "./service.mjs";

const EXAMPLES = fileURLToPath(new URL("../examples/", import.meta.url));
const SAMPLES = fileURLToPath(new URL("../samples/", import.meta.url));

const HELP = `bee-router ${VERSION}: sends what your Bee records where it belongs.

Usage: bee-router [command] [options]

Run it
  run                  watch Bee and deliver. This is what runs when no command is given
  once                 look once, deliver, and exit (for cron)
  service install      run it in the background and at every login
  service uninstall | status | print
  status               what is waiting, what failed or is wrong, the latest deliveries

Set it up
  init [folder]        write a starter config and .env. --example <name> starts from one of
                       the examples; --list names them
  check                is everything set up? Reads Bee and asks each destination
  open                 open the console in your browser, unlocked for changes
  routes               what goes where and why: what brings a conversation to each route,
                       and where each route delivers
  route add <name>     --to <destination>[,…]  --say "<phrase>" (as often as you like)
                       --description "<text>"  --on <types>  --kind <kind>  --fallback
  route set <name>     the same, for a route that is there. --rename <new name>
  route remove <name>  with the phrases, schedules and places that named it
  destinations         each destination, whether it is set up, and what sends to it
  destination presets  what you can add, and what each one asks for
  destination add <name>      --preset <id>, or --type <type>; --set key=value for each
                              setting; --route <route>[,…] says what sends to it; --alerts
  destination set <name>      --set key=value, --unset key, --route, --alerts, --no-alerts
  destination remove <name>   --detach also takes it out of the routes that use it
  secrets              the private values your destinations ask for, and whether each is set
  secret set <NAME>    set one. You are asked for it, or it is read from standard input:
                       it never goes on the command line

Try it
  route test "<words>" where a conversation with these words would go, and why.
                       --at <time> and --place <name> say when and where. Sends nothing
  destination test <name>     send it one made-up item, for real
  dry-run [n]          where the latest n conversations would go (5). Sends nothing
  test <file>          what one saved item would send. --sample [type] uses a made-up item
                       in place of a file; --deliver sends it; --to <destination> only there
  send <id>            send one Bee conversation now, once. --route and --kind say where
                       (otherwise the rules decide); --to sends it to one destination only
  alert-test           send a test alert and close it again

Look after it
  delete <key>         delete routed copies of an item. --dry-run previews; --to limits to one
                       destination; --from-bee deletes todos/facts in Bee; --purge removes it from history
  config-key           print a private 30-minute key that unlocks the console, to paste there
  mcp                  serve setup tools to an AI agent on stdio. --allow-write also lets it
                       save what it proposed for routes and rules
  version, help

Options
  --config <file>      the config to use. Otherwise $BEE_ROUTER_CONFIG, then ./${CONFIG_NAME},
                       then ~/.config/bee-router/config.json
  --backfill           on the very first run, also take in what Bee recorded in the last
                       delivery.historyDays days. Otherwise it starts from now
  --no-console         don't serve the console
  --dry-run            say what a change would do, and save nothing (route, destination, delete)
  --json               print JSON
  --full               don't shorten what test prints
  --quiet              don't print the log

A destination is a webhook, a command, a folder of files, an MCP tool, or Hermes Agent.
Everything here can also be done in the console, or by an AI agent through "bee-router mcp".
The docs: https://workerbee.marluni.com/`;

// How long a stopping router waits for the delivery under way before it ends anyway.
const STOP_WAIT_MS = 10_000;

const VALUE_FLAGS = new Set(["config", "to", "route", "kind", "name", "node", "example", "preset", "type", "on", "description", "rename", "at", "place"]);
// Given as often as needed: --say "bee work" --say "bee office". They collect into a list.
const LIST_FLAGS = new Set(["set", "unset", "say"]);
const BOOL_FLAGS = new Set(["allow-write", "backfill", "no-console", "json", "full", "quiet", "deliver", "sample", "force", "list", "no-start", "dry-run", "from-bee", "purge", "help", "version",
  "alerts", "no-alerts", "detach", "fallback"]);

export function parseArgs(argv) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { rest.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { flags.help = true; continue; }
    if (a === "-v" || a === "-V") { flags.version = true; continue; }
    if (a === "-c") { flags.config = argv[++i]; continue; }
    if (!a.startsWith("--")) { rest.push(a); continue; }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (VALUE_FLAGS.has(name) || LIST_FLAGS.has(name)) {
      const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
      // An empty description is how one is taken away.
      if (v == null || (v === "" && name !== "description")) throw new UsageError(`--${name} needs a value`);
      if (LIST_FLAGS.has(name)) flags[name] = [...(flags[name] ?? []), v];
      else flags[name] = v;
    } else if (BOOL_FLAGS.has(name)) {
      if (name === "allow-write" && eq >= 0) throw new UsageError("Use --allow-write by itself to enable writes, or omit it.");
      flags[name] = true;
    } else {
      throw new UsageError(`There is no option --${name}. Run "bee-router help" for the list.`);
    }
  }
  return { flags, rest };
}

class UsageError extends Error {}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const csv = (v) => String(v).split(",").map((x) => x.trim()).filter(Boolean);
const andList = (a) => (a.length < 3 ? a.join(" and ") : `${a.slice(0, -1).join(", ")} and ${a.at(-1)}`);

/** --set key=value, as often as needed. A value that reads as JSON is JSON: true, 20, {"a":1}, ["x"]. Anything else is text. */
function pairs(list = []) {
  const out = {};
  for (const item of list) {
    const eq = item.indexOf("=");
    const key = eq < 0 ? "" : item.slice(0, eq).trim();
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new UsageError(`--set takes key=value, like --set dir=~/Notes (got "${item}")`);
    const text = item.slice(eq + 1);
    let value = text;
    if (/^(true|false|null|-?\d+(\.\d+)?|[[{"].*)$/s.test(text.trim())) { try { value = JSON.parse(text); } catch {} }
    out[key] = value;
  }
  return out;
}

/** Asks for one line without showing what is typed. */
function askHidden(question) {
  const { stdin, stderr } = process;
  stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((done, fail) => {
    let value = "";
    const end = (error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stderr.write("\n");
      if (error) fail(error); else done(value);
    };
    const onData = (chunk) => {
      if (chunk.startsWith("\u001b")) return;   // an arrow key and the like
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return end();
        if (ch === "\u0003" || ch === "\u0004") return end(new UsageError("Cancelled. Nothing was saved."));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
  });
}
async function readAll() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** Opens a file with whatever opens web pages here. False when there is no screen to open one on. */
async function openFile(path, env) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [path]]
    : process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", path]]
      : env.DISPLAY || env.WAYLAND_DISPLAY ? ["xdg-open", [path]] : [null, []];
  if (!cmd) return false;
  try { await run(cmd, args, { timeoutMs: 15_000 }); return true; } catch { return false; }
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * options, besides where to print: ask(question) reads a line without showing it, or null when
 * there is nobody to ask; input() reads everything on standard input; launch(file) opens a page.
 * They are what a terminal gives unless a test says otherwise.
 */
export async function main(argv, {
  out = (s = "") => process.stdout.write(`${s}\n`), err = (s = "") => process.stderr.write(`${s}\n`), env = process.env, cwd = process.cwd(),
  ask = process.stdin.isTTY && process.stderr.isTTY ? askHidden : null, input = readAll, launch = (file) => openFile(file, env),
} = {}) {
  let flags, rest;
  try {
    ({ flags, rest } = parseArgs(argv));
  } catch (e) {
    err(`bee-router: ${e.message}`);
    return 2;
  }
  const command = flags.help ? "help" : flags.version ? "version" : rest[0] ?? "run";
  const json = (v) => out(JSON.stringify(v, null, 2));
  const configPath = () => locateConfig({ flag: flags.config ?? null, env, cwd });

  /** Reads the config, prints its warnings, and stops with a message when it has errors. */
  const load = ({ warnings = true } = {}) => {
    const loaded = loadConfig(configPath(), { processEnv: env });
    if (warnings && !flags.json) for (const w of inspect(loaded.cfg).warnings) err(`note: ${w}`);
    return loaded;
  };
  const when = (iso, cfg) => (iso ? new Date(iso).toLocaleString("en-US", { timeZone: cfg.timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");

  // A router that is running with its console is the one that holds the config: changes go
  // through it, so they are in use at once and it never saves over them. Without one, the file is
  // changed directly and read at the next start.
  // The config of a router that is running here, or null. What is asked of it goes through
  // askRouter, which first makes sure that what answers is that router.
  // A lock that isn't the router's own is said, never taken for "not running": the change would be
  // written behind the back of a router that is there.
  const running = (loaded) => { try { accessFor(loaded, "owner"); return loaded; } catch (e) { if (e?.distrusted) throw e; return null; } };
  const callRouter = (via, endpoint, payload) => askRouter(via, "owner", endpoint, payload, { timeoutMs: null });

  /** Makes one named change (add this destination, remove that route), says what it did, and returns the exit code. */
  const change = async (loaded, action, spec) => {
    const dryRun = Boolean(flags["dry-run"]);
    const via = running(loaded);
    let r;
    if (via) {
      r = await callRouter(via, "/api/editor", { action, spec, apply: !dryRun, via: "cli" });
    } else {
      const made = stage(action, loaded.raw, loaded.cfg, spec, loaded.env);
      const keeping = Object.keys(made.secrets);
      if (!made.changes.length && !keeping.length) throw new Error("No settings would change.");
      if (!dryRun) {
        if (keeping.length) saveSettings(loaded.dir, made.secrets);
        if (made.changes.length) {
          writeJson(join(loaded.dataDir, "config.previous.json"), loaded.raw, 0o600);
          writeJson(loaded.path, made.draft, 0o600);
        }
      }
      r = { saved: !dryRun, name: made.name, summary: made.summary, notes: made.notes, needs: made.needs, secrets: keeping };
    }
    if (flags.json) { json({ ...r, inUse: Boolean(via) && r.saved }); return 0; }
    for (const line of r.summary) out(line);
    for (const note of r.notes ?? []) {
      // The check's own words name a place in the file. Here they name what to run next.
      const idle = /^destinations\.(.+): no route sends to it$/.exec(note);
      err(`note: ${idle ? `nothing sends to ${idle[1]} yet. Say what does with: bee-router destination set "${idle[1]}" --route <route>` : note}`);
    }
    if (!r.saved) { out("Nothing was saved. Run it without --dry-run to save."); return 0; }
    out(via ? "Saved, and in use." : "Saved. Worker Bee isn't running: it reads this when it starts.");
    if (r.needs?.length) {
      out(`Still to set: ${andList(r.needs)}.`);
      for (const name of r.needs) out(`  bee-router secret set ${name}`);
    }
    return 0;
  };

  try {
    switch (command) {
      case "help":
        out(HELP);
        return 0;

      case "config-key": {
        const access = accessFor(load({ warnings: false }), "owner");
        out(access.token);
        // The key opens everything, so it is said where not to paste it.
        if (access.taken) err(`note: another program answers as localhost:${access.port} on this machine. Paste this key only at http://${reach(access.host)}:${access.port}`);
        return 0;
      }
      case "mcp":
        if (rest.length !== 1) throw new UsageError("Use bee-router mcp [--config <file>] [--allow-write]");
        await serveMcp(load({ warnings: false }), Boolean(flags["allow-write"]));
        return 0;
      case "version":
        out(VERSION);
        return 0;

      // ------------------------------------------------------------ run, once
      case "run": {
        const loaded = load();
        const router = createRouter(loaded, { backfill: Boolean(flags.backfill), echo: flags.quiet ? false : out });
        let server = null, stopping = false;
        const closeConsole = () => { server?.close(); server?.closeAllConnections?.(); };
        // Stopping lets the delivery under way finish, so it is on record and isn't sent a second
        // time at the next start. Not for long, and a second signal ends it at once.
        const endNow = () => { router.unlock(); process.exit(0); };
        const shutDown = () => {
          if (stopping) endNow();
          stopping = true;
          closeConsole();
          const limit = setTimeout(endNow, STOP_WAIT_MS);
          router.stop().then(() => { clearTimeout(limit); process.exit(0); });
        };
        process.on("SIGHUP", () => { try { router.reload(); } catch (e) { router.log(`the config wasn't read again: ${e.message}`); } });
        process.on("SIGINT", shutDown);
        process.on("SIGTERM", shutDown);
        try {
          router.lock();   // before the console: a second router on the same data stops here
          if (loaded.cfg.console.enabled !== false && !flags["no-console"]) {
            server = startConsole(router, loaded.cfg.console, {
              login: loaded.env("BEE_ROUTER_TAILSCALE_LOGIN"),
              host: loaded.env("BEE_ROUTER_TAILSCALE_HOST"),
            });
          }
          await router.start();
        } catch (e) {
          closeConsole();
          await router.stop();
          throw e;
        }
        return null;
      }

      case "once": {
        const router = createRouter(load(), { backfill: Boolean(flags.backfill), echo: flags.quiet ? false : out });
        try {
          await router.once();
          const snap = router.snapshot();
          const delivered = snap.activity.filter((a) => a.status === "delivered").length;
          if (!flags.quiet) out(`${plural(snap.waiting.length, "delivery", "deliveries")} waiting, ${snap.failed.length} failed, ${delivered} delivered so far.${snap.status.problems.length ? ` ${plural(snap.status.problems.length, "problem")}: ${snap.status.problems.map((p) => p.title).join("; ")}.` : ""}`);
          return snap.failed.length || snap.status.problems.length ? 1 : 0;
        } finally {
          router.stop();
        }
      }

      // ------------------------------------------------------------ init
      case "init": {
        const names = readdirSync(EXAMPLES).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
        if (flags.list) {
          const width = Math.max(...names.map((n) => n.length));
          for (const n of names) {
            const about = JSON.parse(readFileSync(join(EXAMPLES, `${n}.json`), "utf8")).$comment ?? "";
            out(`${n.padEnd(width)}  ${about}`);
          }
          out("");
          out("Start from one with: bee-router init --example <name>");
          return 0;
        }
        const example = flags.example ?? "starter";
        if (!names.includes(example)) throw new UsageError(`There is no example "${example}". The examples: ${names.join(", ")}.`);
        const target = flags.config ? configPath() : join(resolve(cwd, rest[1] ?? "."), CONFIG_NAME);
        if (existsSync(target) && !flags.force) throw new UsageError(`${target} is already there. Add --force to replace it.`);
        const text = readFileSync(join(EXAMPLES, `${example}.json`), "utf8");
        const dir = dirname(target);
        mkdirSync(dir, { recursive: true });
        writeFileSync(target, text);
        out(`wrote ${target}`);
        // The settings the example asks for, ready to fill in.
        const settings = [...references(JSON.parse(text)).settings];
        const envPath = join(dir, ".env");
        if (!existsSync(envPath)) {
          writeFileSync(envPath, [
            "# Addresses and secrets for bee-router. Keep this file private, and out of git.",
            ...settings.map((s) => `${s}=`),
            "",
          ].join("\n"), { mode: 0o600 });
          out(`wrote ${envPath}${settings.length ? ` (fill in ${settings.join(", ")})` : ""}`);
        } else if (settings.length) {
          out(`${envPath} is already there. It needs: ${settings.join(", ")}`);
        }
        const ignore = join(dir, ".gitignore");
        if (!existsSync(ignore)) { writeFileSync(ignore, ".env\ndata/\n"); out(`wrote ${ignore}`); }
        out("");
        out("Next:");
        out("  1. Log in to Bee on this machine, if you haven't:  bee login");
        if (settings.length) out(`  2. Fill in ${envPath}`);
        out(`  ${settings.length ? 3 : 2}. See that it is set up:   bee-router check`);
        out(`  ${settings.length ? 4 : 3}. See where things would go: bee-router dry-run`);
        out(`  ${settings.length ? 5 : 4}. Start it:                  bee-router`);
        return 0;
      }

      // ------------------------------------------------------------ check
      case "check": {
        const path = configPath();
        const report = { config: path, errors: [], warnings: [], bee: null, destinations: [], classifier: null, ok: false };
        const say = (s) => { if (!flags.json) out(s); };
        const finish = (ok) => { report.ok = ok; if (flags.json) json(report); return ok ? 0 : 1; };

        say(`Config: ${path}`);
        if (!existsSync(path)) {
          report.errors.push(`There is no config at ${path}`);
          say(`  ✗ it isn't there. Make one with: bee-router init`);
          return finish(false);
        }
        let raw;
        try { raw = JSON.parse(readFileSync(path, "utf8")); }
        catch (e) { report.errors.push(`not valid JSON: ${e.message}`); say(`  ✗ it isn't valid JSON: ${e.message}`); return finish(false); }
        if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
          report.errors.push("the config has to be a JSON object");
          say(`  ✗ it has to be a JSON object: { "destinations": { … } }`);
          return finish(false);
        }
        const found = inspect(normalize(raw));
        report.errors = found.errors;
        report.warnings = found.warnings;
        for (const e of found.errors) say(`  ✗ ${e}`);
        for (const w of found.warnings) say(`  ! ${w}`);
        if (found.errors.length) return finish(false);
        say("  ✓ nothing wrong with it");

        const loaded = loadConfig(path, { processEnv: env });
        const { cfg } = loaded;
        const router = createRouter(loaded, { echo: false });
        let ok = true;

        say("Bee:");
        try {
          const me = await router.bee.json("me");
          report.bee = { ok: true, timeZone: me.timezone ?? null };
          say(`  ✓ the Bee CLI answers${me.timezone ? ` (your account is in ${me.timezone})` : ""}`);
        } catch (e) {
          ok = false;
          const detail = isLoginError(e) ? "not logged in. Run: bee login" : e.message;
          report.bee = { ok: false, detail };
          say(`  ✗ ${detail}`);
        }

        say("Destinations:");
        const checked = await router.checkDestinations({ ping: true });
        for (const d of checked.results) {
          report.destinations.push({ name: d.name, type: d.type, ready: d.ready, detail: d.detail, routes: d.routes, alerts: d.alerts });
          say(`  ${d.ready ? "✓" : "✗"} ${d.name} (${d.label}): ${d.detail}`);
        }
        if (!checked.ok) ok = false;

        say("Routes:");
        for (const [name, r] of Object.entries(cfg.routes)) {
          const to = r.to.map((t) => (typeof t === "string" ? t : `${t.destination}${t.kinds?.length ? ` (only ${t.kinds.join(", ")})` : ""}`));
          say(`  ${name}: ${r.on.join(", ")} → ${to.join(", ")}`);
        }
        const conv = routesFor(cfg, "conversation");
        if (conv.length > 1 || cfg.rules.fallback === null) {
          say(`  what no rule places: ${cfg.rules.fallback == null ? "skipped" : `goes to ${cfg.rules.fallback}`}`);
        }

        const cl = cfg.rules.classifier;
        if (cl.type === "none") {
          report.classifier = { type: "none", ok: true };
          say("Classifier: none");
        } else {
          // Looked for, not asked: asking would spend a model call.
          let program = null, found = null;
          try {
            program = commandLine(cl.type === "claude-cli" ? cl.command ?? "claude" : cl.run).cmd;
            found = findProgram(program, { pathEnv: env.PATH ?? "", cwd: loaded.dir });
          } catch (e) { program = e.message; }
          report.classifier = { type: cl.type, ok: Boolean(found), program: found };
          const reads = cl.sees === "transcript" ? "the transcript" : "Bee's summary, never the transcript";
          if (!found) {
            ok = false;
            say(`Classifier: ✗ ${basename(String(program))} isn't installed, or isn't on the PATH`);
          } else if (cl.type === "claude-cli") {
            say(`Classifier: Claude Code (${found}), model ${cl.model ?? "sonnet"}. It reads ${reads}`);
          } else {
            say(`Classifier: your program (${found}). It reads ${reads}`);
          }
        }

        say(cfg.alerts.to.length
          ? `Alerts: to ${cfg.alerts.to.join(", ")} when a problem lasts ${cfg.alerts.afterMinutes} minutes`
          : "Alerts: none. Problems show in the console and the log only");
        say(cfg.console.enabled === false
          ? "Console: off"
          : `Console: http://${cfg.console.host === "127.0.0.1" ? "localhost" : cfg.console.host}:${cfg.console.port}${cfg.console.allowHosts.length ? `, also as ${cfg.console.allowHosts.join(", ")}` : ""}`);
        say(`Data: ${loaded.dataDir}`);
        say(ok ? "\nReady." : "\nNot ready yet: see the ✗ lines above.");
        return finish(ok);
      }

      // ------------------------------------------------------------ dry-run
      case "dry-run": {
        const n = rest[1] == null ? 5 : Number(rest[1]);
        if (!Number.isInteger(n) || n < 1 || n > 50) throw new UsageError("dry-run takes how many conversations to look at, from 1 to 50");
        const loaded = load();
        const rows = await createRouter(loaded, { echo: false }).dryRun(n);
        if (flags.json) { json(rows); return 0; }
        if (!rows.length) { out("Bee has no finished conversations to look at."); return 0; }
        for (const r of rows) {
          out(`#${r.id}  ${when(r.startedAt, loaded.cfg)}  ${r.title}`);
          out(r.skip
            ? `    skipped: ${r.skip}`
            : `    → ${r.route}${r.kind ? ` (${r.kind})` : ""}: ${r.to.join(", ") || "no destination"}   because: ${r.why}`);
        }
        out("\nNothing was sent.");
        return 0;
      }

      // ------------------------------------------------------------ test, send
      case "test":
      case "send": {
        const loaded = load();
        const router = createRouter(loaded, { echo: false });
        let input;
        if (command === "test") {
          if (!rest[1] && !flags.sample) throw new UsageError(`test needs a file: bee-router test conversation.json\nSave one with: bee conversations get <id> --json > conversation.json\nOr try a made-up one: bee-router test --sample`);
          // --sample [type]: a made-up item that ships with the tool.
          const sampleName = rest[1] ?? "conversation";
          if (flags.sample && !/^[a-z]+$/.test(sampleName)) throw new UsageError(`--sample takes a type: conversation, todo, journal, daily or fact`);
          const file = flags.sample ? join(SAMPLES, `${sampleName}.json`) : resolve(cwd, rest[1]);
          if (flags.sample && !existsSync(file)) throw new UsageError(`There is no sample "${sampleName}". The samples: conversation, todo, journal, daily, fact.`);
          try { input = JSON.parse(readFileSync(file, "utf8")); }
          catch (e) { throw new UsageError(`${file} couldn't be read as JSON: ${e.message}`); }
        } else {
          if (!/^\d+$/.test(rest[1] ?? "")) throw new UsageError("send needs a conversation's number: bee-router send 8675309");
          const got = await router.bee.json("conversations", "get", rest[1]);
          if (!got.conversation) throw new Error(`Bee has no conversation ${rest[1]}`);
          input = got;
        }
        const plan = await router.plan(input, { route: flags.route ?? null, kind: flags.kind ?? null });
        if (flags.to && plan.deliveries && !plan.deliveries.some((d) => d.destination === flags.to)) {
          throw new UsageError(`${flags.to} isn't a destination of ${plan.route} (${plan.deliveries.map((d) => d.destination).join(", ")})`);
        }
        const deliver = command === "send" || flags.deliver;
        const results = deliver && !plan.skip ? await router.deliverPlan(plan, { only: flags.to ?? null }) : null;
        if (flags.json) {
          const { job, ...shown } = plan;
          json({ ...shown, results });
          return results?.some((r) => !r.delivered) ? 1 : 0;
        }
        if (plan.skip) { out(`${plan.key}: skipped (${plan.skip}). Nothing would be sent.`); return 0; }
        out(`${plan.key} → ${plan.route}${plan.kind ? ` (${plan.kind})` : ""}   because: ${plan.why}`);
        const cut = (s) => {
          const text = typeof s === "string" ? s : JSON.stringify(s, null, 2);
          const lines = text.split("\n");
          if (flags.full || (lines.length <= 40 && text.length <= 4000)) return text;
          return `${lines.slice(0, 40).join("\n").slice(0, 4000)}\n… (${text.length.toLocaleString("en-US")} characters in all; --full shows everything)`;
        };
        const pretty = (body) => { try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; } };
        for (const d of plan.deliveries) {
          if (flags.to && d.destination !== flags.to) continue;
          out("");
          out(`── ${d.destination} (${d.label})`);
          if (!d.ready) { out(`   not set up: ${d.detail}`); continue; }
          if (d.error) { out(`   can't be built: ${d.error}`); continue; }
          const q = d.request ?? {};
          if (q.url) {
            out(`${q.method} ${q.url}`);
            for (const [k, v] of Object.entries(q.headers ?? {})) out(`${k}: ${v}`);
            out("");
            out(cut(pretty(q.body)));
          } else if (q.run) {
            out(`run: ${JSON.stringify(q.run)}`);
            if (q.stdin) { out("standard input:"); out(cut(q.stdin)); }
          } else if (q.path) {
            out(`file: ${q.path}`);
            out(cut(q.content));
          } else if (q.tool) {
            out(`tool: ${q.tool}`);
            out(cut(q.arguments));
          }
        }
        out("");
        if (!results) { out("Nothing was sent. Add --deliver to send it."); return 0; }
        for (const r of results) {
          out(r.delivered
            ? `✓ ${r.destination}: ${r.detail ?? "delivered"}${r.result ? ` · ${r.result}` : ""}${r.link ? ` · ${r.link}` : ""}`
            : `✗ ${r.destination}: ${r.error}`);
        }
        return results.some((r) => !r.delivered) ? 1 : 0;
      }

      // ------------------------------------------------------------ delete
      case "delete": {
        if (!rest[1]) throw new UsageError("Name the item to delete, e.g. bee-router delete conversation-123 (or 123)");
        const loaded = load({ warnings: false });
        // If a router with its console is running on this config, go through it so in-memory state stays in sync.
        const viaConsole = running(loaded);
        const callRunning = (endpoint, payload) => callRouter(viaConsole, endpoint, payload);
        const router = viaConsole ? null : createRouter(loaded, { echo: false });
        if (flags["dry-run"]) {
          const plan = viaConsole
            ? await callRunning("/api/delete/preview", { key: rest[1] })
            : router.planDelete(rest[1]);
          if (flags.json) { json(plan); return 0; }
          out(`${plan.key}${plan.title ? ` · ${plan.title}` : ""}`);
          for (const d of plan.destinations) {
            if (flags.to && d.destination !== flags.to) continue;
            const verb = d.action === "delete" ? "would delete"
              : d.action === "cancel" ? "would cancel"
                : d.action === "already_deleted" ? "already deleted"
                  : d.action === "unavailable" ? "not ready"
                    : "manual";
            out(`  ${d.destination}: ${verb} (${d.detail})`);
          }
          if (flags["from-bee"]) out(`  Bee: ${plan.bee.supported ? plan.bee.detail : plan.bee.detail}`);
          out("Nothing was deleted. Run without --dry-run to delete.");
          return 0;
        }
        const res = viaConsole
          ? await callRunning("/api/delete", { key: rest[1], fromBee: Boolean(flags["from-bee"]), only: flags.to ?? null, purge: Boolean(flags.purge) })
          : await router.deleteItem(rest[1], { fromBee: Boolean(flags["from-bee"]), only: flags.to ?? null, purge: Boolean(flags.purge) });
        if (flags.json) { json(res); return res.results.some((r) => r.status === "failed") || res.bee?.deleted === false ? 1 : 0; }
        out(`${res.key}${res.title ? ` · ${res.title}` : ""}`);
        for (const r of res.results) {
          const mark = r.status === "deleted" || r.status === "already_deleted" ? "✓" : r.status === "skipped" ? "–" : "✗";
          out(`${mark} ${r.destination}: ${r.error ?? r.detail ?? r.status}`);
        }
        if (res.bee) out(`${res.bee.deleted ? "✓" : "✗"} Bee: ${res.bee.error ?? res.bee.detail}`);
        if (res.purged) out("✓ Removed permanently from Worker Bee history.");
        return res.results.some((r) => r.status === "failed") || res.bee?.deleted === false ? 1 : 0;
      }


      // ------------------------------------------------------------ routes, route
      case "routes": {
        const loaded = load({ warnings: false });
        const { map } = createRouter(loaded, { echo: false }).snapshot();
        if (flags.json) { json(map); return 0; }
        for (const r of map.routes) {
          out(r.name);
          if (r.description) out(`  ${r.description}`);
          if (r.when.length) {
            out("  gets a conversation when");
            for (const w of r.when) out(`    · ${w.text}`);
          } else if (r.on.includes("conversation")) {
            out(`  gets no conversation yet: nothing names it. Give it a phrase with: bee-router route set "${r.name}" --say "<phrase>"`);
          }
          for (const t of r.takes) out(`  gets ${t.text}`);
          out(`  delivers to ${r.to.map((d) => `${d.destination}${d.only.length ? ` (only ${d.only.map((k) => k.label).join(", ")})` : ""}${d.ready === false ? ` [not set up: ${d.detail}]` : ""}`).join(", ")}`);
          out("");
        }
        if (map.skipped.length) {
          out("A conversation is skipped when");
          for (const x of map.skipped) out(`    · ${x.text}`);
          out("");
        }
        out(map.order);
        return 0;
      }

      case "route": {
        const action = rest[1];
        if (action === "test") {
          const text = rest.slice(2).join(" ");
          if (!text && !flags.type) throw new UsageError('Say what was said: bee-router route test "bee work the plan for monday"\n--at <time> and --place <name> say when and where; --type todo tries another kind of item.');
          const loaded = load({ warnings: false });
          const set = createRouter(loaded, { echo: false }).snapshot().status.destinations;
          const r = await tryRoute(loaded.cfg, { text, at: flags.at, place: flags.place, type: flags.type }, set);
          if (flags.json) { json(r); return 0; }
          out(r.sentence);
          out("Nothing was sent.");
          return 0;
        }
        if (!["add", "set", "remove"].includes(action)) throw new UsageError('route takes add, set, remove or test, like: bee-router route add Ideas --to notes --say "bee idea"');
        const name = rest[2];
        if (!name) throw new UsageError(`Name the route: bee-router route ${action} Ideas`);
        const loaded = load({ warnings: false });
        const names = Object.keys(loaded.cfg.routes);
        if (action === "remove") return await change(loaded, "delete_route", { name });
        if (action === "add" && names.includes(name)) throw new UsageError(`${name} is already a route. Change it with: bee-router route set "${name}"`);
        if (action === "set" && !names.includes(name)) throw new UsageError(`${name} isn't one of your routes (${names.join(", ") || "none yet"}). Add it with: bee-router route add "${name}" --to <destination>`);
        if (action === "add" && !flags.to) throw new UsageError(`Say where ${name} delivers: --to <destination> (yours: ${Object.keys(loaded.cfg.destinations).join(", ")})`);
        if (flags.kind && !flags.say) throw new UsageError("--kind goes with --say: the phrase that files a conversation as that kind");
        const spec = { name };
        if (flags.to) spec.destination = csv(flags.to);
        if (flags.on) spec.on = csv(flags.on);
        if (flags.description !== undefined) spec.description = flags.description;
        if (flags.say) spec.tags = flags.kind ? [{ phrases: flags.say, kind: flags.kind }] : flags.say;
        if (flags.rename) spec.renameTo = flags.rename;
        if (flags.fallback) spec.fallback = flags.rename ?? name;
        return await change(loaded, "upsert_route", spec);
      }

      // ------------------------------------------------------------ destinations, destination
      case "destinations": {
        const loaded = load({ warnings: false });
        const list = createRouter(loaded, { echo: false }).snapshot().status.destinations;
        if (flags.json) { json(list); return 0; }
        const width = Math.max(...list.map((d) => d.name.length));
        for (const d of list) {
          const from = [...d.routes, ...(d.alerts ? ["alerts"] : [])];
          out(`${d.ready ? "✓" : "✗"} ${d.name.padEnd(width)}  ${d.label}`);
          out(`  ${"".padEnd(width)}  ${from.length ? `gets ${andList(from)}` : "nothing sends to it"}${d.ready ? "" : `. Not set up: ${d.detail}`}`);
        }
        return 0;
      }

      case "destination": {
        const action = rest[1];
        if (action === "presets") {
          const { presets, types } = catalog();
          if (flags.json) { json({ presets, types }); return 0; }
          for (const p of presets) {
            out(`${p.id}   ${p.title}`);
            out(`  ${p.blurb}`);
            if (p.before) out(`  ${p.before}`);
            for (const f of p.fields) {
              const choices = f.options ? ` (${f.options.map(([v]) => v || '""').join(", ")})` : "";
              // A label that is a question already ends: "What should it do with each one? Optional".
              const said = `${f.label}${choices}`;
              const stop = /[.?!]$/.test(said) ? "" : ".";
              out(f.private ? `  ${f.key}: ${said}${stop} Private: you are asked for it, and it is kept in .env` : `  --set ${f.key}=…   ${said}${f.required && f.default == null ? "" : `${stop} Optional`}`);
            }
            if (p.guide) out(`  ${p.guide}`);
            out("");
          }
          out(`Add one with: bee-router destination add <name> --preset <id> --set key=value`);
          out(`Or anything else with: --type ${Object.keys(types).join(" | ")} and the settings in the docs.`);
          return 0;
        }
        if (!["add", "set", "remove", "test"].includes(action)) throw new UsageError("destination takes presets, add, set, remove or test, like: bee-router destination add notes --preset notes --set dir=~/Notes");
        const name = rest[2];
        if (!name) throw new UsageError(`Name the destination: bee-router destination ${action} notes`);
        const loaded = load({ warnings: false });
        const names = Object.keys(loaded.cfg.destinations);
        const unknown = () => new UsageError(`${name} isn't one of your destinations (${names.join(", ")}).`);

        if (action === "test") {
          if (!names.includes(name)) throw unknown();
          const via = running(loaded);
          const type = rest[3] ?? null;
          const r = via
            ? await callRouter(via, "/api/editor", { action: "test_destination", name, type })
            : await createRouter(loaded, { echo: false }).testDestination(name, { type });
          if (flags.json) { json(r); return r.delivered ? 0 : 1; }
          out(`Sent a made-up ${r.sent.label}: “${r.sent.title}”`);
          out(r.delivered
            ? `✓ ${r.destination}: ${r.detail ?? "delivered"}${r.result ? ` · ${r.result}` : ""}${r.link ? ` · ${r.link}` : ""}`
            : `✗ ${r.destination}: ${r.error}`);
          return r.delivered ? 0 : 1;
        }
        if (action === "remove") return await change(loaded, "delete_destination", { name, detach: Boolean(flags.detach) });

        const given = pairs(flags.set);
        const spec = { name };
        if (action === "add") {
          if (names.includes(name)) throw new UsageError(`${name} is already a destination. Change it with: bee-router destination set "${name}"`);
          if (flags.preset) {
            const preset = catalog().presets.find((p) => p.id === flags.preset);
            if (!preset) throw new UsageError(`There is no preset "${flags.preset}". See them with: bee-router destination presets`);
            const hidden = preset.fields.filter((f) => f.private);
            const typed = hidden.filter((f) => Object.hasOwn(given, f.key));
            if (typed.length) {
              throw new UsageError(`${andList(typed.map((f) => f.key))} ${typed.length > 1 ? "are" : "is"} private, and a command line stays in your shell's history. Leave ${typed.length > 1 ? "them" : "it"} out: you are asked for ${typed.length > 1 ? "them" : "it"}, or set ${typed.length > 1 ? "them" : "it"} afterwards with "bee-router secret set".`);
            }
            spec.preset = flags.preset;
            spec.values = given;
            // Asked for here, unseen, when someone is at the keyboard. Otherwise named at the end, to set afterwards.
            if (ask && !flags["dry-run"]) {
              for (const f of hidden) {
                const value = (await ask(`${f.label}: `)).trim();
                if (value) spec.values[f.key] = value;
              }
            }
          } else if (flags.type) {
            if (!ADAPTER_TYPES.includes(flags.type)) throw new UsageError(`"${flags.type}" isn't a type of destination (${ADAPTER_TYPES.join(", ")}).`);
            spec.destination = { type: flags.type, ...given };
          } else {
            throw new UsageError(`Say what ${name} is: --preset <id> (see "bee-router destination presets"), or --type <${ADAPTER_TYPES.join("|")}> with --set key=value.`);
          }
        } else {
          if (!names.includes(name)) throw unknown();
          if (flags.preset || flags.type) throw new UsageError("What a destination is can't be changed. Add a new one, then remove this one.");
          if (Object.keys(given).length) spec.set = given;
          if (flags.unset) spec.unset = flags.unset;
        }
        if (flags.route) spec.routes = csv(flags.route);
        if (flags.alerts && flags["no-alerts"]) throw new UsageError("--alerts or --no-alerts, not both");
        if (flags.alerts) spec.alerts = true;
        if (flags["no-alerts"]) spec.alerts = false;
        return await change(loaded, "upsert_destination", spec);
      }

      // ------------------------------------------------------------ secrets, secret
      case "secrets": {
        const loaded = load({ warnings: false });
        const list = createRouter(loaded, { echo: false }).settingsView();
        if (flags.json) { json(list); return 0; }
        if (!list.length) { out("Your destinations ask for no private values."); return 0; }
        const width = Math.max(...list.map((x) => x.name.length));
        for (const x of list) {
          out(`${x.set ? "✓" : "✗"} ${x.name.padEnd(width)}  ${x.set ? (x.where === "environment" ? "set, in the environment" : "set") : "not set"}  (${andList(x.usedBy)})`);
        }
        if (list.some((x) => !x.set)) { out(""); out("Set one with: bee-router secret set <NAME>"); }
        return 0;
      }

      case "secret": {
        const usage = "Use: bee-router secret set <NAME>\nYou are asked for the value, or it is read from standard input: bee-router secret set <NAME> < file";
        if (rest[1] !== "set" || !rest[2]) throw new UsageError(usage);
        if (rest[3] !== undefined) throw new UsageError("The value doesn't go on the command line: it would stay in your shell's history. Leave it off, and you are asked for it.");
        const name = rest[2];
        const loaded = load({ warnings: false });
        const used = [...references(loaded.raw.destinations).settings];
        if (!used.includes(name)) {
          throw new UsageError(`No destination uses \${${name}}. ${used.length ? `They ask for: ${used.join(", ")}.` : "Your destinations ask for no private values."}`);
        }
        const value = ask ? await ask(`${name}: `) : (await input()).replace(/\r?\n$/, "");
        if (!value) throw new UsageError(`No value was given for ${name}. Nothing was saved.`);
        const via = running(loaded);
        if (via) await callRouter(via, "/api/editor", { action: "set_secret", name, value });
        else saveSettings(loaded.dir, { [name]: value });
        out(via ? `${name} is set, and in use.` : `${name} is set. Worker Bee isn't running: it reads this when it starts.`);
        if (env[name] != null) err(`note: the environment also sets ${name}, and the environment wins over the .env file`);
        return 0;
      }

      // ------------------------------------------------------------ open
      case "open": {
        const loaded = load({ warnings: false });
        let pass;
        try { pass = ticketFor(loaded); }
        catch (e) {
          if (e?.distrusted) throw e;
          throw new Error("Worker Bee isn't running with its console on this machine. Start it (bee-router, or bee-router service install), then run this again.");
        }
        // A lock can outlive its router. The pass is for the router that is there now, or for nobody.
        await checkRouter(loaded);
        // By number, not as "localhost": the console holds one loopback address, and under the name
        // the browser may try the other first. Whatever had taken that one would be handed the pass.
        const address = `http://${reach(pass.host)}:${pass.port}/`;
        // The pass goes to the browser in a file only you can read. Put in the address given to the
        // program that opens the browser, anyone else on this machine could read it off the list of
        // running programs. It is good for one minute and one use.
        const page = join(loaded.dataDir, OPEN_PAGE);
        const link = escapeHtml(`${address}#unlock=${pass.ticket}`);
        rmSync(page, { force: true });
        writeFileSync(page, `<!doctype html>\n<meta charset="utf-8">\n<title>Opening Worker Bee</title>\n<meta http-equiv="refresh" content="0;url=${link}">\n<p>Opening Worker Bee. <a href="${link}">Continue</a></p>\n`, { mode: 0o600, flag: "wx" });
        if (await launch(page)) {
          out(`Opened ${address} in your browser, unlocked for 30 minutes.`);
          out("If no page appeared, open that address yourself and paste a key from: bee-router config-key");
          return 0;
        }
        rmSync(page, { force: true });
        out("There is no screen here to open a browser on.");
        out(`Open the console from your own device (${address} on this machine, or the name you reach it by over Tailscale or an SSH tunnel).`);
        out("To unlock it there, paste a key from: bee-router config-key");
        return 1;
      }

      // ------------------------------------------------------------ status
      case "status": {
        const loaded = load({ warnings: false });
        const snap = createRouter(loaded, { echo: false }).snapshot();
        let running = null;
        try {
          const held = JSON.parse(readPlainFile(join(loaded.dataDir, "router.lock")));
          try { process.kill(held.pid, 0); running = held.pid; } catch (e) { if (e.code === "EPERM") running = held.pid; }
        } catch {}
        if (flags.json) {
          const { log, status, ...restOfSnap } = snap;
          json({ running: running != null, pid: running, problems: status.problems, ...restOfSnap });
          return 0;
        }
        out(running != null ? `Running (process ${running}).` : "Not running.");
        out(`Routing since ${when(new Date(snap.since).toISOString(), loaded.cfg)}.`);
        const notReady = snap.status.destinations.filter((d) => !d.ready);
        for (const d of notReady) out(`Not set up: ${d.name} (${d.detail})`);
        out(`${plural(snap.waiting.length, "delivery", "deliveries")} waiting, ${snap.failed.length} failed.`);
        for (const w of snap.waiting.slice(0, 20)) out(`  waiting  ${w.key} → ${w.destination}${w.attempts ? ` (tried ${w.attempts}×)` : ""}${w.ready ? "" : " (destination not set up)"}  ${w.title}`);
        for (const f of snap.failed.slice(0, 20)) out(`  failed   ${f.key} → ${f.destination}  ${f.title}${f.error ? `  (${f.error})` : ""}`);
        // What is wrong besides (a failed delivery is a problem too, and has its line above).
        for (const p of snap.status.problems.filter((p) => !p.key.startsWith("failed:"))) {
          out(`Problem: ${p.title} (since ${when(p.since, loaded.cfg)}${p.alerted ? `; alert sent${p.alert ? `, ${p.alert}` : ""}` : ""})`);
        }
        const recent = snap.activity.slice(0, 10);
        if (recent.length) out("Latest:");
        for (const a of recent) {
          const where = a.status === "skipped" ? `skipped: ${a.skipped}` : `${a.route} → ${a.deliveries.map((d) => `${d.destination} ${d.status}`).join(", ")}`;
          out(`  ${when(a.startedAt, loaded.cfg).padEnd(16)} ${a.type === "conversation" ? "" : `${a.type}: `}${a.title || `#${a.id}`}\n      ${where}`);
        }
        return 0;
      }

      // ------------------------------------------------------------ alert-test
      case "alert-test": {
        const router = createRouter(load(), { echo: flags.quiet || flags.json ? false : out });
        const r = await router.alertTest();
        if (flags.json) { json(r); return r.ok ? 0 : 1; }
        out(!r.opened ? "The alert couldn't be sent. The lines above say why."
          : r.closed ? `The alert was sent${r.label ? ` (${r.label})` : ""} and closed again. Alerts work.`
            : `The alert was sent${r.label ? ` (${r.label})` : ""}, but it couldn't be closed. The lines above say why.`);
        return r.ok ? 0 : 1;
      }

      // ------------------------------------------------------------ service
      case "service": {
        const action = rest[1];
        if (!["install", "uninstall", "status", "print"].includes(action)) throw new UsageError("service takes install, uninstall, status or print");
        const loaded = load({ warnings: action === "install" });
        const options = { name: flags.name ?? "bee-router", configPath: loaded.path, dataDir: loaded.dataDir, ...(flags.node ? { node: resolve(cwd, flags.node) } : {}) };
        if (action === "print") {
          const f = serviceFile(options);
          out(`# ${f.path}`);
          out(f.content);
          return 0;
        }
        if (action === "install") {
          const done = await installService(options, { start: !flags["no-start"] });
          for (const s of done.steps) out(s);
          out(`Its log: ${done.logs}`);
          return 0;
        }
        if (action === "uninstall") {
          const done = await uninstallService(options);
          for (const s of done.steps) out(s);
          out(`Your config and ${loaded.dataDir} are untouched.`);
          return 0;
        }
        const st = await serviceStatus(options);
        out(!st.installed ? `Not installed (${st.path} isn't there).` : st.running ? `Installed and running. Its log: ${st.logs}` : `Installed, but not running. Its log: ${st.logs}`);
        return st.installed && st.running ? 0 : 1;
      }

      default:
        throw new UsageError(`There is no command "${command}". Run "bee-router help" for the list.`);
    }
  } catch (e) {
    err(`bee-router: ${e.message}`);
    return e instanceof UsageError ? 2 : 1;
  }
}
