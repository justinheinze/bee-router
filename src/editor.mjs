// Full configuration is an owner operation. A destination can run a program.
// The running router owns the only writer. The browser and stdio bridge both
// speak to it. Only the local CLI reads the key from the private process lock.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { normalize, inspect, editableView, writeJson } from "./config.mjs";
import { schema, check } from "./schema.mjs";
import { references } from "./template.mjs";
import { decide, decideSimple, destinationsOf, routesFor } from "./rules.mjs";
import { TYPE_NAMES } from "./items.mjs";

const lifetime = 30 * 60_000;
const sign = (key, text) => createHmac("sha256", key).update(text).digest("base64url");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
const conflict = message => Object.assign(new Error(message), { conflict: true });

export function accessFor(loaded, role) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(join(loaded.dataDir, "router.lock"), "utf8"));
    process.kill(lock.pid, 0);
    if (lock.editor?.path !== loaded.path || !lock.editor?.port) throw new Error();
  } catch {
    throw new Error("Start Worker Bee with the console enabled on this machine and check --config.");
  }
  const { key, port, host } = lock.editor;
  const grant = `${role}.${Date.now() + lifetime}`;
  return { port, host, token: `${grant}.${sign(key, grant)}` };
}

// Set a field without replacing siblings. A path is an array so names can contain dots.
// Lists are changed as a unit. Null is a value, never an instruction to delete.
function patched(raw, edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error("Supply at least one edit.");
  const draft = structuredClone(raw);
  for (const edit of edits) {
    const path = edit?.path;
    if (!Array.isArray(path) || path.length < 1 || path.length > 32 ||
        path.some(k => typeof k !== "string" || !k || ["__proto__", "constructor", "prototype"].includes(k))) {
      throw new Error("Use a nonempty array of field names for each path.");
    }
    const remove = edit.remove === true;
    if (remove === Object.hasOwn(edit, "value") || Object.keys(edit).some(k => !["remove", "path", "value"].includes(k))) {
      throw new Error("Each edit needs a value or remove: true.");
    }
    let target = draft;
    for (const part of path.slice(0, -1)) {
      if (!Object.hasOwn(target, part)) target[part] = {};
      target = target[part];
      if (!object(target)) throw new Error("Only objects have subfields. Replace a list in full.");
    }
    const k = path.at(-1);
    if (remove) {
      if (!Object.hasOwn(target, k)) throw new Error("No such field to remove.");
      delete target[k];
    } else target[k] = edit.value;
  }
  return draft;
}

function differences(before, after, path = [], out = []) {
  if (same(before, after)) return out;
  if (object(before) && object(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const k of keys) differences(Object.hasOwn(before, k) ? before[k] : undefined,
      Object.hasOwn(after, k) ? after[k] : undefined, [...path, k], out);
    if (same(Object.keys(before).sort(), Object.keys(after).sort()) && !same(Object.keys(before), Object.keys(after))) {
      out.push({ path, order: true, before: Object.keys(before), after: Object.keys(after) });
    }
  } else out.push({ path, before, after });
  return out;
}

function forAgent(cfg) {
  return {
    ...editableView(cfg), routes: cfg.routes, kinds: cfg.kinds, timeZone: cfg.timeZone,
    alerts: cfg.alerts, delivery: cfg.delivery,
    destinations: Object.fromEntries(Object.entries(cfg.destinations).map(([name, d]) =>
      [name, { type: d.type, settings: [...references(d).settings] }])),
  };
}

const padHours = (h) => (typeof h === "string"
  ? h.trim().replace(/^(\d):(\d\d)-(\d):(\d\d)$/, "0$1:$2-0$3:$4")
      .replace(/^(\d):(\d\d)-(\d\d):(\d\d)$/, "0$1:$2-$3:$4")
      .replace(/^(\d\d):(\d\d)-(\d):(\d\d)$/, "$1:$2-0$3:$4")
  : h);

const normPhrase = (s) => String(s ?? "").toLowerCase().trim().replace(/\s+/g, " ");

/**
 * High-level route builder for natural-language MCP calls.
 * Preserves existing implicit routes on starter configs, merges tags/schedules/places instead of
 * overwriting them, and sets rules.fallback automatically when going from 1 to 2+ conversation routes.
 */
function buildUpsertRoute(raw, cfg, spec) {
  if (!object(spec) || typeof spec.name !== "string" || !spec.name.trim()) {
    throw new Error("Provide a non-empty route name.");
  }
  const name = spec.name.trim();
  const draft = structuredClone(raw);
  draft.destinations = object(draft.destinations) ? draft.destinations : {};

  // Starter configs omit "routes" (normalize() synthesizes Everything). Materialize it before
  // adding a new route so the user's existing destination keeps working.
  const prevConvRoutes = routesFor(cfg, "conversation");
  if (!object(draft.routes) || !Object.keys(draft.routes).length) {
    const existingTo = Object.keys(cfg.destinations).filter((d) => !cfg.alerts.to.includes(d));
    draft.routes = existingTo.length && name !== "Everything" ? { Everything: { to: existingTo } } : {};
  }

  // Resolve destinations: existing names, { destination, kinds }, or inline { name, type, ... } definitions.
  const existingRoute = draft.routes[name];
  let toList = null;
  if (spec.destination !== undefined) {
    const items = Array.isArray(spec.destination) ? spec.destination : [spec.destination];
    if (!items.length) throw new Error("destination: provide at least one destination name or definition.");
    toList = [];
    for (const item of items) {
      if (typeof item === "string") {
        toList.push(item);
      } else if (object(item) && typeof item.type === "string") {
        const destName = typeof item.name === "string" && item.name.trim() ? item.name.trim() : name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "dest";
        const { name: _drop, kinds, ...destBody } = item;
        draft.destinations[destName] = destBody;
        toList.push(Array.isArray(kinds) && kinds.length ? { destination: destName, kinds } : destName);
      } else if (object(item) && typeof item.destination === "string") {
        toList.push(item);
      } else {
        throw new Error('destination: pass an existing destination name, or an object with "name" and "type" (e.g. { "name": "ideas", "type": "file", "dir": "~/Ideas" }).');
      }
    }
  } else if (!existingRoute) {
    throw new Error("New routes need a destination (an existing destination name or a new { name, type, ... } definition).");
  }

  const prevObj = object(existingRoute) ? existingRoute : existingRoute != null ? { to: existingRoute } : {};
  const nextRoute = { ...prevObj };
  if (toList) nextRoute.to = toList.length === 1 ? toList[0] : toList;
  if (spec.description !== undefined) {
    if (spec.description === null || spec.description === "") delete nextRoute.description;
    else nextRoute.description = String(spec.description);
  }
  if (spec.on !== undefined) {
    const on = (Array.isArray(spec.on) ? spec.on : [spec.on]).map(String);
    nextRoute.on = on.length === 1 && on[0] === "conversation" ? undefined : on;
    if (nextRoute.on === undefined) delete nextRoute.on;
  }
  draft.routes[name] = nextRoute;

  // Merge tags, schedules, places cleanly without wiping existing rules.
  const ensureRules = () => { if (!object(draft.rules)) draft.rules = {}; return draft.rules; };
  if (Array.isArray(spec.tags) && spec.tags.length) {
    const rules = ensureRules();
    const list = Array.isArray(rules.tags) ? rules.tags.map((t) => structuredClone(t)) : [];
    for (const rawTag of spec.tags) {
      let phrases, kind;
      if (typeof rawTag === "string") {
        phrases = [rawTag.trim()].filter(Boolean);
      } else if (object(rawTag)) {
        const rawList = Array.isArray(rawTag.phrases) ? rawTag.phrases : rawTag.phrase != null ? [rawTag.phrase] : [];
        phrases = rawList.map((p) => String(p ?? "").trim()).filter(Boolean);
        if (rawTag.kind != null && rawTag.kind !== "") kind = String(rawTag.kind);
      } else {
        throw new Error('Each tag must be a phrase string or { "phrases": [...], "kind": "..." }.');
      }
      if (!phrases.length) throw new Error("Each tag needs at least one non-empty phrase.");
      const sameKey = (t) => t?.route === name && !t?.skip && (t?.kind ?? null) === (kind ?? null);
      const existing = list.find(sameKey);
      if (existing && Array.isArray(existing.phrases)) {
        for (const p of phrases) {
          if (!existing.phrases.some((e) => normPhrase(e) === normPhrase(p))) existing.phrases.push(p);
        }
      } else {
        list.push({ phrases, route: name, ...(kind ? { kind } : {}) });
      }
    }
    rules.tags = list;
  }
  if (Array.isArray(spec.schedules) && spec.schedules.length) {
    const rules = ensureRules();
    const list = Array.isArray(rules.schedules) ? [...rules.schedules] : [];
    for (const rawSched of spec.schedules) {
      if (!object(rawSched) || typeof rawSched.name !== "string" || !rawSched.name.trim()) throw new Error("Each schedule needs a name.");
      const entry = { ...rawSched, name: rawSched.name.trim(), route: name };
      if (entry.hours != null) entry.hours = padHours(entry.hours);
      const idx = list.findIndex((s) => s?.name === entry.name);
      if (idx >= 0) list[idx] = entry; else list.push(entry);
    }
    rules.schedules = list;
  }
  if (Array.isArray(spec.places) && spec.places.length) {
    const rules = ensureRules();
    const list = Array.isArray(rules.places) ? [...rules.places] : [];
    for (const rawPlace of spec.places) {
      if (!object(rawPlace) || typeof rawPlace.name !== "string" || !rawPlace.name.trim()) throw new Error("Each place needs a name.");
      const entry = { ...rawPlace, name: rawPlace.name.trim(), route: name };
      const idx = list.findIndex((p) => p?.name === entry.name);
      if (idx >= 0) list[idx] = entry; else list.push(entry);
    }
    rules.places = list;
  }

  // Fallback handling: explicit value wins; otherwise when expanding from 1 -> 2+ conversation routes,
  // default fallback to the existing conversation route so routing never fails validation.
  if (spec.fallback !== undefined) {
    ensureRules().fallback = spec.fallback;
  } else {
    const nextConvRoutes = routesFor(normalize(draft), "conversation");
    if (nextConvRoutes.length > 1 && (!object(draft.rules) || draft.rules.fallback === undefined)) {
      const keep = prevConvRoutes.find((r) => nextConvRoutes.includes(r)) ?? nextConvRoutes[0];
      ensureRules().fallback = keep;
    }
  }
  return draft;
}

/** High-level route removal that cleans up dangling tags, schedules, places, quick buttons, and fallback. */
function buildDeleteRoute(raw, cfg, spec) {
  if (!object(spec) || typeof spec.name !== "string" || !spec.name.trim()) {
    throw new Error("Provide the route name to delete.");
  }
  const name = spec.name.trim();
  const draft = structuredClone(raw);
  if (!object(draft.routes) || !Object.hasOwn(draft.routes, name)) {
    throw new Error(`Route "${name}" isn't defined in the config.`);
  }
  const destsOf = (r) => {
    const t = object(r) ? r.to : r;
    return (Array.isArray(t) ? t : t ? [t] : []).map((x) => (typeof x === "string" ? x : x?.destination)).filter(Boolean);
  };
  const removedDests = destsOf(draft.routes[name]);
  delete draft.routes[name];

  if (spec.removeRules !== false && object(draft.rules)) {
    for (const listKey of ["tags", "schedules", "places"]) {
      if (Array.isArray(draft.rules[listKey])) {
        draft.rules[listKey] = draft.rules[listKey].filter((x) => x?.route !== name);
      }
    }
  }
  if (object(draft.console) && Array.isArray(draft.console.quick)) {
    draft.console.quick = draft.console.quick.filter((q) => q?.route !== name);
  }
  if (spec.removeUnusedDestinations === true && object(draft.destinations)) {
    const used = new Set([
      ...Object.values(draft.routes).flatMap(destsOf),
      ...(Array.isArray(draft.alerts?.to) ? draft.alerts.to : draft.alerts?.to ? [draft.alerts.to] : []),
    ]);
    for (const d of removedDests) if (!used.has(d)) delete draft.destinations[d];
  }

  const remainingConv = routesFor(normalize(draft), "conversation");
  if (spec.fallback !== undefined) {
    if (!object(draft.rules)) draft.rules = {};
    draft.rules.fallback = spec.fallback;
  } else if (object(draft.rules) && draft.rules.fallback === name) {
    draft.rules.fallback = remainingConv.length === 1 ? remainingConv[0] : null;
  }
  return draft;
}

/** Deterministic dry-run of routing rules (active config or pending proposal) for an agent to verify its work. */
async function simulateRoute(targetCfg, input) {
  const type = String(input?.type ?? "conversation");
  if (!TYPE_NAMES.includes(type)) throw new Error(`type must be one of ${TYPE_NAMES.join(", ")}.`);
  if (type !== "conversation") {
    const routes = decideSimple(type, targetCfg);
    const destinations = [...new Set(routes.flatMap((r) => destinationsOf(targetCfg, r, null)))];
    return { type, routes, route: routes[0] ?? null, kind: null, skip: routes.length ? null : `no route takes ${type}`, why: routes.length ? `every ${type}` : "no route matches this type", destinations };
  }
  const nowMs = input?.at ? Date.parse(input.at) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error('at: provide a valid ISO timestamp (e.g. "2027-03-02T14:30:00Z").');
  const text = String(input?.transcript ?? input?.summary ?? input?.title ?? "").trim();
  const c = {
    id: 0,
    start_time: nowMs - 60_000,
    end_time: nowMs,
    state: "COMPLETED",
    short_summary: String(input?.title ?? (text.slice(0, 80) || "Sample conversation")),
    summary: String(input?.summary ?? text),
    primary_location: input?.lat != null && input?.lng != null
      ? { latitude: Number(input.lat), longitude: Number(input.lng), address: String(input?.address ?? "") }
      : input?.address ? { address: String(input.address) } : null,
    transcriptions: text ? [{ id: 1, realtime: false, utterances: [{ id: 1, spoken_at: nowMs - 30_000, speaker: "User", text }] }] : [],
  };
  // Use a stub classifier so simulation is instant & offline, while reporting if the real classifier would be called.
  let wouldAskClassifier = false;
  const classifier = targetCfg.rules.classifier?.type && targetCfg.rules.classifier.type !== "none"
    ? async () => { wouldAskClassifier = true; return null; }
    : null;
  const r = await decide(c, { cfg: targetCfg, classifier, nowMs });
  const kind = r.kind ?? r.kindHint ?? null;
  const destinations = r.skip ? [] : destinationsOf(targetCfg, r.route, kind);
  return {
    type,
    route: r.route ?? null,
    kind,
    skip: r.skip ?? null,
    why: r.why ?? null,
    wouldAskClassifier,
    destinations,
    words: r.words,
  };
}

export function createEditor(loaded, current, save) {
  const key = randomBytes(32).toString("base64url");
  const backup = join(loaded.dataDir, "config.previous.json");
  let proposal;

  function authorize(token) {
    const [role, until, mac, extra] = String(token ?? "").split(".");
    if (extra !== undefined || !mac || !["owner", "agent", "writer"].includes(role) || !(Number(until) > Date.now())) return null;
    const expected = Buffer.from(sign(key, role + "." + until));
    const actual = Buffer.from(mac);
    return actual.length === expected.length && timingSafeEqual(actual, expected) ? role : null;
  }

  function pending() {
    if (proposal?.expires <= Date.now()) proposal = null;
    return Boolean(proposal);
  }

  async function request(role, body) {
    const { raw, cfg, fileChanged, env, health } = current();
    if (fileChanged) throw conflict("The file changed on disk. Reload the router before editing.");
    const version = sign(key, JSON.stringify(raw));
    const owner = role === "owner";
    if (proposal && (proposal.base !== version || proposal.expires <= Date.now())) proposal = null;
    if (owner && body.action === "status") return { version, proposal: proposal?.id };
    if (body.action === "health") {
      return {
        version,
        canApply: role === "writer" || owner,
        pendingConfig: Boolean(proposal),
        ...(health ? health() : {}),
      };
    }
    if (body.action === "test_route") {
      const useProposal = body.proposal === true || (body.proposal !== false && Boolean(proposal));
      const targetCfg = useProposal && proposal ? normalize(proposal.draft) : cfg;
      const result = await simulateRoute(targetCfg, body.input ?? {});
      return { tested: useProposal && proposal ? "proposal" : "active", ...result };
    }
    if (body.action === "read") {
      return owner ? { version, config: raw, hasBackup: existsSync(backup), proposal: proposal?.id }
        : { version, config: forAgent(cfg), canApply: role === "writer" };
    }
    if (body.base !== version) throw conflict("The configuration changed. Reload it and review the new version.");
    if (body.action === "dismiss" && owner && proposal && body.id === proposal.id) {
      proposal = null;
      return { dismissed: true };
    }
    let draft;
    const isPropose = ["propose", "upsert_route", "delete_route"].includes(body.action);
    if (body.action === "propose" && !owner) draft = patched(raw, body.edits);
    else if (body.action === "upsert_route" && !owner) draft = buildUpsertRoute(raw, cfg, body.routeSpec);
    else if (body.action === "delete_route" && !owner) draft = buildDeleteRoute(raw, cfg, body.routeSpec);
    else if (body.action === "restore" && owner) draft = JSON.parse(readFileSync(backup, "utf8"));
    else if ((body.action === "review" && owner) || (body.action === "commit" && role === "writer")) {
      if (!proposal || body.id !== proposal.id || (!owner && !proposal.writable)) {
        throw conflict("This proposal expired or was replaced. Preview the edits again.");
      }
      draft = proposal.draft;
    } else if (owner && ["preview", "apply"].includes(body.action)) draft = body.config;
    else throw new Error("Unsupported editor action.");

    if (!object(draft) || Buffer.byteLength(JSON.stringify(draft)) > 240 * 1024) throw new Error("Use a JSON object no larger than 240 KiB.");
    const errors = check(draft, schema);
    if (errors.length) throw new Error(errors.slice(0, 6).join("\n"));
    const next = normalize(draft);
    const report = inspect(next);
    if (report.errors.length) throw new Error(report.errors.slice(0, 6).join("\n"));
    if (next.dataDir !== cfg.dataDir || !same(next.bee.command, cfg.bee.command) ||
        ["enabled", "port", "host", "allowHosts"].some(k => !same(next.console[k], cfg.console[k]))) {
      throw new Error("Change dataDir, bee.command or console network settings on disk and restart Worker Bee.");
    }

    const changes = differences(raw, draft);
    const warnings = report.warnings;
    for (const name of references(draft.destinations).settings) if (!env(name)) warnings.push(`${name} is missing. Deliveries that need it will wait.`);
    if (changes.some(c => c.path[0] === "destinations")) {
      warnings.push("Destination changes also affect queued deliveries. Check addresses, programs and file paths.");
    }
    if (!same(cfg.routes, next.routes)) {
      for (const [name, route] of Object.entries(next.routes)) {
        if (same(cfg.routes[name], route)) continue;
        const names = route.to.map(t => typeof t === "string" ? t : t.destination);
        warnings.push(name + " will route " + route.on.join(", ") + " to " + names.join(", ") + ".");
      }
      for (const name of Object.keys(cfg.routes)) {
        if (!Object.hasOwn(next.routes, name)) warnings.push(name + " will no longer be a route.");
      }
    }
    const proof = sign(key, version + JSON.stringify(draft));
    if (isPropose) {
      if (!changes.length) throw new Error("No settings would change.");
      proposal = { id: randomBytes(16).toString("hex"), base: version, draft, writable: role === "writer", expires: Date.now() + lifetime };
      return { id: proposal.id, expires: proposal.expires, changes: changes.map(c => c.path), warnings, saved: false };
    }
    if (body.action === "apply" || body.action === "commit") {
      if (body.id && body.id !== proposal?.id) throw conflict("Proposal expired or replaced. Review the new proposal.");
      if (!changes.length || (owner && body.proof !== proof)) throw conflict("Preview the exact changes before saving.");
      writeJson(backup, raw, 0o600);
      save(draft, next, owner ? "console editor" : "MCP");
      proposal = null;
      return { saved: true, version: sign(key, JSON.stringify(draft)) };
    }
    return { config: draft, changes, warnings, proof };
  }

  return { authorize, request, pending, invalidate: () => { proposal = null; }, connection: (host, port) => ({ key, host, port, path: loaded.path }) };
}
