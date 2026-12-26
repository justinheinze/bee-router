// Finding, reading, checking and saving the config.
//
// One JSON file. Secrets stay out of it: write ${NAME} and put NAME=value in the .env file beside
// it (or in the environment). The data folder (queue, state, delivery log) is "data" beside the
// config unless dataDir says otherwise.

import { readFileSync, existsSync, writeFileSync, renameSync, mkdirSync, realpathSync, unlinkSync, openSync, fstatSync, closeSync, constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseEnvFile, setEnvValue } from "./template.mjs";
import { TYPE_NAMES } from "./items.mjs";
import { NOTHING, DAYS, routesFor } from "./rules.mjs";
import { expandHome } from "./proc.mjs";
import { adapterFor, ADAPTER_TYPES } from "./destinations/index.mjs";
import { schema, check } from "./schema.mjs";

export const CONFIG_NAME = "bee-router.json";

/** The config file to use: --config, $BEE_ROUTER_CONFIG, ./bee-router.json, then ~/.config/bee-router/config.json. */
export function locateConfig({ flag = null, env = process.env, cwd = process.cwd() } = {}) {
  if (flag) return resolve(cwd, expandHome(flag));
  if (env.BEE_ROUTER_CONFIG) return resolve(cwd, expandHome(env.BEE_ROUTER_CONFIG));
  const local = join(cwd, CONFIG_NAME);
  if (existsSync(local)) return local;
  return join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "bee-router", "config.json");
}

const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));

/** Fills in everything a config may leave out. Returns a new object; the file's own text is untouched. */
export function normalize(raw) {
  const c = clone(raw ?? {});
  c.about = typeof c.about === "string" ? c.about : "";
  c.bee = { command: "bee", pollSeconds: 120, finalizeGraceSeconds: 120, ...(isObject(c.bee) ? c.bee : {}) };
  c.destinations = isObject(c.destinations) ? c.destinations : {};
  c.kinds = isObject(c.kinds) ? c.kinds : {};
  c.alerts = { afterMinutes: 30, ...(isObject(c.alerts) ? c.alerts : {}) };
  c.alerts.to = c.alerts.to == null ? [] : Array.isArray(c.alerts.to) ? c.alerts.to : [c.alerts.to];
  c.delivery = { maxAttempts: 5, backoffSeconds: [60, 120, 300, 900], historyDays: 90, ...(isObject(c.delivery) ? c.delivery : {}) };
  c.console = { enabled: true, host: "127.0.0.1", port: 4747, allowHosts: [], quick: [], ...(isObject(c.console) ? c.console : {}) };

  // No routes written: one route that sends everything to every destination (but not to the ones that only take alerts).
  if (!isObject(c.routes) || !Object.keys(c.routes).length) {
    const to = Object.keys(c.destinations).filter((d) => !c.alerts.to.includes(d));
    c.routes = to.length ? { Everything: { to } } : {};
  }
  for (const [name, r] of Object.entries(c.routes)) {
    const route = isObject(r) ? r : { to: r };
    route.to = route.to == null ? [] : Array.isArray(route.to) ? route.to : [route.to];
    route.on = route.on == null ? ["conversation"] : Array.isArray(route.on) ? route.on : [route.on];
    c.routes[name] = route;
  }

  const rules = isObject(c.rules) ? c.rules : {};
  c.rules = {
    minWords: 0, tagWindowWords: 40, ...rules,
    tags: Array.isArray(rules.tags) ? rules.tags : [],
    schedules: Array.isArray(rules.schedules) ? rules.schedules : [],
    places: Array.isArray(rules.places) ? rules.places : [],
    classifier: { type: "none", ...(isObject(rules.classifier) ? rules.classifier : {}) },
  };
  // One route for conversations: it is the fallback. More than one: the config has to say.
  const conv = routesFor(c, "conversation");
  if (c.rules.fallback === undefined && conv.length === 1) c.rules.fallback = conv[0];
  return c;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,39}$/;
const RESERVED_WIN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HOURS = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
const num = (n) => typeof n === "number" && Number.isFinite(n);
/** "bee", or ["node", "x.mjs", …]: a program, and arguments that may be empty. */
const isProgram = (v) => (typeof v === "string" ? Boolean(v) : Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") && Boolean(v[0]));

/**
 * Everything wrong with a (normalized) config, in the user's words.
 * { errors: [...], warnings: [...] }: it can't run with an error; a warning is something to look at.
 */
export function inspect(c) {
  const errors = [], warnings = [];
  const err = (m) => errors.push(m);
  const destNames = Object.keys(c.destinations);
  const routeNames = Object.keys(c.routes);
  const convRoutes = routesFor(c, "conversation");
  const isConvRoute = (x) => convRoutes.includes(x);
  const routeList = convRoutes.length ? convRoutes.join(", ") : "none yet";

  if (c.timeZone != null) {
    try { new Intl.DateTimeFormat("en", { timeZone: c.timeZone }); } catch { err(`timeZone: "${c.timeZone}" isn't a time zone (write one like "America/Chicago")`); }
  }

  // destinations
  if (!destNames.length) err(`destinations: add at least one, for example "n8n": { "type": "webhook", "url": "https://…" }`);
  const seenDest = new Map();
  for (const [name, d] of Object.entries(c.destinations)) {
    const where = `destinations.${name}`;
    if (!NAME.test(name)) { err(`${where}: a name is letters, digits, spaces, "-", "_" or ".", up to 40, and starts with a letter or digit`); continue; }
    if (/[. ]$/.test(name) || RESERVED_WIN.test(name)) { err(`${where}: "${name}" can't be used as a folder name on Windows`); continue; }
    const lower = name.toLowerCase();
    if (seenDest.has(lower)) { err(`${where}: conflicts with "${seenDest.get(lower)}" on case-insensitive file systems`); continue; }
    seenDest.set(lower, name);
    if (!isObject(d)) { err(`${where}: write it as { "type": "webhook", … }`); continue; }
    if ("name" in d) { err(`${where}.name: a destination is named by its key ("${name}")${d.type === "file" ? `. For the file's name, write "filename"` : ""}`); continue; }
    const adapter = adapterFor(d.type);
    if (!adapter) { err(`${where}.type: "${d.type}" isn't a kind of destination (${ADAPTER_TYPES.join(", ")})`); continue; }
    try {
      for (const w of adapter.validate({ ...d, name }, where) ?? []) warnings.push(w);
    } catch (e) { err(e.message); }
    const used = routeNames.some((r) => c.routes[r].to.some((t) => (typeof t === "string" ? t : t?.destination) === name)) || c.alerts.to.includes(name);
    if (!used) warnings.push(`${where}: no route sends to it`);
  }

  // routes
  if (destNames.length && !routeNames.length) err("routes: no route has a destination to send to");
  for (const [name, r] of Object.entries(c.routes)) {
    const where = `routes.${name}`;
    if (!NAME.test(name)) err(`${where}: a name is letters, digits, spaces, "-", "_" or ".", up to 40, and starts with a letter or digit`);
    if ([NOTHING.toLowerCase(), "skip"].includes(name.toLowerCase())) err(`${where}: "${name}" can't be a route's name`);
    if (!r.to.length) err(`${where}.to: name at least one destination (${destNames.join(", ") || "none yet"})`);
    for (const t of r.to) {
      const d = typeof t === "string" ? t : t?.destination;
      if (typeof d !== "string" || !destNames.includes(d)) err(`${where}.to: "${d}" isn't one of your destinations (${destNames.join(", ") || "none yet"})`);
      if (isObject(t) && t.kinds != null && (!Array.isArray(t.kinds) || t.kinds.some((k) => typeof k !== "string"))) err(`${where}.to: kinds is a list, like ["prospect"]`);
      if (c.alerts.to.includes(d)) warnings.push(`${where}.to: "${d}" also takes alerts. Give alerts a destination of their own, since they need a different template`);
    }
    for (const t of r.on) if (!TYPE_NAMES.includes(t)) err(`${where}.on: "${t}" isn't something Bee has (${TYPE_NAMES.join(", ")})`);
    if (!r.on.length) err(`${where}.on: name at least one of ${TYPE_NAMES.join(", ")}`);
    if (r.description != null && typeof r.description !== "string") err(`${where}.description: write a sentence`);
  }

  // kinds
  for (const [name, k] of Object.entries(c.kinds)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/.test(name) || name === "none") err(`kinds.${name}: a kind's name is one short word`);
    if (!isObject(k)) { err(`kinds.${name}: write it as { "label": "…" }`); continue; }
    for (const f of ["label", "titlePrefix", "heading", "note", "noteLabel"]) {
      if (k[f] != null && typeof k[f] !== "string") err(`kinds.${name}.${f}: write text`);
    }
  }
  const kindOk = (k) => k == null || (typeof k === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,29}$/.test(k) && k !== "none");

  // rules
  const rules = c.rules;
  if (!(rules.minWords >= 0)) err("rules.minWords: the shortest conversation can't be negative");
  if (!(rules.tagWindowWords >= 5)) err("rules.tagWindowWords: look for tags in at least the first and last 5 words");
  if (rules.fallback === undefined && convRoutes.length > 1) {
    err(`rules.fallback: say where a conversation goes when no rule places it (${routeList}), or null to skip those`);
  } else if (rules.fallback != null && !isConvRoute(rules.fallback)) {
    err(`rules.fallback: "${rules.fallback}" isn't one of your routes (${routeList})`);
  }
  rules.tags.forEach((t, i) => {
    const where = `rules.tags[${i}]`;
    if (!isObject(t) || !Array.isArray(t.phrases) || !t.phrases.length || t.phrases.some((x) => typeof x !== "string" || !x.trim())) {
      err(`${where}: every tag needs at least one phrase`); return;
    }
    if (!t.skip && !isConvRoute(t.route)) err(`${where} ("${t.phrases[0]}"): "${t.route}" isn't one of your routes (${routeList})`);
    if (!kindOk(t.kind)) err(`${where} ("${t.phrases[0]}"): a kind is one short word`);
  });
  rules.schedules.forEach((s, i) => {
    const name = s?.name?.trim?.();
    const where = `rules.schedules[${i}]${name ? ` (${name})` : ""}`;
    if (!isObject(s) || !name) { err(`rules.schedules[${i}]: every schedule needs a name`); return; }
    if (s.from != null && !DAY.test(s.from)) err(`${where}: dates look like 2027-02-07`);
    if (s.to != null && !DAY.test(s.to)) err(`${where}: dates look like 2027-02-07`);
    if (s.from && s.to && s.to < s.from) err(`${where}: it ends before it starts`);
    if (s.days != null && (!Array.isArray(s.days) || !s.days.length || s.days.some((d) => !DAYS.includes(d)))) err(`${where}: days are a list from ${DAYS.join(", ")}`);
    if (s.hours != null && !HOURS.test(s.hours)) err(`${where}: hours look like 08:00-18:00`);
    if (s.timeZone != null) { try { new Intl.DateTimeFormat("en", { timeZone: s.timeZone }); } catch { err(`${where}: "${s.timeZone}" isn't a time zone`); } }
    if (s.near != null && !(isObject(s.near) && [s.near.lat, s.near.lng, s.near.radiusMeters].every(num))) err(`${where}: the venue needs lat, lng and radiusMeters`);
    if (s.from == null && s.to == null && s.days == null && s.hours == null && s.near == null) err(`${where}: give it dates, days, hours or a venue. One that is always on is what rules.fallback is for`);
    if (!isConvRoute(s.route)) err(`${where}: "${s.route}" isn't one of your routes (${routeList})`);
    if (!kindOk(s.kind)) err(`${where}: a kind is one short word`);
    if (s.filterNoise != null && typeof s.filterNoise !== "boolean") err(`${where}: filterNoise is true or false`);
  });
  rules.places.forEach((p, i) => {
    const name = p?.name?.trim?.();
    const where = `rules.places[${i}]${name ? ` (${name})` : ""}`;
    if (!isObject(p) || !name) { err(`rules.places[${i}]: every place needs a name`); return; }
    if (![p.lat, p.lng, p.radiusMeters].every(num) || p.radiusMeters < 20) err(`${where}: it needs lat, lng and a radiusMeters of at least 20`);
    if (!isConvRoute(p.route)) err(`${where}: "${p.route}" isn't one of your routes (${routeList})`);
    if (!["hint", "force"].includes(p.mode ?? "hint")) err(`${where}: mode is "hint" or "force"`);
    if (!kindOk(p.kind)) err(`${where}: a kind is one short word`);
    if (p.filterNoise != null && typeof p.filterNoise !== "boolean") err(`${where}: filterNoise is true or false`);
  });
  const cl = rules.classifier;
  if (!["none", "claude-cli", "command"].includes(cl.type)) err(`rules.classifier.type: "${cl.type}" isn't one of none, claude-cli, command`);
  if (cl.type === "command" && !isProgram(cl.run)) {
    err(`rules.classifier.run: name the program to ask, like ["python3", "classify.py"]`);
  }
  if (cl.sees != null && !["summary", "transcript"].includes(cl.sees)) err(`rules.classifier.sees: "summary" or "transcript"`);
  // It is handed to the program as an argument, and can be changed from the console: a name, never an option.
  if (cl.model != null && !(typeof cl.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/[\]-]{0,99}$/.test(cl.model))) err(`rules.classifier.model: a model's name, like "sonnet"`);
  if (cl.type !== "none" && !c.about && !convRoutes.some((r) => c.routes[r].description)) {
    warnings.push("rules.classifier: it sorts better when it knows you. Add \"about\" (a sentence or two on who you are), or a \"description\" to each route");
  }

  // bee, delivery, alerts, console
  if (!isProgram(c.bee.command)) {
    err(`bee.command: the Bee CLI's name or path, like "bee"`);
  }
  if (!(c.bee.pollSeconds >= 30)) err("bee.pollSeconds: check Bee every 30 seconds or more");
  if (!(c.bee.finalizeGraceSeconds >= 0 && c.bee.finalizeGraceSeconds <= 600)) err("bee.finalizeGraceSeconds: 0 to 600");
  if (!(Number.isInteger(c.delivery.maxAttempts) && c.delivery.maxAttempts >= 1)) err("delivery.maxAttempts: 1 or more");
  if (!Array.isArray(c.delivery.backoffSeconds) || !c.delivery.backoffSeconds.length || c.delivery.backoffSeconds.some((n) => !(num(n) && n >= 1))) err("delivery.backoffSeconds: a list of waits in seconds, like [60, 120, 300, 900]");
  if (!(c.delivery.historyDays >= 1)) err("delivery.historyDays: 1 or more");
  for (const a of c.alerts.to) {
    if (!destNames.includes(a)) { err(`alerts.to: "${a}" isn't one of your destinations (${destNames.join(", ") || "none yet"})`); continue; }
    if (c.destinations[a]?.type === "file") err(`alerts.to: "${a}" writes files. Alerts need a webhook, a command or an MCP tool`);
  }
  if (!(num(c.alerts.afterMinutes) && c.alerts.afterMinutes >= 0)) err("alerts.afterMinutes: 0 or more");
  if (!(Number.isInteger(c.console.port) && c.console.port >= 0 && c.console.port < 65536)) err("console.port: a port number");
  if (!Array.isArray(c.console.allowHosts) || c.console.allowHosts.some((h) => typeof h !== "string")) err(`console.allowHosts: a list of host:port names, like ["box.tailnet.ts.net:4747"]`);
  if (c.console.url != null && !/^https?:\/\/\S+$/.test(String(c.console.url))) err(`console.url: the address you open the console at, like "https://box.tailnet.ts.net"`);
  if (!Array.isArray(c.console.quick)) err("console.quick: a list of { label, route, kind }");
  else c.console.quick.forEach((q, i) => {
    if (!isObject(q) || typeof q.label !== "string" || !q.label.trim()) { err(`console.quick[${i}]: it needs a label`); return; }
    if (!isConvRoute(q.route)) err(`console.quick[${i}] (${q.label}): "${q.route}" isn't one of your routes (${routeList})`);
    if (!kindOk(q.kind)) err(`console.quick[${i}] (${q.label}): a kind is one short word`);
  });
  if (!["127.0.0.1", "localhost", "::1"].includes(c.console.host) && c.console.enabled !== false) {
    warnings.push(`console.host: "${c.console.host}" lets other machines open the console, which has no sign-in. Keep it on 127.0.0.1 and reach it through a private network (Tailscale, an SSH tunnel)`);
  }
  return { errors, warnings };
}

export function validate(c) {
  const { errors } = inspect(c);
  if (errors.length) throw new Error(errors.length === 1 ? errors[0] : `${errors.length} things to fix in the config:\n  - ${errors.join("\n  - ")}`);
}

/**
 * Settings for ${NAME}: the environment first, then the .env file beside the config.
 * The function it returns also says where a name's value comes from: .where(name) is
 * "environment", "file" or null.
 */
export function settingsFrom(dir, processEnv = process.env) {
  let file = {};
  const path = join(dir, ".env");
  try { file = parseEnvFile(readFileSync(path, "utf8")); } catch {}
  const get = (name) => processEnv[name] ?? file[name];
  get.where = (name) => (processEnv[name] != null ? "environment" : Object.hasOwn(file, name) ? "file" : null);
  return get;
}

/**
 * Keeps private values in the .env file beside the config: { NAME: "value" }. The rest of the file
 * stays as it is, and the file is left readable by its owner alone. Returns the names it set.
 *
 * Worker Bee's own settings (BEE_ROUTER_…) are never written here: they say who owns the console,
 * so they are changed by hand, by someone who can already edit the file.
 */
export function saveSettings(dir, values) {
  const names = Object.keys(isObject(values) ? values : {});
  if (!names.length) return [];
  for (const name of names) {
    if (/^BEE_ROUTER_/i.test(name)) throw new Error(`${name} is one of Worker Bee's own settings. Change it in the .env file by hand.`);
  }
  let path = join(dir, ".env");
  try { path = realpathSync(path); } catch {}   // a link: what it points at is written, and the link stays
  let text = "";
  try { text = readFileSync(path, "utf8"); }
  catch (e) { if (e.code !== "ENOENT") throw new Error(`Couldn't read ${path}: ${e.message}`); }
  for (const name of names) text = setEnvValue(text, name, values[name]);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.env.${process.pid}-${Math.random().toString(36).slice(2, 7)}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  try { renameSync(tmp, path); }
  catch (e) { try { unlinkSync(tmp); } catch {} throw new Error(`Couldn't write ${path}: ${e.message}`); }
  return names;
}

/** Reads and checks a config file. */
export function loadConfig(path, { processEnv = process.env } = {}) {
  if (!existsSync(path)) {
    throw new Error(`There is no config at ${path}. Run "bee-router init" to make one, or point at yours with --config.`);
  }
  let raw;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw new Error(`${path} isn't valid JSON: ${e.message}`); }
  if (!isObject(raw)) throw new Error(`${path} has to be a JSON object: { "destinations": { … } }`);
  const cfg = normalize(raw);
  validate(cfg);
  const dir = dirname(path);
  return { path, dir, raw, cfg, env: settingsFrom(dir, processEnv), processEnv, dataDir: resolve(dir, expandHome(cfg.dataDir ?? "data")) };
}

/**
 * A small file of Worker Bee's own, as text: null when there is none, and also when what stands
 * under its name isn't an ordinary file. Never read through a link (what a link points at is
 * somebody's choice of file), and never waited for (a pipe put there would hold whoever opens it).
 */
export function readPlainFile(path) {
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch { return null; }
  try { return fstatSync(fd).isFile() ? readFileSync(fd, "utf8") : null; }
  catch { return null; }
  finally { closeSync(fd); }
}

/** As large as a config may be for a change to it to be checked. */
export const CONFIG_LIMIT = 240 * 1024;

export function writeJson(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 7)}.tmp`);
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", mode ? { mode } : undefined);
  renameSync(tmp, path);
}

// ---------------------------------------------------------------- what the console may read and change

/** The part of the config the console shows: rules and a few numbers. Never a destination's settings, nor where alerts go. */
export function editableView(c) {
  return {
    about: c.about,
    routes: routesFor(c, "conversation"),
    kinds: Object.fromEntries(Object.entries(c.kinds).map(([k, v]) => [k, { label: v.label ?? null }])),
    rules: {
      minWords: c.rules.minWords,
      tagWindowWords: c.rules.tagWindowWords,
      fallback: c.rules.fallback ?? null,
      tags: c.rules.tags,
      schedules: c.rules.schedules,
      places: c.rules.places,
      classifier: { type: c.rules.classifier.type, model: c.rules.classifier.model ?? null },
    },
    bee: { pollSeconds: c.bee.pollSeconds, finalizeGraceSeconds: c.bee.finalizeGraceSeconds },
    delivery: { maxAttempts: c.delivery.maxAttempts, backoffSeconds: c.delivery.backoffSeconds },
    alerts: { afterMinutes: c.alerts.afterMinutes },
  };
}

/**
 * Applies a change from the console to the file's own JSON and returns the new { raw, cfg }.
 * Only these can change: about, rules.{minWords, tagWindowWords, fallback, tags, schedules, places},
 * rules.classifier.model, bee.{pollSeconds, finalizeGraceSeconds}, delivery.{maxAttempts, backoffSeconds}
 * and alerts.afterMinutes. The full editor has separate owner authorization.
 */
export function applyPatch(raw, patch) {
  const next = clone(raw);
  if (!isObject(patch)) throw new Error("Nothing to save");
  if ("about" in patch) next.about = String(patch.about ?? "");
  if (isObject(patch.rules)) {
    next.rules = isObject(next.rules) ? next.rules : {};
    for (const k of ["minWords", "tagWindowWords", "fallback", "tags", "schedules", "places"]) {
      if (k in patch.rules) next.rules[k] = patch.rules[k];
    }
    if (isObject(patch.rules.classifier) && "model" in patch.rules.classifier) {
      next.rules.classifier = isObject(next.rules.classifier) ? next.rules.classifier : {};
      if (patch.rules.classifier.model) next.rules.classifier.model = String(patch.rules.classifier.model);
      else delete next.rules.classifier.model;
    }
  }
  if (isObject(patch.bee)) {
    next.bee = isObject(next.bee) ? next.bee : {};
    for (const k of ["pollSeconds", "finalizeGraceSeconds"]) if (k in patch.bee) next.bee[k] = patch.bee[k];
  }
  if (isObject(patch.delivery)) {
    next.delivery = isObject(next.delivery) ? next.delivery : {};
    for (const k of ["maxAttempts", "backoffSeconds"]) if (k in patch.delivery) next.delivery[k] = patch.delivery[k];
  }
  // How long before an alert goes out, never where it goes.
  if (isObject(patch.alerts) && "afterMinutes" in patch.alerts) {
    next.alerts = isObject(next.alerts) ? next.alerts : {};
    next.alerts.afterMinutes = patch.alerts.afterMinutes;
  }
  const cfg = normalize(next);
  validate(cfg);
  // Nothing the file's schema doesn't know comes in this way. A stray key in a rule would be kept,
  // and every later change that is checked whole (a new destination, an agent's proposal) would
  // then be refused for it. What was already in the file by hand is left as it was, wherever in
  // its list the entry now stands.
  const anywhere = (e) => e.replace(/\[\d+\]/g, "[]");
  const before = new Set(check(raw, schema).map(anywhere));
  const fresh = check(next, schema).filter((e) => !before.has(anywhere(e)));
  if (fresh.length) throw new Error(fresh.slice(0, 6).join("\n"));
  // Nor does the file grow past what a later change to it could be checked at.
  const size = (v) => Buffer.byteLength(JSON.stringify(v));
  if (size(next) > CONFIG_LIMIT && size(next) > size(raw)) {
    throw new Error("That would make the configuration larger than 240 KiB, and no change to it could be checked after that. Make what you are adding shorter.");
  }
  return { raw: next, cfg };
}
