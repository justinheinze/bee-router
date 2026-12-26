// Placeholders in config strings.
//
//   {{path}}            a value from what is being delivered: {{title}}, {{place.name}}, {{transcript.0.text}}
//   {{path | filter}}   the same, changed on the way: json, truncate:2000, default:"unknown", join:", ",
//                       upper, lower, slug, urlencode
//   ${NAME}             a secret or setting, from the environment or the .env file beside the config
//   $${NAME}            the text "${NAME}" itself
//
// A string that is nothing but one {{placeholder}} keeps the value's type, so in a JSON body
// "blocks": "{{doc.blocks}}" becomes an array and "minutes": "{{minutes}}" a number.
//
// Each string is read once. Text that came out of a placeholder is never read again, so a
// "{{…}}" or "${…}" that someone said in a conversation stays the text it is.

const TOKEN = /\$\$\{|\{\{([^{}]*)\}\}|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export class MissingSetting extends Error {
  constructor(name) {
    super(`${name} isn't set (give it with "bee-router secret set ${name}", or under Destinations in the console)`);
    this.name = "MissingSetting";
    this.setting = name;
  }
}

/** Reads a dotted path. Only a value's own properties: never "constructor" or the like. */
export function lookup(data, path) {
  let v = data;
  for (const part of String(path).split(".")) {
    if (v == null) return undefined;
    if (typeof v !== "object" && typeof v !== "string") return undefined;
    if (!Object.hasOwn(Object(v), part)) return undefined;
    v = v[part];
  }
  return typeof v === "function" ? undefined : v;
}

const text = (v) => (v == null ? "" : typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));

const FILTERS = {
  json: (v) => JSON.stringify(v ?? null),
  truncate: (v, n) => {
    const s = text(v), max = Math.max(1, Number(n) || 0);
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  },
  default: (v, d) => (v == null || v === "" ? d ?? "" : v),
  join: (v, sep) => (Array.isArray(v) ? v.map(text).join(sep ?? ", ") : text(v)),
  upper: (v) => text(v).toUpperCase(),
  lower: (v) => text(v).toLowerCase(),
  // Lower case, punctuation dropped, spaces to dashes, 50 characters: for file names and URLs.
  slug: (v) => text(v).toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim().replace(/ /g, "-").slice(0, 50),
  urlencode: (v) => encodeURIComponent(text(v)),
};
export const FILTER_NAMES = Object.keys(FILTERS);

/** "place.name | default:'somewhere' | upper" → { path, filters: [{ name, arg }] } */
export function parseExpression(expr) {
  const parts = [];
  let cur = "", quote = null;
  for (const ch of expr) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === "|") { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  const [path, ...rest] = parts.map((p) => p.trim());
  const filters = rest.map((f) => {
    const i = f.indexOf(":");
    const name = (i < 0 ? f : f.slice(0, i)).trim();
    let arg = i < 0 ? undefined : f.slice(i + 1).trim();
    if (arg !== undefined && arg.length >= 2 && (arg[0] === '"' || arg[0] === "'") && arg.at(-1) === arg[0]) arg = arg.slice(1, -1);
    return { name, arg };
  });
  return { path, filters };
}

function evaluate(expr, data) {
  const { path, filters } = parseExpression(expr);
  let v = lookup(data, path);
  for (const f of filters) {
    const fn = Object.hasOwn(FILTERS, f.name) ? FILTERS[f.name] : null;
    if (!fn) throw new Error(`{{${expr.trim()}}}: there is no filter "${f.name}" (${FILTER_NAMES.join(", ")})`);
    v = fn(v, f.arg);
  }
  return v;
}

/**
 * Fills a template: a string, or strings anywhere inside arrays and objects.
 *   data      what {{…}} reads from
 *   env       (name) => value | undefined, what ${…} reads from
 *   secrets   a Set that collects every ${…} value used, so it can be kept out of logs
 */
export function render(template, data = {}, { env = () => undefined, secrets = null } = {}) {
  if (typeof template === "string") return renderString(template, data, env, secrets);
  if (Array.isArray(template)) return template.map((x) => render(x, data, { env, secrets }));
  if (template && typeof template === "object") {
    return Object.fromEntries(Object.entries(template).map(([k, v]) => [k, render(v, data, { env, secrets })]));
  }
  return template;
}

function renderString(s, data, env, secrets) {
  const setting = (name) => {
    const v = env(name);
    if (v == null || v === "") throw new MissingSetting(name);
    secrets?.add(String(v));
    return String(v);
  };
  // One placeholder and nothing else: keep the value as it is.
  const whole = s.match(/^\s*\{\{([^{}]*)\}\}\s*$/);
  if (whole) {
    const v = evaluate(whole[1], data);
    return v === undefined ? null : v;
  }
  return s.replace(TOKEN, (m, expr, name) => {
    if (m === "$${") return "${";
    if (name !== undefined) return setting(name);
    return text(evaluate(expr, data));
  });
}

/** What a template refers to: { settings: ["DRIVE_URL"], paths: ["title", "doc.blocks"] }. */
export function references(template, found = { settings: new Set(), paths: new Set() }) {
  if (typeof template === "string") {
    for (const m of template.matchAll(TOKEN)) {
      if (m[0] === "$${") continue;
      if (m[2] !== undefined) found.settings.add(m[2]);
      else found.paths.add(parseExpression(m[1]).path);
    }
  } else if (Array.isArray(template)) {
    for (const x of template) references(x, found);
  } else if (template && typeof template === "object") {
    for (const x of Object.values(template)) references(x, found);
  }
  return found;
}

/** Checks every filter name in a template, so a typo shows at startup and not at the first delivery. */
export function checkTemplate(template) {
  if (typeof template === "string") {
    for (const m of template.matchAll(TOKEN)) {
      if (m[1] === undefined) continue;
      const { path, filters } = parseExpression(m[1]);
      if (!path) throw new Error(`"${m[0]}" names nothing: write {{title}} or {{place.name}}`);
      for (const f of filters) {
        if (!Object.hasOwn(FILTERS, f.name)) throw new Error(`${m[0]}: there is no filter "${f.name}" (${FILTER_NAMES.join(", ")})`);
      }
    }
  } else if (Array.isArray(template)) {
    template.forEach(checkTemplate);
  } else if (template && typeof template === "object") {
    Object.values(template).forEach(checkTemplate);
  }
}

/** Takes secret values out of text that is about to be logged or shown. */
export function redact(message, secrets) {
  let out = String(message ?? "");
  for (const s of secrets ?? []) {
    if (typeof s === "string" && s.length >= 6) out = out.split(s).join("•••");
  }
  return out;
}

/** Reads a .env file: NAME=value lines, optional quotes, # comments. Nothing is expanded. */
export function parseEnvFile(content) {
  const out = {};
  for (const raw of String(content).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "").trim();
    out[m[1]] = v;
  }
  return out;
}

const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Written bare, these mean the same to every program that reads a .env file. Anything else is quoted.
const BARE = /^[A-Za-z0-9_@%+=:,./~-]+$/;

/**
 * The text of a .env file with NAME set to a value. Everything else stays as it was, to the byte:
 * the other lines, the comments, the line endings. A name that is already there keeps its line
 * (the last one that sets it, which is the one that counts); a new name goes at the end.
 */
export function setEnvValue(content, name, value) {
  if (typeof name !== "string" || !SETTING_NAME.test(name)) {
    throw new Error(`"${String(name).slice(0, 40)}" can't be a setting's name. Use letters, digits and "_", not starting with a digit.`);
  }
  if (typeof value !== "string" || !value) throw new Error(`${name}: give it a value.`);
  if (/[\r\n\0]/.test(value)) throw new Error(`${name}: a value is one line.`);
  if (Buffer.byteLength(value) > 8192) throw new Error(`${name}: that is too long (8 KiB at most).`);
  const written = BARE.test(value) ? value : !value.includes("'") ? `'${value}'` : !value.includes('"') ? `"${value}"` : `'${value}'`;

  const text = String(content ?? "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split("\n");   // a "\r" stays on its line, and goes back with it
  let at = -1;
  lines.forEach((raw, i) => {
    const m = raw.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (m && m[1] === name) at = i;
  });
  let out;
  if (at >= 0) {
    const raw = lines[at];
    const lead = raw.match(/^\s*(?:export\s+)?/)[0];
    lines[at] = `${lead}${name}=${written}${raw.endsWith("\r") ? "\r" : ""}`;
    out = lines.join("\n");
  } else {
    out = `${text}${text && !text.endsWith("\n") ? eol : ""}${name}=${written}${eol}`;
  }
  if (parseEnvFile(out)[name] !== value) throw new Error(`${name}: that value can't be kept in a .env file.`);
  return out;
}
