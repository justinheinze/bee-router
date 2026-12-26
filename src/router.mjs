// The engine: watches Bee, decides where each item goes, queues it, delivers it, and says how it went.
//
// On disk, in the data folder:
//   state.json                       what has been handled, the console override and the ones that ended, open problems and alerts
//   queue/<destination>/<key>.json   an item waiting to be delivered there
//   failed/<destination>/<key>.json  one that failed delivery.maxAttempts times (Retry in the console)
//   deliveries.jsonl                 one line per delivery, retry and failure
//
// A key is "<type>-<id>": conversation-8675309, todo-10.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, appendFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createEditor, reach } from "./editor.mjs";
import { overview, tryRoute } from "./setup.mjs";
import { VERSION } from "./version.mjs";
import { loadConfig, writeJson, readPlainFile, editableView, applyPatch, settingsFrom, saveSettings } from "./config.mjs";
import { createBee, isLoginError, isGone, firstLine } from "./bee.mjs";
import { createClassifier } from "./classify.mjs";
import { decide, decideSimple, destinationsOf, routesFor, scheduleFor, placeFor } from "./rules.mjs";
import {
  ms, iso, utterances, wordCount, speakerOf, about, isFinished, needsFinalizeWait,
  TYPES, SIMPLE_TYPES, keyOf, parseKey, createdMs, simpleReady, oneOf, systemTimeZone,
} from "./items.mjs";
import { conversationEnvelope, simpleEnvelope, alertEnvelope } from "./envelope.mjs";
import { adapterFor, readiness, requireSettings } from "./destinations/index.mjs";
import { redact, MissingSetting, references, lookup } from "./template.mjs";

const KIND = /^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/;
// Made-up items that ship with the tool, one of each type: what a test sends.
const SAMPLES = fileURLToPath(new URL("../samples/", import.meta.url));
const list = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const jobFiles = (dir) => list(dir).filter((x) => x.endsWith(".json") && !x.startsWith(".")).sort();
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** "#123" for a conversation, "todo 10" for anything else. */
const tag = (key) => { const { type, id } = parseKey(key); return type === "conversation" ? `#${id}` : `${TYPES[type]?.label ?? type} ${id}`; };

/**
 * loaded: what loadConfig() returned.
 * options: backfill is the first run's --backfill; echo is false for a silent log, or a function that prints a line;
 *   the rest are for tests.
 *   timing: { settleMs, reconnectSeconds, aliveMs } how long after a stream event to read Bee, how soon to
 *     reconnect, and how long a stream has to last for the line it prints on connecting to count
 */
export function createRouter(loaded, {
  bee: beeOverride = null, fetch: fetchImpl = null, run: runner = null, now = () => Date.now(), echo = true, backfill = false,
  timing: { settleMs = 5000, reconnectSeconds = 5, aliveMs = 1000 } = {},
} = {}) {
  let { cfg, raw, env } = loaded;
  const { path: configPath, dir: configDir, dataDir } = loaded;
  const paths = {
    state: join(dataDir, "state.json"),
    queue: join(dataDir, "queue"),
    failed: join(dataDir, "failed"),
    journal: join(dataDir, "deliveries.jsonl"),
  };
  const startedMs = now();
  const secrets = new Set();

  // The last lines of the log, for the console. Secrets never reach it.
  const LOG = [];
  const log = (...a) => {
    const line = `${new Date(now()).toISOString()} ${redact(a.join(" "), secrets)}`;
    if (echo) (typeof echo === "function" ? echo : console.log)(line);
    LOG.push(line);
    if (LOG.length > 400) LOG.shift();
  };

  const status = {
    mode: "router",
    version: VERSION,
    startedAt: new Date(startedMs).toISOString(),
    stream: "starting",
    streamSince: null,
    lastEventAt: null,
    lastSweepAt: null,
    problems: [],
    destinations: [],
  };

  const bee = beeOverride ?? createBee(() => cfg.bee.command, { cwd: configDir, aliveMs, ...(runner ? { runner } : {}) });
  const classifier = createClassifier(() => cfg, { cwd: configDir, ...(runner ? { runner } : {}) });
  const ctx = () => ({ env, secrets, configDir, dataDir, version: VERSION, fetch: fetchImpl ?? globalThis.fetch, run: runner ?? undefined, nowMs: now, log });
  const named = (name) => ({ ...cfg.destinations[name], name });
  const labelOf = (name) => {
    const d = cfg.destinations[name];
    try { return (d && adapterFor(d.type)?.describe?.(named(name), ctx())) || name; } catch { return name; }
  };
  // Set when the console couldn't take the other loopback address: then "localhost" isn't a name to send anyone to.
  let consoleByNumber = false;
  const consoleUrl = () => cfg.console.url
    ?? (cfg.console.allowHosts[0] ? `https://${cfg.console.allowHosts[0]}` : `http://${cfg.console.host === "127.0.0.1" ? (consoleByNumber ? "127.0.0.1" : "localhost") : cfg.console.host}:${cfg.console.port}`);
  // What a destination said in words, as it is kept and shown: without any private value it may
  // have repeated. Not its link: that is how the router finds what it delivered again.
  const shown = (v) => (typeof v === "string" ? redact(v, secrets) : v ?? null);

  // ---------------------------------------------------------------- state

  const firstRun = !existsSync(paths.state);
  function loadState() {
    const s = firstRun ? {} : JSON.parse(readFileSync(paths.state, "utf8"));
    // First run: only what Bee records from now on. With --backfill, also what it recorded in the last delivery.historyDays days.
    s.version ??= 2;
    s.since ??= backfill ? now() - cfg.delivery.historyDays * 86_400_000 : now();
    for (const k of ["items", "purged", "seen", "firstSeen", "attempts", "retryAfter", "problems", "alerts"]) s[k] ??= {};
    if (!Array.isArray(s.pastOverrides)) s.pastOverrides = [];
    return s;
  }
  const state = loadState();
  const saveState = () => writeJson(paths.state, state, 0o600);

  // What is under way. stop() waits for it, so a delivery that has already been sent is recorded
  // as delivered instead of being sent a second time at the next start. Once stopped, nothing new
  // is begun.
  let stopped = false, underWay = 0;
  const whenIdle = [];
  async function busy(work) {
    underWay++;
    try { return await work(); }
    finally { if (--underWay === 0) for (const done of whenIdle.splice(0)) done(); }
  }
  const unlessStopped = (work) => (stopped ? Promise.resolve() : busy(work));

  function journal(entry) {
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      try { if (statSync(paths.journal).size > 5_000_000) renameSync(paths.journal, `${paths.journal}.1`); } catch {}
      appendFileSync(paths.journal, JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + "\n", { mode: 0o600 });
    } catch {}
  }

  function purgeJournal(key) {
    if (!existsSync(paths.journal)) return;
    try {
      const kept = readFileSync(paths.journal, "utf8").split("\n").filter((line) => {
        if (!line.trim()) return false;
        try { return JSON.parse(line)?.key !== key; } catch { return true; }
      });
      const tmp = `${paths.journal}.${process.pid}.tmp`;
      writeFileSync(tmp, kept.length ? kept.join("\n") + "\n" : "", { mode: 0o600 });
      renameSync(tmp, paths.journal);
    } catch {}
  }

  // ---------------------------------------------------------------- problems and alerts
  // A problem shows in the console at once. If it lasts alerts.afterMinutes (or is marked "now"),
  // it is sent to the alert destinations, once; when it clears, they are told that too.
  //
  // Problems are kept in the state file (state.problems: key → { title, body, since, now }), so one
  // that began before a restart is still the same problem after it, with the same clock. That is
  // also what makes alerts work when the router is run from cron, one pass at a time. Each kind is
  // cleared by whatever finds it fixed: the next look at Bee, the next delivery, the next stream line.
  // state.beeBackAt is kept for the same reason: when Bee answered again after a trouble that was
  // told about, which is where the live connection's alert is counted from (see checkAlertsNow).

  function publishProblems() {
    status.problems = Object.entries(state.problems).map(([key, p]) => ({
      key, title: p.title, since: new Date(p.since).toISOString(),
      alerted: Boolean(state.alerts[key]), alert: state.alerts[key]?.label ?? null,
    }));
  }
  publishProblems();

  function problem(key, title, body, { now: atOnce = false } = {}) {
    const p = state.problems[key];
    if (p && p.title === title && p.body === body && Boolean(p.now) === atOnce) return;   // still the same: nothing to write
    state.problems[key] = { title, body, since: p?.since ?? now(), now: atOnce };
    saveState();
    publishProblems();
  }

  function clearProblem(key) {
    if (!state.problems[key]) return;
    delete state.problems[key];
    saveState();
    log(`fixed: ${key}`);
    publishProblems();
  }

  const small = (v) => { try { return v != null && JSON.stringify(v).length <= 4000 ? v : null; } catch { return null; } };

  /**
   * What to keep of a destination's answer to an alert, for telling it later that the problem is
   * fixed. A "resolve" that names parts of the answer ({{opened.items.0.id}}) keeps those parts,
   * however long the answer was. Otherwise the whole answer is kept, if it is small.
   */
  function remembered(d, answer) {
    if (answer == null) return null;
    const paths = [...references(d.resolve ?? null).paths].filter((p) => p === "opened" || p.startsWith("opened."));
    if (!paths.length || paths.includes("opened")) return small(answer);
    const like = (v) => (Array.isArray(v) ? [] : {});
    const kept = like(answer);
    for (const path of paths.map((p) => p.slice("opened.".length))) {
      const value = lookup(answer, path);
      if (value === undefined) continue;
      const parts = path.split(".");
      let from = answer, to = kept;
      parts.forEach((part, i) => {
        if (i === parts.length - 1) { to[part] = value; return; }
        from = from[part];
        to = (to[part] ??= like(from));
      });
    }
    return small(kept);
  }
  const alertTargets = () => cfg.alerts.to.filter((n) => cfg.destinations[n]);

  /** Tells every alert destination about a problem. Returns what to remember, or null if none could be told. */
  async function openAlert(key, p) {
    const refs = {};
    let label = null, sent = 0;
    for (const name of alertTargets()) {
      try {
        const d = named(name);
        requireSettings(d, ctx());
        const out = await adapterFor(d.type).deliver(d, alertEnvelope({ key, ...p }, { status: "open", consoleUrl: consoleUrl(), nowMs: now() }), ctx());
        refs[name] = remembered(d, out?.ref);
        label ??= out?.result ?? null;
        sent++;
      } catch (e) {
        log(`couldn't send the alert to ${name}: ${e.message}`);
      }
    }
    return sent ? { at: new Date(now()).toISOString(), since: p.since, title: p.title, refs, label } : null;
  }

  /** Tells the destinations that heard about a problem that it is fixed. False if one of them couldn't be told. */
  async function closeAlert(key, a) {
    let ok = true;
    for (const name of alertTargets()) {
      const d = named(name);
      if (!d.resolve || !Object.hasOwn(a.refs ?? {}, name)) continue;   // nothing to send, or it never got the alert
      try {
        requireSettings(d, ctx());
        const envelope = alertEnvelope(
          { key, title: a.title ?? key, body: "This has been fixed.", since: a.since ?? now() },
          { status: "resolved", consoleUrl: consoleUrl(), opened: a.refs[name], nowMs: now() },
        );
        await adapterFor(d.type).deliver(d, envelope, ctx());
      } catch (e) {
        ok = false;
        log(`couldn't close the alert at ${name} for ${key}: ${e.message}`);
      }
    }
    return ok;
  }

  let alerting = false, streamAlertWaits = false;
  /** Sends the alerts that are due and closes the ones whose problem is gone. */
  function checkAlerts() { return unlessStopped(checkAlertsNow); }
  async function checkAlertsNow() {
    if (alerting || !alertTargets().length) return;
    alerting = true;
    try {
      const after = cfg.alerts.afterMinutes * 60_000;
      // One cause, one alert. While Bee itself can't be read, its live connection being down is the
      // same trouble. Once you have been told of that, a connection still down when Bee answers
      // again is a trouble of its own, counted from then (state.beeBackAt).
      const covered = (key) => key === "stream" && Boolean(state.problems.bee);
      const begun = (key, p) => (key === "stream" ? Math.max(p.since, state.beeBackAt ?? 0) : p.since);
      const due = Object.entries(state.problems).filter(([key, p]) => !state.alerts[key] && !covered(key) && (p.now || now() - begun(key, p) >= after));
      const gone = Object.entries(state.alerts).filter(([key]) => !state.problems[key]);
      // Nor is the connection called down while that is being found out. Its alert waits for the
      // try under way to end, which asks for this check again, or else for the next round.
      streamAlertWaits = streamUndecided() && due.some(([key]) => key === "stream");

      for (const [key, p] of due) {
        if (key === "stream" && streamAlertWaits) continue;
        const a = await openAlert(key, p);
        if (!a) continue;   // nobody was told: try again next round
        state.alerts[key] = a;
        saveState();
        log(`alert sent${a.label ? ` (${a.label})` : ""}: ${p.title}`);
      }
      for (const [key, a] of gone) {
        if (!await closeAlert(key, a)) continue;
        delete state.alerts[key];
        saveState();
        log(`alert closed${a.label ? ` (${a.label})` : ""}: ${key}`);
      }
      publishProblems();
    } finally {
      alerting = false;
    }
  }

  // ---------------------------------------------------------------- destinations

  /** Every destination, whether it is set up, and what uses it. Kept in status for the console. */
  function refreshDestinations() {
    status.destinations = Object.keys(cfg.destinations).map((name) => {
      const d = named(name);
      const r = readiness(d, ctx());
      return {
        name, type: d.type, label: labelOf(name), ready: r.ready, detail: r.ready ? "set up" : r.detail, missing: r.ready ? null : r.missing ?? null,
        routes: Object.keys(cfg.routes).filter((route) => cfg.routes[route].to.some((t) => (typeof t === "string" ? t : t.destination) === name)),
        alerts: cfg.alerts.to.includes(name),
      };
    });
    return status.destinations;
  }

  /** Says whether each destination is set up and, with ping, whether it answers right now. */
  async function checkDestinations({ ping = false } = {}) {
    const results = [];
    let ok = true;
    for (const info of refreshDestinations()) {
      const d = named(info.name), adapter = adapterFor(d.type);
      let { ready, detail } = info;
      if (ready && ping && adapter.check) {
        try { detail = (await adapter.check(d, ctx()))?.detail ?? "answers"; }
        catch (e) { ready = false; detail = redact(e.message, secrets); }
      }
      if (!ready) ok = false;
      if (ping || !ready) log(`${info.name} (${info.label}): ${ready ? detail : `not ready: ${detail}`}`);
      results.push({ ...info, ready, detail });
    }
    return { ok, results };
  }

  // ---------------------------------------------------------------- queue

  const compact = (r) => ({
    route: r.route ?? null, kind: r.kind ?? null, kindHint: r.kindHint ?? null, why: r.why ?? "",
    schedule: r.schedule?.name ? { name: r.schedule.name } : null,
    place: r.place?.name ? { name: r.place.name } : null,
  });

  // How often each "<destination>/<key>" has been queued or dropped since the router started. A delivery
  // that was under way when the console sent its item again must leave the copy that replaced it alone.
  const turns = new Map();
  const turn = (ak) => turns.set(ak, (turns.get(ak) ?? 0) + 1);

  function enqueue({ key, type, id, item, decision, to, resend = false }) {
    const queuedAt = new Date(now()).toISOString();
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    for (const name of to) {
      writeJson(join(paths.queue, name, `${key}.json`), { key, type, id: String(id), queuedAt, resend, decision: compact(decision), item }, 0o600);
      turn(`${name}/${key}`);
    }
    return queuedAt;
  }

  /** Removes every waiting or failed copy of an item. */
  function dropJobs(key) {
    for (const root of [paths.queue, paths.failed]) {
      for (const name of list(root)) {
        try { unlinkSync(join(root, name, `${key}.json`)); } catch {}
        turn(`${name}/${key}`);
      }
    }
    for (const k of Object.keys(state.attempts)) if (k.endsWith(`/${key}`)) delete state.attempts[k];
    for (const k of Object.keys(state.retryAfter)) if (k.endsWith(`/${key}`)) delete state.retryAfter[k];
  }

  function envelopeFor(job, name, attempt = 1) {
    const d = named(name);
    const options = adapterFor(d.type)?.options?.(d) ?? {};
    const common = { destination: name, nowMs: now(), attempt, resend: job.resend, queuedAt: job.queuedAt };
    if (job.type === "conversation") return conversationEnvelope(job.item, job.decision, cfg, { ...common, options });
    return simpleEnvelope(job.type, job.item, cfg, { ...common, route: job.decision?.route ?? null, timeZone: state.beeTimeZone ?? null });
  }

  /** When another destination reports a result for an item, files written for the same item get it too. */
  function annotateFiles(key) {
    const rec = state.items[key];
    if (!rec?.to) return;
    const results = Object.entries(rec.to)
      .map(([destination, d]) => ({ destination, result: d.follow?.status === "ok" ? d.follow.result : d.result }))
      .filter((r) => r.result && cfg.destinations[r.destination]?.type !== "file");
    if (!results.length) return;
    for (const [name, d] of Object.entries(rec.to)) {
      const dest = cfg.destinations[name];
      if (dest?.type !== "file" || d.status !== "delivered" || !d.link) continue;
      try { adapterFor("file").annotate(named(name), d.link, results); } catch (e) { log(`couldn't add the result to ${d.link}: ${e.message}`); }
    }
  }

  async function deliverJob(name, key) {
    const path = join(paths.queue, name, `${key}.json`);
    const job = JSON.parse(readFileSync(path, "utf8"));
    const d = named(name), adapter = adapterFor(d.type);
    const ak = `${name}/${key}`;
    const attempt = (state.attempts[ak] ?? 0) + 1;
    const began = now();
    const mine = turns.get(ak) ?? 0;
    // Sent again or moved from the console while this delivery was under way: the file at `path`, if
    // there is one, is the new copy, and the attempts counted are its own.
    const overtaken = () => (turns.get(ak) ?? 0) !== mine;
    let out;
    try {
      out = await adapter.deliver(d, envelopeFor(job, name, attempt), ctx()) ?? {};
    } catch (e) {
      if (overtaken() && e && typeof e === "object") e.overtaken = true;
      throw e;
    }
    const at = new Date(now()).toISOString();
    const replaced = overtaken();
    const again = replaced && existsSync(path);   // a new copy waits for this same destination: the record is its
    // Only items the router itself took in show in the console: a `test --deliver` run leaves the feed alone.
    const rec = state.items[key];
    if (rec && !again) {
      rec.to ??= {};
      let ref = null;
      if (out.ref != null) {
        try { if (JSON.stringify(out.ref).length <= 8192) ref = out.ref; } catch {}
      }
      rec.to[name] = {
        status: "delivered", queuedAt: job.queuedAt, at,
        link: out.link ?? null, result: shown(out.result), detail: shown(out.detail),
        ...(ref != null ? { ref } : {}),
        follow: out.follow ? { status: "pending", ref: null, result: null } : null,
      };
    }
    if (!replaced) {
      delete state.attempts[ak];
      delete state.retryAfter[ak];
    }
    saveState();
    if (!replaced) unlinkSync(path);
    journal({ key, destination: name, status: "delivered", attempt, ms: now() - began, link: out.link ?? undefined, result: shown(out.result) ?? undefined });
    log(`${tag(key)} delivered → ${job.decision?.route ?? "?"}: ${name}${job.decision?.why ? ` (${job.decision.why})` : ""}`);
    if (rec && !again) annotateFiles(key);
    return out;
  }

  let draining = false, drainAgain = false;
  function drain() { return unlessStopped(drainNow); }
  async function drainNow() {
    if (draining) { drainAgain = true; return; }
    draining = true;
    try {
      refreshDestinations();
      syncFailed();
      for (const k of Object.keys(state.problems)) {
        const name = k.slice(5);
        const waiting = () => jobFiles(join(paths.queue, name)).length;
        // A folder for a destination that is gone from the config: cleared once it is emptied or the destination is back.
        if (k.startsWith("gone:") && (cfg.destinations[name] || !waiting())) clearProblem(k);
        // "It isn't answering" is about the items waiting for it. With none left (sent elsewhere, or
        // deleted), or the destination itself gone, there is nothing more to say until the next item.
        if (k.startsWith("dest:") && (!cfg.destinations[name] || !waiting())) clearProblem(k);
      }
      for (const name of list(paths.queue)) {
        if (stopped) break;
        if (name.startsWith(".")) continue;
        const files = jobFiles(join(paths.queue, name));
        if (!files.length) continue;
        if (!cfg.destinations[name]) {
          problem(`gone:${name}`, `${plural(files.length, "item")} waiting for "${name}", which isn't in the config`,
            `${plural(files.length, "item")} in ${join(paths.queue, name)} were queued for a destination called "${name}", and the config has none by that name now.\n\nPut the destination back, or delete that folder if they shouldn't be sent.`);
          continue;
        }
        // Not set up yet (a ${SETTING} is missing): its items wait, and no attempt is used.
        if (!readiness(named(name), ctx()).ready) continue;

        for (const file of files) {
          if (stopped) break;   // what is left stays queued for the next start
          const key = file.slice(0, -5);
          const ak = `${name}/${key}`;
          if (state.retryAfter[ak] && now() < state.retryAfter[ak]) continue;
          try {
            await deliverJob(name, key);
            clearProblem(`dest:${name}`);
            // Delivered: a copy of it left in failed/ (put back by hand with a copy, not a move) has nothing more to say.
            try { unlinkSync(join(paths.failed, name, file)); } catch {}
            clearProblem(`failed:${key}:${name}`);
          } catch (e) {
            const message = redact(e?.message ?? String(e), secrets);
            if (stopped) {
              // Cut short by the shutdown (a program it had started was ended with it, say): not the
              // item's fault and not the destination's. It stays queued, with no attempt used.
              log(`${tag(key)}: the delivery to ${name} was cut short by the router stopping (${message}); it stays queued`);
              break;
            }
            if (e?.overtaken) {
              // The item was sent again while this was under way; what failed is the copy it replaced.
              log(`${tag(key)}: the earlier send to ${name} failed after it was sent again (${message})`);
              continue;
            }
            if (e instanceof MissingSetting) break;
            // The destination being down isn't this item's fault: everything for it waits, with no attempt used.
            if (e?.transient) {
              problem(`dest:${name}`, `${name} isn't answering`,
                `Items for ${name} (${labelOf(name)}) are waiting, because it can't be reached: ${message}.\n\nThey are delivered by themselves once it answers again, and waiting uses up no retries.${e.hint ? `\n\n${e.hint}` : ""}`);
              log(`${name} isn't answering (${message}); ${plural(files.length, "item")} waiting`);
              break;
            }
            const n = (state.attempts[ak] ?? 0) + 1;
            const max = cfg.delivery.maxAttempts;
            state.attempts[ak] = n;
            const rec = state.items[key];
            if (n < max) {
              const waits = cfg.delivery.backoffSeconds;
              const delaySec = waits[Math.min(n - 1, waits.length - 1)];
              state.retryAfter[ak] = now() + delaySec * 1000;
              if (rec?.to?.[name]) Object.assign(rec.to[name], { error: message });
              saveState();
              journal({ key, destination: name, status: "retry", attempt: n, error: message });
              log(`${tag(key)} delivery to ${name} failed (attempt ${n}/${max}, retry in ${delaySec}s): ${message}`);
            } else {
              delete state.retryAfter[ak];
              mkdirSync(join(paths.failed, name), { recursive: true, mode: 0o700 });
              renameSync(join(paths.queue, name, file), join(paths.failed, name, file));
              if (rec) { rec.to ??= {}; rec.to[name] = { ...rec.to[name], status: "failed", error: message, at: new Date(now()).toISOString() }; }
              saveState();
              journal({ key, destination: name, status: "failed", attempt: n, error: message });
              log(`${tag(key)} moved aside after ${n} attempts at ${name}: ${message}`);
              const title = rec?.title || tag(key);
              problem(`failed:${key}:${name}`, `couldn't deliver "${String(title).slice(0, 60)}" to ${name}`,
                `${tag(key)} failed ${n} times at ${name} (${labelOf(name)}). Last error: ${message}\n\nOpen the console to retry it once that's fixed, or to dismiss it: ${consoleUrl()}`, { now: true });
            }
          }
        }
      }
    } catch (e) {
      log(`delivery failed: ${e.message}`);
    } finally {
      draining = false;
      if (drainAgain) { drainAgain = false; setImmediate(drain); }
    }
  }

  /** Puts a failed item back in the queue. */
  function retry(name, key) {
    name = String(name ?? ""); key = String(key ?? "");
    const file = `${key}.json`;
    if (!cfg.destinations[name] || !/^[A-Za-z0-9_-]+$/.test(key) || !existsSync(join(paths.failed, name, file))) throw new Error("Not a failed delivery");
    mkdirSync(join(paths.queue, name), { recursive: true, mode: 0o700 });
    renameSync(join(paths.failed, name, file), join(paths.queue, name, file));
    delete state.attempts[`${name}/${key}`];
    delete state.retryAfter[`${name}/${key}`];
    const rec = state.items[key];
    if (rec?.to?.[name]) rec.to[name] = { status: "waiting", queuedAt: rec.to[name].queuedAt ?? new Date(now()).toISOString() };
    saveState();
    clearProblem(`failed:${key}:${name}`);
    log(`${tag(key)} retrying at ${name}`);
    drain();
  }

  // ---------------------------------------------------------------- what happened after a delivery
  // Some destinations can say later how it went (Hermes: the line its run ended with).

  function probeFollowUps() { return unlessStopped(probeFollowUpsNow); }
  async function probeFollowUpsNow() {
    let changed = false;
    // A run's problem ends with the delivery it is about: sent again, forgotten, dismissed, or its destination removed.
    for (const k of Object.keys(state.problems)) {
      const m = k.match(/^run:(.+):([^:]+)$/);
      if (!m) continue;
      const del = state.items[m[1]]?.to?.[m[2]];
      if (!cfg.destinations[m[2]] || del?.status !== "delivered" || !del.follow || del.follow.status === "ok" || del.follow.dismissed) clearProblem(k);
    }
    for (const [key, rec] of Object.entries(state.items)) {
      for (const [name, del] of Object.entries(rec.to ?? {})) {
        const f = del.follow;
        if (!f || del.status !== "delivered" || f.status === "ok" || f.dismissed) continue;
        const pk = `run:${key}:${name}`;
        // Nothing more will be learnt about it: what is on record is that the destination took it,
        // and "working on it" would never end.
        const unknown = () => { if (f.status === "pending" || f.status === "running") { del.follow = null; changed = true; } };
        // A day old with no alert open about it: stop looking.
        if (!state.alerts[pk] && !state.problems[pk] && now() - Date.parse(del.at) > 24 * 3_600_000) { unknown(); continue; }
        const d = cfg.destinations[name] ? named(name) : null;
        const adapter = d ? adapterFor(d.type) : null;
        if (!adapter?.probe) continue;
        let v;
        try { v = await adapter.probe(d, { key, id: rec.id, deliveredAt: del.at, title: rec.title }, ctx()); }
        catch (e) { log(`couldn't read what ${name} did with ${tag(key)}: ${e.message}`); continue; }
        if (v === false) { unknown(); continue; }   // results were turned off for this destination
        if (!v) continue;
        const next = { status: v.status, ref: v.ref ?? null, result: shown(v.result) ?? f.result ?? null };
        if (f.status !== next.status || f.ref !== next.ref || f.result !== next.result) {
          del.follow = next;
          changed = true;
          if (next.status === "ok") annotateFiles(key);
        }
        if (v.alert) {
          const title = rec.title || tag(key);
          problem(pk, `${name} failed on "${String(title).slice(0, 55)}"`,
            `${name} accepted ${tag(key)} (${title}), but didn't finish with it: ${v.result}.\n\nOpen the console to look at it, send it again, or dismiss it: ${consoleUrl()}`, { now: true });
        } else if (v.status === "ok") {
          clearProblem(pk);
        }
      }
    }
    if (changed) saveState();
  }

  // ---------------------------------------------------------------- console actions

  /** A delivery that failed for good is given up on: nobody is owed it any more. */
  function giveUp(key, name) {
    delete state.attempts[`${name}/${key}`];
    delete state.retryAfter[`${name}/${key}`];
    const del = state.items[key]?.to?.[name];
    if (del?.status === "failed") state.items[key].to[name] = { ...del, status: "dismissed" };
  }

  /**
   * "I've dealt with it": ends a problem and closes its alert, without sending the item again.
   * What happened stays on the item; it just isn't an open problem.
   *   run:<key>:<destination>     an agent's run that didn't finish
   *   failed:<key>:<destination>  a delivery that failed for good: its file goes, so it can't be
   *                               retried later. The same as deleting the file by hand.
   */
  function dismiss(problemKey) {
    problemKey = String(problemKey ?? "");
    const failed = problemKey.match(/^failed:([A-Za-z0-9_-]+):([A-Za-z0-9][A-Za-z0-9 _.-]{0,39})$/);
    if (failed) {
      const [, key, name] = failed;
      const file = join(paths.failed, name, `${key}.json`);
      if (!existsSync(file)) throw new Error("Not a problem that can be dismissed");
      unlinkSync(file);
      giveUp(key, name);
      saveState();
      journal({ key, destination: name, status: "dismissed" });
      clearProblem(problemKey);
      log(`${tag(key)}: the delivery to ${name} that failed was dismissed from the console; it won't be sent`);
      checkAlerts().catch((e) => log(`alerts couldn't be checked: ${e.message}`));
      return;
    }
    const m = problemKey.match(/^run:(.+):([^:]+)$/);
    const del = m ? state.items[m[1]]?.to?.[m[2]] : null;
    if (!del?.follow || !state.problems[problemKey]) throw new Error("Not a problem that can be dismissed");
    del.follow = { ...del.follow, dismissed: true };
    clearProblem(problemKey);   // saves
    log(`${tag(m[1])}: what ${m[2]} did with it was dismissed from the console`);
    checkAlerts().catch((e) => log(`alerts couldn't be checked: ${e.message}`));   // close its alert now, not at the next look
  }

  // The console override says what holds from one moment to another: "everything is work until
  // three". It decides for every conversation recorded in that time, whenever Bee hands it over:
  // minutes later, or days later from a device that was out of reach. So one that has ended is not
  // forgotten; it moves to state.pastOverrides and stays until nothing from its time is taken in
  // any more (delivery.historyDays).
  const PAST_OVERRIDES_MAX = 500;

  /** The one that is set ends here: ended early, replaced, or run out. */
  function retireOverride(at) {
    const cur = state.override;
    if (!cur) return;
    const ended = { mode: cur.mode, kind: cur.kind ?? null, setAt: cur.setAt, until: Math.min(cur.until, at) };
    state.pastOverrides = [...state.pastOverrides, ended].slice(-PAST_OVERRIDES_MAX);
    delete state.override;
  }

  function setOverride({ mode, kind = null, minutes = 60, until = null, clear = false } = {}) {
    const at = now();
    if (clear) {
      retireOverride(at);
      saveState();
      log("console override cleared");
      return null;
    }
    if (mode !== "skip" && !routesFor(cfg, "conversation").includes(mode)) throw new Error(`${mode} isn't one of your routes`);
    if (kind != null && kind !== "" && !KIND.test(kind)) throw new Error(`"${kind}" isn't a kind`);
    let untilMs;
    if (until != null) {
      untilMs = Number(until);
      if (untilMs > at + 24 * 60 * 60_000) throw new Error("It can last from 5 minutes to 24 hours.");
    } else {
      const mins = Number(minutes);
      if (!Number.isFinite(mins) || mins < 5 || mins > 24 * 60) throw new Error("It can last from 5 minutes to 24 hours.");
      untilMs = at + mins * 60_000;
    }
    if (!Number.isFinite(untilMs) || untilMs <= at) throw new Error("It has to end in the future.");
    const cur = state.override;
    const nextKind = mode === "skip" ? null : (kind || null);
    // The same thing asked for again while it is on is more time for it: it began when it first
    // began, so a conversation that ended a minute ago is still covered. Anything else starts now.
    const more = cur && at < cur.until && cur.mode === mode && (cur.kind ?? null) === nextKind;
    const setAt = more ? cur.setAt : new Date(at).toISOString();
    if (!more) retireOverride(at);
    state.override = { mode, kind: nextKind, setAt, until: untilMs };
    saveState();
    log(`console override set: ${mode}${state.override.kind ? ` (${state.override.kind})` : ""} until ${new Date(untilMs).toLocaleTimeString()}`);
    return state.override;
  }

  /** Moves an override that ran out to the ended ones, and forgets those too old to matter. */
  function tidyOverrides() {
    const at = now();
    const ranOut = Boolean(state.override && at >= state.override.until);
    if (ranOut) retireOverride(at);
    // A conversation that started before this isn't looked at any more (pruneHistory).
    const horizon = at - cfg.delivery.historyDays * 86_400_000;
    const kept = state.pastOverrides.filter((o) => o.until >= horizon);
    if (!ranOut && kept.length === state.pastOverrides.length) return;
    state.pastOverrides = kept;
    saveState();
  }

  /** Sends a conversation again, to the route given: a resend, or a correction. */
  async function resend(id, route, kind = null) {
    id = String(id);
    if (!/^\d+$/.test(id)) throw new Error("Not a conversation");
    if (!routesFor(cfg, "conversation").includes(route)) throw new Error(`${route} isn't one of your routes`);
    if (kind === "") kind = null;
    if (kind != null && !KIND.test(kind)) throw new Error(`"${kind}" isn't a kind`);
    const { conversation: c } = await bee.json("conversations", "get", id);
    if (!c) throw new Error(`Bee has no conversation ${id}`);
    const key = keyOf("conversation", id);
    delete state.purged[key];
    const before = state.items[key];
    const a = about(c, cfg.timeZone);
    const schedule = scheduleFor(c, cfg), place = placeFor(c, cfg);
    const same = before?.route === route && !before?.skipped;
    const decision = {
      route,
      kind,
      kindHint: !kind && schedule ? schedule.kind ?? null : null,
      why: same
        ? (kind ? `sent again as ${kind} from the console` : "sent again from the console")
        : (kind ? `moved to ${route} as ${kind} from the console` : `moved to ${route} from the console`),
      schedule,
      place,
    };
    const to = destinationsOf(cfg, route, kind ?? decision.kindHint);
    if (!to.length) throw new Error(`${route} has no destination for ${kind ?? "this"}`);
    dropJobs(key);   // only one copy waits
    const queuedAt = enqueue({ key, type: "conversation", id, item: c, decision, to, resend: true });
    state.items[key] = {
      type: "conversation", id,
      title: c.short_summary ?? before?.title ?? "",
      at: before?.at ?? new Date(now()).toISOString(),
      startedAt: a.startedAt ?? before?.startedAt ?? null,
      minutes: a.minutes ?? before?.minutes ?? null,
      where: a.where || before?.where || "",
      words: wordCount(utterances(c)),
      route, why: decision.why, kind: kind ?? decision.kindHint ?? null,
      // What an earlier send left at a destination this one doesn't go to stays on record.
      to: {
        ...Object.fromEntries(Object.entries(before?.to ?? {}).filter(([n, d]) => !to.includes(n) && d.status === "delivered")),
        ...Object.fromEntries(to.map((n) => [n, { status: "waiting", queuedAt }])),
      },
    };
    for (const k of Object.keys(state.problems)) if (k.startsWith(`failed:${key}:`) || k.startsWith(`run:${key}:`)) clearProblem(k);
    saveState();
    log(`#${id} → ${route} (${decision.why})`);
    drain();
  }

  function resolveItemKey(input) {
    const raw = String(input ?? "").trim();
    if (raw && state.items[raw]) return raw;
    if (/^\d+$/.test(raw) && state.items[`conversation-${raw}`]) return `conversation-${raw}`;
    throw new Error(`Item "${raw || input}" isn't in the router's history`);
  }

  /** What deleting an item would touch: routed copies, queued/failed jobs, and whether Bee CLI can delete it. */
  function planDelete(input) {
    const key = resolveItemKey(input);
    const rec = state.items[key];
    const type = rec.type ?? parseKey(key).type;
    const id = rec.id ?? parseKey(key).id;
    const names = new Set(Object.keys(rec.to ?? {}));
    for (const dir of [paths.queue, paths.failed]) {
      for (const n of list(dir)) if (existsSync(join(dir, n, `${key}.json`))) names.add(n);
    }
    const destinations = [...names].map((name) => {
      const inQueue = existsSync(join(paths.queue, name, `${key}.json`));
      const inFailed = existsSync(join(paths.failed, name, `${key}.json`));
      const d = rec.to?.[name] ?? null;
      const dest = cfg.destinations[name] ?? null;
      const adapter = dest ? adapterFor(dest.type) : null;
      if (d?.status === "delivered") {
        if (!dest || !adapter) return { destination: name, type: null, action: "manual", detail: "destination was removed from the config", link: d.link ?? null };
        if (!adapter.canRemove?.(dest)) return { destination: name, type: dest.type, action: "manual", detail: "no delete handler configured", link: d.link ?? null };
        if (dest.type === "file" && !d.link) return { destination: name, type: dest.type, action: "manual", detail: "no file path recorded", link: null };
        const r = readiness(named(name), ctx());
        if (!r.ready) return { destination: name, type: dest.type, action: "unavailable", detail: r.detail, link: d.link ?? null };
        return {
          destination: name, type: dest.type, action: "delete",
          detail: dest.type === "file" ? d.link : adapter.describe(named(name), ctx()),
          link: d.link ?? null,
        };
      }
      if (inQueue || inFailed || d?.status === "waiting" || d?.status === "failed") {
        return { destination: name, type: dest?.type ?? null, action: "cancel", detail: inFailed ? "remove failed item" : "cancel queued delivery", link: d?.link ?? null };
      }
      if (d?.status === "deleted") {
        return { destination: name, type: dest?.type ?? null, action: "already_deleted", detail: d.detail ?? "already deleted", link: null };
      }
      return { destination: name, type: dest?.type ?? null, action: "none", detail: d?.status ?? "nothing routed", link: d?.link ?? null };
    });
    const beeDel = TYPES[type]?.delete ?? null;
    return {
      key, type, id, title: rec.title ?? "", route: rec.route ?? null,
      deletedAt: rec.deletedAt ?? null,
      destinations,
      bee: {
        supported: Boolean(beeDel),
        deleted: Boolean(rec.beeDeletedAt),
        detail: beeDel
          ? `Runs \`bee ${beeDel.join(" ")} ${id}\``
          : "Bee's CLI only deletes todos and facts; delete recordings in the Bee app.",
      },
    };
  }

  /**
   * Deletes routed copies of an item (and cancels any queued/failed copies). Keeps a tombstone in
   * state.json so polling Bee won't re-deliver it. With purge: true, erases the item completely
   * from state.items and deliveries.jsonl while keeping only its key in state.purged so polling
   * Bee still won't re-deliver it. With fromBee: true, also deletes todos/facts in Bee.
   */
  async function deleteItem(input, { fromBee = false, only = null, purge = false } = {}) {
    const p = planDelete(input);
    const rec = state.items[p.key];
    if (only && !p.destinations.some((d) => d.destination === only)) {
      throw new Error(`${only} has nothing recorded for ${p.key}`);
    }
    const at = new Date(now()).toISOString();
    const results = [];
    for (const entry of p.destinations) {
      const name = entry.destination;
      if (only && name !== only) continue;
      for (const dir of [paths.queue, paths.failed]) {
        const f = join(dir, name, `${p.key}.json`);
        if (existsSync(f)) try { unlinkSync(f); } catch {}
      }
      delete state.attempts[`${name}/${p.key}`];
      delete state.retryAfter[`${name}/${p.key}`];
      clearProblem(`failed:${p.key}:${name}`);
      clearProblem(`run:${p.key}:${name}`);

      if (entry.action === "cancel") {
        rec.to ??= {};
        rec.to[name] = { ...(rec.to[name] ?? {}), status: "deleted", deletedAt: at, detail: "cancelled before delivery" };
        if (!purge) journal({ key: p.key, destination: name, status: "deleted", detail: "cancelled before delivery" });
        results.push({ destination: name, status: "deleted", detail: "cancelled before delivery" });
      } else if (entry.action === "delete") {
        const d = named(name), adapter = adapterFor(d.type), prev = rec.to?.[name] ?? {};
        try {
          requireSettings(d, ctx());
          adapter.ready?.(d, ctx());
          const out = await adapter.remove(d, {
            key: p.key, type: p.type, id: p.id, route: rec.route ?? null, kind: rec.kind ?? null,
            title: rec.title ?? "", link: prev.link ?? null, result: prev.result ?? null, ref: prev.ref ?? null,
          }, ctx()) ?? {};
          if (out.removed === false || out.skipped) {
            results.push({ destination: name, status: "skipped", detail: out.detail ?? "not deleted" });
          } else {
            const detail = out.detail ?? "deleted";
            rec.to[name] = { ...prev, status: "deleted", deletedAt: at, detail };
            if (!purge) journal({ key: p.key, destination: name, status: "deleted", detail });
            results.push({ destination: name, status: "deleted", detail });
          }
        } catch (e) {
          const error = redact(e?.message ?? String(e), secrets);
          if (!purge) journal({ key: p.key, destination: name, status: "delete_failed", error });
          results.push({ destination: name, status: "failed", error });
        }
      } else if (entry.action === "already_deleted") {
        results.push({ destination: name, status: "already_deleted", detail: entry.detail });
      } else if (entry.action === "unavailable") {
        results.push({ destination: name, status: "failed", error: entry.detail });
      } else {
        results.push({ destination: name, status: "skipped", detail: entry.detail });
      }
    }

    let beeResult = null;
    if (fromBee) {
      const beeDel = TYPES[p.type]?.delete ?? null;
      if (!beeDel) {
        beeResult = { deleted: false, unsupported: true, error: "Bee's CLI only supports deleting todos and facts" };
      } else {
        try {
          await bee.json(...beeDel, String(p.id));
          rec.beeDeletedAt = at;
          beeResult = { deleted: true, detail: `deleted from Bee (${p.type} ${p.id})` };
        } catch (e) {
          if (isGone(e)) {
            rec.beeDeletedAt = at;
            beeResult = { deleted: true, detail: "already gone in Bee" };
          } else {
            beeResult = { deleted: false, error: redact(e?.message ?? String(e), secrets) };
          }
        }
      }
    }

    if (purge && !only) {
      const stampMs = Date.parse(rec.startedAt ?? rec.at ?? "");
      state.purged[p.key] = Number.isFinite(stampMs) ? stampMs : now();
      delete state.items[p.key];
      delete state.firstSeen[p.key];
      purgeJournal(p.key);
    } else {
      const remaining = Object.values(rec.to ?? {});
      const allDone = !remaining.some((x) => x.status === "waiting" || x.status === "failed");
      if ((!only && allDone) || (remaining.length > 0 && remaining.every((x) => x.status === "deleted" || x.status === "dismissed"))) {
        rec.deletedAt = at;
      }
    }
    saveState();
    const okCount = results.filter((r) => r.status === "deleted").length;
    const skipCount = results.filter((r) => r.status === "skipped").length;
    const failCount = results.filter((r) => r.status === "failed").length;
    log(`${tag(p.key)}: ${purge && !only ? "permanently deleted" : "deleted routed notes"} (${okCount} deleted${skipCount ? `, ${skipCount} manual` : ""}${failCount ? `, ${failCount} failed` : ""}${beeResult ? `; Bee: ${beeResult.deleted ? beeResult.detail : beeResult.error}` : ""})`);
    checkAlerts().catch((e) => log(`alerts couldn't be checked: ${e.message}`));
    return { key: p.key, type: p.type, id: p.id, title: p.title, purged: Boolean(purge && !only), results, bee: beeResult };
  }

  // ---- one item, for the console to show. Asked of Bee each time and kept for five minutes;
  // nothing of it is written down here.

  const previews = new Map();
  const keptPreview = (key) => { const hit = previews.get(key); return hit && now() - hit.at < 5 * 60_000 ? hit.data : null; };
  const keepPreview = (key, data) => {
    previews.set(key, { at: now(), data });
    if (previews.size > 30) previews.delete(previews.keys().next().value);
    return data;
  };
  /** The router's own copy of an item: the one waiting in a queue, or the one set aside. */
  function ownCopy(key) {
    for (const root of [paths.queue, paths.failed]) {
      for (const name of list(root)) {
        const item = readJson(join(root, name, `${key}.json`))?.item;
        if (item) return item;
      }
    }
    return null;
  }
  /** What a failed `bee … get` said, in one line. */
  const beeSaid = (e) => firstLine(e?.message ?? e);

  /**
   * A conversation's summary and transcript: from Bee, or the router's own copy when Bee doesn't
   * hand it over. When Bee isn't answering and there is no copy, that is the error; "Bee doesn't
   * have it any more" is only said when Bee said so.
   */
  async function getConversation(id) {
    id = String(id);
    if (!/^\d+$/.test(id)) throw new Error("Not a conversation");
    const key = keyOf("conversation", id);
    const kept = keptPreview(key);
    if (kept) return kept;

    let c = null, source = "bee", gone = false;
    try {
      c = (await bee.json("conversations", "get", id)).conversation ?? null;
      gone = !c;
    } catch (e) {
      gone = isGone(e);
      c = ownCopy(key);
      if (c) source = "queue";
      else if (!gone) throw new Error(beeSaid(e));
    }
    if (!c) {
      const d = state.items[key];
      if (!d) throw new Error(`Conversation ${id} not found`);
      return {
        id, title: d.title || `Conversation ${id}`, startedAt: d.startedAt ?? d.at ?? null, minutes: d.minutes ?? null,
        where: d.where ?? "", state: null, shortSummary: d.title || "", summary: "(Bee doesn't have it any more.)", utterances: [], source: "state", gone: true,
      };
    }
    const a = about(c, cfg.timeZone);
    return keepPreview(key, {
      id,
      title: a.topic,
      startedAt: a.startedAt,
      minutes: a.minutes,
      where: a.where,
      state: c.state ?? null,
      shortSummary: c.short_summary ?? "",
      summary: c.summary ?? "",
      utterances: utterances(c).map((u) => ({ speaker: speakerOf(u) ?? "?", text: u.text.trim(), at: iso(u.spoken_at) })),
      source,
      gone,
    });
  }

  /**
   * One item the router took in, by its key: a conversation as getConversation() gives it, or the
   * whole text of a todo, voice note, daily summary or fact and what Bee says about it now
   * ({ key, type, id, text, createdAt, fields, source, gone }; fields as TYPES[type].read() names them).
   */
  async function getItem(key) {
    key = String(key ?? "");
    const { type, id: idInKey } = parseKey(key);
    if (type === "conversation") return getConversation(idInKey);
    const t = TYPES[type];
    if (!t?.get || !/^[a-z]+-[A-Za-z0-9_-]{1,64}$/.test(key)) throw new Error("Not an item");
    const kept = keptPreview(key);
    if (kept) return kept;
    const rec = state.items[key];
    if (!rec) throw new Error(`${t.label[0].toUpperCase()}${t.label.slice(1)} ${idInKey} not found`);
    // The key is a tidied copy of the id; the record has it as Bee wrote it. It goes to the Bee CLI
    // as an argument, so nothing the CLI could take for an option is ever asked for.
    const id = String(rec.id ?? idInKey);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new Error("Not an item");

    let x = null, source = "bee", gone = false;
    try {
      x = oneOf(type, await bee.json(...t.get, id));
      if (!x) throw new Error(`bee ${t.get.join(" ")} answered without the ${t.label}`);
    } catch (e) {
      gone = isGone(e);
      x = ownCopy(key);
      if (x) source = "queue";
      else if (!gone) throw new Error(beeSaid(e));
    }
    // Bee has deleted it and nothing of it waits here: what is left is the line the router kept.
    if (!x) return { key, type, id, text: rec.title ?? "", createdAt: rec.startedAt ?? null, fields: {}, source: "state", gone: true };
    const read = t.read(x, cfg.timeZone ?? state.beeTimeZone ?? undefined);
    return keepPreview(key, { key, type, id, text: read.text, createdAt: read.createdAt, fields: read.fields, source, gone });
  }

  /** The places Bee sees you at most, for picking a saved place in the console. */
  async function getBeeLocations() {
    const res = await bee.json("locations", "clusters", "--limit", "15");
    return (res.clusters ?? []).map((cl) => ({
      id: cl.cluster_id,
      address: cl.representative_address ?? "",
      lat: cl.latitude,
      lng: cl.longitude,
      visits: cl.visit_count ?? 0,
      lastVisitAt: iso(cl.last_visit_at),
    }));
  }

  /** True when the config file no longer says what the router read from it or last wrote to it: it was edited by hand. */
  function fileChanged() {
    try { return JSON.stringify(JSON.parse(readFileSync(configPath, "utf8"))) !== JSON.stringify(raw); }
    catch { return true; }   // gone, or half written
  }

  /**
   * What the console may see of the config. `version` names these settings: the same settings
   * always have the same one, so a page can say which ones its change was made to.
   */
  function configView() {
    const view = editableView(cfg);
    return { ...view, version: createHash("sha256").update(JSON.stringify(view)).digest("hex").slice(0, 16), fileChanged: fileChanged() };
  }

  /**
   * Saves a change from the console: { ...the part to change, base }. `base` is the version the
   * change was made to. If the settings have changed since (another tab, another device), nothing
   * is saved and the error carries them as they are now, for the change to be made to those
   * instead. Without `base` the change is saved whatever happened in between.
   *
   * The file is written whole from what the router holds, so a file that was edited by hand and
   * not read again is never saved over: that would undo the edit without a word.
   */
  function updateConfig(patch) {
    const isChange = patch != null && typeof patch === "object" && !Array.isArray(patch);
    if (isChange && fileChanged()) {
      throw Object.assign(new Error("The config file was changed by hand since the router read it. Restart the router, or reload it, so that it reads the file. Then save again: saving now would undo that change."), { conflict: true, fileChanged: true });
    }
    if (isChange && patch.base != null) {
      const current = configView();
      if (patch.base !== current.version) throw Object.assign(new Error("The settings were changed somewhere else since this page read them."), { conflict: true, config: current });
    }
    const next = applyPatch(raw, patch);   // takes only the settings the console may change: not `base`
    saveConfig(next.raw, next.cfg, "the console");
    return configView();
  }

  function saveConfig(nextRaw, nextCfg, source) {
    const before = streamTypes().join(",");
    writeJson(configPath, nextRaw, 0o600);
    raw = nextRaw;
    cfg = nextCfg;
    editor.invalidate();
    log("settings saved from " + source);
    refreshDestinations();
    if (streamTypes().join(",") !== before) restartStream();
  }

  function healthSummary() {
    const dests = (status.destinations.length ? status.destinations : refreshDestinations())
      .map((d) => ({ name: d.name, type: d.type, ready: d.ready, detail: d.ready ? "ready" : d.detail, missing: d.ready ? null : d.missing ?? null }));
    const readyNames = new Set(dests.filter((d) => d.ready).map((d) => d.name));
    let waitingCount = 0, failedCount = 0;
    for (const name of list(paths.queue)) waitingCount += jobFiles(join(paths.queue, name)).length;
    for (const name of list(paths.failed)) failedCount += jobFiles(join(paths.failed, name)).length;
    return {
      stream: status.stream,
      problems: status.problems.map((p) => ({ key: p.key, title: p.title, since: p.since })),
      destinations: dests,
      routes: Object.keys(cfg.routes).map((name) => {
        const to = [...new Set(cfg.routes[name].to.map((t) => (typeof t === "string" ? t : t.destination)))];
        return { name, on: cfg.routes[name].on, to, ready: to.every((n) => readyNames.has(n)), missing: to.filter((n) => !readyNames.has(n)) };
      }),
      waitingCount,
      failedCount,
    };
  }

  // ---------------------------------------------------------------- private values
  // What a destination writes as ${NAME}: an address, a token. Kept in the .env file beside the
  // config. They can be set from the console and are never read back out: only whether each is set.

  function settingsView() {
    const usedBy = new Map();
    for (const [name, d] of Object.entries(cfg.destinations)) {
      for (const s of references(d).settings) usedBy.set(s, [...(usedBy.get(s) ?? []), name]);
    }
    return [...usedBy].map(([name, by]) => ({ name, set: Boolean(env(name)), where: env.where?.(name) ?? null, usedBy: by }));
  }

  /** Keeps private values and takes them into use at once: what was waiting for one is tried again. */
  function setSettings(values) {
    const names = saveSettings(configDir, values);
    env = settingsFrom(configDir, loaded.processEnv ?? process.env);
    log(`private value${names.length === 1 ? "" : "s"} saved: ${names.join(", ")}`);
    refreshDestinations();
    drain().catch((e) => log(`drain failed: ${e.message}`));
    return names;
  }

  const editor = createEditor(loaded, () => ({ raw, cfg, env, fileChanged: fileChanged(), health: healthSummary }), saveConfig,
    { setSettings, settingsView, testDestination: (name, options) => testDestination(name, options) });

  /** Reads the config file and its .env again (after an edit by hand). */
  function reload() {
    const next = loadConfig(configPath, { processEnv: loaded.processEnv ?? process.env });
    const before = streamTypes().join(",");
    ({ raw, cfg, env } = next);
    editor.invalidate();
    log("config read again");
    refreshDestinations();
    if (streamTypes().join(",") !== before) restartStream();
  }

  // ---------------------------------------------------------------- taking items in

  /** Routes one conversation and queues it. Returns the decision. */
  async function handleConversation(c) {
    const a = about(c, cfg.timeZone);
    const r = await decide(c, { cfg, override: state.override, pastOverrides: state.pastOverrides, classifier, nowMs: now() });
    // Stopped while it was being decided: a sorter cut short by the shutdown reads like one that
    // wasn't sure. Nothing is recorded, and the next start decides it afresh.
    if (stopped) return null;
    const key = keyOf("conversation", c.id);
    const base = {
      type: "conversation", id: String(c.id), title: c.short_summary ?? "", at: new Date(now()).toISOString(),
      startedAt: a.startedAt, minutes: a.minutes, where: a.where, words: r.words ?? 0,
    };
    if (r.skip) {
      state.items[key] = { ...base, skipped: r.skip };
      log(`#${c.id} skipped: ${r.skip}`);
    } else {
      const kind = r.kind ?? r.kindHint ?? null;
      const to = destinationsOf(cfg, r.route, kind);
      if (!to.length) {
        state.items[key] = { ...base, skipped: `${r.route} has no destination for ${kind ? `"${kind}"` : "it"}` };
        log(`#${c.id} skipped: ${state.items[key].skipped}`);
      } else {
        const queuedAt = enqueue({ key, type: "conversation", id: c.id, item: c, decision: r, to });
        state.items[key] = { ...base, route: r.route, why: r.why, kind, to: Object.fromEntries(to.map((n) => [n, { status: "waiting", queuedAt }])) };
        log(`#${c.id} → ${r.route} (${r.why})`);
      }
    }
    saveState();
    return r;
  }

  // Bee lists conversations newest first. A look stops at the first page with nothing new on it, which
  // is the first page on a quiet day. Once an hour it goes all the way back to state.since instead: that
  // is how a recording that reached Bee late, or one Bee couldn't hand over at the time, is still taken in.
  const LOOK_BACK_EVERY_MS = 3_600_000;
  const LOOK_BACK_PAGES = 50;   // of 100 conversations each
  let saidTooMany = false;

  /** Finished conversations the router hasn't taken in, oldest first. */
  async function pendingConversations() {
    const back = !(now() - (state.lookedBackAt ?? -Infinity) < LOOK_BACK_EVERY_MS);
    const size = back ? 100 : 20;
    const found = [];
    let cursor, ended = false;
    for (let page = 0; page < LOOK_BACK_PAGES && !ended; page++) {
      const res = await bee.json("conversations", "list", "--limit", String(size), ...(cursor ? ["--cursor", cursor] : []));
      if (res.timezone) state.beeTimeZone = res.timezone;
      const page_ = res.conversations ?? [];
      const before = found.length;
      for (const c of page_) {
        const k = keyOf("conversation", c.id);
        if (ms(c.start_time) >= state.since && !state.items[k] && !state.purged[k] && isFinished(c, now())) found.push(c);
      }
      cursor = res.next_cursor;
      ended = !cursor || page_.length === 0 || page_.every((c) => ms(c.start_time) < state.since);
      if (!back && found.length === before) break;
    }
    if (back) {
      if (!ended && !saidTooMany) {
        saidTooMany = true;
        log(`Bee has more than ${LOOK_BACK_PAGES * size} conversations since ${new Date(state.since).toISOString()}; the ones before those are left alone`);
      }
      state.lookedBackAt = now();
      saveState();
    }
    return found.sort((a, b) => ms(a.start_time) - ms(b.start_time));
  }

  // Whether Bee refused something it was asked during the look under way. A look in which it
  // answered everything is what clears the problem.
  let beeRefused = false;
  function beeTrouble(what, e) {
    beeRefused = true;
    if (stopped) return;   // a look cut short by the shutdown says nothing about Bee
    if (isLoginError(e)) {
      problem("bee", "the Bee login has expired", `The router can't read Bee: ${e.message}\n\nRun \`bee login\` on the machine the router runs on. What Bee records meanwhile is picked up afterwards.`);
    } else {
      problem("bee", "Bee isn't answering", `The router couldn't list Bee ${what}: ${e.message}\n\nIt keeps trying every ${cfg.bee.pollSeconds} seconds. If this doesn't clear, check \`bee status\` and the router's log.`);
    }
  }

  let finalizeTimer = null;
  async function sweepConversations() {
    let found;
    try {
      found = await pendingConversations();
    } catch (e) {
      beeTrouble("conversations", e);
      throw e;
    }
    let waiting = false;
    for (const item of found) {
      if (stopped) break;
      try {
        const { conversation: c } = await bee.json("conversations", "get", String(item.id));
        if (!c) continue;
        if (needsFinalizeWait(c, cfg.bee.finalizeGraceSeconds, now())) {
          waiting = true;
          log(`#${c.id} waiting a moment for Bee to finish its transcript and summary`);
          continue;
        }
        await handleConversation(c);
      } catch (e) {
        log(`#${item.id} couldn't be routed: ${e.message}`);
      }
    }
    if (waiting && !finalizeTimer && !stopped) finalizeTimer = setTimeout(() => { finalizeTimer = null; sweep(); }, 30_000);
  }

  /** Todos, voice notes, daily summaries, facts: new ones go to every route that lists their type. */
  async function sweepSimple(type) {
    const t = TYPES[type];
    const routes = decideSimple(type, cfg);
    if (!routes.length) return;
    const fresh = [];
    let cursor;
    for (let page = 0; page < 40; page++) {
      let res;
      try { res = await bee.json(...t.list, "--limit", "50", ...(cursor ? ["--cursor", cursor] : [])); }
      catch (e) { beeTrouble(t.plural, e); throw e; }
      if (stopped) return;   // found again at the next start
      if (res.timezone) state.beeTimeZone = res.timezone;
      const items = Array.isArray(res[t.key]) ? res[t.key] : [];
      // The first time a type is looked at, what is already there is left alone (unless --backfill).
      if (!state.seen[type]) {
        state.seen[type] = { since: backfill ? state.since : now(), ids: backfill ? [] : items.map((x) => String(x.id)) };
        saveState();
        if (!backfill) { log(`${t.plural}: starting from now (the ${items.length} already there are left alone)`); return; }
      }
      const base = state.seen[type];
      const unseen = items.filter((x) => {
        const k = x?.id == null ? null : keyOf(type, x.id);
        if (!k || state.items[k] || state.purged[k] || base.ids.includes(String(x.id))) return false;
        const created = createdMs(type, x);
        return created == null || created >= base.since;
      });
      fresh.push(...unseen);
      cursor = res.next_cursor;
      if (!cursor || !unseen.length) break;   // a page with nothing new: the rest is older still
    }
    fresh.sort((a, b) => (createdMs(type, a) ?? 0) - (createdMs(type, b) ?? 0) || Number(a.id) - Number(b.id));

    for (const x of fresh) {
      const key = keyOf(type, x.id);
      const firstSeen = (state.firstSeen[key] ??= now());
      if (!simpleReady(type, x, firstSeen, now())) continue;
      const read = t.read(x, cfg.timeZone ?? state.beeTimeZone ?? undefined);
      // Each destination gets it once, under the first route that names it.
      const routeOf = {};
      for (const route of routes) for (const name of destinationsOf(cfg, route, null)) routeOf[name] ??= route;
      const to = Object.keys(routeOf);
      delete state.firstSeen[key];
      if (!to.length) continue;
      let queuedAt = null;
      for (const name of to) {
        queuedAt = enqueue({ key, type, id: x.id, item: x, decision: { route: routeOf[name], why: `every ${t.label}` }, to: [name] });
      }
      state.items[key] = {
        type, id: String(x.id), title: read.title, at: new Date(now()).toISOString(), startedAt: read.createdAt,
        route: routes[0], why: `every ${t.label}`, to: Object.fromEntries(to.map((n) => [n, { status: "waiting", queuedAt }])),
      };
      log(`${tag(key)} → ${routes.join(", ")}`);
    }
    saveState();
  }

  /** The types some route asks for. */
  const activeTypes = () => Object.keys(TYPES).filter((t) => routesFor(cfg, t).length);
  const streamTypes = () => [...new Set(activeTypes().flatMap((t) => TYPES[t].stream))];

  /** Forgets items older than delivery.historyDays, and stops looking at conversations that old. */
  function pruneHistory() {
    const horizon = now() - cfg.delivery.historyDays * 86_400_000;
    let changed = false;
    for (const [key, rec] of Object.entries(state.items)) {
      const t = Date.parse(rec.startedAt ?? rec.at ?? "");
      if (!(t < horizon)) continue;
      if (Object.values(rec.to ?? {}).some((d) => d.status !== "delivered" && d.status !== "dismissed" && d.status !== "deleted")) continue;   // still owed somewhere
      delete state.items[key];
      changed = true;
    }
    for (const [key, t] of Object.entries(state.purged)) {
      if (Number(t) < horizon) { delete state.purged[key]; changed = true; }
    }
    if (state.since < horizon) { state.since = horizon; changed = true; }
    if (changed) saveState();
  }

  let sweeping = false, again = false;
  function sweep() { return unlessStopped(sweepNow); }
  async function sweepNow() {
    if (sweeping) { again = true; return; }
    sweeping = true;
    status.lastSweepAt = new Date(now()).toISOString();
    tidyOverrides();
    beeRefused = false;
    try {
      if (routesFor(cfg, "conversation").length) await sweepConversations();
      for (const type of SIMPLE_TYPES) {
        if (stopped) break;
        try { await sweepSimple(type); } catch (e) { if (!stopped) log(`couldn't check Bee's ${TYPES[type].plural}: ${e.message}`); }
      }
    } catch (e) {
      if (!stopped) log(`sweep failed: ${e.message}`);
    } finally {
      if (!beeRefused && !stopped) {
        const wasDown = Boolean(state.problems.bee), told = Boolean(state.alerts.bee);
        clearProblem("bee");
        if (wasDown) beeAnswersAgain(told);
      }
      sweeping = false;
      await drain();
      if (again && !stopped) { again = false; setTimeout(sweep, 1000); }
    }
  }

  // ---------------------------------------------------------------- the live stream

  let streamProc = null, streamRetry = null, debounce = null, streamRestart = false;
  let streamTryAt = null;   // when the try under way began, until it has shown what it does
  /**
   * True while it isn't known whether the live connection works: this run hasn't tried it yet, or a
   * try has only just begun. One that says nothing for half a minute isn't waited for.
   */
  const streamUndecided = () => !streamStarted || (streamTryAt !== null && now() - streamTryAt < 30_000);

  function watchStream(backoff = reconnectSeconds) {
    if (stopped) return;
    const types = streamTypes();
    if (!types.length) { status.stream = "off"; clearProblem("stream"); return; }   // nothing this config routes is announced live: the regular check finds it
    let healthy = false, ended = false, why = "";
    status.stream = "connecting";
    streamTryAt = now();
    const onEnd = (code) => {
      if (ended) return;
      ended = true;
      streamProc = null;
      streamTryAt = null;
      if (stopped) return;
      // Stopped on purpose, to listen for other types: start again at once, and it isn't a problem.
      if (streamRestart) { streamRestart = false; watchStream(); return; }
      // One that had connected is tried again soon. One that never did is tried less and less often.
      const wait = healthy ? reconnectSeconds : Math.min(backoff * 2, 300);
      status.stream = "reconnecting";
      // A blip is normal. It only becomes an alert if it lasts alerts.afterMinutes: the problem keeps
      // the time it began, whatever the latest try had to say.
      problem("stream", "the live connection to Bee is down",
        `\`bee stream\` keeps ending (last exit code ${code}${why ? `: ${why}` : ""}), so new items only arrive with the check every ${cfg.bee.pollSeconds} seconds, if at all.\n\nCheck \`bee status\` and the router's log.`);
      log(`bee stream ended (${code}); reconnecting in ${wait}s`);
      streamRetry = setTimeout(() => watchStream(wait), wait * 1000);
      // An alert that waited for this try needn't wait for the next look at Bee.
      if (streamAlertWaits) { streamAlertWaits = false; checkAlerts().catch((e) => log(`alerts couldn't be checked: ${e.message}`)); }
    };
    streamProc = bee.stream(types, {
      // A sign of life: an event, or the line the CLI prints on connecting. Never the usage text it
      // prints as it fails, which bee.mjs tells apart.
      onLine: () => {
        if (stopped) return;   // a last line from a stream being closed: nothing is written after stop()
        if (!healthy) { status.stream = "connected"; status.streamSince = new Date(now()).toISOString(); streamTryAt = null; streamAlertWaits = false; clearProblem("stream"); }
        status.lastEventAt = new Date(now()).toISOString();
        healthy = true;
        clearTimeout(debounce);
        debounce = setTimeout(sweep, settleMs);   // let Bee finish writing the summary
      },
      onStderr: (line) => { why = line; log(`bee stream: ${line}`); },
      onError: (e) => { log(`bee stream couldn't start: ${e.message}`); setTimeout(() => onEnd(null), 200); },
      onClose: onEnd,
    });
  }

  /**
   * Bee can be read again. Its live connection, if it is waiting to be tried, is tried now.
   * told: an alert went out about Bee. Then the connection being down was that same trouble, and
   * if it stays down it is one of its own from here on (see the alerts). After a blip nobody
   * heard of, it keeps the time it has been down.
   */
  function beeAnswersAgain(told) {
    if (told) { state.beeBackAt = now(); saveState(); }
    if (stopped || !streamStarted || streamProc) return;
    clearTimeout(streamRetry);
    watchStream();
  }

  function restartStream() {
    if (stopped || !streamStarted) return;
    clearTimeout(streamRetry);
    if (streamProc) { streamRestart = true; try { streamProc.kill(); } catch {} }   // its close handler starts the new one
    else watchStream();
  }

  // ---------------------------------------------------------------- running

  /**
   * The "couldn't deliver" problems are the files in failed/: one each, and no others. So a file put
   * there or taken away by hand is noticed, and a state file from before problems were kept is filled in.
   * A file moved back to queue/ by hand is a retry, like the console's button: it gets all its tries again.
   * One deleted by hand is given up on, like the console's Dismiss.
   */
  function syncFailed() {
    const there = new Set();
    for (const name of list(paths.failed)) {
      for (const file of jobFiles(join(paths.failed, name))) {
        const key = file.slice(0, -5);
        const pk = `failed:${key}:${name}`;
        there.add(pk);
        if (state.problems[pk]) continue;
        const title = state.items[key]?.title || tag(key);
        problem(pk, `couldn't deliver "${String(title).slice(0, 60)}" to ${name}`,
          `${tag(key)} failed ${cfg.delivery.maxAttempts} times at ${name}; the router's log says why. Open the console to retry it once that's fixed, or to dismiss it: ${consoleUrl()}`, { now: true });
      }
    }
    for (const k of Object.keys(state.problems)) {
      if (!k.startsWith("failed:") || there.has(k)) continue;
      const m = k.match(/^failed:(.+):([^:]+)$/);
      if (m && existsSync(join(paths.queue, m[2], `${m[1]}.json`))) {
        const [, key, name] = m;
        delete state.attempts[`${name}/${key}`];
        delete state.retryAfter[`${name}/${key}`];
        const del = state.items[key]?.to?.[name];
        if (del?.status === "failed") state.items[key].to[name] = { status: "waiting", queuedAt: del.queuedAt ?? new Date(now()).toISOString() };
        log(`${tag(key)} was put back in the queue for ${name} by hand: retrying`);
      } else if (m && state.items[m[1]]?.to?.[m[2]]?.status === "failed") {
        giveUp(m[1], m[2]);
        journal({ key: m[1], destination: m[2], status: "dismissed", byHand: true });
        log(`${tag(m[1])}: its file for ${m[2]} was taken away by hand; it won't be sent there`);
      }
      clearProblem(k);
    }
  }

  /** Makes the data folder, and lines the problems on record up with what is on disk. */
  function init() {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(paths.queue, { recursive: true, mode: 0o700 });
    if (firstRun) saveState();
    syncFailed();
    refreshDestinations();
  }

  // One router per data folder: two would each deliver everything.
  const lockPath = join(dataDir, "router.lock");
  let locked = false, connection;
  const lockedSince = new Date().toISOString();
  // The lock as it is, if it is an ordinary file: never read through a link, never waited for.
  const heldLock = () => { try { return JSON.parse(readPlainFile(lockPath)); } catch { return null; } };
  /**
   * The console is listening on host:port. taken: the other loopback address ("[::1]:4747") when
   * another program already had it, so that the name "localhost" can lead to that program.
   */
  function consoleReady(host, port, { taken = null } = {}) {
    // The lock tells the commands where the console is, and whether to send people there by number.
    connection = { ...editor.connection(host, port), ...(taken ? { taken } : {}) };
    if (locked) writeJson(lockPath, { pid: process.pid, since: lockedSince, editor: connection }, 0o600);
    consoleByNumber = Boolean(taken);
    const here = `${reach(host)}:${port}`;
    if (taken) {
      problem("console", `another program answers as localhost:${port}`,
        `The console listens on ${here}. The name "localhost" can also lead to ${taken}, and another program was already listening there when Worker Bee started, so a page opened as http://localhost:${port} may be that program's and not Worker Bee's.\n\nOpen the console as http://${here}, and paste a key only there. To clear this, stop the other program or give the console another port ("console": { "port": … }), then restart Worker Bee.`);
    } else clearProblem("console");
  }
  function lock() {
    if (locked) return;
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    // What is in the data folder says where a key is sent and what waits to be delivered.
    try {
      const info = statSync(dataDir);
      if (typeof process.getuid === "function" && (info.uid !== process.getuid() || (info.mode & 0o022))) {
        const open = info.uid !== process.getuid() ? "belongs to another user" : info.mode & 0o002 ? "can be changed by every user of this machine" : "can be changed by everyone in its group";
        log(`the data folder ${dataDir} ${open}. Keep it yours alone: chmod 700 "${dataDir}"`);
      }
    } catch {}
    for (let tries = 0; tries < 2; tries++) {
      try {
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, since: lockedSince, editor: connection }), { flag: "wx", mode: 0o600 });
        locked = true;
        return;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        // Something that isn't an ordinary file under the lock's name (a link, a pipe) holds
        // nobody's lock: it is cleared away like one left behind.
        const held = heldLock();
        if (held?.pid === process.pid) { locked = true; return; }
        let alive = false;
        try { if (held?.pid) { process.kill(held.pid, 0); alive = true; } } catch (err) { alive = err.code === "EPERM"; }
        if (alive) {
          throw new Error(`Another bee-router is already running on ${dataDir} (process ${held.pid}). Stop it first, or give this one its own "dataDir". If nothing is running, delete ${lockPath}.`);
        }
        try { unlinkSync(lockPath); } catch {}   // left behind by one that crashed
      }
    }
    throw new Error(`Couldn't take ${lockPath}: something that isn't Worker Bee's lock is in its place. Remove it, then start Worker Bee again.`);
  }
  function unlock() {
    if (!locked) return;
    locked = false;
    try { if (heldLock()?.pid === process.pid) unlinkSync(lockPath); } catch {}
  }

  let tickTimer = null, streamStarted = false;
  /** Watches Bee until stop(). */
  async function start() {
    lock();
    init();
    const ready = status.destinations.filter((d) => d.ready).map((d) => d.name);
    const waiting = status.destinations.filter((d) => !d.ready);
    log(`bee-router ${VERSION}: routing from ${new Date(state.since).toISOString()}; delivering to ${ready.join(", ") || "nothing yet"}`);
    for (const d of waiting) log(`${d.name} isn't set up yet (${d.detail}); its items wait`);
    pruneHistory();
    await sweep();
    if (stopped) return;
    streamStarted = true;
    watchStream();
    // Read the interval each time, so a change from the console applies at once.
    const tick = () => {
      tickTimer = setTimeout(async () => {
        try {
          pruneHistory();
          await sweep();
          await probeFollowUps();
          await checkAlerts();
        } catch (e) { log(`tick failed: ${e.message}`); }
        if (!stopped) tick();
      }, cfg.bee.pollSeconds * 1000);
    };
    await probeFollowUps();
    tick();
  }

  /** One pass: take in what's new, deliver, look at results and alerts. For cron, and for tests. */
  async function once() {
    const mine = !locked;
    lock();
    try {
      init();
      clearProblem("stream");   // one pass keeps no live connection, so one that was down before is no longer its problem
      pruneHistory();
      await sweep();
      await probeFollowUps();
      await checkAlerts();
    } finally {
      if (mine) unlock();
    }
  }

  /**
   * Ends the watching, for good: a stopped router isn't started again. Nothing new is begun, and
   * what is under way finishes first, so that a delivery which has already gone out is on record
   * and isn't sent a second time at the next start. Returns a promise for that; with nothing
   * under way, everything is done by the time stop() returns. The lock is held until then.
   */
  function stop() {
    stopped = true;
    for (const t of [tickTimer, streamRetry, debounce, finalizeTimer]) clearTimeout(t);
    if (streamProc) { try { streamProc.kill(); } catch {} }
    if (!underWay) { unlock(); return Promise.resolve(); }
    return new Promise((done) => whenIdle.push(() => { unlock(); done(); }));
  }

  // ---------------------------------------------------------------- trying things out

  /**
   * Where one item would go and what each destination would be sent, without sending.
   * item: { conversation: {...} } as `bee conversations get <id> --json` prints it, or { type, item }.
   */
  async function plan(input, { route = null, kind = null } = {}) {
    const type = input?.type ?? "conversation";
    const item = type === "conversation" ? (input.conversation ?? input.item ?? input) : input.item;
    if (!item || item.id == null) throw new Error("That isn't a Bee item: it has no id");
    const key = keyOf(type, item.id);
    let decision, to;
    if (type === "conversation") {
      if (route != null) {
        // Said by hand where it goes: the rules aren't asked.
        if (!routesFor(cfg, "conversation").includes(route)) throw new Error(`${route} isn't one of your routes (${routesFor(cfg, "conversation").join(", ") || "none"})`);
        if (kind != null && !KIND.test(kind)) throw new Error(`"${kind}" isn't a kind`);
        const schedule = scheduleFor(item, cfg);
        decision = {
          route, kind, kindHint: !kind && schedule ? schedule.kind ?? null : null, why: kind ? `sent by hand as ${kind}` : "sent by hand",
          schedule, place: placeFor(item, cfg), words: wordCount(utterances(item)),
        };
      } else {
        decision = await decide(item, { cfg, override: state.override, pastOverrides: state.pastOverrides, classifier, nowMs: now() });
      }
      if (decision.skip) return { key, type, skip: decision.skip, words: decision.words };
      to = destinationsOf(cfg, decision.route, decision.kind ?? decision.kindHint ?? null);
    } else {
      if (!TYPES[type]?.read) throw new Error(`"${type}" isn't something Bee has`);
      const routes = decideSimple(type, cfg);
      if (!routes.length) return { key, type, skip: `no route takes ${TYPES[type].plural}` };
      decision = { route: routes[0], why: `every ${TYPES[type].label}` };
      to = [...new Set(routes.flatMap((r) => destinationsOf(cfg, r, null)))];
    }
    const job = { key, type, id: String(item.id), queuedAt: new Date(now()).toISOString(), resend: false, decision: compact(decision), item };
    const deliveries = to.map((name) => {
      const d = named(name), adapter = adapterFor(d.type);
      const r = readiness(d, ctx());
      let request = null, error = null;
      if (r.ready) {
        try { request = JSON.parse(redact(JSON.stringify(adapter.preview?.(d, envelopeFor(job, name), ctx()) ?? null), secrets)); }
        catch (e) { error = redact(e.message, secrets); }
      }
      return { destination: name, type: d.type, label: labelOf(name), ready: r.ready, detail: r.ready ? null : r.detail, request, error };
    });
    return { key, type, route: decision.route, kind: decision.kind ?? decision.kindHint ?? null, why: decision.why, words: decision.words, job, deliveries };
  }

  /**
   * Delivers a planned item now, once, straight to its destinations: no queue, no retries, and the
   * console's feed is left alone, so it is safe to use while the router is running.
   */
  async function deliverPlan(p, { only = null } = {}) {
    if (!p.job) return [];
    const out = [];
    for (const { destination: name } of p.deliveries) {
      if (only && name !== only) continue;
      const d = named(name), adapter = adapterFor(d.type);
      const began = now();
      try {
        requireSettings(d, ctx());
        adapter.ready?.(d, ctx());
        const res = await adapter.deliver(d, envelopeFor(p.job, name), ctx()) ?? {};
        journal({ key: p.key, destination: name, status: "delivered", attempt: 1, ms: now() - began, byHand: true, link: res.link ?? undefined, result: shown(res.result) ?? undefined });
        out.push({ destination: name, delivered: true, link: res.link ?? null, result: shown(res.result), detail: shown(res.detail) });
      } catch (e) {
        const message = redact(e?.message ?? String(e), secrets);
        journal({ key: p.key, destination: name, status: "failed", attempt: 1, byHand: true, error: message });
        // missing: the private value it waits for, when that is all that is wrong.
        out.push({ destination: name, delivered: false, error: message, ...(e instanceof MissingSetting ? { missing: e.setting } : {}) });
      }
    }
    return out;
  }

  /**
   * Sends one made-up item to one destination, now, the way a real one would go: it proves the
   * address, the program or the folder. Nothing is queued or tried again, and the feed is left alone.
   * type: which made-up item (conversation, todo, journal, daily, fact). Left out, one the
   * destination's routes take.
   */
  function testDestination(name, { type = null } = {}) {
    if (!Object.hasOwn(cfg.destinations, name)) {
      throw new Error(`${name || "That"} isn't one of your destinations (${Object.keys(cfg.destinations).join(", ") || "none yet"}).`);
    }
    const routes = Object.keys(cfg.routes).filter((r) => cfg.routes[r].to.some((t) => (typeof t === "string" ? t : t.destination) === name));
    if (!routes.length && cfg.alerts.to.includes(name)) throw new Error(`${name} takes alerts, not items. Send a test alert instead.`);
    const takes = [...new Set(routes.flatMap((r) => cfg.routes[r].on))];
    const sample = type ?? (!takes.length || takes.includes("conversation") ? "conversation" : takes[0]);
    if (!Object.hasOwn(TYPES, sample)) throw new Error(`"${sample}" isn't something Bee has (${Object.keys(TYPES).join(", ")}).`);
    if (takes.length && !takes.includes(sample)) throw new Error(`${name} doesn't get ${TYPES[sample].plural}: its routes take ${takes.join(", ")}.`);
    const input = JSON.parse(readFileSync(join(SAMPLES, `${sample}.json`), "utf8"));
    const item = sample === "conversation" ? (input.conversation ?? input.item ?? input) : input.item;
    const route = routes.find((r) => cfg.routes[r].on.includes(sample)) ?? routes[0] ?? "Test";
    const why = "a test";
    const decision = sample === "conversation"
      ? { route, kind: null, kindHint: null, why, schedule: null, place: null, words: wordCount(utterances(item)) }
      : { route, why };
    const key = keyOf(sample, item.id);
    const job = { key, type: sample, id: String(item.id), queuedAt: new Date(now()).toISOString(), resend: false, decision: compact(decision), item };
    return busy(async () => {
      const [res] = await deliverPlan({ key, job, deliveries: [{ destination: name }] });
      log(`test ${TYPES[sample].label} → ${name}: ${res.delivered ? "delivered" : `failed (${res.error})`}`);
      return { ...res, sent: { type: sample, label: TYPES[sample].label, title: String(item.short_summary ?? item.text ?? item.summary ?? "").slice(0, 200) } };
    });
  }

  /** Where the latest finished conversations would go. Sends nothing, records nothing. */
  async function dryRun(limit = 5) {
    const { conversations = [] } = await bee.json("conversations", "list", "--limit", String(limit));
    const out = [];
    for (const item of conversations.filter((x) => isFinished(x, now()))) {
      const { conversation: c } = await bee.json("conversations", "get", String(item.id));
      if (!c) continue;
      const r = await decide(c, { cfg, override: state.override, pastOverrides: state.pastOverrides, classifier, nowMs: now() });
      const to = r.skip ? [] : destinationsOf(cfg, r.route, r.kind ?? r.kindHint ?? null);
      out.push({ id: String(c.id), title: about(c, cfg.timeZone).topic, startedAt: iso(c.start_time), skip: r.skip ?? null, route: r.route ?? null, kind: r.kind ?? r.kindHint ?? null, why: r.why ?? null, to, words: r.words });
    }
    return out;
  }

  /** Sends a test alert and closes it again: proves the alert destinations work. Remembers nothing. */
  async function alertTest() {
    if (!alertTargets().length) throw new Error(`No alert destination yet. Add "alerts": { "to": "<destination>" } to the config.`);
    const a = await openAlert("test", { title: "test alert (closes itself)", body: "A test from `bee-router alert-test`. Nothing is wrong.", since: now() });
    if (!a) return { ok: false, opened: false, closed: false, label: null };
    log(`test alert sent${a.label ? ` (${a.label})` : ""}`);
    const closed = await closeAlert("test", a);
    return { ok: closed, opened: true, closed, label: a.label };
  }

  // ---------------------------------------------------------------- what the console shows

  function snapshot() {
    const nowMs = now();
    const dests = status.destinations.length ? status.destinations : refreshDestinations();
    const readyNames = new Set(dests.filter((d) => d.ready).map((d) => d.name));

    const waiting = [];
    for (const name of list(paths.queue)) {
      for (const file of jobFiles(join(paths.queue, name))) {
        const key = file.slice(0, -5);
        const job = readJson(join(paths.queue, name, file));
        const rec = state.items[key];
        const retryAt = state.retryAfter[`${name}/${key}`] ?? null;
        waiting.push({
          key, ...parseKey(key), destination: name,
          route: job?.decision?.route ?? rec?.route ?? null,
          queuedAt: job?.queuedAt ?? rec?.at ?? null,
          why: job?.decision?.why ?? rec?.why ?? "",
          title: rec?.title || job?.item?.short_summary || job?.item?.text || "",
          attempts: state.attempts[`${name}/${key}`] ?? 0,
          retryAt: retryAt && retryAt > nowMs ? new Date(retryAt).toISOString() : null,
          ready: readyNames.has(name),
        });
      }
    }

    const failed = [];
    for (const name of list(paths.failed)) {
      for (const file of jobFiles(join(paths.failed, name))) {
        const key = file.slice(0, -5);
        const rec = state.items[key];
        failed.push({ key, ...parseKey(key), destination: name, title: rec?.title ?? "", error: rec?.to?.[name]?.error ?? null });
      }
    }

    const activity = Object.entries(state.items).map(([key, d]) => {
      const deliveries = Object.entries(d.to ?? {}).map(([destination, x]) => ({
        destination,
        label: labelOf(destination),
        status: x.status,
        at: x.at ?? null,
        link: x.link ?? null,
        result: x.follow?.result ?? x.result ?? null,
        detail: x.detail ?? null,
        follow: x.follow?.dismissed ? "dismissed" : x.follow?.status ?? null,
        error: x.error ?? null,
        attempts: state.attempts[`${destination}/${key}`] ?? 0,
      }));
      let st;
      if (d.deletedAt && !deliveries.some((x) => x.status === "waiting" || x.status === "failed")) st = "deleted";
      else if (d.skipped) st = "skipped";
      else if (deliveries.some((x) => x.status === "failed")) st = "failed";
      else if (deliveries.some((x) => x.status !== "delivered" && x.status !== "dismissed" && x.status !== "deleted")) st = "waiting";
      else if (deliveries.length && deliveries.every((x) => x.status === "deleted")) st = "deleted";
      else if (deliveries.length && deliveries.every((x) => x.status === "dismissed")) st = "dismissed";   // it reached nobody, and that was accepted
      else st = "delivered";
      const done = deliveries.filter((x) => x.status === "delivered").map((x) => x.at).sort();
      return {
        key, id: d.id ?? parseKey(key).id, type: d.type ?? parseKey(key).type,
        at: d.at, startedAt: d.startedAt ?? d.at ?? null, minutes: d.minutes ?? null, where: d.where ?? "", words: d.words ?? null,
        status: st, route: d.route ?? null, kind: d.kind ?? null, why: d.why ?? "", skipped: d.skipped ?? "", title: d.title ?? "",
        deletedAt: d.deletedAt ?? null, beeDeletedAt: d.beeDeletedAt ?? null,
        deliveries,
        deliveredAt: st === "delivered" ? done.at(-1) ?? null : null,
      };
    }).sort((a, b) => String(b.startedAt ?? b.at).localeCompare(String(a.startedAt ?? a.at))).slice(0, 300);

    const kinds = Object.fromEntries(Object.entries(cfg.kinds).map(([k, v]) => [k, v.label ?? null]));
    return {
      status: { ...status, destinations: dests },
      pendingConfig: editor.pending(),
      version: VERSION,
      since: state.since,
      // The zone a schedule without one of its own runs in. A phone can be in another.
      timeZone: cfg.timeZone ?? systemTimeZone(),
      routes: Object.keys(cfg.routes).map((name) => {
        const to = [...new Set(cfg.routes[name].to.map((t) => (typeof t === "string" ? t : t.destination)))];
        return { name, on: cfg.routes[name].on, to, ready: to.every((n) => readyNames.has(n)), missing: to.filter((n) => !readyNames.has(n)) };
      }),
      // The same routes as a picture: what brings a conversation to each, and where each delivers.
      map: overview(cfg, dests),
      kinds,
      quick: cfg.console.quick,
      classifier: cfg.rules.classifier.type,
      override: state.override && nowMs < state.override.until ? state.override : null,
      waiting,
      failed,
      activity,
      log: LOG.slice(-250),
      now: new Date(nowMs).toISOString(),
    };
  }

  return {
    // for the console
    status, LOG, log, snapshot, editor, consoleReady,
    config: () => configView(),
    updateConfig, sweep: () => sweep(), retry, resend, dismiss, planDelete, deleteItem, setOverride, getConversation, getItem, getBeeLocations,
    checkDestinations: (o) => checkDestinations(o),
    tryRoute: (input) => tryRoute(cfg, input, status.destinations.length ? status.destinations : refreshDestinations()),
    settingsView, setSettings, testDestination,
    // for the command line
    start, once, stop, reload, init, lock, unlock, bee, plan, deliverPlan, dryRun, alertTest, drain, probeFollowUps, checkAlerts,
    // for tests
    state: () => state, cfg: () => cfg, paths, problems: () => state.problems, handleConversation, sweepSimple,
  };
}
