// The command line. `main(argv)` returns the exit code, or null when the router keeps running.

import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { accessFor } from "./editor.mjs";
import { serveMcp } from "./config-mcp.mjs";
import { VERSION } from "./version.mjs";
import { locateConfig, loadConfig, normalize, inspect, CONFIG_NAME } from "./config.mjs";
import { createRouter } from "./router.mjs";
import { startConsole } from "./console.mjs";
import { isLoginError } from "./bee.mjs";
import { commandLine, findProgram } from "./proc.mjs";
import { references } from "./template.mjs";
import { routesFor } from "./rules.mjs";
import { serviceFile, installService, uninstallService, serviceStatus } from "./service.mjs";

const EXAMPLES = fileURLToPath(new URL("../examples/", import.meta.url));
const SAMPLES = fileURLToPath(new URL("../samples/", import.meta.url));

const HELP = `bee-router ${VERSION}: sends what your Bee records where it belongs.

Usage: bee-router [command] [options]

  run                  watch Bee and deliver. This is what runs when no command is given
  once                 look once, deliver, and exit (for cron)
  init [folder]        write a starter config and .env. --example <name> starts from one of
                       the examples; --list names them
  check                is everything set up? Reads Bee and asks each destination
  dry-run [n]          where the latest n conversations would go (5). Sends nothing
  test <file>          what one saved item would send. --sample [type] uses a made-up item
                       in place of a file; --deliver sends it; --to <destination> only there
  send <id>            send one Bee conversation now, once. --route and --kind say where
                       (otherwise the rules decide); --to sends it to one destination only
  delete <key>         delete routed copies of an item. --dry-run previews; --to limits to one
                       destination; --from-bee deletes todos/facts in Bee; --purge removes it from history
  status               what is waiting, what failed or is wrong, the latest deliveries
  config-key           print a private 30-minute key for Settings → Config\n  mcp                  serve config tools on stdio. --allow-write also lets agents apply proposals\n  alert-test           send a test alert and close it again
  service install      run it in the background and at every login
  service uninstall | status | print
  version, help

Options
  --config <file>      the config to use. Otherwise $BEE_ROUTER_CONFIG, then ./${CONFIG_NAME},
                       then ~/.config/bee-router/config.json
  --backfill           on the very first run, also take in what Bee recorded in the last
                       delivery.historyDays days. Otherwise it starts from now
  --no-console         don't serve the console
  --json               print JSON (check, dry-run, test, send, status)
  --full               don't shorten what test prints
  --quiet              don't print the log

A destination is a webhook, a command, a folder of files, an MCP tool, or Hermes Agent.
The README has the config reference and recipes for n8n, Zapier, Make, Google Drive and more.`;

// How long a stopping router waits for the delivery under way before it ends anyway.
const STOP_WAIT_MS = 10_000;

const VALUE_FLAGS = new Set(["config", "to", "route", "kind", "name", "node", "example"]);
const BOOL_FLAGS = new Set(["allow-write", "backfill", "no-console", "json", "full", "quiet", "deliver", "sample", "force", "list", "no-start", "dry-run", "from-bee", "purge", "help", "version"]);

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
    if (VALUE_FLAGS.has(name)) {
      const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
      if (v == null || v === "") throw new UsageError(`--${name} needs a value`);
      flags[name] = v;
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

export async function main(argv, { out = (s = "") => process.stdout.write(`${s}\n`), err = (s = "") => process.stderr.write(`${s}\n`), env = process.env, cwd = process.cwd() } = {}) {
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

  try {
    switch (command) {
      case "help":
        out(HELP);
        return 0;

      case "config-key":
        out(accessFor(load({ warnings: false }), "owner").token);
        return 0;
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
        let viaConsole = null;
        try { viaConsole = accessFor(loaded, "owner"); } catch {}
        const callRunning = async (endpoint, payload) => {
          const host = viaConsole.host.includes(":") ? `[${viaConsole.host}]` : viaConsole.host;
          const res = await fetch(`http://${host}:${viaConsole.port}${endpoint}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": viaConsole.token },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
          return data;
        };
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

      // ------------------------------------------------------------ status
      case "status": {
        const loaded = load({ warnings: false });
        const snap = createRouter(loaded, { echo: false }).snapshot();
        let running = null;
        try {
          const held = JSON.parse(readFileSync(join(loaded.dataDir, "router.lock"), "utf8"));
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
