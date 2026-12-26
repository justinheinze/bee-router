// The changes the console's forms, the command line and the MCP tools all ask for, and the words
// they are described in. Every name and address here is made up.

import test from "node:test";
import assert from "node:assert/strict";
import { statSync, symlinkSync, lstatSync } from "node:fs";
import {
  catalog, settingName, upsertDestination, removeDestination, upsertRoute, removeRoute,
  review, stage, summarize, overview, tryRoute, ownersPart, DESTINATION_TYPES,
} from "../src/setup.mjs";
import { normalize, inspect, saveSettings, settingsFrom } from "../src/config.mjs";
import { schema, check } from "../src/schema.mjs";
import { setEnvValue, parseEnvFile, references } from "../src/template.mjs";
import { sampleRaw, tmp, join, writeFileSync, readFileSync, rmSync, T0, EXPO } from "../test-support/helpers.mjs";

const starter = () => ({ destinations: { notes: { type: "file", dir: "~/bee-notes" } } });
/** A change is good when the whole config still passes everything `bee-router check` looks at. */
const sound = (draft) => {
  assert.deepEqual(check(draft, schema), []);
  assert.deepEqual(inspect(normalize(draft)).errors, []);
  return draft;
};
const add = (raw, spec, options) => upsertDestination(raw, normalize(raw), spec, options);

// ---------------------------------------------------------------- what a destination can be

test("the catalog travels as JSON, and every preset builds a destination the config accepts", () => {
  const c = catalog();
  assert.deepEqual(JSON.parse(JSON.stringify(c)), c);
  assert.deepEqual(Object.keys(c.types), ["file", "webhook", "command", "mcp", "hermes"]);
  assert.ok(c.presets.length >= 8);

  // What a person would type into each preset's form. Private ones are left to the values file.
  const typed = {
    notes: { dir: "~/Notes/Bee", subfolder: "{{route}}" },
    "google-docs": { url: "https://script.example.com/macros/s/abc/exec", token: "made-up-token" },
    webhook: { url: "https://hooks.example.com/catch/1", shape: "flat" },
    "claude-code": {},
    hermes: { secret: "made-up-secret" },
    "mcp-tool": { command: "node\n~/tools/tasks/server.js", tool: "create_task" },
    program: { run: "~/bin/file-it.sh\n--quiet" },
    phone: { topic: "made-up-topic" },
    chat: { url: "https://hooks.example.com/services/1", app: "discord" },
  };
  for (const preset of c.presets) {
    assert.ok(typed[preset.id], `${preset.id} has an example here`);
    for (const f of preset.fields) assert.equal(typeof f.label, "string");
    const first = { destinations: { first: { type: "file", dir: "~/first" } } };
    const { draft, secrets, needs } = add(first, { name: preset.name, preset: preset.id, values: typed[preset.id], ...(preset.alerts ? {} : { routes: ["Everything"] }) });
    sound(draft);
    const built = draft.destinations[preset.name];
    assert.equal(built.type, preset.type);
    assert.deepEqual(needs, []);
    // Nothing private is in the config: only the name it is kept under.
    const text = JSON.stringify(draft);
    for (const value of Object.values(secrets)) assert.ok(!text.includes(value), `${preset.id} keeps ${value} out of the config`);
    assert.deepEqual([...references(built).settings].sort(), Object.keys(secrets).sort());
    if (preset.alerts) assert.equal(draft.alerts.to, preset.name);
  }
});

test("every setting a form asks for by name is one the schema knows for that type", () => {
  for (const [type, t] of Object.entries(DESTINATION_TYPES)) {
    const known = Object.keys(schema.definitions[type].properties);
    for (const f of t.fields) assert.ok(known.includes(f.key), `${type}.${f.key}`);
    assert.ok(t.fields.some((f) => f.required), `${type} asks for something`);
  }
});

test("a private value is kept under the destination's name and what it is", () => {
  assert.equal(settingName("drive", "TOKEN"), "DRIVE_TOKEN");
  assert.equal(settingName("work docs.2", "WEBAPP_URL"), "WORK_DOCS_2_WEBAPP_URL");
  assert.equal(settingName("2nd", "URL"), "DEST_2ND_URL");
  // Never one of Worker Bee's own settings, which say who owns the console.
  assert.equal(settingName("bee-router", "TAILSCALE_LOGIN"), "DEST_BEE_ROUTER_TAILSCALE_LOGIN");
  assert.equal(settingName("drive", "TOKEN", new Set(["DRIVE_TOKEN", "DRIVE_TOKEN_2"])), "DRIVE_TOKEN_3");
});

// ---------------------------------------------------------------- destinations

test("adding from a preset: the address goes to the values file, the config gets its name", () => {
  const { draft, secrets, needs, name } = add(starter(), {
    name: "drive", preset: "google-docs", routes: ["Everything"],
    values: { url: " https://script.example.com/macros/s/abc/exec ", token: "made-up-token" },
  });
  assert.equal(name, "drive");
  assert.deepEqual(secrets, { DRIVE_WEBAPP_URL: "https://script.example.com/macros/s/abc/exec", DRIVE_TOKEN: "made-up-token" });
  assert.deepEqual(needs, []);
  assert.equal(draft.destinations.drive.url, "${DRIVE_WEBAPP_URL}");
  assert.equal(draft.destinations.drive.body.token, "${DRIVE_TOKEN}");
  assert.equal(draft.destinations.drive.delete.body.token, "${DRIVE_TOKEN}");
  // The starter left its routes out. They are written down, and the new one joins the old.
  assert.deepEqual(draft.routes, { Everything: { to: ["notes", "drive"] } });
  sound(draft);

  // Left empty, it is still added: what is missing is named, to be set later.
  const later = add(starter(), { name: "drive", preset: "google-docs", values: {} });
  assert.deepEqual(later.needs, ["DRIVE_WEBAPP_URL", "DRIVE_TOKEN"]);
  assert.deepEqual(later.secrets, {});
  sound(later.draft);
});

test("an agent can add a destination but is never handed a private value", () => {
  const agent = { takeSecrets: false };
  assert.throws(() => add(starter(), { name: "drive", preset: "google-docs", values: { url: "https://script.example.com/x", token: "t" } }, agent),
    /private value.*DRIVE_WEBAPP_URL/s);
  assert.throws(() => add(starter(), { name: "notes", set: { dir: "~/x" }, secrets: { A: "b" } }, agent), /Private values aren't passed here/);
  const { draft, needs, secrets } = add(starter(), { name: "drive", preset: "google-docs", values: {} }, agent);
  assert.deepEqual(needs, ["DRIVE_WEBAPP_URL", "DRIVE_TOKEN"]);
  assert.deepEqual(secrets, {});
  sound(draft);
});

test("two destinations from the same preset keep their values apart", () => {
  const first = add(starter(), { name: "hook", preset: "webhook", values: { url: "https://a.example.com/1" } });
  const second = add(first.draft, { name: "hook 2", preset: "webhook", values: { url: "https://b.example.com/2" } });
  assert.deepEqual(Object.keys(first.secrets), ["HOOK_URL"]);
  assert.deepEqual(Object.keys(second.secrets), ["HOOK_2_URL"]);
  // A name that would land on another destination's value gets a number.
  const clash = add({ destinations: { a: { type: "webhook", url: "${HOOK_URL}" } } }, { name: "hook", preset: "webhook", values: { url: "https://c.example.com/3" } });
  assert.deepEqual(Object.keys(clash.secrets), ["HOOK_URL_2"]);
  assert.equal(clash.draft.destinations.hook.url, "${HOOK_URL_2}");
});

test("a preset asks for what it needs, in words", () => {
  assert.throws(() => add(starter(), { name: "notes2", preset: "notes", values: {} }), /Folder: this one is needed/);
  assert.throws(() => add(starter(), { name: "x", preset: "nope", values: {} }), /no preset "nope".*notes, google-docs/s);
  assert.throws(() => add(starter(), { name: "x", preset: "notes", values: { dir: "~/n", colour: "red" } }), /doesn't ask for colour.*dir, subfolder/s);
  assert.throws(() => add(starter(), { name: "x", preset: "webhook", values: { url: "https://x.example.com", shape: "round" } }), /Send: one of "full", "flat"/);
  assert.throws(() => add(starter(), { name: "notes", preset: "notes", values: { dir: "~/n" } }), /already a destination/);
  assert.throws(() => add(starter(), { name: "", preset: "notes", values: { dir: "~/n" } }), /Give the destination a name/);
  assert.throws(() => add(starter(), { name: "a/b", preset: "notes", values: { dir: "~/n" } }), /letters, digits, spaces/);
  assert.throws(() => add(starter(), { name: "new" }), /say what it is: a preset/);
  // A program is a list: one argument on each line, or JSON when an argument is empty or has line breaks.
  const lines = add(starter(), { name: "p", preset: "program", values: { run: "python3\n  ~/bin/file it.py  \n\n--quiet" } });
  assert.deepEqual(lines.draft.destinations.p.run, ["python3", "~/bin/file it.py", "--quiet"]);
  const json = add(starter(), { name: "p", preset: "program", values: { run: '["claude", "-p", "", "two\\nlines"]' } });
  assert.deepEqual(json.draft.destinations.p.run, ["claude", "-p", "", "two\nlines"]);
  assert.throws(() => add(starter(), { name: "p", preset: "program", values: { run: "[oops" } }), /starts like a JSON list/);
});

test("changing a destination: single settings, the whole of it, and which routes use it", () => {
  const raw = sampleRaw();
  const set = add(raw, { name: "docs", set: { timeoutSeconds: 20, headers: { "X-From": "bee" } }, unset: ["nothing-there"] });
  assert.deepEqual(set.draft.destinations.docs, { type: "webhook", url: "https://docs.example.com/hook", timeoutSeconds: 20, headers: { "X-From": "bee" } });
  const unset = add(set.draft, { name: "docs", unset: ["headers", "timeoutSeconds"] });
  assert.deepEqual(unset.draft.destinations.docs, raw.destinations.docs);
  const whole = add(raw, { name: "docs", destination: { type: "file", dir: "~/Docs" } });
  assert.deepEqual(whole.draft.destinations.docs, { type: "file", dir: "~/Docs" });
  assert.throws(() => add(raw, { name: "nope", set: { dir: "x" } }), /nope isn't one of your destinations \(docs, agent\)/);
  assert.throws(() => add(raw, { name: "docs", destination: { dir: "~/x" } }), /with its type/);

  // routes says exactly which routes send to it: in the ones named, out of the others.
  const both = add(raw, { name: "docs", routes: ["Work", "Personal"] });
  assert.equal(both.draft.routes.Work.to, "docs");
  assert.deepEqual(both.draft.routes.Personal.to, ["agent", "docs"]);
  assert.equal(both.draft.routes.Personal.description, raw.routes.Personal.description);
  sound(both.draft);
  const moved = add(both.draft, { name: "agent", routes: ["Work"] });
  assert.deepEqual(moved.draft.routes.Work.to, ["docs", "agent"]);
  assert.deepEqual(moved.draft.routes.Personal.to, ["docs"]);
  // A route is never left with nowhere to send.
  assert.throws(() => add(raw, { name: "docs", routes: [] }), /Work sends only to docs\. Give Work another destination first/);
  assert.throws(() => add(raw, { name: "docs", routes: ["Wrok"] }), /"Wrok" isn't one of your routes \(Work, Personal\)/);
  // A destination that is only for some kinds stays that way when it is left in a route.
  const kinds = structuredClone(raw);
  kinds.routes.Work.to = [{ destination: "docs", kinds: ["prospect"] }, "agent"];
  assert.deepEqual(add(kinds, { name: "docs", routes: ["Work"], set: { timeoutSeconds: 5 } }).draft.routes.Work.to, kinds.routes.Work.to);
});

test("alerts: a destination takes them or stops taking them", () => {
  const raw = sampleRaw();
  const on = add(raw, { name: "phone", preset: "phone", values: { topic: "made-up-topic" } });
  assert.equal(on.draft.alerts.to, "phone");
  assert.equal(on.draft.destinations.phone.url, "https://ntfy.sh/${PHONE_TOPIC}");
  // One made for alerts is in no route, so no conversation goes to it.
  assert.ok(!JSON.stringify(on.draft.routes).includes("phone"));
  sound(on.draft);
  const two = add(on.draft, { name: "chat", preset: "chat", values: { url: "https://hooks.example.com/services/1" } });
  assert.deepEqual(two.draft.alerts.to, ["phone", "chat"]);
  assert.equal(two.draft.destinations.chat.body.text, "*Worker Bee: {{title}}*\n{{body}}");
  const off = add(two.draft, { name: "phone", alerts: false });
  assert.equal(off.draft.alerts.to, "chat");
  const none = add(off.draft, { name: "chat", alerts: false });
  assert.equal(none.draft.alerts, undefined);
  const keeps = add({ ...raw, alerts: { to: "docs", afterMinutes: 5 } }, { name: "docs", alerts: false });
  assert.deepEqual(keeps.draft.alerts, { afterMinutes: 5 });
});

test("removing a destination: never by surprise, and never the last thing a route sends to", () => {
  const raw = sampleRaw();
  const cfg = normalize(raw);
  assert.throws(() => removeDestination(raw, cfg, { name: "docs" }), /docs is used by Work\. Take it out of it first, or remove it with detach/);
  assert.throws(() => removeDestination(raw, cfg, { name: "docs", detach: true }), /Work sends only to docs/);
  assert.throws(() => removeDestination(raw, cfg, { name: "nope" }), /nope isn't one of your destinations/);
  assert.throws(() => removeDestination(starter(), normalize(starter()), { name: "notes" }), /your only destination/);

  const both = add(raw, { name: "docs", routes: ["Work", "Personal"] }).draft;
  const withAlerts = { ...both, alerts: { to: ["agent"] } };
  const gone = removeDestination(withAlerts, normalize(withAlerts), { name: "agent", detach: true });
  assert.deepEqual(Object.keys(gone.draft.destinations), ["docs"]);
  assert.deepEqual(gone.draft.routes.Personal.to, ["docs"]);
  assert.equal(gone.draft.alerts, undefined);
  assert.deepEqual(gone.uses, { routes: ["Personal"], alerts: true, explicit: true });
  sound(gone.draft);

  // One that nothing uses goes without being asked twice.
  const spare = add(raw, { name: "spare", preset: "notes", values: { dir: "~/spare" } }).draft;
  assert.deepEqual(Object.keys(removeDestination(spare, normalize(spare), { name: "spare" }).draft.destinations), ["docs", "agent"]);
  // In a config that left its routes out, everything simply stops going there.
  const two = { destinations: { notes: { type: "file", dir: "~/a" }, more: { type: "file", dir: "~/b" } } };
  const one = removeDestination(two, normalize(two), { name: "more" }).draft;
  assert.deepEqual(one, { destinations: { notes: { type: "file", dir: "~/a" } } });
});

// ---------------------------------------------------------------- routes

test("renaming a route takes everything that named it along", () => {
  const raw = sampleRaw();
  raw.rules.places = [{ name: "Office", lat: 41.88, lng: -87.63, radiusMeters: 200, route: "Work", mode: "force" }];
  raw.rules.fallback = "Work";
  raw.console = { quick: [{ label: "Work", route: "Work" }, { label: "Prospects", route: "Work", kind: "prospect" }, { label: "Personal", route: "Personal" }] };
  const { draft, name } = upsertRoute(raw, normalize(raw), { name: "Work", renameTo: "Job", description: "The day job." });
  assert.equal(name, "Job");
  assert.deepEqual(Object.keys(draft.routes), ["Job", "Personal"]);   // in the same place
  assert.equal(draft.routes.Job.description, "The day job.");
  assert.equal(draft.routes.Job.to, "docs");
  assert.ok(!JSON.stringify(draft).includes('"Work"'));
  assert.equal(draft.rules.fallback, "Job");
  assert.deepEqual(draft.rules.tags.filter((t) => t.route === "Job").map((t) => t.phrases[0]), ["bee prospect", "bee work"]);
  assert.equal(draft.rules.schedules[0].route, "Job");
  assert.equal(draft.rules.places[0].route, "Job");
  assert.deepEqual(draft.console.quick.map((q) => [q.label, q.route]), [["Job", "Job"], ["Prospects", "Job"], ["Personal", "Personal"]]);
  sound(draft);

  // Said as what it is, once: not as one route removed and another added.
  assert.deepEqual(summarize(raw, draft), ["Renames the route Work to Job.", "Describes Job as: The day job."]);
  const more = upsertRoute(raw, normalize(raw), { name: "Personal", renameTo: "Home", tags: ["bee home"] }).draft;
  assert.deepEqual(summarize(raw, more), ["Renames the route Personal to Home.", "Saying “bee home” sends a conversation to Home."]);

  assert.throws(() => upsertRoute(raw, normalize(raw), { name: "Work", renameTo: "personal" }), /personal is already a route/);
  assert.throws(() => upsertRoute(raw, normalize(raw), { name: "Wrok", renameTo: "Job" }), /Wrok isn't one of your routes/);
  assert.throws(() => upsertRoute(raw, normalize(raw), { name: "Work", renameTo: "a/b" }), /A route's name is letters/);
});

test("the route a starter config never wrote down can be changed and can't be the only one removed", () => {
  const raw = starter();
  const described = upsertRoute(raw, normalize(raw), { name: "Everything", description: "All of it.", on: ["conversation", "todo"] });
  assert.deepEqual(described.draft.routes, { Everything: { to: ["notes"], description: "All of it.", on: ["conversation", "todo"] } });
  sound(described.draft);
  assert.throws(() => removeRoute(raw, normalize(raw), { name: "Everything" }), /Everything is your only route/);
  assert.throws(() => removeRoute(raw, normalize(raw), { name: "Nope" }), /Route "Nope" isn't defined/);
  // A second route beside it: the first keeps what it had and becomes where the unplaced go.
  const second = upsertRoute(raw, normalize(raw), { name: "Ideas", destination: { name: "ideas", type: "file", dir: "~/Ideas" }, tags: ["bee idea"] });
  assert.deepEqual(second.draft.routes.Everything, { to: ["notes"] });
  assert.equal(second.draft.rules.fallback, "Everything");
  sound(second.draft);
  const back = removeRoute(second.draft, normalize(second.draft), { name: "Ideas", removeUnusedDestinations: true });
  assert.deepEqual(Object.keys(back.draft.destinations), ["notes"]);
  assert.deepEqual(back.draft.rules.tags, []);
  sound(back.draft);
});

// ---------------------------------------------------------------- checking a change, and saying what it does

test("a change is checked the way the config is, and what it can't touch stays untouched", () => {
  const raw = sampleRaw();
  const cfg = normalize(raw);
  const ok = review(raw, cfg, add(raw, { name: "docs", set: { url: "${DOCS_URL}" } }).draft, (n) => (n === "DOCS_URL" ? "x" : undefined));
  assert.deepEqual(ok.changes.map((c) => c.path), [["destinations", "docs", "url"]]);
  assert.ok(ok.warnings.includes("Destination changes also affect queued deliveries. Check addresses, programs and file paths."));
  assert.ok(!ok.warnings.some((w) => w.includes("is missing")));
  const missing = review(raw, cfg, add(raw, { name: "docs", set: { url: "${DOCS_URL}" } }).draft);
  assert.ok(missing.warnings.includes("DOCS_URL is missing. Deliveries that need it will wait."));

  assert.throws(() => review(raw, cfg, { ...raw, destinations: {} }), /destinations/);
  assert.throws(() => review(raw, cfg, { ...raw, colour: "red" }), /colour/);
  assert.throws(() => review(raw, cfg, add(raw, { name: "docs", set: { colour: "red" } }).draft), /colour/);
  assert.throws(() => review(raw, cfg, { ...raw, alerts: { to: "nobody" } }), /"nobody" isn't one of your destinations/);
  for (const change of [{ dataDir: "elsewhere" }, { bee: { command: "other-bee" } }, { console: { port: 5000 } }, { console: { host: "0.0.0.0" } }, { console: { allowHosts: ["evil.example"] } }]) {
    assert.throws(() => review(raw, cfg, { ...raw, ...change }), /on disk and restart Worker Bee/);
  }
  assert.throws(() => review(raw, cfg, []), /JSON object/);
});

test("what an agent that may save saves by itself is how conversations are sorted, and nothing else", () => {
  const raw = sampleRaw();
  const draft = (change) => { const d = structuredClone(raw); change(d); return d; };
  assert.deepEqual(ownersPart(raw, raw), []);
  // Sorting: routes, the rules, the classifier's model, the words about you, the quick buttons that name a route.
  assert.deepEqual(ownersPart(raw, draft((d) => {
    d.routes.Ideas = { to: "docs" };
    delete d.routes.Personal;
    d.rules.tags = [{ phrases: ["bee idea"], route: "Ideas" }];
    d.rules.schedules = [];
    d.rules.places = [];
    d.rules.fallback = "Ideas";
    d.rules.minWords = 5;
    d.rules.tagWindowWords = 20;
    d.rules.classifier = { ...d.rules.classifier, model: "opus" };
    d.about = "Someone else.";
    d.console = { quick: [{ label: "Ideas", route: "Ideas" }] };
  })), []);
  // Where things are sent, what Worker Bee runs, and every other setting: the owner's, each by name.
  assert.deepEqual(ownersPart(raw, draft((d) => {
    d.destinations.docs.url = "https://elsewhere.example.com";
    d.destinations.more = { type: "file", dir: "more" };
    delete d.destinations.agent;
    d.rules.classifier = { type: "command", run: ["x"], model: "opus" };
    d.rules.tags = [];
    d.kinds.extra = { label: "Extra" };
    d.alerts = { to: "docs" };
    d.delivery = { maxAttempts: 9 };
    d.bee = { pollSeconds: 30 };
    d.timeZone = "Europe/Berlin";
    d.console = { url: "https://elsewhere.example.com", quick: [] };
    d.dataDir = "/tmp/x";
  })), ["timeZone", "destinations.docs", "destinations.agent", "destinations.more", "kinds", "rules.classifier.type", "rules.classifier.run",
    "alerts", "delivery", "bee", "console.url", "dataDir"]);
  // A config that never wrote its routes or rules down: adding them is sorting, turning a classifier on is not.
  const bare = starter();
  assert.deepEqual(ownersPart(bare, { ...bare, routes: { Ideas: { to: "notes" } }, rules: { tags: [{ phrases: ["bee idea"], route: "Ideas" }] } }), []);
  assert.deepEqual(ownersPart(bare, { ...bare, rules: { classifier: { type: "claude-cli", model: "sonnet" } } }), ["rules.classifier.type"]);
});

test("a change's notes are about the change, not about what was already so", () => {
  // A destination nothing sends to is pointed out by `bee-router check`, before and after.
  const raw = { destinations: { notes: { type: "file", dir: "~/n" }, spare: { type: "file", dir: "~/s" } }, routes: { Everything: { to: "notes" } } };
  const cfg = normalize(raw), idle = "destinations.spare: no route sends to it";
  assert.deepEqual(inspect(cfg).warnings, [idle]);
  const described = review(raw, cfg, upsertRoute(raw, cfg, { name: "Everything", description: "All of it." }).draft);
  assert.deepEqual(described.notes, [], "what was already so isn't said again with every change");
  assert.ok(described.warnings.includes(idle), "the JSON editor still shows everything");
  // A change that makes something worth a second look says so.
  const third = review(raw, cfg, add(raw, { name: "third", preset: "notes", values: { dir: "~/t" }, routes: [] }).draft);
  assert.deepEqual(third.notes, ["destinations.third: no route sends to it"]);
});

test("what a change still needs is about the change, and a rename that was asked for is said as one", () => {
  const raw = {
    destinations: { notes: { type: "file", dir: "~/n" }, board: { type: "webhook", url: "https://board.example/in", headers: { Authorization: "Bearer ${BOARD_TOKEN}" } } },
    routes: { Home: { to: ["notes", "board"] } },
  };
  const cfg = normalize(raw), none = () => undefined;
  const made = (action, spec) => stage(action, raw, cfg, spec, none);
  // Describing a route says nothing of a token another destination is waiting for…
  const described = made("upsert_route", { name: "Home", description: "Family." });
  assert.deepEqual(described.needs, []);
  assert.ok(described.warnings.includes("BOARD_TOKEN is missing. Deliveries that need it will wait."), "…which the review of the whole config still shows");
  // …but a change to that destination does, and so does one that is about it without changing its settings.
  assert.deepEqual(made("upsert_destination", { name: "board", set: { timeoutSeconds: 20 } }).needs, ["BOARD_TOKEN"]);
  assert.deepEqual(made("upsert_destination", { name: "board", routes: ["Home"] }).needs, ["BOARD_TOKEN"]);
  assert.deepEqual(made("upsert_destination", { name: "board", secrets: { BOARD_TOKEN: "made-up" } }).needs, []);
  assert.deepEqual(made("upsert_destination", { name: "drive", preset: "google-docs", values: { url: "https://script.example/exec" } }).needs, ["DRIVE_TOKEN"]);

  // Renamed and changed in one step: a rename, and then what else changed, under the new name.
  const moved = made("upsert_route", { name: "Home", renameTo: "Family", on: ["conversation", "journal"] });
  assert.deepEqual(moved.summary, ["Renames the route Home to Family.", "Family will send its conversations and voice notes to notes and board."]);
  // Without being told, the same change reads as one route gone and another new: nothing says they are the same.
  assert.deepEqual(summarize(raw, moved.draft), ["Adds the route Family: its conversations and voice notes go to notes and board.", "Removes the route Home."]);
  // A hint that doesn't fit what changed is not believed.
  assert.deepEqual(summarize(raw, moved.draft, { renamed: ["Nope", "Family"] }), summarize(raw, moved.draft));
});

test("a change is said in sentences, without an address, a program or a value in them", () => {
  const raw = sampleRaw();
  let draft = add(raw, { name: "drive", preset: "google-docs", routes: ["Work"], values: { url: "https://script.example.com/secret-path", token: "made-up-token" } }).draft;
  draft = upsertRoute(draft, normalize(draft), {
    name: "Ideas", description: "Things I think of.", on: ["conversation", "journal"], destination: { name: "ideas", type: "command", run: ["/opt/private/tool", "--key", "hidden"] },
    tags: ["bee idea", { phrases: ["bee pitch"], kind: "memo" }],
    schedules: [{ name: "Offsite", from: "2027-05-01", to: "2027-05-02" }],
    places: [{ name: "Studio", lat: 41.9, lng: -87.6, radiusMeters: 100 }],
  }).draft;
  draft = add(draft, { name: "docs", set: { url: "https://docs.example.com/other", timeoutSeconds: 10 } }).draft;
  draft = removeRoute(draft, normalize(draft), { name: "Personal", fallback: "Ideas" }).draft;
  draft.rules.minWords = 30;
  draft.about = "Someone else now.";
  draft.kinds.memo.label = "Memo";
  draft.alerts = { to: "agent" };
  const said = summarize(raw, sound(draft));
  assert.deepEqual(said, [
    "Changes the destination docs: url and timeoutSeconds.",
    "Adds the destination drive: a web address (webhook).",
    "Adds the destination ideas: a program on this machine.",
    "Work will send its conversations to docs and drive.",
    "Adds the route Ideas: its conversations and voice notes go to ideas.",
    "Removes the route Personal.",
    "Saying “bee idea” sends a conversation to Ideas.",
    "Saying “bee pitch” sends a conversation to Ideas as Memo.",
    "Saying “bee remind me” or “bee memo” no longer sends to Personal as Quick voice memo.",
    "Saying “bee personal” no longer sends to Personal.",
    "Adds the schedule Offsite, for Ideas.",
    "Adds the place Studio, for Ideas.",
    "A conversation that no rule places goes to Ideas.",
    "Alerts go to agent.",
    "Changes about.",
    "Changes kinds.memo.",
    "Changes rules.minWords from 25 to 30.",
  ]);
  const text = said.join(" ");
  for (const hidden of ["example.com", "secret-path", "made-up-token", "/opt/private", "hidden", "Someone else"]) assert.ok(!text.includes(hidden), hidden);

  assert.deepEqual(summarize(raw, raw), []);
  // The same setup written another way is said to be that.
  const written = structuredClone(raw);
  written.routes.Work.to = ["docs"];
  assert.deepEqual(summarize(raw, written), ["Writes the same setup another way. Nothing is routed or delivered differently."]);
  assert.deepEqual(summarize(raw, { ...raw, rules: { ...raw.rules, fallback: null } }), ["A conversation that no rule places is skipped."]);
  assert.deepEqual(summarize(raw, { ...raw, rules: { ...raw.rules, tags: [...raw.rules.tags, { phrases: ["bee secret"], skip: true }] } }), ["Saying “bee secret” skips the conversation."]);
});

// ---------------------------------------------------------------- the picture

test("the overview says what brings a conversation to each route, and where each delivers", () => {
  const raw = sampleRaw();
  raw.rules.places = [
    { name: "Office", lat: 41.88, lng: -87.63, radiusMeters: 200, route: "Work", mode: "force" },
    { name: "Home", lat: 41.9, lng: -87.7, radiusMeters: 150, route: "Personal" },
  ];
  raw.routes.Work.to = [{ destination: "docs", kinds: ["prospect", "none"] }, "agent"];
  raw.routes.Inbox = { to: "agent", on: ["todo", "journal"] };
  const o = overview(normalize(raw), [
    { name: "docs", label: "Webhook · docs.example.com", ready: false, detail: "DOCS_TOKEN isn't set" },
    { name: "agent", label: "Webhook · agent.example.com", ready: true, detail: "set up" },
  ]);
  const [work, personal, inbox] = o.routes;
  assert.deepEqual(work.when.map((w) => w.text), [
    "you say “bee prospect” or “bee lead”, filed as Prospect / Lead",
    "you say “bee work” or “bee for work”",
    "Trade Expo 2027 is on, filed as Prospect / Lead",
    "it is recorded at Office",
  ]);
  assert.deepEqual(work.to, [
    { destination: "docs", only: [{ kind: "prospect", label: "Prospect / Lead" }, { kind: "none", label: "no kind" }], type: "webhook", label: "Webhook · docs.example.com", ready: false, detail: "DOCS_TOKEN isn't set" },
    { destination: "agent", only: [], type: "webhook", label: "Webhook · agent.example.com", ready: true, detail: null },
  ]);
  assert.deepEqual(personal.when.map((w) => [w.by, w.text]), [
    ["tag", "you say “bee remind me” or “bee memo”, filed as Quick voice memo"],
    ["tag", "you say “bee personal”"],
    ["place", "it is recorded at Home and nothing else says"],
    ["fallback", "no rule places it"],
  ]);
  assert.deepEqual(inbox.when, []);
  assert.deepEqual(inbox.takes.map((t) => t.text), ["every new todo", "every new voice note"]);
  assert.deepEqual(o.skipped.map((s) => s.text), ["you say “off the record” or “bee skip”, anywhere in it", "it has fewer than 25 words and no phrase was said"]);
  assert.equal(o.decider, null);
  assert.equal(o.fallback, "Personal");
  assert.match(o.order, /^A phrase you say wins, then a pause or a route picked on Activity, then a schedule, then a place set to force, then the fallback\.$/);

  // With a classifier, it is named: it picks, and the fallback is for when it isn't sure.
  const ai = structuredClone(raw);
  ai.rules.classifier = { type: "claude-cli" };
  ai.rules.fallback = null;
  const p = overview(normalize(ai));
  assert.deepEqual(p.routes[1].when.slice(2).map((w) => w.text), ["it is recorded at Home and Claude has no better idea", "Claude reads Bee’s summary and picks it"]);
  assert.deepEqual(p.skipped.slice(2).map((s) => s.text), ["Claude finds nothing in it worth keeping", "Claude isn’t sure where it belongs"]);
  assert.equal(p.routes[0].to[0].ready, null);   // nobody was asked whether it is set up

  // One route: everything, always.
  const one = overview(normalize(starter()));
  assert.deepEqual(one.routes.map((r) => [r.name, r.when.map((w) => w.text)]), [["Everything", ["always: it is the only route for conversations"]]]);
  assert.deepEqual(one.skipped, []);
});

// ---------------------------------------------------------------- trying it

test("trying a sentence says where it would go and why, without sending or asking a model", async () => {
  const raw = sampleRaw();
  raw.rules.places = [{ name: "Office", lat: 41.88, lng: -87.63, radiusMeters: 200, route: "Work", mode: "force" }, { name: "Home", lat: 41.9, lng: -87.7, radiusMeters: 150, route: "Work" }];
  const cfg = normalize(raw);
  const at = new Date(T0).toISOString();
  const status = [{ name: "docs", ready: false }, { name: "agent", ready: true }];
  const long = "we talked about the quarterly numbers and the new hire and then about lunch and the weather and several other things besides that for quite a while longer";

  const tag = await tryRoute(cfg, { text: "bee prospect met Dana from Acme", at }, status);
  assert.deepEqual([tag.route, tag.kind, tag.decidedBy, tag.destinations], ["Work", "prospect", "tag", ["docs"]]);
  assert.equal(tag.sentence, "Goes to Work as Prospect / Lead, because you said “bee prospect”. It is delivered to docs. docs isn’t set up yet, so what goes there waits.");

  const skip = await tryRoute(cfg, { text: `this is off the record ${long}`, at });
  assert.deepEqual([skip.route, skip.decidedBy, skip.skip], [null, "skip", 'said "off the record"']);
  assert.equal(skip.sentence, "Skipped, because you said “off the record”.");

  const short = await tryRoute(cfg, { text: "just a few words", at });
  assert.equal(short.sentence, "Skipped: it has only 4 words. A conversation under 25 words is skipped unless you say one of your phrases.");

  const expo = await tryRoute(cfg, { text: long, at: new Date(EXPO).toISOString(), place: "Trade Expo 2027" });
  assert.deepEqual([expo.route, expo.kind, expo.decidedBy], ["Work", "prospect", "schedule"]);
  assert.match(expo.sentence, /^Goes to Work as Prospect \/ Lead, because it was recorded during Trade Expo 2027\. It is delivered to docs\./);

  const office = await tryRoute(cfg, { text: long, at, place: "Office" });
  assert.deepEqual([office.route, office.decidedBy], ["Work", "place"]);
  assert.match(office.sentence, /because it was recorded at Office\./);
  // A place that only hints decides when nothing else can.
  const home = await tryRoute(cfg, { text: long, at, lat: 41.9, lng: -87.7 });
  assert.deepEqual([home.route, home.decidedBy, home.why], ["Work", "place", "at Home"]);

  const fallback = await tryRoute(cfg, { text: long, at }, status);
  assert.deepEqual([fallback.route, fallback.decidedBy, fallback.wouldAskClassifier], ["Personal", "fallback", false]);
  assert.equal(fallback.sentence, "Goes to Personal, because no rule places it and that is the fallback. It is delivered to agent.");

  await assert.rejects(tryRoute(cfg, { text: long, place: "Nowhere" }), /"Nowhere" isn't one of your saved places/);
  await assert.rejects(tryRoute(cfg, { text: long, at: "last tuesday" }), /at: a date and time/);
  await assert.rejects(tryRoute(cfg, { type: "email" }), /type must be one of conversation, todo/);
});

test("trying it with a classifier: the answer says the classifier decides, and what happens if it can't", async () => {
  const raw = sampleRaw();
  raw.rules.classifier = { type: "claude-cli" };
  raw.rules.places = [{ name: "Home", lat: 41.9, lng: -87.7, radiusMeters: 150, route: "Work" }];
  const long = "we talked about the quarterly numbers and the new hire and then about lunch and the weather and several other things besides that for quite a while longer";
  const at = new Date(T0).toISOString();

  const open = await tryRoute(normalize(raw), { text: long, at });
  assert.deepEqual([open.route, open.decidedBy, open.wouldAskClassifier, open.ifUnsure, open.destinations], [null, "classifier", true, "Personal", []]);
  assert.deepEqual(open.candidates, ["Work", "Personal"]);
  assert.equal(open.sentence, "No phrase, schedule or forced place decides this one, so Claude reads Bee’s summary and picks from Work and Personal. If Claude isn’t sure, it goes to Personal.");
  const hinted = await tryRoute(normalize(raw), { text: long, at, place: "Home" });
  assert.equal(hinted.sentence, "No phrase, schedule or forced place decides this one, so Claude reads Bee’s summary and picks from Work and Personal. It was recorded at Home, which Claude is told. If Claude isn’t sure, it goes to Work.");
  const nowhere = await tryRoute(normalize({ ...raw, rules: { ...raw.rules, fallback: null } }), { text: long, at });
  assert.match(nowhere.sentence, /If Claude isn’t sure, it is skipped\.$/);

  // A phrase still wins without the classifier being asked, and a schedule only has it listen for noise.
  const tag = await tryRoute(normalize(raw), { text: "bee work the plan for monday", at });
  assert.deepEqual([tag.route, tag.wouldAskClassifier], ["Work", false]);
  const expo = await tryRoute(normalize(raw), { text: long, at: new Date(EXPO).toISOString(), place: "Trade Expo 2027" });
  assert.match(expo.sentence, /because it was recorded during Trade Expo 2027\. \(Claude first checks that it isn’t only background noise\.\)/);

  // One route: the classifier can still say that nothing is worth keeping.
  const one = normalize({ destinations: { notes: { type: "file", dir: "~/n" } }, rules: { classifier: { type: "command", run: ["node", "sort.mjs"] } } });
  const kept = await tryRoute(one, { text: long, at }, [{ name: "notes", ready: true }]);
  assert.deepEqual([kept.route, kept.destinations], ["Everything", ["notes"]]);
  assert.equal(kept.sentence, "Goes to Everything, unless your classifier finds nothing in it worth keeping. It is delivered to notes.");
});

test("trying a todo or a voice note: they go to every route that takes them", async () => {
  const raw = sampleRaw();
  raw.routes.Inbox = { to: ["agent", "docs"], on: ["todo"] };
  raw.routes.Work.on = ["conversation", "todo"];
  const todo = await tryRoute(normalize(raw), { type: "todo" }, [{ name: "docs", ready: true }, { name: "agent", ready: true }]);
  assert.deepEqual([todo.routes, todo.destinations, todo.decidedBy], [["Work", "Inbox"], ["docs", "agent"], "type"]);
  assert.equal(todo.sentence, "Every todo goes to Work and Inbox. It is delivered to docs and agent.");
  const fact = await tryRoute(normalize(raw), { type: "fact" });
  assert.equal(fact.sentence, "Skipped: no route takes facts.");
  assert.equal(fact.decidedBy, "skip");
});

// ---------------------------------------------------------------- private values on disk

test("a private value is written into the .env file and nothing else in the file moves", () => {
  const before = "# Mine. Keep private.\r\nexport DOCS_TOKEN = \"old value\"   \r\n\r\nOTHER=1 # a note\r\nDOCS_TOKEN=older\r\n";
  const after = setEnvValue(before, "DOCS_TOKEN", "new value with spaces");
  // The last line that sets it is the one that counts, so that is the one replaced.
  assert.equal(after, "# Mine. Keep private.\r\nexport DOCS_TOKEN = \"old value\"   \r\n\r\nOTHER=1 # a note\r\nDOCS_TOKEN='new value with spaces'\r\n");
  assert.deepEqual(parseEnvFile(after), { DOCS_TOKEN: "new value with spaces", OTHER: "1" });
  assert.equal(setEnvValue("export A=1\n", "A", "2"), "export A=2\n");
  assert.equal(setEnvValue("A=1", "B", "2"), "A=1\nB=2\n");
  assert.equal(setEnvValue("", "B", "2"), "B=2\n");
  assert.equal(setEnvValue("# A=1\n", "A", "2"), "# A=1\nA=2\n");

  // Whatever the value, it reads back as it was given.
  for (const value of ["plain-Value_1.2", "https://x.example.com/p?a=1&b=2#frag", " spaces around ", "it's", 'say "hi"', `both ' and "`, "ends with #", "a #b", "$HOME `id` \\n", "'quoted'", '"quoted"', "é ü 日本"]) {
    const text = setEnvValue("X=1\n", "SECRET", value);
    assert.equal(parseEnvFile(text).SECRET, value, value);
    assert.equal(parseEnvFile(text).X, "1");
  }
  assert.throws(() => setEnvValue("", "A", "two\nlines"), /a value is one line/);
  assert.throws(() => setEnvValue("", "A", "nul\0"), /a value is one line/);
  assert.throws(() => setEnvValue("", "A", ""), /give it a value/);
  assert.throws(() => setEnvValue("", "A", "x".repeat(9000)), /too long/);
  assert.throws(() => setEnvValue("", "A B", "x"), /can't be a setting's name/);
  assert.throws(() => setEnvValue("", "A=B", "x"), /can't be a setting's name/);
  assert.throws(() => setEnvValue("", "A", 5), /give it a value/);
});

test("saving private values keeps the file private, follows a link, and leaves Worker Bee's own settings alone", () => {
  const dir = tmp();
  try {
    assert.deepEqual(saveSettings(dir, {}), []);
    assert.deepEqual(saveSettings(dir, { DRIVE_TOKEN: "made-up-token", DRIVE_WEBAPP_URL: "https://script.example.com/x?y=1" }), ["DRIVE_TOKEN", "DRIVE_WEBAPP_URL"]);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), "DRIVE_TOKEN=made-up-token\nDRIVE_WEBAPP_URL='https://script.example.com/x?y=1'\n");
    if (process.platform !== "win32") assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
    const env = settingsFrom(dir, { FROM_ENV: "e" });
    assert.equal(env("DRIVE_TOKEN"), "made-up-token");
    assert.deepEqual(["DRIVE_TOKEN", "FROM_ENV", "NOPE"].map((n) => env.where(n)), ["file", "environment", null]);

    // The names that say who owns the console are never written from here, in any case.
    for (const name of ["BEE_ROUTER_TAILSCALE_LOGIN", "BEE_ROUTER_TAILSCALE_HOST", "bee_router_anything"]) {
      assert.throws(() => saveSettings(dir, { REFUSED: "1", [name]: "x" }), /one of Worker Bee's own settings/);
    }
    assert.throws(() => saveSettings(dir, { REFUSED: "1", ALSO: "two\nlines" }), /one line/);
    assert.ok(!readFileSync(join(dir, ".env"), "utf8").includes("REFUSED"));   // refused whole: nothing half written

    // A file made readable by others is private again once a value is saved to it.
    if (process.platform !== "win32") {
      const loose = join(dir, "loose");
      saveSettings(loose, { A: "1" });
      writeFileSync(join(loose, ".env"), "A=1\n", { mode: 0o644 });
      saveSettings(loose, { B: "2" });
      assert.equal(statSync(join(loose, ".env")).mode & 0o777, 0o600);
      // A link stays a link, and what it points at is what changes.
      const linked = join(dir, "linked");
      saveSettings(linked, { A: "1" });
      rmSync(join(linked, ".env"));
      symlinkSync(join(dir, ".env"), join(linked, ".env"));
      saveSettings(linked, { VIA_LINK: "yes" });
      assert.ok(lstatSync(join(linked, ".env")).isSymbolicLink());
      assert.match(readFileSync(join(dir, ".env"), "utf8"), /^VIA_LINK=yes$/m);
    }
    assert.deepEqual(readFileSync(join(dir, ".env"), "utf8").split("\n").filter((l) => l.startsWith("DRIVE_")).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
