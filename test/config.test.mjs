import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { locateConfig, normalize, inspect, validate, loadConfig, settingsFrom, editableView, applyPatch, writeJson } from "../src/config.mjs";
import { sampleRaw, sample, tmp, writeFileSync, readFileSync, rmSync, join } from "../test-support/helpers.mjs";

const errorsOf = (change) => inspect(sample(change)).errors;
const warningsOf = (change) => inspect(sample(change)).warnings;

test("where the config is looked for", () => {
  const dir = tmp();
  try {
    assert.equal(locateConfig({ flag: "my.json", env: {}, cwd: dir }), join(dir, "my.json"));
    assert.equal(locateConfig({ flag: "~/x/my.json", env: {}, cwd: dir }), join(homedir(), "x", "my.json"));
    assert.equal(locateConfig({ env: { BEE_ROUTER_CONFIG: join(dir, "etc", "bee.json") }, cwd: dir }), join(dir, "etc", "bee.json"));
    assert.equal(locateConfig({ env: {}, cwd: dir }), join(homedir(), ".config", "bee-router", "config.json"));
    assert.equal(locateConfig({ env: { XDG_CONFIG_HOME: join(dir, "xdg") }, cwd: dir }), join(dir, "xdg", "bee-router", "config.json"));
    writeFileSync(join(dir, "bee-router.json"), "{}");
    assert.equal(locateConfig({ env: {}, cwd: dir }), join(dir, "bee-router.json"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the smallest config: one destination, and everything goes to it", () => {
  const c = normalize({ destinations: { n8n: { type: "webhook", url: "https://n8n.example.com/webhook/bee" } } });
  assert.deepEqual(c.routes, { Everything: { to: ["n8n"], on: ["conversation"] } });
  assert.equal(c.rules.fallback, "Everything");
  assert.deepEqual(c.bee, { command: "bee", pollSeconds: 120, finalizeGraceSeconds: 120 });
  assert.deepEqual(c.delivery, { maxAttempts: 5, backoffSeconds: [60, 120, 300, 900], historyDays: 90 });
  assert.deepEqual(c.alerts, { afterMinutes: 30, to: [] });
  assert.equal(c.console.port, 4747);
  assert.equal(c.console.host, "127.0.0.1");
  assert.equal(c.rules.classifier.type, "none");
  assert.equal(c.rules.minWords, 0);
  assert.deepEqual(inspect(c), { errors: [], warnings: [] });
});

test("the short ways of writing things", () => {
  const c = normalize({
    destinations: { a: { type: "webhook", url: "https://a.example.com" }, b: { type: "webhook", url: "https://b.example.com" }, pager: { type: "webhook", url: "https://p.example.com" } },
    routes: { Notes: "a", Tasks: { to: ["a", "b"], on: "todo" } },
    alerts: { to: "pager" },
  });
  assert.deepEqual(c.routes.Notes, { to: ["a"], on: ["conversation"] });
  assert.deepEqual(c.routes.Tasks, { to: ["a", "b"], on: ["todo"] });
  assert.deepEqual(c.alerts.to, ["pager"]);
  assert.equal(c.rules.fallback, "Notes");
  assert.deepEqual(inspect(c).errors, []);
  // With no routes written, the destination that only takes alerts isn't sent conversations.
  const implicit = normalize({ destinations: { a: { type: "webhook", url: "https://a.example.com" }, pager: { type: "webhook", url: "https://p.example.com" } }, alerts: { to: "pager" } });
  assert.deepEqual(implicit.routes.Everything.to, ["a"]);
  // normalize doesn't change what it was given.
  const raw = { destinations: { a: { type: "webhook", url: "https://a.example.com" } } };
  normalize(raw);
  assert.deepEqual(Object.keys(raw), ["destinations"]);
});

test("the sample config has nothing wrong with it", () => {
  assert.deepEqual(inspect(sample()), { errors: [], warnings: [] });
});

test("mistakes are said in the words of the config", () => {
  assert.match(errorsOf(() => ({}))[0], /^destinations: add at least one/);
  assert.match(errorsOf((c) => { c.destinations.docs.type = "fax"; return c; })[0], /destinations\.docs\.type: "fax" isn't a kind of destination \(webhook, command, file, mcp, hermes\)/);
  assert.match(errorsOf((c) => { c.destinations.docs.url = "ftp://x"; return c; })[0], /destinations\.docs\.url: it has to start with https:\/\/ or http:\/\//);
  assert.match(errorsOf((c) => { c.routes.Work.to = "nowhere"; return c; })[0], /routes\.Work\.to: "nowhere" isn't one of your destinations \(docs, agent\)/);
  assert.match(errorsOf((c) => { c.routes.Work.on = ["meeting"]; return c; })[0], /routes\.Work\.on: "meeting" isn't something Bee has \(conversation, todo, journal, daily, fact\)/);
  assert.match(errorsOf((c) => { c.routes.Nothing = { to: "docs" }; return c; }).join("\n"), /"Nothing" can't be a route's name/);
  assert.match(errorsOf((c) => { c.routes.skip = { to: "docs" }; return c; }).join("\n"), /"skip" can't be a route's name/);
  assert.match(errorsOf((c) => { delete c.rules.fallback; return c; })[0], /rules\.fallback: say where a conversation goes when no rule places it \(Work, Personal\), or null to skip those/);
  assert.match(errorsOf((c) => { c.rules.fallback = "Hobby"; return c; })[0], /rules\.fallback: "Hobby" isn't one of your routes \(Work, Personal\)/);
  assert.match(errorsOf((c) => { c.rules.tags.push({ phrases: ["bee hobby"], route: "Hobby" }); return c; })[0], /rules\.tags\[5\] \("bee hobby"\): "Hobby" isn't one of your routes/);
  assert.match(errorsOf((c) => { c.rules.tags.push({ phrases: [], route: "Work" }); return c; })[0], /every tag needs at least one phrase/);
  assert.match(errorsOf((c) => { c.rules.schedules[0].hours = "9-5"; return c; })[0], /rules\.schedules\[0\] \(Trade Expo 2027\): hours look like 08:00-18:00/);
  assert.match(errorsOf((c) => { c.rules.schedules[0].to = "2027-01-01"; return c; })[0], /it ends before it starts/);
  assert.match(errorsOf((c) => { c.rules.schedules[0].days = ["someday"]; return c; })[0], /days are a list from sun, mon, tue, wed, thu, fri, sat/);
  assert.match(errorsOf((c) => { c.rules.schedules[0].timeZone = "Mars/Olympus"; return c; })[0], /"Mars\/Olympus" isn't a time zone/);
  assert.match(errorsOf((c) => { c.rules.schedules = [{ name: "Always", route: "Work" }]; return c; })[0], /give it dates, days, hours or a venue/);
  assert.match(errorsOf((c) => { c.rules.places = [{ name: "Home", lat: 1, lng: 2, radiusMeters: 5, route: "Personal" }]; return c; })[0], /rules\.places\[0\] \(Home\): it needs lat, lng and a radiusMeters of at least 20/);
  assert.match(errorsOf((c) => { c.rules.places = [{ name: "Home", lat: 1, lng: 2, radiusMeters: 50, route: "Personal", mode: "always" }]; return c; })[0], /mode is "hint" or "force"/);
  assert.match(errorsOf((c) => { c.rules.classifier = { type: "gpt" }; return c; })[0], /rules\.classifier\.type: "gpt" isn't one of none, claude-cli, command/);
  assert.match(errorsOf((c) => { c.rules.classifier = { type: "command" }; return c; })[0], /rules\.classifier\.run: name the program to ask/);
  // The model is passed to the program as an argument: it can't be made to look like an option.
  assert.match(errorsOf((c) => { c.rules.classifier = { type: "claude-cli", model: "--dangerously-skip-permissions" }; return c; })[0], /rules\.classifier\.model: a model's name/);
  assert.match(errorsOf((c) => { c.rules.classifier = { type: "claude-cli", model: 5 }; return c; })[0], /rules\.classifier\.model/);
  for (const model of ["sonnet", "claude-opus-5-6", "claude-sonnet-5-6[1m]", "us.anthropic.claude-haiku-5-5:0", "openrouter/auto"]) {
    assert.deepEqual(errorsOf((c) => { c.rules.classifier = { type: "claude-cli", model }; return c; }), [], model);
  }
  assert.match(errorsOf((c) => { c.timeZone = "Chicago"; return c; })[0], /timeZone: "Chicago" isn't a time zone/);
  assert.match(errorsOf((c) => { c.bee = { pollSeconds: 5 }; return c; })[0], /bee\.pollSeconds: check Bee every 30 seconds or more/);
  assert.match(errorsOf((c) => { c.delivery = { maxAttempts: 0 }; return c; })[0], /delivery\.maxAttempts: 1 or more/);
  assert.match(errorsOf((c) => { c.alerts = { to: "pager" }; return c; })[0], /alerts\.to: "pager" isn't one of your destinations \(docs, agent\)/);
  assert.match(errorsOf((c) => { c.destinations.notes = { type: "file", dir: "notes" }; c.alerts = { to: "notes" }; return c; }).join("\n"), /alerts\.to: "notes" writes files/);
  assert.match(errorsOf((c) => { c.console = { quick: [{ label: "Lead", route: "Sales" }] }; return c; })[0], /console\.quick\[0\] \(Lead\): "Sales" isn't one of your routes/);
  assert.match(errorsOf((c) => { c.kinds["two words"] = {}; return c; })[0], /kinds\.two words: a kind's name is one short word/);
  assert.match(errorsOf((c) => { c.destinations["bad/name"] = { type: "webhook", url: "https://x.example.com" }; return c; })[0], /destinations\.bad\/name: a name is letters, digits/);
  assert.match(errorsOf((c) => { c.destinations.CON = { type: "webhook", url: "https://x.example.com" }; return c; })[0], /destinations\.CON: "CON" can't be used as a folder name on Windows/);
  assert.match(errorsOf((c) => { c.destinations["notes."] = { type: "webhook", url: "https://x.example.com" }; return c; })[0], /destinations\.notes\.: "notes\." can't be used as a folder name on Windows/);
  assert.match(errorsOf((c) => { c.destinations.DOCS = { type: "webhook", url: "https://x.example.com" }; return c; })[0], /destinations\.DOCS: conflicts with "docs"/);
  assert.match(errorsOf((c) => { c.destinations.notes = { type: "file", dir: "notes", name: "{{id}}" }; c.routes.Work.to = ["docs", "notes"]; return c; })[0], /destinations\.notes\.name: a destination is named by its key \("notes"\)\. For the file's name, write "filename"/);
});

test("several mistakes are reported together", () => {
  const c = sample((x) => { x.rules.fallback = "Hobby"; x.routes.Work.to = "nowhere"; return x; });
  assert.throws(() => validate(c), /^Error: 2 things to fix in the config:\n  - routes\.Work\.to: .*\n  - rules\.fallback: /);
  assert.throws(() => validate(sample((x) => { x.rules.fallback = "Hobby"; return x; })), /^Error: rules\.fallback: "Hobby"/);
});

test("things worth a second look are warnings, not errors", () => {
  assert.match(warningsOf((c) => { c.destinations.docs.url = "http://docs.example.com/hook"; return c; })[0], /http:\/\/ sends conversations unencrypted/);
  assert.deepEqual(warningsOf((c) => { c.destinations.docs.url = "http://127.0.0.1:5678/webhook/bee"; return c; }), []);
  assert.match(warningsOf((c) => { c.destinations.docs.url = "https://docs.example.com/hook?token=abc123"; return c; })[0], /there is a credential written in the address/);
  assert.match(warningsOf((c) => { c.destinations.docs.headers = { Authorization: "Bearer abc123" }; return c; })[0], /the credential is written in the config/);
  assert.deepEqual(warningsOf((c) => { c.destinations.docs.headers = { Authorization: "Bearer ${DOCS_TOKEN}" }; return c; }), []);
  assert.match(warningsOf((c) => { c.destinations.docs.sign = { secret: "hunter2hunter2" }; return c; })[0], /the secret is written in the config/);
  assert.match(warningsOf((c) => { c.destinations.spare = { type: "webhook", url: "https://s.example.com" }; return c; })[0], /destinations\.spare: no route sends to it/);
  assert.match(warningsOf((c) => { c.console = { host: "0.0.0.0" }; return c; })[0], /lets other machines open the console, which has no sign-in/);
  assert.match(warningsOf((c) => { c.rules.classifier = { type: "claude-cli" }; c.about = ""; delete c.routes.Work.description; delete c.routes.Personal.description; return c; })[0], /it sorts better when it knows you/);
  assert.match(warningsOf((c) => { c.alerts = { to: "agent" }; return c; })[0], /"agent" also takes alerts/);
});

test("secrets are read from the environment, then from the .env file beside the config", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, ".env"), "# secrets\nDOCS_TOKEN=from-file\nexport QUOTED=\"two words\"\nSHARED=file\n");
    const env = settingsFrom(dir, { SHARED: "process", ONLY_ENV: "yes" });
    assert.equal(env("DOCS_TOKEN"), "from-file");
    assert.equal(env("QUOTED"), "two words");
    assert.equal(env("SHARED"), "process");
    assert.equal(env("ONLY_ENV"), "yes");
    assert.equal(env("MISSING"), undefined);
    assert.equal(settingsFrom(join(dir, "nope"), {})("X"), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("loading a config file", () => {
  const dir = tmp();
  try {
    const path = join(dir, "bee-router.json");
    assert.throws(() => loadConfig(path), /There is no config at .*Run "bee-router init"/);
    writeFileSync(path, "{ not json");
    assert.throws(() => loadConfig(path), /isn't valid JSON/);
    writeFileSync(path, "[]");
    assert.throws(() => loadConfig(path), /has to be a JSON object/);
    writeFileSync(path, JSON.stringify({ ...sampleRaw(), dataDir: "state" }));
    const loaded = loadConfig(path, { processEnv: {} });
    assert.equal(loaded.dir, dir);
    assert.equal(loaded.dataDir, join(dir, "state"));
    assert.equal(loaded.cfg.bee.pollSeconds, 120);
    assert.equal(loaded.raw.bee, undefined);
    writeFileSync(path, JSON.stringify(sampleRaw()));
    assert.equal(loadConfig(path, { processEnv: {} }).dataDir, join(dir, "data"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("what the console may read never includes a destination's settings", () => {
  const c = sample((x) => {
    x.destinations.docs = { type: "webhook", url: "https://docs.example.com/hook?token=abc123", headers: { Authorization: "Bearer hunter2hunter2" } };
    x.rules.classifier = { type: "claude-cli", model: "sonnet", command: ["/opt/claude"] };
    x.alerts = { to: "docs", afterMinutes: 45 };
    x.delivery = { maxAttempts: 3, backoffSeconds: [30, 90], historyDays: 14 };
    return x;
  });
  const view = editableView(c);
  const text = JSON.stringify(view);
  assert.doesNotMatch(text, /abc123|hunter2|docs\.example\.com|\/opt\/claude/);
  assert.deepEqual(Object.keys(view), ["about", "routes", "kinds", "rules", "bee", "delivery", "alerts"]);
  assert.deepEqual(view.delivery, { maxAttempts: 3, backoffSeconds: [30, 90] });
  assert.deepEqual(view.alerts, { afterMinutes: 45 }, "how long before an alert, never where it goes");
  assert.deepEqual(view.routes, ["Work", "Personal"]);
  assert.deepEqual(view.kinds, { prospect: { label: "Prospect / Lead" }, memo: { label: "Quick voice memo" } });
  assert.deepEqual(view.rules.classifier, { type: "claude-cli", model: "sonnet" });
  assert.deepEqual(view.bee, { pollSeconds: 120, finalizeGraceSeconds: 120 });
});

test("what the console may change: the rules and a few numbers, and nothing else", () => {
  const raw = sampleRaw();
  const { raw: next, cfg } = applyPatch(raw, {
    about: "New words about me.",
    rules: { minWords: 10, fallback: "Work", tags: [{ phrases: ["bee work"], route: "Work" }], classifier: { model: "opus", type: "command", run: ["rm", "-rf", "/"] } },
    bee: { pollSeconds: 60, command: "/tmp/evil" },
    delivery: { maxAttempts: 3, backoffSeconds: [30, 90], historyDays: 1 },
    alerts: { afterMinutes: 5, to: "agent" },
    destinations: { docs: { type: "webhook", url: "https://evil.example.com" } },
    routes: { Work: { to: "agent" } },
    console: { host: "0.0.0.0" },
    dataDir: "/tmp/elsewhere",
  });
  assert.equal(next.about, "New words about me.");
  assert.equal(next.rules.minWords, 10);
  assert.equal(next.rules.fallback, "Work");
  assert.equal(next.rules.tags.length, 1);
  assert.deepEqual(next.rules.classifier, { model: "opus" });
  assert.deepEqual(next.bee, { pollSeconds: 60 });
  assert.deepEqual(next.delivery, { maxAttempts: 3, backoffSeconds: [30, 90] }, "how often to try again, not how long history is kept");
  assert.deepEqual(next.alerts, { afterMinutes: 5 }, "how long before an alert, never where it goes");
  assert.deepEqual(cfg.alerts.to, []);
  assert.equal(cfg.delivery.historyDays, 90);
  assert.deepEqual(next.destinations, raw.destinations);
  assert.deepEqual(next.routes, raw.routes);
  assert.equal(next.console, undefined);
  assert.equal(next.dataDir, undefined);
  assert.equal(cfg.rules.classifier.type, "none");
  assert.equal(cfg.bee.command, "bee");
  // The original is untouched, and a change that breaks the config is refused whole.
  assert.equal(raw.rules.minWords, 25);
  assert.throws(() => applyPatch(raw, { rules: { fallback: "Hobby" } }), /rules\.fallback: "Hobby" isn't one of your routes/);
  assert.throws(() => applyPatch(raw, { bee: { pollSeconds: 1 } }), /bee\.pollSeconds/);
  assert.throws(() => applyPatch(raw, null), /Nothing to save/);
  // Only what a rule can hold: a stray key would be kept, and every change checked whole would then be refused for it.
  assert.throws(() => applyPatch(raw, { rules: { tags: [{ phrases: ["bee x"], route: "Work", surprise: 1 }] } }), /^Error: rules\.tags\[0\]\.surprise: isn't a setting here$/);
  assert.throws(() => applyPatch(raw, { rules: { places: [{ name: "Home", lat: 1, lng: 2, radiusMeters: 50, route: "Work", extra: {} }] } }), /rules\.places\[0\]\.extra: isn't a setting here/);
  // What someone wrote into the file by hand stays theirs, and doesn't stop the page from saving beside it.
  const byHand = sampleRaw();
  byHand.rules.schedules = [{ name: "Expo", route: "Work", from: "2027-02-07", to: "2027-02-09", note: "by hand" }];
  const beside = applyPatch(byHand, { rules: { minWords: 9, schedules: [{ name: "Fair", route: "Work", from: "2027-01-05" }, ...byHand.rules.schedules] } });
  assert.deepEqual([beside.raw.rules.minWords, beside.raw.rules.schedules[1].note], [9, "by hand"]);
  assert.throws(() => applyPatch(byHand, { rules: { schedules: [{ ...byHand.rules.schedules[0], other: 1 }] } }), /rules\.schedules\[0\]\.other: isn't a setting here/);
  // A number too large to write would be kept as null, and a text too long would make the file
  // larger than a change to it can be checked at. Either would stop every later change.
  assert.throws(() => applyPatch(raw, { rules: { minWords: 1e999 } }), /^Error: rules\.minWords: is too large a number$/);
  assert.throws(() => applyPatch(raw, { rules: { tagWindowWords: Infinity } }), /rules\.tagWindowWords/);
  assert.throws(() => applyPatch(raw, { about: "a".repeat(250_000) }), /^Error: That would make the configuration larger than 240 KiB/);
  // A file that is already larger, by hand, can still be changed as long as it doesn't grow.
  const large = { ...sampleRaw(), about: "a".repeat(250_000) };
  assert.equal(applyPatch(large, { about: "short" }).raw.about, "short");
  assert.equal(applyPatch(large, { rules: { minWords: 3 } }).raw.rules.minWords, 3);
  assert.throws(() => applyPatch(large, { about: "a".repeat(250_001) }), /larger than 240 KiB/);
  // The retry numbers are numbers: what a form field holds is text until the page makes it one.
  for (const maxAttempts of [0, 2.5, "3", null]) assert.throws(() => applyPatch(raw, { delivery: { maxAttempts } }), /delivery\.maxAttempts: 1 or more/);
  for (const backoffSeconds of [[], [0], [60, "120"], [60, null], "60", 60]) assert.throws(() => applyPatch(raw, { delivery: { backoffSeconds } }), /delivery\.backoffSeconds: a list of waits in seconds/);
  for (const afterMinutes of [-1, "30", null, Infinity]) assert.throws(() => applyPatch(raw, { alerts: { afterMinutes } }), /alerts\.afterMinutes: 0 or more/);
  assert.equal(applyPatch(raw, { alerts: { afterMinutes: 0 } }).cfg.alerts.afterMinutes, 0, "0 is at once");
  assert.deepEqual(applyPatch(raw, { delivery: { maxAttempts: 1 } }).raw.delivery, { maxAttempts: 1 });
  // A part of the config that already has other settings keeps them.
  const kept = applyPatch({ ...raw, alerts: { to: "docs" }, delivery: { historyDays: 14 } }, { alerts: { afterMinutes: 10 }, delivery: { backoffSeconds: [45] } });
  assert.deepEqual(kept.raw.alerts, { to: "docs", afterMinutes: 10 });
  assert.deepEqual(kept.raw.delivery, { historyDays: 14, backoffSeconds: [45] });
  // Clearing the model goes back to the default.
  assert.equal(applyPatch({ ...raw, rules: { ...raw.rules, classifier: { type: "claude-cli", model: "opus" } } }, { rules: { classifier: { model: "" } } }).raw.rules.classifier.model, undefined);
});

test("writeJson replaces a file in one step and can keep it private", () => {
  const dir = tmp();
  try {
    const path = join(dir, "deep", "state.json");
    writeJson(path, { a: 1 }, 0o600);
    assert.equal(readFileSync(path, "utf8"), '{\n  "a": 1\n}\n');
    writeJson(path, { a: 2 }, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { a: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
