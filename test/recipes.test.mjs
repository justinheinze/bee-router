// The docs are run, not only read: code in the recipes is taken out of the Markdown and used here,
// and every piece of config the docs show goes through the same check a real config does.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { normalize, inspect } from "../src/config.mjs";
import { adapterFor, ADAPTER_TYPES } from "../src/destinations/index.mjs";
import { conversationEnvelope } from "../src/envelope.mjs";
import { decide } from "../src/rules.mjs";
import { createClassifier } from "../src/classify.mjs";
import { signatureHeaders } from "../src/sign.mjs";
import { ROOT, tmp, readFileSync, writeFileSync, rmSync, join } from "../test-support/helpers.mjs";
import { DOCS, blocks, prose, anchors, parseExample, read } from "../test-support/docs.mjs";

const sampleConversation = () => JSON.parse(readFileSync(join(ROOT, "samples", "conversation.json"), "utf8")).conversation;
const exampleConfig = (name) => JSON.parse(readFileSync(join(ROOT, "examples", `${name}.json`), "utf8"));

// ---------------------------------------------------------------- Google Drive

/** Just enough of Google Apps Script for the recipe's script to run: Docs, Drive folders, properties. */
function appsScript() {
  const props = new Map(), docs = new Map(), folders = new Map();
  let n = 0;
  const paragraph = (text = "") => {
    const p = {
      text, heading: "NORMAL", list: false, bold: null,
      setText(t) { p.text = t; return p; },
      setHeading(h) { p.heading = h; return p; },
      setGlyphType() { return p; },
      editAsText() {
        const t = { setItalic: () => t, setForegroundColor: () => t, setBold(from, to) { p.bold = [from, to]; return t; } };
        return t;
      },
    };
    return p;
  };
  const body = () => {
    const b = {
      paragraphs: [paragraph()],
      getParagraphs: () => b.paragraphs,
      appendParagraph(t) { const p = paragraph(t); b.paragraphs.push(p); return p; },
      appendListItem(t) { const p = paragraph(t); p.list = true; b.paragraphs.push(p); return p; },
      clear() { b.paragraphs = [paragraph()]; return b; },
    };
    return b;
  };
  const folder = (name, parent = null) => {
    const f = {
      id: `folder-${++n}`, name, parent, children: [],
      getId: () => f.id, getUrl: () => `https://drive.example/folders/${f.id}`, isTrashed: () => false,
      getFoldersByName(wanted) {
        const found = f.children.filter((c) => c.name === wanted);
        let i = 0;
        return { hasNext: () => i < found.length, next: () => found[i++] };
      },
      createFolder(called) { const c = folder(called, f); f.children.push(c); return c; },
    };
    folders.set(f.id, f);
    return f;
  };
  const root = folder("My Drive");
  const must = (map, id, what) => { if (!map.has(id)) throw new Error(`no ${what} ${id}`); return map.get(id); };
  const asDoc = (d) => ({ getId: () => d.id, getBody: () => d.body, saveAndClose() { d.saved++; } });
  const asFile = (d) => ({ isTrashed: () => d.trashed, setTrashed(v) { d.trashed = Boolean(v); }, getUrl: () => `https://docs.example/d/${d.id}`, setName(t) { d.title = t; }, moveTo(f) { d.folder = f; } });
  const globals = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty(k, v) { props.set(k, v); }, deleteProperty(k) { props.delete(k); } }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: (text) => ({ text, setMimeType() { return this; } }) },
    DocumentApp: {
      ParagraphHeading: { TITLE: "TITLE", HEADING2: "HEADING2", NORMAL: "NORMAL" },
      GlyphType: { BULLET: "BULLET" },
      create(title) {
        const d = { id: `doc-${++n}`, title, folder: root, trashed: false, saved: 0, body: body() };
        docs.set(d.id, d);
        return asDoc(d);
      },
      openById: (id) => asDoc(must(docs, id, "document")),
    },
    DriveApp: {
      getRootFolder: () => root,
      getFolderById: (id) => must(folders, id, "folder"),
      getFileById: (id) => asFile(must(docs, id, "file")),
    },
  };
  return { globals, docs, root };
}

const PLACEHOLDER = "PUT-A-LONG-RANDOM-TOKEN-HERE";

/** The script from the recipe, running against the pretend Google. token: null leaves the placeholder in. */
function driveScript({ token = "f3a9".repeat(10) } = {}) {
  const scripts = blocks(join("recipes", "google-drive.md")).filter((b) => b.lang === "js");
  assert.equal(scripts.length, 1, "the recipe has one script");
  assert.ok(scripts[0].code.includes(PLACEHOLDER), "the script ships with a placeholder for the token");
  const google = appsScript();
  const context = vm.createContext({ ...google.globals });
  vm.runInContext(token ? scripts[0].code.replace(PLACEHOLDER, token) : scripts[0].code, context);
  const post = (request) => JSON.parse(context.doPost({ postData: { contents: typeof request === "string" ? request : JSON.stringify(request) } }).text);
  return { ...google, post, token };
}

/** What the router would post for the sample conversation, with the example config's Drive destination. */
async function driveRequest(token, { resend = false } = {}) {
  const cfg = normalize({ ...exampleConfig("work-and-personal"), timeZone: "America/Chicago" });
  const c = sampleConversation();
  const webhook = adapterFor("webhook");
  const d = { ...cfg.destinations.drive, name: "drive" };
  const vars = { DRIVE_WEBAPP_URL: "https://script.example/macros/s/abc/exec", DRIVE_TOKEN: token };
  const env = conversationEnvelope(c, await decide(c, { cfg }), cfg, { destination: "drive", resend, options: webhook.options(d) });
  const request = webhook.preview(d, env, { env: (name) => vars[name], secrets: new Set(), version: "test" });
  assert.equal(request.url, vars.DRIVE_WEBAPP_URL);
  return JSON.parse(request.body);
}

test("google-drive.md: the destination in the recipe is the one in the example config", () => {
  const shown = blocks(join("recipes", "google-drive.md")).filter((b) => b.lang === "json").map((b) => parseExample(b.code)).find((v) => v.drive);
  assert.deepEqual(shown.drive, exampleConfig("work-and-personal").destinations.drive);
});

test("a preset writes the destination its recipe shows, and the recipe says how to add it and how to set what it needs", async () => {
  const { upsertDestination } = await import("../src/setup.mjs");
  const raw = { destinations: { notes: { type: "file", dir: "notes" } } };
  // [the recipe, the destination's name there, the preset, its answers, the private values it then asks for]
  for (const [recipe, name, preset, values, needs] of [
    ["google-drive.md", "drive", "google-docs", {}, ["DRIVE_WEBAPP_URL", "DRIVE_TOKEN"]],
    ["hermes.md", "hermes", "hermes", {}, ["HERMES_WEBHOOK_SECRET"]],
    ["agent.md", "agent", "claude-code", {}, []],
    ["notes.md", "vault", "notes", { dir: "~/Obsidian/Bee", subfolder: "{{type}}" }, []],
  ]) {
    const doc = join("recipes", recipe);
    const made = upsertDestination(raw, normalize(raw), { name, preset, values });
    const shown = blocks(doc).filter((b) => b.lang === "json").map((b) => parseExample(b.code)).map((v) => v[name] ?? v.destinations?.[name]).filter(Boolean);
    assert.ok(shown.some((d) => JSON.stringify(d) === JSON.stringify(made.draft.destinations[name])), `${recipe}: the ${preset} preset writes the ${name} it shows`);
    assert.deepEqual(made.needs, needs, recipe);
    const text = read(doc);
    assert.ok(text.includes(`bee-router destination add ${name} --preset ${preset}`), `${recipe} says how to add ${name}`);
    for (const need of needs) assert.ok(text.includes(`\`${need}\``), `${recipe} names ${need}`);
  }
  // The two values a Google Docs destination waits for are the ones people ask how to set.
  for (const need of ["DRIVE_WEBAPP_URL", "DRIVE_TOKEN"]) assert.ok(read(join("recipes", "google-drive.md")).includes(`bee-router secret set ${need}`), need);
});

test("google-drive.md: the script won't run with the token from the instructions, and answers only its own token", () => {
  assert.deepEqual(driveScript({ token: null }).post({ ping: true, token: PLACEHOLDER }), { ok: false, error: "set a long random TOKEN in the script first" });
  assert.deepEqual(driveScript({ token: "short" }).post({ ping: true, token: "short" }), { ok: false, error: "set a long random TOKEN in the script first" });
  const s = driveScript();
  assert.deepEqual(s.post("not json"), { ok: false, error: "not JSON" });
  assert.deepEqual(s.post({ ping: true }), { ok: false, error: "unauthorized" });
  assert.deepEqual(s.post({ ping: true, token: "wrong" }), { ok: false, error: "unauthorized" });
  assert.deepEqual(s.post({ token: s.token }), { ok: false, error: "missing id" });
  assert.equal(s.docs.size, 0);
  // The ping `bee-router check` sends: answers with the folder, which it makes on first use.
  const ping = s.post({ ping: true, token: s.token });
  assert.equal(ping.ok, true);
  assert.match(ping.folder, /^https:\/\/drive\.example\/folders\//);
  assert.deepEqual(s.root.children.map((f) => f.name), ["Bee conversations"]);
});

test("google-drive.md: a conversation becomes one Doc, a retry finds it, and a resend rewrites it in place", async () => {
  const s = driveScript();
  const request = await driveRequest(s.token);
  assert.equal(request.force, false);

  const first = s.post(request);
  assert.deepEqual(Object.keys(first), ["ok", "url"]);
  assert.equal(first.ok, true);
  const [doc] = [...s.docs.values()];
  assert.equal(doc.title, "Prospect · 2027-02-07 · Booth chat with Northwind Logistics about a dispatcher pilot");
  assert.equal(first.url, `https://docs.example/d/${doc.id}`);
  // During a schedule the Doc goes into a folder named after it, inside the one folder the script owns.
  assert.equal(doc.folder.name, "Trade Expo 2027");
  assert.equal(doc.folder.parent.name, "Bee conversations");
  assert.equal(doc.saved, 1);

  const ps = doc.body.paragraphs;
  assert.deepEqual([ps[0].text, ps[0].heading], [doc.title, "TITLE"]);
  assert.match(ps[1].text, /^Sun, Feb 7, 2027, 10:10 AM · 6 min · Riverside Convention Center, 100 Harbor Way, Springfield · during Trade Expo 2027 \(likely prospect\) · recorded with Bee \(conversation 9001\)$/);
  const headings = ps.filter((p) => p.heading === "HEADING2").map((p) => p.text);
  assert.deepEqual(headings, ["Prospect & Context", "Summary", "Transcript"]);
  const type = ps.find((p) => p.text.startsWith("Type: "));
  assert.deepEqual([type.text, type.list, type.bold], ["Type: Likely prospect (recorded during Trade Expo 2027)", true, [0, 5]]);
  assert.ok(ps.some((p) => p.list && p.text === "Asked for pricing for forty seats by Friday"), "a bullet of the summary");
  const line = ps.find((p) => p.text.startsWith("Sam: Hey, thanks"));
  assert.deepEqual([line.text, line.bold], ["Sam: Hey, thanks for stopping by the booth. What brings you over?", [0, 4]]);
  assert.ok(ps.some((p) => p.text.startsWith("Unknown: Hi, I'm Dana Ruiz")), "a voice Bee didn't recognise is written as Unknown");
  assert.ok(ps.every((p) => p.text), "no empty paragraph is left at the top");
  const before = ps.map((p) => p.text);

  // The same delivery again (a retry after a lost answer): the Doc that is there, untouched.
  assert.deepEqual(s.post(request), { ok: true, url: first.url, existed: true });
  assert.equal(s.docs.size, 1);
  assert.equal(doc.saved, 1);

  // Sent again from the console: the same Doc, written afresh.
  const again = await driveRequest(s.token, { resend: true });
  assert.equal(again.force, true);
  assert.deepEqual(s.post({ ...again, title: "A better title" }), { ok: true, url: first.url, updated: true });
  assert.equal(s.docs.size, 1);
  assert.equal(doc.title, "A better title");
  assert.equal(doc.saved, 2);
  assert.deepEqual(doc.body.paragraphs.map((p) => p.text), before);

  // A Doc someone put in the trash is made again.
  doc.trashed = true;
  const remade = s.post(request);
  assert.equal(remade.ok, true);
  assert.notEqual(remade.url, first.url);
  assert.equal(s.docs.size, 2);

  // Another conversation outside any schedule lands in the main folder, with nothing for the id to climb out with.
  const plain = s.post({ token: s.token, id: "../../9002", title: "Another", blocks: [{ type: "title", text: "Another" }], subfolder: null, force: false });
  assert.equal(plain.ok, true);
  assert.equal([...s.docs.values()].at(-1).folder.name, "Bee conversations");
  assert.deepEqual(s.post({ token: s.token, id: "9002", title: "Another", blocks: [] }), { ok: true, url: plain.url, existed: true });

  // Delete moves the Doc to Drive Trash and forgets its mapping.
  const trashedDoc = [...s.docs.values()].at(-1);
  assert.equal(trashedDoc.trashed, false);
  assert.deepEqual(s.post({ delete: true, token: s.token, id: "9002" }), { ok: true, deleted: true });
  assert.equal(trashedDoc.trashed, true);
  assert.deepEqual(s.post({ delete: true, token: s.token, id: "9002" }), { ok: true, deleted: false });
});

// ---------------------------------------------------------------- checking a signature

test("webhooks.md: the receiver's check accepts what the router signs, and nothing else", async (t) => {
  const dir = tmp();
  try {
    const shown = blocks(join("recipes", "webhooks.md"));
    const secret = "a-long-shared-secret";
    const body = JSON.stringify({ id: "9001", title: "Über die Brücke ✓" });
    const header = signatureHeaders({ secret }, { body, id: "conversation-9001:hook:1" })["X-Bee-Router-Signature"];
    assert.match(header, /^sha256=[0-9a-f]{64}$/);

    const js = shown.find((b) => b.lang === "js" && b.code.includes("isFromBeeRouter"));
    writeFileSync(join(dir, "verify.mjs"), `${js.code}\nexport { isFromBeeRouter };\n`);
    const { isFromBeeRouter } = await import(pathToFileURL(join(dir, "verify.mjs")).href);
    assert.equal(isFromBeeRouter(Buffer.from(body), header, secret), true);
    assert.equal(isFromBeeRouter(Buffer.from(`${body} `), header, secret), false);
    assert.equal(isFromBeeRouter(Buffer.from(body), header, "another-secret"), false);
    assert.equal(isFromBeeRouter(Buffer.from(body), undefined, secret), false);
    assert.equal(isFromBeeRouter(Buffer.from(body), "sha256=00", secret), false);

    const py = shown.find((b) => b.lang === "python" && b.code.includes("is_from_bee_router"));
    assert.ok(py, "the recipe shows the check in Python too");
    if (spawnSync("python3", ["--version"]).status !== 0) { t.diagnostic("python3 isn't installed here: the Python example wasn't run"); return; }
    writeFileSync(join(dir, "body.json"), body);
    writeFileSync(join(dir, "changed.json"), `${body} `);
    writeFileSync(join(dir, "verify.py"), `${py.code}\n\nimport sys\nprint(is_from_bee_router(open(sys.argv[1], "rb").read(), sys.argv[2], sys.argv[3]))\n`);
    const ask = (file, sig, key) => {
      const r = spawnSync("python3", ["-I", join(dir, "verify.py"), join(dir, file), sig, key], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    assert.equal(ask("body.json", header, secret), "True");
    assert.equal(ask("changed.json", header, secret), "False");
    assert.equal(ask("body.json", header, "another-secret"), "False");
    assert.equal(ask("body.json", "", secret), "False");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- a classifier of your own

test("classifier.md: the example program answers both questions the way the router reads them", async () => {
  const dir = tmp();
  try {
    const shown = blocks(join("recipes", "classifier.md"));
    const program = shown.find((b) => b.lang === "js" && b.code.includes("classify.mjs"));
    writeFileSync(join(dir, "classify.mjs"), `${program.code}\n`);
    const classifier = shown.filter((b) => b.lang === "json").map((b) => parseExample(b.code)).find((v) => v.classifier?.type === "command").classifier;
    assert.deepEqual(classifier.run, ["node", "classify.mjs"]);
    const cfg = normalize({
      destinations: { docs: { type: "file", dir: "docs" }, agent: { type: "file", dir: "agent" } },
      routes: { Work: { to: "docs" }, Personal: { to: "agent" } },
      rules: { fallback: "Personal", classifier },
    });
    assert.deepEqual(inspect(cfg).errors, []);
    const cl = createClassifier(() => cfg, { cwd: dir });   // run in the config's folder, as the router does
    const c = sampleConversation();
    const about = (short_summary, summary) => ({ ...c, short_summary, summary });

    assert.deepEqual(await cl.route(c), { route: "Work", confident: true });
    assert.deepEqual(await cl.route(about("Birthday plans", "Who brings what to the birthday dinner on Saturday.")), { route: "Personal", confident: true });
    assert.deepEqual(await cl.route(about("A walk", "Talked about the weather.")), { route: "Nothing", confident: false });
    assert.deepEqual(await cl.noise(c, "Trade Expo 2027"), { noise: false, confident: true });
    assert.deepEqual(await cl.noise(about("A television", "A television in the background."), "Trade Expo 2027"), { noise: true, confident: true });

    // Through the rules: the reason names who made the call, and "can't tell" lands on the fallback.
    const placed = await decide(c, { cfg, classifier: cl });
    assert.deepEqual([placed.route, placed.why], ["Work", "the keyword script's call"]);
    const unsure = await decide(about("A walk", "Talked about the weather."), { cfg, classifier: cl });
    assert.deepEqual([unsure.route, unsure.why], ["Personal", "the keyword script wasn't sure"]);

    // The question shown in the recipe is the question the program is sent.
    const shownQuestion = shown.filter((b) => b.lang === "json").map((b) => parseExample(b.code)).find((v) => v.question);
    const { commandQuestion } = await import("../src/classify.mjs");
    const real = commandQuestion("route", c, { ...cfg, timeZone: "America/Chicago" }, {});
    assert.deepEqual(Object.keys(shownQuestion), Object.keys(real));
    assert.deepEqual(Object.keys(shownQuestion.conversation), Object.keys(real.conversation));
    for (const k of ["id", "title", "when", "started_at", "minutes", "address", "place_hint"]) assert.deepEqual(shownQuestion.conversation[k], real.conversation[k], k);
    assert.equal(shownQuestion.nothing, real.nothing);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- every config example in the docs

const CONFIG_KEYS = ["about", "timeZone", "destinations", "routes", "kinds", "rules", "delivery", "alerts", "console", "bee", "dataDir"];
const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);
const list = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** A piece of config from the docs, with stand-ins for what the piece refers to but doesn't show. */
function asConfig(piece) {
  const c = structuredClone(piece);
  const whole = isObject(c.destinations) && isObject(c.routes);
  const standIn = () => ({ type: "webhook", url: "https://example.com/hook" });
  c.destinations = isObject(c.destinations) ? c.destinations : {};
  const alertsTo = list(c.alerts?.to);
  for (const r of Object.values(c.routes ?? {})) {
    for (const t of list(isObject(r) ? r.to : r)) c.destinations[typeof t === "string" ? t : t.destination] ??= standIn();
  }
  for (const name of alertsTo) c.destinations[name] ??= standIn();
  if (!Object.keys(c.destinations).some((name) => !alertsTo.includes(name))) c.destinations["stand-in"] = standIn();
  if (!isObject(c.routes)) {
    const named = new Set();
    for (const t of c.rules?.tags ?? []) if (t.route) named.add(t.route);
    for (const s of [...(c.rules?.schedules ?? []), ...(c.rules?.places ?? []), ...(c.console?.quick ?? [])]) named.add(s.route);
    if (c.rules?.fallback) named.add(c.rules.fallback);
    const first = Object.keys(c.destinations).find((name) => !alertsTo.includes(name));
    if (named.size) c.routes = Object.fromEntries([...named].map((name) => [name, { to: first }]));
  }
  // A piece that shows two routes and no rules isn't missing a fallback: the piece just isn't about that.
  if (!whole && !(isObject(c.rules) && "fallback" in c.rules)) c.rules = { ...(c.rules ?? {}), fallback: null };
  return c;
}

test("every JSON example in the docs is valid JSON, and every piece of config among them passes the config check", () => {
  const counted = { config: 0, destinations: 0 };
  for (const doc of DOCS) {
    for (const b of blocks(doc).filter((x) => x.lang === "json")) {
      const where = `${doc}:${b.line}`;
      let v;
      try { v = parseExample(b.code); } catch (e) { assert.fail(`${where}: not valid JSON (${e.message})`); }
      if (!isObject(v) || "event" in v || "question" in v || "mcpServers" in v) continue;   // a payload, a question, another tool's file
      if ("classifier" in v) v = { rules: { classifier: v.classifier } };
      if (CONFIG_KEYS.some((k) => k in v)) {
        const unknown = Object.keys(v).filter((k) => !CONFIG_KEYS.includes(k) && !k.startsWith("$"));
        assert.deepEqual(unknown, [], `${where}: not part of a config`);
        assert.deepEqual(inspect(normalize(asConfig(v))).errors, [], where);
        counted.config++;
        continue;
      }
      for (const [name, d] of Object.entries(v)) {
        if (!isObject(d) || typeof d.type !== "string") continue;
        assert.ok(ADAPTER_TYPES.includes(d.type), `${where}: ${name} has the type "${d.type}", which isn't a kind of destination`);
        assert.doesNotThrow(() => adapterFor(d.type).validate({ ...d, name }, `destinations.${name}`), `${where}: ${name}`);
        counted.destinations++;
      }
    }
  }
  // If these drop to nothing, the test has stopped looking.
  assert.ok(counted.config >= 10, `${counted.config} pieces of config were checked`);
  assert.ok(counted.destinations >= 15, `${counted.destinations} destinations were checked`);
});

test("links in the docs lead somewhere", () => {
  let followed = 0;
  for (const doc of DOCS) {
    for (const m of prose(doc).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [file, anchor] = target.split("#");
      const path = file ? resolve(dirname(join(ROOT, doc)), file) : join(ROOT, doc);
      assert.ok(existsSync(path), `${doc}: the link to ${target} leads to no file`);
      if (anchor) {
        const to = path.slice(ROOT.length + 1);
        assert.ok(anchors(to).has(anchor), `${doc}: ${target} names no heading in ${to}`);
      }
      followed++;
    }
  }
  assert.ok(followed >= 15, `${followed} links were followed`);
});

test("the README lists every example, every recipe and every command", async () => {
  const { readdirSync } = await import("node:fs");
  const { main } = await import("../src/cli.mjs");
  const readme = prose("README.md");
  const help = [];
  assert.equal(await main(["help"], { out: (line = "") => help.push(line), err: () => {} }), 0);
  const commands = help.join("\n").split("\n").map((l) => l.match(/^ {2}([a-z][a-z-]+)(?= )/)?.[1]).filter(Boolean);
  assert.ok(commands.length >= 9, `the help lists ${commands.join(", ")}`);
  const whole = readFileSync(join(ROOT, "README.md"), "utf8");
  for (const command of commands) assert.match(whole, new RegExp(`^bee-router \\[?${command}\\b`, "m"), `the README shows "bee-router ${command}"`);
  const examples = readdirSync(join(ROOT, "examples")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  const listed = [...readme.matchAll(/^\| `([a-z-]+)` \| /gm)].map((m) => m[1]).filter((name) => examples.includes(name)).sort();
  assert.deepEqual(listed, examples);
  for (const doc of DOCS.slice(1)) assert.ok(readme.includes(`(${doc})`), `the README links to ${doc}`);
});

test("only tests sit where a bare `node --test` looks, so it runs what `npm test` runs", () => {
  // What Node takes for a test when it is given no files: anything under a folder named test,
  // and any file named like one (x.test.js, x-test.js, x_test.js, test-x.js, test.js).
  const found = [];
  const walk = (dir, rel) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!(rel === "" && [".git", "node_modules", "data"].includes(e.name))) walk(join(dir, e.name), path);
        continue;
      }
      if (!/\.[cm]?[jt]s$/.test(e.name)) continue;
      const underTest = path.split("/").slice(0, -1).includes("test");
      if (underTest || /[.\-_]test\.[cm]?[jt]s$/.test(e.name) || /^test-/.test(e.name) || /^test\.[cm]?[jt]s$/.test(e.name)) found.push(path);
    }
  };
  walk(ROOT, "");
  assert.ok(found.length >= 15, "the tests themselves are found");
  assert.deepEqual(found.filter((p) => !/^test\/[^/]+\.test\.mjs$/.test(p)), [],
    "something that isn't a test would be run as one (a server that never exits hangs the run): helpers and fixtures belong in test-support/");
  assert.equal(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).scripts.test, "node --test test/*.test.mjs");
});
