// Full configuration is an owner operation. A destination can run a program.
// The running router owns the only writer. The browser, the command line and the stdio bridge
// all speak to it. Only the local CLI reads the key from the private process lock.
//
// Three roles. The owner (a key from the CLI, or the trusted Tailscale login) reads everything and
// saves. An agent reads a view without addresses, programs or secrets and can only propose: the
// owner reviews and saves. A writer is an agent the owner started with --allow-write: it may save
// what it proposed about how conversations are sorted (routes and rules). Where they are sent and
// what Worker Bee runs stay the owner's to save. Private values (the .env file) are the owner's
// alone, and are never read back.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, rmSync, realpathSync, openSync, fstatSync, statSync, closeSync, constants } from "node:fs";
import { join } from "node:path";
import { normalize, editableView, writeJson } from "./config.mjs";
import { references } from "./template.mjs";
import { SETUP_ACTIONS, catalog, draftFor, hintsOf, overview, ownersPart, review, tryRoute } from "./setup.mjs";

const lifetime = 30 * 60_000;
const ticketLife = 60_000;
/** The page `bee-router open` writes into the data folder to hand its pass to the browser. */
export const OPEN_PAGE = "open-console.html";
const sign = (key, text) => createHmac("sha256", key).update(text).digest("base64url");
const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
const conflict = message => Object.assign(new Error(message), { conflict: true });
const matches = (given, expected) => {
  const a = Buffer.from(String(given)), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Whether two paths name one file. A folder reached through a link has two spellings, and both are the same config. */
const sameFile = (a, b) => {
  if (a === b) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
};

/**
 * The lock, read only if it is the router's own: an ordinary file, not a link, that belongs to the
 * user asking (or, asked as root, to whoever the config belongs to). What it says decides where a
 * key or a private value is sent, so a lock that someone else put there is refused in words, and
 * is never taken for "not running". The router writes it for its user alone, and another user can
 * only replace it, which makes the new one theirs. Windows has no such owner to ask: there the
 * folder's own permissions are what keeps others out.
 */
function readLock(loaded) {
  const path = join(loaded.dataDir, "router.lock");
  const said = (message) => Object.assign(new Error(message), { distrusted: true });
  const refused = () => said(`${path} isn't Worker Bee's own lock: it belongs to another user, or it is a link to another file. It says where a key would be sent, so nothing was sent and nothing was saved. Make the data folder yours alone (chmod 700 "${loaded.dataDir}"), delete that file, then start Worker Bee again.`);
  const posix = typeof process.getuid === "function";
  let fd;
  // Never through a link: what a link points at is somebody's choice of file, not the router's lock.
  // And without waiting: a pipe put there under the lock's name would otherwise hold the command for good.
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (e) {
    if (["ELOOP", "EMLINK"].includes(e.code)) throw refused();
    // There, and not this user's to read: a Worker Bee that someone else runs. Not "not running".
    if (posix && ["EACCES", "EPERM"].includes(e.code)) {
      throw said(`${path} can't be read: Worker Bee runs here as another user. Nothing was sent and nothing was saved. Run this as the user Worker Bee runs as.`);
    }
    throw e;
  }
  try {
    const info = fstatSync(fd);
    if (posix) {
      const me = process.getuid();
      let owner = me;
      // Asked as root, the lock is the router's when it belongs to whoever the data folder belongs to.
      if (me === 0) { try { owner = statSync(loaded.dataDir).uid; } catch {} }
      // One name only: a second name for a file is a way to put somebody's own file in the lock's place.
      if (!info.isFile() || info.uid !== owner || info.nlink !== 1) throw refused();
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

/** Where the running router listens, and its key. Only someone who can read its private lock file gets here. */
function running(loaded) {
  let lock;
  try {
    lock = readLock(loaded);
    process.kill(lock.pid, 0);
    if (typeof lock.editor?.path !== "string" || !sameFile(lock.editor.path, loaded.path) || !lock.editor.port) throw new Error();
  } catch (e) {
    if (e?.distrusted) throw e;
    throw new Error("Start Worker Bee with the console enabled on this machine and check --config.");
  }
  return lock.editor;
}

/** taken: the other loopback address ("[::1]:4747") when another program had it before the console could. */
export function accessFor(loaded, role) {
  const { key, port, host, taken = null } = running(loaded);
  const grant = `${role}.${Date.now() + lifetime}`;
  return { port, host, taken, token: `${grant}.${sign(key, grant)}` };
}

/**
 * How this machine reaches a console that listens on `host`: by number, never by the name
 * "localhost". The name leads to either of the machine's two own addresses. The console takes
 * both when it can, and when another program had one of them first, whatever is sent by name
 * could be handed to that program.
 */
export const reach = (host) => (host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "[::1]" : String(host).includes(":") ? `[${host}]` : String(host));

const greeting = (nonce) => `hello.${nonce}`;

/**
 * Reaches the running router, and makes sure that it is the one: before anything else is sent,
 * what answers on the port has to show it is the router whose lock was read. It is given a random
 * number, and answers with that number's MAC under the lock's key. A lock can outlive its router.
 * Whatever else sits on the port by then is told nothing (no key, no pass, no private value), and
 * nothing it says is passed on. Returns how to ask the router for more.
 */
async function reached(loaded) {
  const { key, port, host } = running(loaded);
  const at = `${reach(host)}:${port}`;
  const post = async (path, body, headers, limit) => {
    let res;
    try {
      res = await fetch(`http://${at}${path}`, {
        method: "POST", redirect: "error", ...(limit ? { signal: AbortSignal.timeout(limit) } : {}),
        headers: { "Content-Type": "application/json", "X-Bee-Console": "1", ...headers },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new Error(e?.name === "TimeoutError" ? `Worker Bee took too long to answer on ${at}.`
        : `Worker Bee isn't answering on ${at}, though its lock file says it is running. Start it again, then run this again.`);
    }
    let data = null;
    try { data = await res.json(); } catch {}
    return { res, data };
  };
  const nonce = randomBytes(18).toString("base64url");
  const hello = await post("/api/hello", { nonce }, {}, 5000);
  if (hello.res.status === 404) throw new Error("The Worker Bee that is running is older than this command. Restart it, then run this again.");
  if (!hello.res.ok || typeof hello.data?.proof !== "string" || !matches(hello.data.proof, sign(key, greeting(nonce)))) {
    throw new Error(`What answers on ${at} isn't the Worker Bee this config belongs to, so nothing was sent to it. If Worker Bee stopped without tidying up, start it again.`);
  }
  return { key, post };
}

/** Throws, in words, unless the router this config belongs to is running and answering. */
export async function checkRouter(loaded) {
  await reached(loaded);
}

/**
 * Asks the running router for one thing, as `role`, and returns its answer. Nothing is sent before
 * the router has shown that it is the one (see reached).
 * timeoutMs: how long the answer may take; null for as long as it takes (a real delivery can).
 */
export async function askRouter(loaded, role, endpoint, payload, { timeoutMs = 10_000 } = {}) {
  const { key, post } = await reached(loaded);
  const grant = `${role}.${Date.now() + lifetime}`;
  const { res, data } = await post(endpoint, payload, { "X-Worker-Bee-Key": `${grant}.${sign(key, grant)}` }, timeoutMs);
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status, data });
  return data;
}

/**
 * A pass that opens the console as its owner: good for a minute and for one use. The page trades
 * it for a key, so the pass itself is of no use to whoever finds it afterwards.
 */
export function ticketFor(loaded) {
  const { key, port, host } = running(loaded);
  const grant = `ticket.${Date.now() + ticketLife}.${randomBytes(12).toString("base64url")}`;
  return { port, host, ticket: `${grant}.${sign(key, grant)}` };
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

function forAgent(cfg) {
  return {
    ...editableView(cfg), routes: cfg.routes, kinds: cfg.kinds, timeZone: cfg.timeZone,
    alerts: cfg.alerts, delivery: cfg.delivery,
    destinations: Object.fromEntries(Object.entries(cfg.destinations).map(([name, d]) =>
      [name, { type: d.type, settings: [...references(d).settings] }])),
  };
}

const OWNER_ONLY = "Private values are the owner's to set: in the console under Destinations, or with \"bee-router secret set NAME\". They never go through an agent.";

/**
 * A destination's state as an agent is told it. Why one isn't ready can name a program's path or a
 * folder, which an agent isn't shown. It is told the name of a private value that is missing (it
 * has to ask the owner for that), and otherwise only that there is something for the owner to see.
 */
const hushed = (d) => (d.ready || d.missing ? d : { ...d, detail: "not ready. The owner sees why in the console, under Destinations." });

/**
 * current: () => { raw, cfg, env, fileChanged, health } as the router holds them now.
 * save: (raw, cfg, source) writes the config and takes it into use.
 * does: what else the router does for the owner:
 *   setSettings(values) keeps private values, settingsView() lists them without their values,
 *   testDestination(name, { type }) sends one made-up item.
 */
export function createEditor(loaded, current, save, does = {}) {
  const key = randomBytes(32).toString("base64url");
  const backup = join(loaded.dataDir, "config.previous.json");
  let proposal;

  function authorize(token) {
    const [role, until, mac, extra] = String(token ?? "").split(".");
    if (extra !== undefined || !mac || !["owner", "agent", "writer"].includes(role) || !(Number(until) > Date.now())) return null;
    return matches(mac, sign(key, role + "." + until)) ? role : null;
  }

  // Passes that were traded in, until they would have ended anyway.
  const spent = new Map();
  /** Trades a pass from `bee-router open` for an owner's key. Once: a pass seen twice is refused. */
  function redeem(ticket) {
    const now = Date.now();
    for (const [mac, ends] of spent) if (ends <= now) spent.delete(mac);
    const [role, until, nonce, mac, extra] = String(ticket ?? "").split(".");
    const ends = Number(until);
    if (extra !== undefined || role !== "ticket" || !nonce || !mac || !(ends > now) || ends > now + 2 * ticketLife) return null;
    if (!matches(mac, sign(key, `ticket.${until}.${nonce}`)) || spent.has(mac)) return null;
    spent.set(mac, ends);
    // The page that carried it here has done its work, and the pass in it is spent.
    try { rmSync(join(loaded.dataDir, OPEN_PAGE), { force: true }); } catch {}
    const grant = `owner.${now + lifetime}`;
    return { key: `${grant}.${sign(key, grant)}`, until: now + lifetime };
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
    const action = body?.action;
    if (proposal && (proposal.base !== version || proposal.expires <= Date.now())) proposal = null;
    const state = () => {
      const h = health ? health() : {};
      return owner || !h.destinations ? h : { ...h, destinations: h.destinations.map(hushed) };
    };
    const destinations = () => state().destinations ?? [];

    // ------------------------------------------------ reading, trying and checking: nothing changes
    if (owner && action === "status") return { version, proposal: proposal?.id };
    if (action === "health") {
      return {
        version,
        canApply: role === "writer" || owner,
        pendingConfig: Boolean(proposal),
        ...state(),
      };
    }
    if (action === "test_route") {
      const useProposal = body.proposal === true || (body.proposal !== false && Boolean(proposal));
      const targetCfg = useProposal && proposal ? normalize(proposal.draft) : cfg;
      const result = await tryRoute(targetCfg, body.input ?? {}, useProposal && proposal ? [] : destinations());
      return { tested: useProposal && proposal ? "proposal" : "active", ...result };
    }
    if (action === "read") {
      const map = overview(cfg, destinations());
      return owner
        ? { version, config: raw, hasBackup: existsSync(backup), proposal: proposal?.id, path: loaded.path, settings: does.settingsView?.() ?? [], map }
        : { version, config: forAgent(cfg), canApply: role === "writer", map };
    }
    if (action === "catalog") return catalog();

    // ------------------------------------------------ the owner's own: private values, and a real delivery
    if (action === "settings") {
      if (!owner) throw new Error(OWNER_ONLY);
      return { settings: does.settingsView?.() ?? [] };
    }
    if (action === "set_secret") {
      if (!owner) throw new Error(OWNER_ONLY);
      const values = object(body.values) ? body.values : typeof body.name === "string" ? { [body.name]: body.value } : null;
      if (!values || !Object.keys(values).length) throw new Error("Name the value to set.");
      // Only what a destination asks for: this is not a way to write arbitrary settings into the file.
      const used = references(raw.destinations).settings;
      for (const name of Object.keys(values)) {
        if (!used.has(name)) throw new Error(`No destination uses \${${name}}, so there is nothing to keep under that name.`);
      }
      const names = does.setSettings(values);
      return { saved: true, names, settings: does.settingsView() };
    }
    if (action === "test_destination") {
      if (!owner && role !== "writer") {
        throw new Error("A test delivers a made-up item for real, so it is the owner's to send: in the console under Destinations, or with \"bee-router destination test <name>\".");
      }
      const sent = await does.testDestination(String(body.name ?? ""), { type: body.type ?? null });
      if (owner) return sent;
      // An agent is told whether it arrived and what the destination said back. Why it didn't can
      // name a program or a folder, and where it landed can be a path on this machine: those are
      // the owner's to see. The name of a private value that is missing is for the agent to pass on.
      const { link, error, missing, ...told } = sent;
      if (typeof link === "string" && /^https?:\/\//i.test(link)) told.link = link;
      if (!sent.delivered) {
        told.error = missing ? `${missing} isn't set. The owner sets it in the console under Destinations, or with "bee-router secret set ${missing}".`
          : `It didn't go through. The owner sees why in the console under Destinations, or with "bee-router destination test".`;
        if (missing) told.missing = missing;
      }
      return told;
    }

    // ------------------------------------------------ changes
    const setup = SETUP_ACTIONS.includes(action);
    // What the owner asks for by name ("add this destination") is made to the config as it is now,
    // so it needs no version to be made to. Everything else was written against one, and says which.
    if (!(owner && setup && body.base == null) && body.base !== version) throw conflict("The configuration changed. Reload it and review the new version.");
    if (action === "dismiss" && owner && proposal && body.id === proposal.id) {
      proposal = null;
      return { dismissed: true };
    }
    let draft, secrets = {}, named, hints = {};
    if (setup) {
      // An agent setting things up takes several steps: a destination, then the route that sends to
      // it. Each is added to what it has already staged, so the owner reviews one proposal, whole.
      // Only its own: what a review-only agent left for the owner is never built on by one that may
      // save, or its next save would carry in a change nobody with the right to make it had made.
      const from = !owner && proposal?.by === role && body.replace !== true ? proposal.draft : raw;
      const made = draftFor(action, from, from === raw ? cfg : normalize(from), body.spec ?? body.routeSpec, { takeSecrets: owner });
      ({ draft } = made);
      secrets = made.secrets ?? {};
      named = made.name;
      hints = hintsOf(action, made);
      // A rename staged in an earlier step is still one, and one renamed twice was renamed once, from its first name.
      const before = from === raw ? null : proposal.renamed;
      if (before) hints.renamed = !hints.renamed ? before : before[1] === hints.renamed[0] ? [before[0], hints.renamed[1]] : hints.renamed;
    } else if (action === "propose" && !owner) draft = patched(raw, body.edits);
    else if (action === "restore" && owner) draft = JSON.parse(readFileSync(backup, "utf8"));
    else if ((action === "review" && owner) || (action === "commit" && role === "writer")) {
      if (!proposal || body.id !== proposal.id || (!owner && proposal.by !== "writer")) {
        throw conflict("This proposal expired or was replaced. Preview the edits again.");
      }
      draft = proposal.draft;
      hints = { renamed: proposal.renamed };
    } else if (owner && ["preview", "apply"].includes(action)) draft = body.config;
    else throw new Error("Unsupported editor action.");

    // Checked against what is in use now, whatever it was built on. A value that comes with the change counts as set.
    const valueOf = (name) => (Object.hasOwn(secrets, name) ? secrets[name] : env(name));
    valueOf.where = (name) => (Object.hasOwn(secrets, name) ? "given" : env.where?.(name) ?? null);
    const { next, changes, warnings, notes, summary, needs } = review(raw, cfg, draft, valueOf, hints);
    const proof = sign(key, version + JSON.stringify(draft));
    // What of this change waits for the owner, whoever staged it and however they were started.
    const forOwner = owner ? [] : ownersPart(raw, draft);

    if (!owner && (setup || action === "propose")) {
      if (!changes.length) throw new Error("No settings would change.");
      proposal = { id: randomBytes(16).toString("hex"), base: version, draft, by: role, expires: Date.now() + lifetime, renamed: hints.renamed ?? null };
      return {
        id: proposal.id, expires: proposal.expires, changes: changes.map(c => c.path), summary, warnings, needs, saved: false,
        ...(role === "writer" ? { canApply: !forOwner.length, forOwner } : {}),
      };
    }
    if (owner && setup) {
      const keeping = Object.keys(secrets);
      if (!changes.length && !keeping.length) throw new Error("No settings would change.");
      if (body.apply !== true) return { saved: false, name: named, changes: changes.map(c => c.path), summary, warnings, notes, needs, secrets: keeping };
      // The values first: if they can't be kept, nothing has changed yet.
      if (keeping.length) does.setSettings(secrets);
      if (changes.length) {
        writeJson(backup, raw, 0o600);
        save(draft, next, body.via === "cli" ? "the command line" : "the console");
      }
      proposal = null;
      return { saved: true, name: named, version: sign(key, JSON.stringify(draft)), summary, warnings, notes, needs, secrets: keeping };
    }
    if (action === "apply" || action === "commit") {
      if (body.id && body.id !== proposal?.id) throw conflict("Proposal expired or replaced. Review the new proposal.");
      if (!changes.length || (owner && body.proof !== proof)) throw conflict("Preview the exact changes before saving.");
      // It stays staged: the owner reviews it in the console like any other proposal.
      if (forOwner.length) {
        throw new Error(`This one is the owner's to save, because it changes ${forOwner.join(", ")}. An agent saves how conversations are sorted: routes and rules. Where they are sent and what Worker Bee runs wait for the owner, who reviews this in the console under Settings → Advanced.`);
      }
      writeJson(backup, raw, 0o600);
      save(draft, next, owner ? "console editor" : "MCP");
      proposal = null;
      return { saved: true, version: sign(key, JSON.stringify(draft)), summary, needs };
    }
    return { config: draft, changes, warnings, proof, summary, needs };
  }

  /** Shows a caller that this is the router whose lock it read: the MAC of the number it picked, under the lock's key. */
  const prove = (nonce) => (typeof nonce === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(nonce) ? sign(key, greeting(nonce)) : null);

  return { authorize, redeem, prove, request, pending, invalidate: () => { proposal = null; }, connection: (host, port) => ({ key, host, port, path: loaded.path }) };
}
