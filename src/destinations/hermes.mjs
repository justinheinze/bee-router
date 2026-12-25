// hermes: Hermes Agent's webhook, as a preset on top of "webhook".
//
//   "hermes": {
//     "type": "hermes",
//     "url": "http://127.0.0.1:8644/webhooks/bee",    the route's address
//     "secret": "${HERMES_WEBHOOK_SECRET}",           the route's secret
//     "maxTranscriptChars": 80000,                    optional (this is the default)
//     "results": true,                                optional: read what Hermes answered (default: on)
//     "stateDb": "~/.hermes/state.db",                optional: where Hermes keeps its sessions
//     "stallMinutes": 15, "missingMinutes": 10,       optional: when a run counts as stuck, or as never started
//     "remote": false                                 optional: allow a Hermes that isn't on this machine
//   }
//
// What it adds to a plain webhook: Hermes's signature, a body its route prompt can fill in
// ({id} {title} {when} {minutes} {place} {why} {bee_summary} {transcript}), a health check, and the
// result: Hermes ends each run with one line, and this reads that line from Hermes's own database
// (read only) so the console can show it, and can tell when a run crashed, stalled or never started.
//
// The result is matched by the text "Conversation <id>:" in the run's prompt, so keep that in the
// route's prompt (the recipe has it).

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "../template.mjs";
import { expandHome } from "../proc.mjs";
import { DeliveryError } from "./errors.mjs";
import { validateWebhook, buildRequest, send } from "./webhook.mjs";

const CONVERSATION_BODY = {
  event_type: "{{event}}",
  id: "{{id}}",
  title: "{{title}}",
  when: "{{when}}",
  started_at: "{{started_at}}",
  minutes: "{{minutes}}",
  place: "{{place_text}}",
  why: "{{why_text}}",
  bee_summary: '{{summary | default:"(no summary)"}}',
  transcript: '{{transcript_text | default:"(no transcript)"}}',
};
const OTHER_BODY = { event_type: "{{event}}", id: "{{id}}", title: "{{title}}", when: "{{when}}", text: "{{text}}" };
const ALERT_BODY = { event_type: "{{event}}", status: "{{status}}", key: "{{key}}", title: "{{title}}", body: "{{body}}", since: "{{since}}" };

const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/(p\/[\w-]+\/)?webhooks\/[\w-]+$/;

/** The plain-webhook form of a Hermes destination, for the payload at hand. */
function asWebhook(d, env) {
  const body = d.body ?? (env?.type === "conversation" ? CONVERSATION_BODY : env?.type === "alert" ? ALERT_BODY : OTHER_BODY);
  return { ...d, type: "webhook", body, sign: { scheme: "hermes", secret: d.secret }, timeoutSeconds: d.timeoutSeconds ?? 30 };
}

/**
 * What became of a run, from Hermes's session row and its last reply.
 *   ok        ended cleanly with a reply (the result line)
 *   failed    ended another way, or with no reply
 *   running   still going
 *   stalled   still going after stallMinutes
 *   pending   not started yet
 *   missing   not started after missingMinutes
 */
export function inspectHermesSession({ session, reply, deliveredAtMs, nowMs = Date.now(), stallMinutes = 15, missingMinutes = 10 }) {
  if (session) {
    if (session.ended_at != null) {
      const cleanEnd = !session.end_reason || session.end_reason === "webhook_complete";
      const cleanReply = typeof reply === "string" ? reply.replace(/\s+/g, " ").trim() : "";
      if (cleanEnd && cleanReply) return { status: "ok", result: cleanReply.slice(0, 400), ref: session.id, alert: false };
      const why = !cleanEnd ? session.end_reason : "finished without a reply";
      return { status: "failed", result: `Hermes run failed (${why})`, ref: session.id, alert: true };
    }
    const elapsedMs = nowMs - (session.started_at * 1000);
    if (elapsedMs >= stallMinutes * 60_000) {
      return { status: "stalled", result: `Hermes run still unfinished after ${Math.round(elapsedMs / 60_000)} min`, ref: session.id, alert: true };
    }
    return { status: "running", result: null, ref: session.id, alert: false };
  }
  if (nowMs - deliveredAtMs >= missingMinutes * 60_000) {
    return { status: "missing", result: `No Hermes webhook run started within ${missingMinutes} min`, ref: null, alert: true };
  }
  return { status: "pending", result: null, ref: null, alert: false };
}

/** Hermes's session database. A relative path starts at the config's folder. */
const dbPath = (d, ctx) => resolve(ctx?.configDir ?? ".", expandHome(d.stateDb ?? "~/.hermes/state.db"));

// Hermes's database is read with Node's own SQLite, which Node has from 22.13 on. On an older
// Node nothing is promised that couldn't be read: the delivery is done, with no result to wait for.
let sqliteModule;
const loadSqlite = () => (sqliteModule ??= import("node:sqlite").catch(() => null));

export default {
  type: "hermes",

  validate(d, where) {
    if (typeof d.url !== "string" || !d.url.trim()) throw new Error(`${where}.url: Hermes's webhook address, like "http://127.0.0.1:8644/webhooks/bee"`);
    if (typeof d.secret !== "string" || !d.secret) throw new Error(`${where}.secret: the webhook route's secret, like "\${HERMES_WEBHOOK_SECRET}"`);
    if (!/\$\{/.test(d.url) && !d.remote && !LOCAL.test(d.url)) {
      throw new Error(`${where}.url: this has to be Hermes's webhook on this machine (http://127.0.0.1:<port>/webhooks/<route>). For a Hermes somewhere else, add "remote": true and use https`);
    }
    for (const k of ["stallMinutes", "missingMinutes"]) if (d[k] != null && !(d[k] >= 1)) throw new Error(`${where}.${k}: 1 or more`);
    if (d.results != null && typeof d.results !== "boolean") throw new Error(`${where}.results: true or false`);
    if (d.stateDb != null && typeof d.stateDb !== "string") throw new Error(`${where}.stateDb: a file`);
    const warnings = validateWebhook({ ...d, sign: undefined }, where, { needUrl: Boolean(d.remote) });
    if (!/\$\{/.test(d.secret)) warnings.push(`${where}.secret: the secret is written in the config. Move it to .env and write \${NAME} in its place`);
    return warnings;
  },

  ready(d, ctx) {
    const url = render(d.url, {}, { env: ctx.env, secrets: ctx.secrets });
    if (!d.remote && !LOCAL.test(url)) throw new Error("the Hermes address has to be its webhook on this machine (http://127.0.0.1:<port>/webhooks/<route>)");
  },

  describe(d, ctx) {
    try { return `Hermes · ${new URL(render(d.url, {}, { env: ctx.env })).host}`; } catch { return "Hermes"; }
  },
  options: (d) => ({ transcript: d.transcript, maxTranscriptChars: d.maxTranscriptChars ?? 80_000 }),

  async deliver(d, env, ctx) {
    if (env.type === "alert" && env.status === "resolved" && !d.resolve) return { skipped: true };
    const w = asWebhook(d, env);
    let out;
    try {
      out = await send(w, buildRequest(w, env, ctx), ctx, { label: "Hermes" });
    } catch (e) {
      if (/answered 404/.test(e.message)) throw new DeliveryError("Hermes said 404: the route or its secret is wrong, or the webhook route isn't set up");
      throw e;
    }
    // Hermes answers 200 for what it drops. A route whose "events" list leaves this event out would
    // lose every one of them without a word, so that counts as refused. A filter or a script of the
    // route's own is the owner's choice: the item is done, and says so.
    const status = out.json?.status;
    if (status === "ignored" && !out.json.reason) {
      throw new DeliveryError(`Hermes ignored it: the webhook route doesn't take "${env.event}" events. Add it to the route's "events" list, or take that list out`);
    }
    if (status === "ignored") return { link: null, result: `Hermes's ${out.json.reason} skipped it`, detail: "Hermes ignored it", follow: false };
    if (status === "duplicate") return { link: null, result: null, detail: "Hermes had it already", follow: false };
    const follow = env.type === "conversation" && d.results !== false && existsSync(dbPath(d, ctx)) && Boolean(await loadSqlite());
    return { link: null, result: null, detail: `Hermes ${status ?? "accepted"} it`, follow };
  },

  preview(d, env, ctx) {
    const w = asWebhook(d, env);
    const req = buildRequest(w, env, ctx);
    return { method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body: req.body };
  },

  async check(d, ctx) {
    const url = render(d.url, {}, { env: ctx.env, secrets: ctx.secrets });
    let res;
    try { res = await (ctx.fetch ?? globalThis.fetch)(new URL("/health", url), { signal: AbortSignal.timeout(5000) }); }
    catch (e) { throw new DeliveryError(e?.cause?.code === "ECONNREFUSED" ? "Hermes's webhook isn't running" : `Hermes can't be reached: ${e.message}`, { transient: true }); }
    if (!res.ok) throw new DeliveryError(`Hermes's webhook isn't answering (${res.status})`, { transient: true });
    return { detail: "webhook answers" };
  },

  /**
   * Looks up the run a delivery started. delivery: { id, deliveredAt }.
   * Returns { status, result, ref, alert }; null when Hermes's database can't be read here just
   * now; false when results are turned off, so there is nothing to wait for.
   */
  async probe(d, delivery, ctx) {
    if (d.results === false) return false;
    const path = dbPath(d, ctx);
    if (!existsSync(path)) return null;
    const sqlite = await loadSqlite();
    if (!sqlite) return null;
    const deliveredAtMs = Date.parse(delivery.deliveredAt);
    const db = new sqlite.DatabaseSync(path, { readOnly: true });
    try {
      // The router and Hermes share a clock; five seconds of slack, so an earlier send of the same conversation isn't matched.
      const session = db.prepare(`
        select s.id, s.started_at, s.ended_at, s.end_reason
        from sessions s join messages m on m.session_id = s.id
        where s.source = 'webhook' and s.started_at >= ?
          and m.role = 'user' and m.content like ?
        order by s.started_at desc limit 1`).get(deliveredAtMs / 1000 - 5, `%Conversation ${delivery.id}:%`);
      const reply = session?.ended_at != null
        ? db.prepare(`
            select content from messages
            where session_id = ? and role = 'assistant' and finish_reason = 'stop' and length(content) > 0
            order by id desc limit 1`).get(session.id)?.content
        : null;
      return inspectHermesSession({
        session, reply, deliveredAtMs, nowMs: ctx.nowMs?.() ?? Date.now(),
        stallMinutes: d.stallMinutes ?? 15, missingMinutes: d.missingMinutes ?? 10,
      });
    } finally {
      try { db.close(); } catch {}
    }
  },
};
