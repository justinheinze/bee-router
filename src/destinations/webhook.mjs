// webhook: an HTTP request per item. Covers n8n, Zapier, Make, Pipedream, Workato, a serverless
// function, an agent with an HTTP endpoint, a Google Apps Script web app, a chat webhook.
//
//   "n8n": {
//     "type": "webhook",
//     "url": "https://n8n.example.com/webhook/bee",
//     "headers": { "Authorization": "Bearer ${N8N_TOKEN}" },        optional
//     "sign": { "scheme": "hmac-sha256", "secret": "${N8N_SECRET}" }, optional
//     "body": { "text": "{{title}}\n{{summary}}" },                  optional: default is the whole payload
//     "response": { "ok": "ok", "error": "error", "link": "url", "result": "message" },  optional
//     "check": { "body": { "ping": true }, "detail": "folder" },    optional: what `bee-router check` sends
//     "transcript": false, "maxTranscriptChars": 20000, "timeoutSeconds": 60          optional
//   }
//
// Delivered means a 2xx answer (and a true "ok" field, if response.ok names one). 429 and 5xx mean
// "down for now": the item waits and no attempt is used.

import { render, lookup, checkTemplate, redact } from "../template.mjs";
import { signatureHeaders, SCHEMES } from "../sign.mjs";
import { plain } from "../envelope.mjs";
import { DeliveryError } from "./errors.mjs";

const METHODS = ["POST", "PUT", "PATCH"];
const DELETE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];
const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const hasPlaceholder = (s) => typeof s === "string" && /\$\{|\{\{/.test(s);
const isLocal = (host) => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|::1)$/i.test(host) || /\.local$/i.test(host);

/** Header values go on the wire as Latin-1 and may not hold a line break. */
const headerSafe = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").replace(/[^\x20-\x7e\xa0-\xff]/g, "?").trim();

export function validateWebhook(d, where, { needUrl = true } = {}) {
  const warnings = [];
  if (needUrl) {
    if (typeof d.url !== "string" || !d.url.trim()) throw new Error(`${where}.url: where should it be sent? Write the address, or \${NAME} for one kept in .env`);
    if (!hasPlaceholder(d.url)) {
      let u;
      try { u = new URL(d.url); } catch { throw new Error(`${where}.url: "${d.url}" isn't a web address`); }
      if (!["http:", "https:"].includes(u.protocol)) throw new Error(`${where}.url: it has to start with https:// or http://`);
      if (u.protocol === "http:" && !isLocal(u.hostname)) warnings.push(`${where}.url: http:// sends conversations unencrypted. Use https:// unless this stays on a private network`);
      if (u.username || u.password || /[?&](token|key|secret|api_key|apikey|password)=[^&$]/i.test(u.search)) {
        warnings.push(`${where}.url: there is a credential written in the address. Move it to .env and write \${NAME} in its place`);
      }
    }
  }
  if (d.method != null && !METHODS.includes(String(d.method).toUpperCase())) throw new Error(`${where}.method: ${METHODS.join(", ")}`);
  if (d.headers != null) {
    if (!isObject(d.headers) || Object.values(d.headers).some((v) => typeof v !== "string")) throw new Error(`${where}.headers: write them as { "Name": "value" }`);
    for (const [k, v] of Object.entries(d.headers)) {
      if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(k)) throw new Error(`${where}.headers: "${k}" can't be a header's name`);
      if (/^(authorization|x-api-key|api-key|x-auth-token)$/i.test(k) && !/\$\{/.test(v)) {
        warnings.push(`${where}.headers.${k}: the credential is written in the config. Move it to .env and write \${NAME} in its place`);
      }
    }
  }
  if (d.sign != null) {
    if (!isObject(d.sign) || typeof d.sign.secret !== "string" || !d.sign.secret) throw new Error(`${where}.sign: it needs a secret, like { "secret": "\${WEBHOOK_SECRET}" }`);
    if (d.sign.scheme != null && !SCHEMES.includes(d.sign.scheme)) throw new Error(`${where}.sign.scheme: one of ${SCHEMES.join(", ")}`);
    if (!/\$\{/.test(d.sign.secret)) warnings.push(`${where}.sign.secret: the secret is written in the config. Move it to .env and write \${NAME} in its place`);
  }
  if (d.response != null) {
    if (!isObject(d.response) || Object.entries(d.response).some(([k, v]) => !["ok", "error", "link", "result"].includes(k) || typeof v !== "string")) {
      throw new Error(`${where}.response: names fields of the answer, like { "ok": "ok", "error": "error", "link": "url", "result": "message" }`);
    }
  }
  if (d.timeoutSeconds != null && !(d.timeoutSeconds >= 1 && d.timeoutSeconds <= 900)) throw new Error(`${where}.timeoutSeconds: 1 to 900`);
  if (d.transcript != null && typeof d.transcript !== "boolean") throw new Error(`${where}.transcript: true or false`);
  if (d.maxTranscriptChars != null && !(d.maxTranscriptChars >= 100)) throw new Error(`${where}.maxTranscriptChars: 100 or more`);
  if (d.check != null && !isObject(d.check)) throw new Error(`${where}.check: write it as { "body": { … }, "detail": "field" }`);
  if (d.resolve != null && d.resolve !== true && d.resolve !== false && !isObject(d.resolve)) throw new Error(`${where}.resolve: true, or { "body": … } for what to send when an alert is fixed`);
  if (d.delete != null) {
    if (!isObject(d.delete)) throw new Error(`${where}.delete: write it as { "body": { … } } or { "method": "DELETE", "url": "…" }`);
    if (d.delete.url != null && (typeof d.delete.url !== "string" || !d.delete.url.trim())) throw new Error(`${where}.delete.url: write a web address or \${NAME}`);
    if (d.delete.method != null && !DELETE_METHODS.includes(String(d.delete.method).toUpperCase())) throw new Error(`${where}.delete.method: ${DELETE_METHODS.join(", ")}`);
    if (d.delete.headers != null && (!isObject(d.delete.headers) || Object.values(d.delete.headers).some((v) => typeof v !== "string"))) {
      throw new Error(`${where}.delete.headers: write them as { "Name": "value" }`);
    }
    if (d.delete.response != null && (!isObject(d.delete.response) || Object.entries(d.delete.response).some(([k, v]) => !["ok", "error", "link", "result"].includes(k) || typeof v !== "string"))) {
      throw new Error(`${where}.delete.response: names fields of the answer, like { "ok": "ok", "error": "error", "result": "message" }`);
    }
  }
  try {
    checkTemplate([d.url, d.headers, d.body, d.check, isObject(d.resolve) ? d.resolve : null, isObject(d.delete) ? d.delete : null]);
  } catch (e) { throw new Error(`${where}: ${e.message}`); }
  return warnings;
}

/** The request for one payload: { method, url, headers, body } with body as the exact text sent. */
export function buildRequest(d, env, ctx, { spec = d } = {}) {
  const opts = { env: ctx.env, secrets: ctx.secrets };
  const url = render(spec.url ?? d.url, env, opts);
  let parsed;
  try { parsed = new URL(url); } catch { throw new DeliveryError(`the address for ${d.name} isn't a web address`); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new DeliveryError(`the address for ${d.name} has to start with https:// or http://`);

  const method = String(spec.method ?? d.method ?? "POST").toUpperCase();
  const template = spec.body !== undefined ? spec.body : (method === "DELETE" ? null : d.body);
  const noBody = method === "DELETE" && spec.body === undefined;
  const value = noBody ? "" : template === undefined ? plain(env) : render(template, env, opts);
  const isText = typeof value === "string";
  const body = noBody ? "" : isText ? value : JSON.stringify(value);

  const headers = new Headers({
    ...(noBody ? {} : { "Content-Type": isText ? "text/plain; charset=utf-8" : "application/json" }),
    "User-Agent": `bee-router/${ctx.version ?? "dev"}`,
    "Idempotency-Key": headerSafe(env.delivery_id),
    "X-Bee-Router-Event": headerSafe(env.event),
    "X-Bee-Router-Delivery": headerSafe(env.delivery_id),
  });
  for (const [k, v] of Object.entries(render({ ...(d.headers ?? {}), ...(spec.headers ?? {}) }, env, opts))) headers.set(k, headerSafe(v));
  const sign = spec.sign ?? d.sign;
  if (sign) {
    const signed = signatureHeaders({ ...sign, secret: render(sign.secret, {}, opts) }, { body, id: env.delivery_id, nowMs: ctx.nowMs?.() ?? Date.now() });
    for (const [k, v] of Object.entries(signed)) headers.set(k, v);
  }
  return { method, url, headers, body: noBody ? undefined : body };
}

const cut = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** Sends a request and reads the answer the way the destination's "response" says to. */
export async function send(d, req, ctx, { response = d.response, label = d.name } = {}) {
  const fetchImpl = ctx.fetch ?? globalThis.fetch;
  let res, text;
  try {
    res = await fetchImpl(req.url, {
      method: req.method, headers: req.headers, body: req.body, redirect: "follow",
      signal: AbortSignal.timeout((d.timeoutSeconds ?? 90) * 1000),
    });
    text = await res.text();
  } catch (e) {
    const code = e?.cause?.code ?? e?.code ?? "";
    const why = e?.name === "TimeoutError" || e?.name === "AbortError"
      ? `no answer within ${d.timeoutSeconds ?? 90} seconds`
      : code === "ECONNREFUSED" ? "nothing is listening there"
        : code === "ECONNRESET" || code === "UND_ERR_SOCKET" ? "the connection was dropped"
        : code === "ENOTFOUND" || code === "EAI_AGAIN" ? "the name can't be found"
          : redact(e?.cause?.message ?? e?.message ?? "the request failed", ctx.secrets);
    throw new DeliveryError(`${label} can't be reached: ${why}`, { transient: true });
  }
  if (res.status === 429 || res.status >= 500) throw new DeliveryError(`${label} is busy or down (it answered ${res.status})`, { transient: true });
  if (!res.ok) throw new DeliveryError(`${label} answered ${res.status}${text ? `: ${redact(cut(text), ctx.secrets)}` : ""}`);

  let json = null;
  try { json = JSON.parse(text); } catch {}
  const r = response ?? {};
  if (r.ok) {
    if (json == null) throw new DeliveryError(`${label} answered ${res.status} but not with JSON, so there is no "${r.ok}" to read`);
    if (!lookup(json, r.ok)) {
      const said = lookup(json, r.error ?? "error");
      throw new DeliveryError(`${label} said: ${redact(cut(said ?? "it didn't work"), ctx.secrets)}`);
    }
  }
  const pick = (path) => {
    if (!path || json == null) return null;
    const v = lookup(json, path);
    return v == null || v === "" ? null : typeof v === "string" ? v : JSON.stringify(v);
  };
  return { status: res.status, json, text, link: pick(r.link), result: pick(r.result)?.slice(0, 400) ?? null };
}

/** For alerts: the request to use when a problem is fixed, or null to send nothing. */
function specFor(d, env) {
  if (env.type !== "alert" || env.status !== "resolved") return d;
  if (!d.resolve) return null;
  return d.resolve === true ? d : { ...d.resolve };
}

function hostOf(d, ctx) {
  try { return new URL(render(d.url, {}, { env: ctx.env })).host; } catch { return null; }
}

export default {
  type: "webhook",
  validate: (d, where) => validateWebhook(d, where),
  describe: (d, ctx) => `Webhook${hostOf(d, ctx) ? ` · ${hostOf(d, ctx)}` : ""}`,
  options: (d) => ({ transcript: d.transcript, maxTranscriptChars: d.maxTranscriptChars }),
  canRemove: (d) => Boolean(d.delete),

  async remove(d, delivery, ctx) {
    if (!d.delete) return { skipped: true, detail: "no delete handler configured" };
    const env = {
      event: "bee-router.delete",
      type: delivery.type,
      id: delivery.id,
      key: delivery.key,
      route: delivery.route ?? null,
      kind: delivery.kind ?? null,
      title: delivery.title ?? "",
      destination: d.name,
      delivery_id: `delete:${delivery.key}:${d.name}:${ctx.nowMs?.() ?? Date.now()}`,
      link: delivery.link ?? null,
      result: delivery.result ?? null,
      ref: delivery.ref ?? null,
    };
    const method = String(d.delete.method ?? d.method ?? "POST").toUpperCase();
    const spec = {
      ...d.delete,
      method,
      ...(d.delete.body === undefined && method !== "DELETE"
        ? { body: { event: env.event, type: env.type, id: env.id, key: env.key, link: env.link, ref: env.ref } }
        : {}),
    };
    const out = await send(d, buildRequest(d, env, ctx, { spec }), ctx, { response: d.delete.response ?? d.response });
    return { removed: true, detail: out.result ?? `answered ${out.status}` };
  },

  async deliver(d, env, ctx) {
    const spec = specFor(d, env);
    if (!spec) return { skipped: true };
    const out = await send(d, buildRequest(d, env, ctx, { spec }), ctx);
    return { link: out.link, result: out.result, detail: `answered ${out.status}`, ref: out.json };
  },

  preview(d, env, ctx) {
    const spec = specFor(d, env) ?? d;
    const req = buildRequest(d, env, ctx, { spec });
    return { method: req.method, url: req.url, headers: Object.fromEntries(req.headers), body: req.body };
  },

  /** Only a destination with a "check" block is asked: a plain POST would set a workflow off. */
  async check(d, ctx) {
    if (!d.check) return { detail: "set up (not contacted: add a \"check\" block to test it)" };
    const env = { event: "bee-router.check", type: "check", delivery_id: `check:${d.name}:${ctx.nowMs?.() ?? Date.now()}` };
    const req = buildRequest(d, env, ctx, { spec: { ...d, body: d.check.body ?? { event: "bee-router.check" }, method: d.check.method } });
    const out = await send(d, req, ctx);
    const detail = d.check.detail && out.json != null ? lookup(out.json, d.check.detail) : null;
    return { detail: detail ? `answers: ${detail}` : `answers (${out.status})` };
  },
};
