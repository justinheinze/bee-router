// Full configuration is an owner operation. A destination can run a program.
// The running router owns the only writer. The browser and stdio bridge both
// speak to it. Only the local CLI reads the key from the private process lock.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { normalize, inspect, editableView, writeJson } from "./config.mjs";
import { schema, check } from "./schema.mjs";
import { references } from "./template.mjs";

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

  function request(role, body) {
    const { raw, cfg, fileChanged, env } = current();
    if (fileChanged) throw conflict("The file changed on disk. Reload the router before editing.");
    const version = sign(key, JSON.stringify(raw));
    const owner = role === "owner";
    if (proposal && (proposal.base !== version || proposal.expires <= Date.now())) proposal = null;
    if (owner && body.action === "status") return { version, proposal: proposal?.id };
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
    if (body.action === "propose" && !owner) draft = patched(raw, body.edits);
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
    if (body.action === "propose") {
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
