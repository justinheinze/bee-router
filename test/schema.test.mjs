// schema/bee-router.schema.json is for editors: completion and red underlines while you type.
// The router itself checks a config with src/config.mjs. These tests keep the two from drifting:
// what the router accepts the schema accepts, a slip of the keyboard is caught, and every setting
// the README names is in the schema.

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { normalize, inspect } from "../src/config.mjs";
import { ADAPTER_TYPES } from "../src/destinations/index.mjs";
import { TYPE_NAMES } from "../src/items.mjs";
import { DAYS } from "../src/rules.mjs";
import { SCHEMES } from "../src/sign.mjs";
import { ROOT, sampleRaw, readFileSync, join } from "../test-support/helpers.mjs";
import { DOCS, blocks, read, parseExample } from "../test-support/docs.mjs";

const schema = JSON.parse(readFileSync(join(ROOT, "schema", "bee-router.schema.json"), "utf8"));
const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);

/**
 * A small JSON Schema checker: only the keywords the schema uses. Returns what is wrong, as
 * ["rules.minWord: isn't a setting here", …]; an empty list means it fits.
 */
const KEYWORDS = new Set([
  "$schema", "$ref", "title", "description", "default", "type", "enum", "const", "pattern", "minLength", "minimum", "maximum",
  "properties", "required", "additionalProperties", "propertyNames", "minProperties", "items", "minItems",
  "anyOf", "allOf", "not", "if", "then", "definitions",
]);
function check(value, s, path = "") {
  const at = path || "the config";
  for (const k of Object.keys(s)) if (!KEYWORDS.has(k)) throw new Error(`the checker in this test doesn't know the keyword "${k}" (at ${at})`);
  if (s.$ref) {
    const target = s.$ref.replace(/^#\/definitions\//, "");
    if (!Object.hasOwn(schema.definitions, target)) throw new Error(`${s.$ref} leads nowhere`);
    const { $ref, ...rest } = s;
    return [...check(value, schema.definitions[target], path), ...check(value, rest, path)];
  }
  const out = [];
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
  if (s.type) {
    const want = [].concat(s.type), have = typeOf(value);
    if (!want.includes(have) && !(have === "integer" && want.includes("number"))) return [`${at}: is ${have}, not ${want.join(" or ")}`];
  }
  if (s.enum && !s.enum.some((x) => x === value)) out.push(`${at}: ${JSON.stringify(value)} isn't one of ${s.enum.join(", ")}`);
  if ("const" in s && value !== s.const) out.push(`${at}: has to be ${JSON.stringify(s.const)}`);
  if (typeof value === "string") {
    if (s.pattern && !new RegExp(s.pattern).test(value)) out.push(`${at}: "${value}" doesn't look right`);
    if (s.minLength != null && value.length < s.minLength) out.push(`${at}: is empty`);
  }
  if (typeof value === "number") {
    if (s.minimum != null && value < s.minimum) out.push(`${at}: is less than ${s.minimum}`);
    if (s.maximum != null && value > s.maximum) out.push(`${at}: is more than ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems != null && value.length < s.minItems) out.push(`${at}: needs at least ${s.minItems}`);
    if (s.items) value.forEach((x, i) => out.push(...check(x, s.items, `${path}[${i}]`)));
  }
  if (isObject(value)) {
    for (const k of s.required ?? []) if (!(k in value)) out.push(`${at}: needs "${k}"`);
    if (s.minProperties != null && Object.keys(value).length < s.minProperties) out.push(`${at}: is empty`);
    for (const [k, v] of Object.entries(value)) {
      const here = path ? `${path}.${k}` : k;
      if (s.propertyNames && check(k, s.propertyNames, here).length) out.push(`${here}: can't be a name here`);
      if (s.properties && Object.hasOwn(s.properties, k)) out.push(...check(v, s.properties[k], here));
      else if (s.additionalProperties === false) out.push(`${here}: isn't a setting here`);
      else if (isObject(s.additionalProperties)) out.push(...check(v, s.additionalProperties, here));
    }
  }
  if (s.anyOf && !s.anyOf.some((x) => !check(value, x, path).length)) {
    // Say what is wrong with the alternative it was most likely meant to be: one of the right type.
    const wrongType = (errors) => errors.length === 1 && errors[0].startsWith(`${at}: is `);
    const tried = s.anyOf.map((x) => check(value, x, path));
    out.push(...(tried.filter((e) => !wrongType(e)).sort((a, b) => a.length - b.length)[0] ?? tried[0]));
  }
  for (const x of s.allOf ?? []) out.push(...check(value, x, path));
  if (s.not && !check(value, s.not, path).length) out.push(`${at}: isn't allowed`);
  if (s.if && !check(value, s.if, path).length && s.then) out.push(...check(value, s.then, path));
  return out;
}

const wrong = (config) => check(config, schema);
const change = (fn) => { const c = sampleRaw(); fn(c); return c; };

test("the schema is one the checker in this file fully understands", () => {
  assert.equal(schema.$schema, "http://json-schema.org/draft-07/schema#");
  // Walks every part of it once, so an unknown keyword or a $ref to nowhere fails here and not silently.
  const walk = (s) => {
    if (Array.isArray(s)) return s.forEach(walk);
    if (!isObject(s)) return;
    check(undefined, { ...s, type: undefined, required: undefined });
    for (const k of ["properties", "definitions"]) for (const v of Object.values(s[k] ?? {})) walk(v);
    for (const k of ["items", "additionalProperties", "propertyNames", "not", "if", "then"]) walk(s[k]);
    for (const k of ["anyOf", "allOf"]) walk(s[k]);
  };
  walk(schema);
});

test("every example that ships, the config the tests use, and every whole config in the docs fit the schema", () => {
  for (const file of readdirSync(join(ROOT, "examples")).filter((f) => f.endsWith(".json"))) {
    assert.deepEqual(wrong(JSON.parse(readFileSync(join(ROOT, "examples", file), "utf8"))), [], file);
  }
  assert.deepEqual(wrong(sampleRaw()), []);
  let whole = 0;
  for (const doc of DOCS) {
    for (const b of blocks(doc).filter((x) => x.lang === "json")) {
      const v = parseExample(b.code);
      if (!isObject(v?.destinations) || "event" in v) continue;
      const withRequired = v;
      assert.deepEqual(wrong(withRequired), [], `${doc}:${b.line}`);
      whole++;
    }
  }
  assert.ok(whole >= 3, `${whole} whole configs in the docs were checked`);
});

test("every destination shown in the docs fits the schema for its type", () => {
  let n = 0;
  const see = (name, d, where) => {
    assert.deepEqual(check(d, schema.definitions.destination, `destinations.${name}`), [], where);
    n++;
  };
  for (const doc of DOCS) {
    for (const b of blocks(doc).filter((x) => x.lang === "json")) {
      const v = parseExample(b.code);
      if (!isObject(v) || "event" in v || "question" in v || "mcpServers" in v || "classifier" in v) continue;
      for (const [name, d] of Object.entries(isObject(v.destinations) ? v.destinations : v)) {
        if (isObject(d) && typeof d.type === "string") see(name, d, `${doc}:${b.line}`);
      }
    }
  }
  assert.ok(n >= 20, `${n} destinations were checked`);
});

test("a slip of the keyboard is caught where it was made", () => {
  assert.deepEqual(wrong(change((c) => { c.rules.minWord = 10; })), ["rules.minWord: isn't a setting here"]);
  assert.deepEqual(wrong(change((c) => { c.destination = {}; })), ["destination: isn't a setting here"]);
  assert.deepEqual(wrong(change((c) => { c.destinations.docs.headrs = {}; })), ["destinations.docs.headrs: isn't a setting here"]);
  assert.deepEqual(wrong(change((c) => { c.destinations.docs.type = "webhok"; })), ['destinations.docs.type: "webhok" isn\'t one of webhook, command, file, mcp, hermes']);
  assert.deepEqual(wrong(change((c) => { delete c.destinations.docs.url; })), ['destinations.docs: needs "url"']);
  assert.deepEqual(wrong(change((c) => { c.destinations.notes = { type: "file", dir: "notes", name: "{{title}}" }; })), ["destinations.notes.name: isn't a setting here"]);
  assert.deepEqual(wrong(change((c) => { c.rules.schedules[0].hours = "9-5"; })), ['rules.schedules[0].hours: "9-5" doesn\'t look right']);
  assert.deepEqual(wrong(change((c) => { c.rules.schedules[0].days = ["monday"]; })), ['rules.schedules[0].days[0]: "monday" isn\'t one of sun, mon, tue, wed, thu, fri, sat']);
  assert.deepEqual(wrong(change((c) => { c.rules.tags[2] = { phrases: ["bee work"] }; })), ['rules.tags[2]: needs "skip"']);
  assert.deepEqual(wrong(change((c) => { c.rules.classifier = { type: "gpt" }; })), ['rules.classifier.type: "gpt" isn\'t one of none, claude-cli, command']);
  assert.deepEqual(wrong(change((c) => { c.routes.Work = { to: "docs", on: ["conversations"] }; })), ['routes.Work.on[0]: "conversations" isn\'t one of conversation, todo, journal, daily, fact']);
  assert.deepEqual(wrong(change((c) => { c.routes.Nothing = { to: "docs" }; })), ["routes.Nothing: can't be a name here"]);
  assert.deepEqual(wrong(change((c) => { c.kinds.none = { label: "x" }; })), ["kinds.none: can't be a name here"]);
  assert.deepEqual(wrong(change((c) => { c.bee = { pollSeconds: 5 }; })), ["bee.pollSeconds: is less than 30"]);
  assert.deepEqual(wrong(change((c) => { c.console = { port: "4747" }; })), ["console.port: is string, not integer"]);
  assert.deepEqual(wrong({}), ['the config: needs "destinations"']);
});

test("what the router refuses in these, the schema refuses too", () => {
  // Each change is one the router's own check has an error for. The schema should not be the more forgiving of the two.
  const changes = [
    (c) => { c.rules.minWords = -1; },
    (c) => { c.rules.tagWindowWords = 2; },
    (c) => { c.rules.tags.push({ phrases: [] }); },
    (c) => { c.rules.schedules[0].from = "Feb 7"; },
    (c) => { c.rules.schedules.push({ name: "Always", route: "Work" }); },
    (c) => { c.rules.places.push({ name: "Home", lat: 1, lng: 2, radiusMeters: 5, route: "Personal" }); },
    (c) => { c.rules.places.push({ name: "Home", lat: 1, lng: 2, radiusMeters: 50, route: "Personal", mode: "always" }); },
    (c) => { c.rules.classifier = { type: "claude-cli", sees: "everything" }; },
    (c) => { c.delivery = { maxAttempts: 0 }; },
    (c) => { c.delivery = { backoffSeconds: [] }; },
    (c) => { c.alerts = { afterMinutes: -5 }; },
    (c) => { c.console = { port: 70000 }; },
    (c) => { c.console = { url: "my box" }; },
    (c) => { c.console = { quick: [{ route: "Work" }] }; },
    (c) => { c.bee = { finalizeGraceSeconds: 5000 }; },
    (c) => { c.destinations.docs.method = "GET"; },
    (c) => { c.destinations.docs.sign = { scheme: "md5", secret: "${S}" }; },
    (c) => { c.destinations.docs.response = { status: "ok" }; },
    (c) => { c.destinations.docs.timeoutSeconds = 0; },
    (c) => { c.destinations.docs.transcript = "no"; },
    (c) => { c.destinations.docs.maxTranscriptChars = 10; },
    (c) => { c.destinations.cmd = { type: "command" }; c.routes.Work.to = ["docs", "cmd"]; },
    (c) => { c.destinations.notes = { type: "file", dir: "n", format: "pdf" }; c.routes.Work.to = ["docs", "notes"]; },
    (c) => { c.destinations.notes = { type: "file", dir: "n", extension: "md" }; c.routes.Work.to = ["docs", "notes"]; },
    (c) => { c.destinations.tasks = { type: "mcp", command: ["node", "x.js"] }; c.routes.Work.to = ["docs", "tasks"]; },
    (c) => { c.destinations.tasks = { type: "mcp", command: ["node", "x.js"], call: { arguments: {} } }; c.routes.Work.to = ["docs", "tasks"]; },
    (c) => { c.destinations.h = { type: "hermes", url: "http://127.0.0.1:8644/webhooks/bee" }; c.routes.Personal.to = ["agent", "h"]; },
    (c) => { c.destinations.h = { type: "hermes", url: "http://127.0.0.1:8644/webhooks/bee", secret: "${S}", stallMinutes: 0 }; c.routes.Personal.to = ["agent", "h"]; },
  ];
  changes.forEach((fn, i) => {
    const c = change(fn);
    assert.ok(inspect(normalize(c)).errors.length >= 1, `change ${i} is one the router refuses`);
    assert.ok(wrong(c).length >= 1, `change ${i} is refused by the router (${inspect(normalize(c)).errors[0]}) and should be by the schema`);
  });
});

test("the schema's lists are the router's lists", () => {
  const d = schema.definitions;
  assert.deepEqual(d.destination.properties.type.enum, ADAPTER_TYPES);
  assert.deepEqual(d.destination.allOf.map((x) => x.if.properties.type.const), ADAPTER_TYPES);
  for (const type of ADAPTER_TYPES) assert.deepEqual(d[type].properties.type, { const: type }, type);
  assert.deepEqual(d.itemTypes.enum, TYPE_NAMES);
  assert.deepEqual(d.sign.properties.scheme.enum, SCHEMES);
  assert.deepEqual(schema.properties.rules.properties.schedules.items.properties.days.items.enum, DAYS);
  // Every default the router fills in is the default the schema shows.
  const filled = normalize({ destinations: { a: { type: "file", dir: "a" } } });
  for (const section of ["bee", "delivery", "alerts", "console"]) {
    for (const [k, v] of Object.entries(filled[section])) {
      const p = schema.properties[section].properties[k];
      assert.ok(p, `${section}.${k} is in the schema`);
      if ("default" in p) assert.deepEqual(p.default, v, `${section}.${k}`);
    }
  }
  for (const k of ["minWords", "tagWindowWords", "tags", "schedules", "places", "classifier", "fallback"]) {
    assert.ok(schema.properties.rules.properties[k], `rules.${k} is in the schema`);
  }
  assert.equal(schema.properties.rules.properties.minWords.default, filled.rules.minWords);
  assert.equal(schema.properties.rules.properties.tagWindowWords.default, filled.rules.tagWindowWords);
  assert.equal(schema.properties.rules.properties.classifier.properties.type.default, filled.rules.classifier.type);
});

test("every setting in the README's destination tables is in the schema, and the other way round", () => {
  const readme = read("README.md").split("\n");
  for (const type of ADAPTER_TYPES) {
    const start = readme.indexOf(`#### ${type}`);
    assert.ok(start > 0, `the README has a section for ${type}`);
    const end = readme.findIndex((l, i) => i > start && /^#{2,4} /.test(l));
    const rows = readme.slice(start, end).filter((l) => /^\| `/.test(l));
    const named = rows.flatMap((l) => [...l.split("|")[1].matchAll(/`([A-Za-z]+)`/g)].map((m) => m[1]));
    assert.ok(named.length >= 3, `${type}: the table names ${named.join(", ")}`);
    const known = Object.keys(schema.definitions[type].properties);
    for (const k of named) assert.ok(known.includes(k), `${type}.${k} is in the README but not in the schema`);
    // transcript and maxTranscriptChars are described once, above the five sections. "type" is the section itself.
    const common = ["type", "transcript", "maxTranscriptChars"];
    for (const k of known) assert.ok(named.includes(k) || common.includes(k) || (type === "hermes" && ["body", "headers", "resolve", "timeoutSeconds"].includes(k)), `${type}.${k} is in the schema but not in the README's table`);
  }
});
