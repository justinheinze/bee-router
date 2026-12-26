// The command line, against a pretend Bee account. Nothing here talks to Bee or installs anything.

import test from "node:test";
import assert from "node:assert/strict";
import { stopProcess } from "../src/proc.mjs";
import { spawn, execFileSync } from "node:child_process";
import { statSync, existsSync, readdirSync, symlinkSync, linkSync } from "node:fs";
import { createServer as listener } from "node:net";
import { main, parseArgs } from "../src/cli.mjs";
import { createRouter } from "../src/router.mjs";
import { startConsole } from "../src/console.mjs";
import { McpClient } from "../src/destinations/mcp.mjs";
import { VERSION } from "../src/version.mjs";
import { conv, sampleRaw, receiver, held, project, until, sleep, tmp, BIN, FAKE_CLASSIFIER, readFileSync, writeFileSync, mkdirSync, rmSync, join } from "../test-support/helpers.mjs";

const MIN = 60_000;

/**
 * Runs a command in this process and returns what it printed. Nobody is at the keyboard unless the
 * test says so: ask answers a hidden question, input is what was piped in, launch opens a page.
 */
async function cli(args, { cwd, env = {}, ask = null, input = async () => "", launch = async () => false } = {}) {
  const out = [], err = [];
  const code = await main(args, { out: (s = "") => out.push(s), err: (s = "") => err.push(s), env, cwd, ask, input, launch });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A conversation recorded just now: after the router's first run, so it counts as new. */
const justNow = (o = {}) => {
  const start = Date.now() - 2;
  const c = conv({ ...o, start_time: start, end_time: start + 1 });
  c.transcriptions[0].utterances.forEach((u, i) => { u.spoken_at = start + i; });
  return c;
};

/** A conversation that ended a little while ago. */
const recent = (o = {}) => {
  const start = Date.now() - 60 * MIN;
  const c = conv({ ...o, start_time: start, end_time: start + 10 * MIN });
  c.transcriptions[0].utterances.forEach((u, i) => { u.spoken_at = start + (i + 1) * 5000; });
  return c;
};

const filesOnly = () => ({ destinations: { notes: { type: "file", dir: "notes" } } });

test("arguments: flags, values, and what is left over", () => {
  assert.deepEqual(parseArgs(["test", "x.json", "--deliver", "--to", "docs", "--config=/a/b.json", "-c", "c.json"]), {
    flags: { deliver: true, to: "docs", config: "c.json" }, rest: ["test", "x.json"],
  });
  assert.deepEqual(parseArgs(["dry-run", "3", "--", "--not-a-flag"]), { flags: {}, rest: ["dry-run", "3", "--not-a-flag"] });
  assert.deepEqual(parseArgs(["-h"]).flags, { help: true });
  assert.throws(() => parseArgs(["--nope"]), /There is no option --nope/);
  assert.throws(() => parseArgs(["send", "1", "--to"]), /--to needs a value/);
  assert.throws(() => parseArgs(["--route="]), /--route needs a value/);
  // Some are given as often as needed, and collect.
  assert.deepEqual(parseArgs(["route", "add", "Ideas", "--say", "bee idea", "--say=save idea", "--set", "a=1", "--to", "notes,more"]), {
    flags: { say: ["bee idea", "save idea"], set: ["a=1"], to: "notes,more" }, rest: ["route", "add", "Ideas"],
  });
  assert.deepEqual(parseArgs(["route", "set", "Ideas", "--description", ""]).flags, { description: "" });   // how a description is taken away
  assert.throws(() => parseArgs(["--say"]), /--say needs a value/);
});

test("help, version, and a command that doesn't exist", async () => {
  assert.equal((await cli(["version"])).out, VERSION);
  assert.equal((await cli(["--version"])).out, VERSION);
  const help = await cli(["help"]);
  assert.equal(help.code, 0);
  for (const word of ["run", "once", "init", "check", "dry-run", "test", "send", "status", "alert-test", "service install", "--config", "--backfill",
    "open", "routes", "route add", "route test", "destinations", "destination presets", "destination add", "destination test", "secrets", "secret set", "config-key", "mcp"]) {
    assert.ok(help.out.includes(word), `help mentions ${word}`);
  }
  assert.equal((await cli(["check", "--help"])).out, help.out);
  const bad = await cli(["frobnicate"]);
  assert.equal(bad.code, 2);
  assert.match(bad.err, /There is no command "frobnicate"/);
  assert.equal((await cli(["--frob"])).code, 2);
});

test("init writes a config, a private .env that names the settings, and a .gitignore", async () => {
  const dir = tmp();
  try {
    const first = await cli(["init"], { cwd: dir });
    assert.equal(first.code, 0);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "bee-router.json"), "utf8")).destinations), ["notes"]);
    if (process.platform !== "win32") assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), ".env\ndata/\n");
    assert.match(first.out, /bee-router check/);

    const again = await cli(["init"], { cwd: dir });
    assert.equal(again.code, 2);
    assert.match(again.err, /is already there\. Add --force to replace it/);

    // Into a folder of its own, from an example: the .env lists what the example needs.
    const two = await cli(["init", "two/lives", "--example", "work-and-personal"], { cwd: dir });
    assert.equal(two.code, 0);
    const env = readFileSync(join(dir, "two", "lives", ".env"), "utf8");
    assert.deepEqual(env.split("\n").filter((l) => l.includes("=")), ["DRIVE_WEBAPP_URL=", "DRIVE_TOKEN=", "HERMES_WEBHOOK_SECRET=", "NTFY_TOPIC="]);
    assert.match(two.out, /fill in DRIVE_WEBAPP_URL, DRIVE_TOKEN, HERMES_WEBHOOK_SECRET, NTFY_TOPIC/);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "two", "lives", "bee-router.json"), "utf8")).routes), ["Work", "Personal"]);

    // --force replaces the config and leaves a filled-in .env alone.
    writeFileSync(join(dir, ".env"), "WEBHOOK_URL=https://hooks.example.com/abc\n");
    const forced = await cli(["init", "--example", "webhook", "--force"], { cwd: dir });
    assert.equal(forced.code, 0);
    assert.match(forced.out, /\.env is already there\. It needs: WEBHOOK_URL/);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), "WEBHOOK_URL=https://hooks.example.com/abc\n");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "bee-router.json"), "utf8")).destinations), ["hook"]);

    const where = await cli(["init", "--config", join(dir, "elsewhere", "mine.json")], { cwd: dir });
    assert.equal(where.code, 0);
    assert.ok(existsSync(join(dir, "elsewhere", "mine.json")));

    const none = await cli(["init", "--example", "nope", "--force"], { cwd: dir });
    assert.equal(none.code, 2);
    assert.match(none.err, /There is no example "nope"\. The examples: agent, obsidian, starter, tasks, webhook, work-and-personal/);

    const listed = await cli(["init", "--list"], { cwd: dir });
    assert.equal(listed.code, 0);
    assert.equal(listed.out.split("\n").filter((l) => /^[a-z-]+ {2,}\S/.test(l)).length, 6);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("check says what is set up, what is missing, and how to fix it", async () => {
  const p = project({
    config: { destinations: { notes: { type: "file", dir: "notes" }, hook: { type: "webhook", url: "${HOOK_URL}" } } },
  });
  try {
    const missing = await cli(["check"], { cwd: p.dir });
    assert.equal(missing.code, 1);
    assert.match(missing.out, /✓ nothing wrong with it/);
    assert.match(missing.out, /✓ the Bee CLI answers \(your account is in America\/Chicago\)/);
    assert.match(missing.out, /✓ notes \(Files · notes\): set up/);
    assert.match(missing.out, /✗ hook \(Webhook\): HOOK_URL isn't set \(give it with "bee-router secret set HOOK_URL"/);
    assert.match(missing.out, /Everything: conversation → notes, hook/);
    assert.match(missing.out, /Not ready yet/);

    writeFileSync(join(p.dir, ".env"), "HOOK_URL=https://hooks.example.com/secret-path-123456\n");
    const ready = await cli(["check"], { cwd: p.dir });
    assert.equal(ready.code, 0);
    assert.match(ready.out, /✓ hook \(Webhook · hooks\.example\.com\): set up \(not contacted/);
    assert.match(ready.out, /Ready\./);
    assert.ok(!ready.out.includes("secret-path-123456"), "the address stays out of the output");
    assert.ok(!existsSync(join(p.dir, "data")), "checking writes nothing");

    const json = await cli(["check", "--json"], { cwd: p.dir });
    const report = JSON.parse(json.out);
    assert.equal(report.ok, true);
    assert.deepEqual(report.destinations.map((d) => [d.name, d.ready]), [["notes", true], ["hook", true]]);
    assert.deepEqual(report.bee, { ok: true, timeZone: "America/Chicago" });

    // The settings can come from the environment instead of the file.
    rmSync(join(p.dir, ".env"));
    assert.equal((await cli(["check"], { cwd: p.dir, env: { HOOK_URL: "https://hooks.example.com/x" } })).code, 0);

    p.setWorld((w) => { w.fail = "login"; });
    const login = await cli(["check"], { cwd: p.dir, env: { HOOK_URL: "https://hooks.example.com/x" } });
    assert.equal(login.code, 1);
    assert.match(login.out, /✗ not logged in\. Run: bee login/);
  } finally { p.cleanup(); }
});

test("check explains a config that can't run, and one that isn't there", async () => {
  const p = project({ config: filesOnly() });
  try {
    const raw = p.json("bee-router.json");
    raw.routes = { Work: { to: "nope" }, Personal: { to: "notes" } };
    raw.rules = { tags: [{ phrases: ["bee work"], route: "Wrok" }] };
    writeFileSync(p.configPath, JSON.stringify(raw));
    const bad = await cli(["check"], { cwd: p.dir });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /✗ routes\.Work\.to: "nope" isn't one of your destinations \(notes\)/);
    assert.match(bad.out, /✗ rules\.fallback: say where a conversation goes when no rule places it \(Work, Personal\), or null to skip those/);
    assert.match(bad.out, /✗ rules\.tags\[0\] \("bee work"\): "Wrok" isn't one of your routes \(Work, Personal\)/);
    assert.equal(JSON.parse((await cli(["check", "--json"], { cwd: p.dir })).out).errors.length, 3);

    // Every other command stops at the same errors, before doing anything.
    const run = await cli(["once"], { cwd: p.dir });
    assert.equal(run.code, 1);
    assert.match(run.err, /3 things to fix in the config/);

    writeFileSync(p.configPath, "{ not json");
    assert.match((await cli(["check"], { cwd: p.dir })).out, /✗ it isn't valid JSON/);
    writeFileSync(p.configPath, "[]");
    assert.match((await cli(["check"], { cwd: p.dir })).out, /✗ it has to be a JSON object/);

    const none = await cli(["check", "--config", join(p.dir, "missing.json")], { cwd: p.dir });
    assert.equal(none.code, 1);
    assert.match(none.out, /it isn't there\. Make one with: bee-router init/);
    assert.match((await cli(["status", "--config", join(p.dir, "missing.json")], { cwd: p.dir })).err, /There is no config at .*missing\.json\. Run "bee-router init"/);
  } finally { p.cleanup(); }
});

test("check looks for the classifier's program without running it, and prints the config's warnings", async () => {
  const two = (classifier) => ({
    destinations: { a: { type: "file", dir: "a" }, b: { type: "webhook", url: "http://plain.example.com/hook" } },
    routes: { Work: { to: "a" }, Personal: { to: "b" } },
    rules: { fallback: "Personal", classifier },
  });
  const p = project({ config: two({ type: "command", run: ["node", FAKE_CLASSIFIER] }) });
  try {
    const found = await cli(["check"], { cwd: p.dir, env: { PATH: process.env.PATH } });
    assert.equal(found.code, 0);
    assert.match(found.out, /Classifier: your program \(.*node(?:\.exe)?\)\. It reads Bee's summary, never the transcript/);
    assert.match(found.out, /! destinations\.b\.url: http:\/\/ sends conversations unencrypted/);
    assert.match(found.out, /! rules\.classifier: it sorts better when it knows you/);
    assert.match(found.out, /what no rule places: goes to Personal/);

    const raw = p.json("bee-router.json");
    raw.rules.classifier = { type: "claude-cli", command: "claude-that-is-not-installed", sees: "transcript" };
    writeFileSync(p.configPath, JSON.stringify(raw));
    const gone = await cli(["check"], { cwd: p.dir, env: { PATH: process.env.PATH } });
    assert.equal(gone.code, 1);
    assert.match(gone.out, /Classifier: ✗ claude-that-is-not-installed isn't installed, or isn't on the PATH/);
  } finally { p.cleanup(); }
});

test("dry-run shows where the latest conversations would go, and writes nothing", async () => {
  const c = sampleRaw();
  c.destinations = { docs: { type: "file", dir: "work" }, agent: { type: "file", dir: "home" } };
  const p = project({
    config: c,
    world: { conversations: [
      recent({ id: 8101, short_summary: "Booth chat", transcriptions: [{ id: 1, realtime: false, utterances: [{ id: 1, spoken_at: 0, speaker: "Sam", text: "Bee prospect. This one is a lead from the booth." }] }] }),
      recent({ id: 8102, short_summary: "Weekend plans" }),
      recent({ id: 8103, short_summary: "Mumble", transcriptions: [{ id: 1, realtime: false, utterances: [{ id: 1, spoken_at: 0, speaker: "Sam", text: "Hm." }] }] }),
    ] },
  });
  try {
    const r = await cli(["dry-run"], { cwd: p.dir });
    assert.equal(r.code, 0);
    assert.match(r.out, /#8101 .* Booth chat\n {4}→ Work \(prospect\): docs {3}because: said "bee prospect"/);
    assert.match(r.out, /#8102 .* Weekend plans\n {4}→ Personal: agent {3}because: no rule matched/);
    assert.match(r.out, /#8103 .* Mumble\n {4}skipped: only 1 words/);
    assert.match(r.out, /Nothing was sent\./);
    assert.ok(!existsSync(join(p.dir, "data")) && !existsSync(join(p.dir, "work")) && !existsSync(join(p.dir, "home")));

    const rows = JSON.parse((await cli(["dry-run", "2", "--json"], { cwd: p.dir })).out);
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.keys(rows[0]).sort(), ["id", "kind", "route", "skip", "startedAt", "title", "to", "why", "words"]);
    assert.equal((await cli(["dry-run", "0"], { cwd: p.dir })).code, 2);
    assert.equal((await cli(["dry-run", "lots"], { cwd: p.dir })).code, 2);
  } finally { p.cleanup(); }
});

test("test shows what would be sent, with secrets hidden; --deliver sends it once and leaves the feed alone", async () => {
  const hook = await receiver();
  const c = sampleRaw();
  c.destinations = {
    docs: { type: "webhook", url: `${hook.url}/in`, headers: { Authorization: "Bearer ${HOOK_TOKEN}" }, body: { title: "{{doc.title}}", kind: "{{kind}}", why: "{{why}}" } },
    agent: { type: "file", dir: "home" },
  };
  c.routes.Everything = { to: "agent", on: ["todo", "journal", "daily", "fact"] };
  const p = project({ config: c, env: { HOOK_TOKEN: "hook-token-123456" } });
  try {
    const dry = await cli(["test", "--sample"], { cwd: p.dir });
    assert.equal(dry.code, 0);
    assert.match(dry.out, /^conversation-9001 → Work \(prospect\) {3}because: during Trade Expo 2027/);
    assert.match(dry.out, /── docs \(Webhook · 127\.0\.0\.1:\d+\)\nPOST http:\/\/127\.0\.0\.1:\d+\/in/);
    assert.match(dry.out, /authorization: Bearer •••/);
    assert.ok(!dry.out.includes("hook-token-123456"));
    assert.match(dry.out, /"title": "Prospect · 2027-02-07 · Booth chat with Northwind Logistics about a dispatcher pilot"/);
    assert.match(dry.out, /Nothing was sent\. Add --deliver to send it\./);
    assert.equal(hook.requests.length, 0);

    // By hand: the rules aren't asked.
    const forced = await cli(["test", "--sample", "--route", "Personal", "--kind", "memo"], { cwd: p.dir });
    assert.match(forced.out, /^conversation-9001 → Personal \(memo\) {3}because: sent by hand as memo/);
    assert.match(forced.out, /file: .*home[\\/]2027-02-07-9001-booth-chat-with-northwind-logistics-about-a-dispat\.md/);
    assert.match(forced.out, /- \*\*Type:\*\* Quick voice memo/);
    assert.equal((await cli(["test", "--sample", "--route", "Nowhere"], { cwd: p.dir })).code, 1);

    const sent = await cli(["test", "--sample", "--deliver"], { cwd: p.dir });
    assert.equal(sent.code, 0);
    assert.match(sent.out, /✓ docs: answered 200/);
    assert.equal(hook.requests.length, 1);
    assert.equal(hook.requests[0].headers.authorization, "Bearer hook-token-123456");
    assert.deepEqual(hook.requests[0].json, { title: "Prospect · 2027-02-07 · Booth chat with Northwind Logistics about a dispatcher pilot", kind: "prospect", why: "during Trade Expo 2027" });
    assert.ok(!existsSync(join(p.dir, "data", "state.json")), "nothing is recorded as handled");
    assert.ok(!existsSync(join(p.dir, "data", "queue")), "and nothing is queued");
    const lines = p.read("data", "deliveries.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.key, l.destination, l.status, l.byHand]), [["conversation-9001", "docs", "delivered", true]]);

    // A refusal is reported, with the exit code to match.
    hook.respond(() => ({ status: 422, body: "bad shape" }));
    const refused = await cli(["test", "--sample", "--deliver"], { cwd: p.dir });
    assert.equal(refused.code, 1);
    assert.match(refused.out, /✗ docs: docs answered 422: bad shape/);
    hook.respond(null);

    const json = JSON.parse((await cli(["test", "--sample", "--json"], { cwd: p.dir })).out);
    assert.equal(json.route, "Work");
    assert.equal(json.results, null);
    assert.ok(!("job" in json));
    assert.equal(json.deliveries[0].request.headers.authorization, "Bearer •••");

    // The other things Bee has.
    const todo = await cli(["test", "--sample", "todo"], { cwd: p.dir });
    assert.match(todo.out, /^todo-101 → Everything {3}because: every todo/);
    assert.match(todo.out, /file: .*home[\\/]2027-02-07-101-send-dana-ruiz-pricing-for-forty-seats-by-friday\.md/);
    for (const type of ["journal", "daily", "fact"]) assert.equal((await cli(["test", "--sample", type], { cwd: p.dir })).code, 0, type);

    // A file of your own, as `bee conversations get <id> --json` prints it.
    writeFileSync(join(p.dir, "mine.json"), JSON.stringify({ conversation: recent({ id: 8201, short_summary: "Lunch" }) }));
    assert.match((await cli(["test", "mine.json"], { cwd: p.dir })).out, /^conversation-8201 → Personal/);

    assert.equal((await cli(["test"], { cwd: p.dir })).code, 2);
    assert.equal((await cli(["test", "missing.json"], { cwd: p.dir })).code, 2);
    assert.equal((await cli(["test", "--sample", "nope"], { cwd: p.dir })).code, 2);
    const wrongTo = await cli(["test", "--sample", "--to", "agent"], { cwd: p.dir });
    assert.equal(wrongTo.code, 2);
    assert.match(wrongTo.err, /agent isn't a destination of Work \(docs\)/);
  } finally { await hook.close(); p.cleanup(); }
});

test("send delivers one Bee conversation by hand", async () => {
  const hook = await receiver();
  const c = sampleRaw();
  c.destinations = { docs: { type: "webhook", url: `${hook.url}/work` }, agent: { type: "webhook", url: `${hook.url}/home` }, archive: { type: "file", dir: "archive" } };
  c.routes.Personal.to = ["agent", "archive"];
  const p = project({ config: c, world: { conversations: [recent({ id: 8301, short_summary: "Weekend plans" })] } });
  try {
    const sent = await cli(["send", "8301"], { cwd: p.dir });
    assert.equal(sent.code, 0);
    assert.match(sent.out, /^conversation-8301 → Personal {3}because: no rule matched/);
    assert.match(sent.out, /✓ agent: answered 200/);
    assert.match(sent.out, /✓ archive: wrote .*8301-weekend-plans\.md/);
    assert.deepEqual(hook.requests.map((r) => [r.url, r.json.id, r.json.route]), [["/home", "8301", "Personal"]]);
    assert.equal(readdirSync(join(p.dir, "archive")).length, 1);

    const one = await cli(["send", "8301", "--route", "Work", "--kind", "prospect", "--to", "docs"], { cwd: p.dir });
    assert.equal(one.code, 0);
    assert.deepEqual(hook.requests.map((r) => r.url), ["/home", "/work"]);
    assert.equal(hook.requests[1].json.kind, "prospect");
    assert.equal(hook.requests[1].json.why, "sent by hand as prospect");
    assert.ok(!existsSync(join(p.dir, "data", "state.json")), "the router's own record is untouched");

    assert.equal((await cli(["send"], { cwd: p.dir })).code, 2);
    assert.equal((await cli(["send", "abc"], { cwd: p.dir })).code, 2);
    const gone = await cli(["send", "99999"], { cwd: p.dir });
    assert.equal(gone.code, 1);
    assert.equal(gone.err.trim(), "bee-router: bee conversations get exited 1: Conversation not found", "the reason, without the usage text the CLI prints after it");
  } finally { await hook.close(); p.cleanup(); }
});

test("once takes in what is new, delivers it and says how it went; status reads it back", async () => {
  const hook = await receiver();
  const c = filesOnly();
  c.destinations.hook = { type: "webhook", url: `${hook.url}/in` };
  const p = project({ config: c, world: { conversations: [recent({ id: 8401, short_summary: "Weekend plans" })] } });
  try {
    // The first run starts from now: what Bee already has is left alone.
    const first = await cli(["once"], { cwd: p.dir });
    assert.equal(first.code, 0);
    assert.match(first.out, /0 deliveries waiting, 0 failed, 0 delivered so far\./);
    assert.equal(hook.requests.length, 0);

    await sleep(5);
    p.setWorld((w) => { w.conversations.push(justNow({ id: 8402, short_summary: "Garden beds" })); });
    const second = await cli(["once"], { cwd: p.dir });
    assert.equal(second.code, 0);
    assert.match(second.out, /#8402 → Everything \(the only route\)/);
    assert.match(second.out, /#8402 delivered → Everything: hook/);
    assert.match(second.out, /0 deliveries waiting, 0 failed, 1 delivered so far\./);
    assert.equal(hook.requests.length, 1);
    assert.equal(readdirSync(join(p.dir, "notes")).length, 1);

    const status = await cli(["status"], { cwd: p.dir });
    assert.equal(status.code, 0);
    assert.match(status.out, /^Not running\./);
    assert.match(status.out, /Garden beds\n {6}Everything → notes delivered, hook delivered/);
    const json = JSON.parse((await cli(["status", "--json"], { cwd: p.dir })).out);
    assert.equal(json.running, false);
    assert.equal(json.activity.length, 1);
    assert.ok(!("log" in json));

    // A destination that refuses: the run says so, and so does the exit code once it has given up.
    const raw = p.json("bee-router.json");
    raw.delivery = { maxAttempts: 1 };
    writeFileSync(p.configPath, JSON.stringify(raw));
    hook.respond(() => ({ status: 400, body: "no" }));
    p.setWorld((w) => { w.conversations.push(justNow({ id: 8403, short_summary: "Third" })); });
    const third = await cli(["once", "--quiet"], { cwd: p.dir });
    assert.equal(third.code, 1);
    assert.equal(third.out, "");
    const after = await cli(["status"], { cwd: p.dir });
    assert.match(after.out, /0 deliveries waiting, 1 failed\./);
    assert.match(after.out, /failed {3}conversation-8403 → hook {2}Third {2}\(hook answered 400: no\)/);
    assert.doesNotMatch(after.out, /Problem:/);   // the failed line says it
    assert.deepEqual(JSON.parse((await cli(["status", "--json"], { cwd: p.dir })).out).problems.map((x) => x.key), ["failed:conversation-8403:hook"]);

    // What one pass found wrong, the next command still knows: it is on record, not in a process's memory.
    p.setWorld((w) => { w.fail = "login"; });
    const fourth = await cli(["once"], { cwd: p.dir });
    assert.equal(fourth.code, 1);
    assert.match(fourth.out, /2 problems: couldn't deliver "Third" to hook; the Bee login has expired\./);
    assert.match((await cli(["status"], { cwd: p.dir })).out, /\nProblem: the Bee login has expired \(since [^)]+\)\n/);
    p.setWorld((w) => { w.fail = null; });
    assert.equal((await cli(["once", "--quiet"], { cwd: p.dir })).code, 1);   // the failed delivery is still there
    assert.doesNotMatch((await cli(["status"], { cwd: p.dir })).out, /Problem:/);
  } finally { await hook.close(); p.cleanup(); }
});

test("alert-test sends an alert and closes it", async () => {
  const pager = await receiver(() => ({ body: { id: "PAGE-9" } }));
  const c = filesOnly();
  const p = project({ config: c });
  try {
    const none = await cli(["alert-test"], { cwd: p.dir });
    assert.equal(none.code, 1);
    assert.match(none.err, /No alert destination yet\. Add "alerts": \{ "to": "<destination>" \}/);

    const raw = p.json("bee-router.json");
    raw.destinations.pager = { type: "webhook", url: `${pager.url}/page`, body: { status: "{{status}}", text: "{{text}}", ref: "{{opened.id}}" }, resolve: true };
    raw.alerts = { to: "pager" };
    writeFileSync(p.configPath, JSON.stringify(raw));
    const ok = await cli(["alert-test"], { cwd: p.dir });
    assert.equal(ok.code, 0);
    assert.match(ok.out, /The alert was sent and closed again\. Alerts work\./);
    assert.deepEqual(pager.requests.map((r) => [r.json.status, r.json.ref]), [["open", null], ["resolved", "PAGE-9"]]);
    assert.match(pager.requests[0].json.text, /^test alert \(closes itself\)\n\nA test from `bee-router alert-test`/);
    assert.match(pager.requests[1].json.text, /^Fixed: test alert/);

    pager.respond(() => ({ status: 403, body: "no" }));
    const bad = await cli(["alert-test"], { cwd: p.dir });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /couldn't send the alert to pager: pager answered 403: no/);
    assert.match(bad.out, /The alert couldn't be sent/);
  } finally { await pager.close(); p.cleanup(); }
});

test("service print shows the file for this machine and changes nothing", async () => {
  const p = project({ config: filesOnly() });
  try {
    const r = await cli(["service", "print", "--name", "bee-router-test"], { cwd: p.dir, env: { PATH: "/usr/bin:/bin" } });
    if (!["linux", "darwin", "win32"].includes(process.platform)) { assert.equal(r.code, 1); return; }
    assert.equal(r.code, 0);
    if (process.platform === "win32") assert.match(r.out, /^# Worker Bee - bee-router-test - S-1-/);
    else assert.match(r.out, /^# .*bee-router-test\.(service|plist)\n/);
    assert.ok(r.out.includes(p.configPath));
    assert.ok(r.out.includes(BIN));
    assert.equal((await cli(["service", "dance"], { cwd: p.dir })).code, 2);
    assert.equal((await cli(["service", "print", "--name", "bad name"], { cwd: p.dir })).code, 1);
  } finally { p.cleanup(); }
});

test("run watches Bee, serves the console, holds its data folder, and stops cleanly", async () => {
  const hook = await receiver();
  const c = filesOnly();
  c.destinations.hook = { type: "webhook", url: `${hook.url}/in` };
  c.console = { port: 0 };
  const p = project({ config: c });
  const child = spawn(process.execPath, [BIN, "run", "--config", p.configPath], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const exited = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  try {
    const port = Number((await until(() => out.match(/console at http:\/\/localhost:(\d+)/), { what: "the console" }))[1]);
    await until(() => /"stream":"connected"/.test(out) || fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json()).then((j) => j.status.stream === "connected"), { what: "the live connection" });
    assert.equal(p.json("data", "router.lock").pid, child.pid);

    // A second one on the same data folder is refused, and leaves the first one's lock alone.
    const second = await cli(["once"], { cwd: p.dir });
    assert.equal(second.code, 1);
    assert.match(second.err, new RegExp(`Another bee-router is already running on .*\\(process ${child.pid}\\)`));
    assert.match((await cli(["status"], { cwd: p.dir })).out, new RegExp(`^Running \\(process ${child.pid}\\)\\.`));
    assert.equal(p.json("data", "router.lock").pid, child.pid);

    // A conversation ends; Bee's stream says so; it is delivered without waiting for the next check.
    p.setWorld((w) => {
      w.conversations.push(justNow({ id: 8501, short_summary: "Live one" }));
      w.streamTick = 1;
    });
    await until(() => hook.requests.length === 1, { timeoutMs: 15_000, what: "the delivery" });
    assert.equal(hook.requests[0].json.id, "8501");
    assert.equal(hook.requests[0].headers["user-agent"], `bee-router/${VERSION}`);

    // Windows does not deliver POSIX signals to Node child processes.
    if (process.platform === "win32") {
      stopProcess(child);
      await exited;
      return;
    }
    // The config is read again when asked.
    const raw = p.json("bee-router.json");
    raw.rules = { minWords: 500 };
    writeFileSync(p.configPath, JSON.stringify(raw));
    child.kill("SIGHUP");
    await until(() => out.includes("config read again"), { what: "the reload" });

    child.kill("SIGTERM");
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.ok(!existsSync(join(p.dir, "data", "router.lock")), "the lock is given back");
  } finally {
    child.kill("SIGKILL");
    await hook.close();
    p.cleanup();
  }
});

test("told to stop, run lets the delivery under way finish; a second signal ends it at once", { skip: process.platform === "win32" }, async () => {
  const slow = await held();
  const p = project({ config: { destinations: { hook: { type: "webhook", url: `${slow.url}/in` } } } });
  const lockFile = join(p.dir, "data", "router.lock");
  const queuedFor = () => { try { return readdirSync(join(p.dir, "data", "queue", "hook")); } catch { return []; } };
  const children = [];
  const start = () => {
    const child = spawn(process.execPath, [BIN, "run", "--no-console", "--config", p.configPath], { stdio: ["ignore", "pipe", "pipe"] });
    const o = { child, out: "", gone: false };
    child.stdout.on("data", (d) => { o.out += d; });
    child.stderr.on("data", (d) => { o.out += d; });
    o.exited = new Promise((r) => child.on("exit", (code, signal) => { o.gone = true; r({ code, signal }); }));
    children.push(child);
    return o;
  };
  try {
    // A first pass, so that what Bee records next counts as new. Bee's account only changes while
    // no router is running: each start below finds its conversation in its first look.
    assert.equal((await cli(["once"], { cwd: p.dir })).code, 0);
    p.setWorld((w) => { w.conversations.push(justNow({ id: 8601, short_summary: "Under way" })); });
    const first = start();
    await until(() => slow.requests.length === 1, { timeoutMs: 15_000, what: "the send" });

    // Told to stop while the destination is still answering: it waits, holding its data folder.
    first.child.kill("SIGTERM");
    await sleep(300);
    assert.equal(first.gone, false, "it waits for the send under way");
    assert.equal(p.json("data", "router.lock").pid, first.child.pid);
    slow.answer();
    assert.deepEqual(await first.exited, { code: 0, signal: null });
    assert.equal(p.json("data", "state.json").items["conversation-8601"].to.hook.status, "delivered");
    assert.deepEqual(queuedFor(), []);
    assert.ok(!existsSync(lockFile));
    // So the next start has nothing to send again.
    assert.equal((await cli(["once"], { cwd: p.dir })).code, 0);
    assert.equal(slow.requests.length, 1);

    // A second signal doesn't wait. What was under way stays queued, and the folder is given back.
    p.setWorld((w) => { w.conversations.push(justNow({ id: 8602, short_summary: "Cut short" })); });
    const second = start();
    await until(() => slow.requests.length === 2, { timeoutMs: 15_000, what: "the second send" });
    second.child.kill("SIGTERM");
    await sleep(150);
    assert.equal(second.gone, false);
    second.child.kill("SIGTERM");
    assert.deepEqual(await second.exited, { code: 0, signal: null });
    assert.equal(p.json("data", "state.json").items["conversation-8602"].to.hook.status, "waiting");
    assert.deepEqual(queuedFor(), ["conversation-8602.json"]);
    assert.ok(!existsSync(lockFile));
  } finally {
    for (const child of children) child.kill("SIGKILL");
    await slow.close();
    p.cleanup();
  }
});

// ---------------------------------------------------------------- setting up from the command line

test("routes and destinations: adding, changing and removing them without opening the file", async () => {
  const p = project({ config: filesOnly() });
  const run = (...args) => cli([...args, "--config", p.configPath]);
  try {
    assert.equal((await run("destinations")).out, "✓ notes  Files · notes\n         gets Everything");
    assert.match((await run("routes")).out, /^Everything\n  gets a conversation when\n    · always: it is the only route for conversations\n  delivers to notes\n/);

    // Looked at first, then saved. The route the starter never wrote down is kept.
    const looked = await run("destination", "add", "ideas", "--preset", "notes", "--set", "dir=ideas", "--dry-run");
    assert.equal(looked.out, "Adds the destination ideas: files in a folder.\nEverything will send its conversations to notes and ideas.\nNothing was saved. Run it without --dry-run to save.");
    assert.equal(p.json("bee-router.json").destinations.ideas, undefined);
    const added = await run("destination", "add", "ideas", "--preset", "notes", "--set", "dir=ideas", "--set", "subfolder={{route}}", "--route", "Everything");
    assert.match(added.out, /Saved\. Worker Bee isn't running: it reads this when it starts\.$/);
    assert.deepEqual(p.json("bee-router.json").destinations.ideas, { type: "file", dir: "ideas", subfolder: "{{route}}" });
    assert.deepEqual(p.json("bee-router.json").routes, { Everything: { to: ["notes", "ideas"] } });
    assert.equal(p.json("data/config.previous.json").destinations.ideas, undefined);   // what it was before, to go back to

    const route = await run("route", "add", "Ideas", "--to", "ideas", "--say", "bee idea", "--say", "save idea", "--description", "Things I think of.");
    assert.equal(route.out.split("\n")[0], "Adds the route Ideas: its conversations go to ideas.");
    assert.equal(route.out.split("\n")[1], "Saying “bee idea” or “save idea” sends a conversation to Ideas.");
    const saved = p.json("bee-router.json");
    assert.deepEqual(saved.routes.Ideas, { to: "ideas", description: "Things I think of." });
    assert.deepEqual(saved.rules, { tags: [{ phrases: ["bee idea", "save idea"], route: "Ideas" }], fallback: "Everything" });

    assert.equal((await run("route", "test", "bee idea a door that opens both ways")).out, "Goes to Ideas, because you said “bee idea”. It is delivered to ideas.\nNothing was sent.");
    assert.equal(JSON.parse((await run("route", "test", "nothing much", "--json")).out).route, "Everything");
    assert.match((await run("route", "test", "--type", "todo")).out, /^Skipped: no route takes todos\./);

    // Settings one at a time: a number is a number, a list a list, anything else text.
    await run("destination", "set", "ideas", "--set", "transcript=false", "--set", "maxTranscriptChars=5000", "--set", "filename={{day}} {{title | slug}}", "--unset", "subfolder");
    assert.deepEqual(p.json("bee-router.json").destinations.ideas, { type: "file", dir: "ideas", transcript: false, maxTranscriptChars: 5000, filename: "{{day}} {{title | slug}}" });
    const typed = await run("destination", "add", "runner", "--type", "command", "--set", 'run=["node", "file-it.mjs", ""]', "--set", "stdin=markdown", "--route", "Ideas", "--json");
    assert.deepEqual(JSON.parse(typed.out).summary, ["Adds the destination runner: a program on this machine.", "Ideas will send its conversations to ideas and runner."]);
    assert.deepEqual(p.json("bee-router.json").destinations.runner, { type: "command", run: ["node", "file-it.mjs", ""], stdin: "markdown" });

    await run("route", "set", "Ideas", "--rename", "Thoughts", "--on", "conversation,journal", "--description", "", "--fallback");
    const renamed = p.json("bee-router.json");
    assert.deepEqual(renamed.routes.Thoughts, { to: ["ideas", "runner"], on: ["conversation", "journal"] });
    assert.deepEqual(renamed.rules, { tags: [{ phrases: ["bee idea", "save idea"], route: "Thoughts" }], fallback: "Thoughts" });
    await run("route", "set", "Thoughts", "--say", "bee pitch", "--kind", "pitch");
    assert.deepEqual(p.json("bee-router.json").rules.tags[1], { phrases: ["bee pitch"], route: "Thoughts", kind: "pitch" });

    // Removing: never by surprise.
    const used = await run("destination", "remove", "ideas");
    assert.equal(used.code, 1);
    assert.match(used.err, /ideas is used by Everything and Thoughts\. Take it out of them first, or remove it with detach/);
    assert.equal((await run("destination", "remove", "ideas", "--detach")).code, 0);
    assert.deepEqual(p.json("bee-router.json").routes, { Everything: { to: ["notes"] }, Thoughts: { to: ["runner"], on: ["conversation", "journal"] } });
    const gone = await run("route", "remove", "Thoughts");
    assert.match(gone.out, /^Removes the route Thoughts\.\nSaying “bee idea” or “save idea” no longer sends to Thoughts\./);
    assert.match(gone.err, /note: nothing sends to runner yet\. Say what does with: bee-router destination set "runner" --route <route>/);
    assert.deepEqual(p.json("bee-router.json").rules, { tags: [], fallback: "Everything" });

    // What can't be done is said, and nothing is written.
    const before = p.read("bee-router.json");
    for (const [args, message] of [
      [["route"], /route takes add, set, remove or test/],
      [["route", "add"], /Name the route/],
      [["route", "add", "Everything", "--to", "notes"], /Everything is already a route\. Change it with: bee-router route set/],
      [["route", "add", "New"], /Say where New delivers: --to <destination> \(yours: notes, runner\)/],
      [["route", "set", "Nope", "--to", "notes"], /Nope isn't one of your routes \(Everything\)/],
      [["route", "set", "Everything", "--kind", "memo"], /--kind goes with --say/],
      [["route", "add", "New", "--to", "nowhere"], /"nowhere" isn't one of your destinations/],
      [["route", "remove", "Everything"], /Everything is your only route/],
      [["route", "test"], /Say what was said/],
      [["destination"], /destination takes presets, add, set, remove or test/],
      [["destination", "add", "x"], /Say what x is: --preset <id>/],
      [["destination", "add", "x", "--preset", "nope"], /There is no preset "nope"/],
      [["destination", "add", "x", "--type", "email"], /"email" isn't a type of destination \(webhook, command, file, mcp, hermes\)/],
      [["destination", "add", "x", "--type", "file"], /needs "dir"/],
      [["destination", "add", "notes", "--preset", "notes", "--set", "dir=x"], /notes is already a destination/],
      [["destination", "add", "x", "--preset", "notes", "--set", "dir"], /--set takes key=value/],
      [["destination", "set", "nope", "--set", "dir=x"], /nope isn't one of your destinations \(notes, runner\)/],
      [["destination", "set", "notes", "--type", "webhook"], /can't be changed\. Add a new one/],
      [["destination", "set", "notes", "--alerts", "--no-alerts"], /not both/],
      [["destination", "set", "notes", "--alerts"], /"notes" writes files\. Alerts need a webhook/],
      [["destination", "set", "notes"], /No settings would change/],
      [["destination", "test", "nope"], /nope isn't one of your destinations/],
    ]) {
      const r = await run(...args);
      assert.ok(r.code === 1 || r.code === 2, args.join(" "));
      assert.match(r.err, message, args.join(" "));
    }
    assert.equal(p.read("bee-router.json"), before);
  } finally { p.cleanup(); }
});

test("private values: asked for unseen or piped in, never on the command line, and never printed", async () => {
  const p = project({ config: filesOnly() });
  const run = (args, options) => cli([...args, "--config", p.configPath], options);
  try {
    assert.equal((await run(["secrets"])).out, "Your destinations ask for no private values.");
    // A command line stays in the shell's history: a private setting is refused there.
    const refused = await run(["destination", "add", "drive", "--preset", "google-docs", "--set", "url=https://script.example.com/x", "--set", "token=t"]);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /url and token are private, and a command line stays in your shell's history/);
    assert.equal(p.json("bee-router.json").destinations.drive, undefined);

    // With nobody at the keyboard it is added, and what is missing is named with the command that sets it.
    const added = await run(["destination", "add", "drive", "--preset", "google-docs", "--route", "Everything"]);
    assert.match(added.out, /Still to set: DRIVE_WEBAPP_URL and DRIVE_TOKEN\.\n {2}bee-router secret set DRIVE_WEBAPP_URL\n {2}bee-router secret set DRIVE_TOKEN$/);
    assert.equal((await run(["secrets"])).out, "✗ DRIVE_WEBAPP_URL  not set  (drive)\n✗ DRIVE_TOKEN       not set  (drive)\n\nSet one with: bee-router secret set <NAME>");

    const piped = await run(["secret", "set", "DRIVE_TOKEN"], { input: async () => "made-up token 123\n" });
    assert.equal(piped.out, "DRIVE_TOKEN is set. Worker Bee isn't running: it reads this when it starts.");
    const asked = [];
    const typed = await run(["secret", "set", "DRIVE_WEBAPP_URL"], { ask: async (q) => { asked.push(q); return "https://script.example.com/macros/s/abc/exec?x=1&y=2"; } });
    assert.deepEqual(asked, ["DRIVE_WEBAPP_URL: "]);
    assert.equal(typed.code, 0);
    assert.equal(p.read(".env"), "\nDRIVE_TOKEN='made-up token 123'\nDRIVE_WEBAPP_URL='https://script.example.com/macros/s/abc/exec?x=1&y=2'\n");
    if (process.platform !== "win32") assert.equal(statSync(join(p.dir, ".env")).mode & 0o777, 0o600);
    const listed = await run(["secrets"]);
    assert.equal(listed.out, "✓ DRIVE_WEBAPP_URL  set  (drive)\n✓ DRIVE_TOKEN       set  (drive)");
    for (const r of [piped, typed, listed, await run(["secrets", "--json"]), await run(["destinations"])]) assert.ok(!`${r.out}${r.err}`.includes("made-up token") && !`${r.out}${r.err}`.includes("macros/s/abc"));

    // The environment wins over the file, and that is said.
    const shadowed = await run(["secret", "set", "DRIVE_TOKEN"], { input: async () => "another", env: { DRIVE_TOKEN: "from-env" } });
    assert.match(shadowed.err, /the environment also sets DRIVE_TOKEN, and the environment wins/);
    assert.match((await run(["secrets"], { env: { DRIVE_TOKEN: "from-env" } })).out, /✓ DRIVE_TOKEN       set, in the environment  \(drive\)/);

    for (const [args, options, message] of [
      [["secret", "set", "DRIVE_TOKEN", "the-value"], {}, /doesn't go on the command line/],
      [["secret", "set", "OTHER"], { input: async () => "x" }, /No destination uses \$\{OTHER\}\. They ask for: DRIVE_WEBAPP_URL, DRIVE_TOKEN\./],
      [["secret", "set", "DRIVE_TOKEN"], { input: async () => "\n" }, /No value was given for DRIVE_TOKEN\. Nothing was saved\./],
      [["secret", "set", "DRIVE_TOKEN"], { input: async () => "two\nlines\n" }, /a value is one line/],
      [["secret"], {}, /Use: bee-router secret set <NAME>/],
    ]) {
      const r = await run(args, options);
      assert.notEqual(r.code, 0, args.join(" "));
      assert.match(r.err, message, args.join(" "));
    }

    // Someone at the keyboard is asked for a preset's private answers as it is added.
    const questions = [];
    const answered = await run(["destination", "add", "hook", "--preset", "webhook"], { ask: async (q) => { questions.push(q); return " https://hooks.example.com/catch/abc "; } });
    assert.deepEqual(questions, ["Address: "]);
    assert.ok(!answered.out.includes("Still to set"));
    assert.match(p.read(".env"), /^HOOK_URL=https:\/\/hooks\.example\.com\/catch\/abc$/m);
    assert.equal(p.json("bee-router.json").destinations.hook.url, "${HOOK_URL}");
    assert.ok(!p.read("bee-router.json").includes("hooks.example.com"));
  } finally { p.cleanup(); }
});

test("with the router running, a change from the command line goes through it and is in use at once", async () => {
  const hook = await receiver();
  const p = project({ config: { destinations: { notes: { type: "file", dir: "notes" }, hook: { type: "webhook", url: "${HOOK_URL}" } } } });
  const loaded = p.load();
  const router = createRouter(loaded, { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  const port = await server.ready;
  const run = (args, options) => cli([...args, "--config", p.configPath], options);
  try {
    assert.equal(router.snapshot().status.destinations.find((d) => d.name === "hook").ready, false);
    assert.equal((await run(["secret", "set", "HOOK_URL"], { input: async () => `${hook.url}/in` })).out, "HOOK_URL is set, and in use.");
    assert.equal(router.snapshot().status.destinations.find((d) => d.name === "hook").ready, true);

    const added = await run(["route", "add", "Hooked", "--to", "hook", "--say", "bee hook"]);
    assert.match(added.out, /Saved, and in use\.$/);
    assert.deepEqual(router.cfg().routes.Hooked, { to: ["hook"], on: ["conversation"] });
    assert.match(router.LOG.join("\n"), /settings saved from the command line/);
    assert.equal((await run(["route", "add", "Dry", "--to", "notes", "--dry-run"])).out.split("\n").at(-1), "Nothing was saved. Run it without --dry-run to save.");
    assert.equal(router.cfg().routes.Dry, undefined);

    // The same config under another spelling of its path (a folder reached through a link) is the same
    // running router: the change goes through it, not into the file behind its back.
    if (process.platform !== "win32") {
      const link = `${p.dir}-link`;
      symlinkSync(p.dir, link);
      try {
        const linked = await cli(["route", "add", "ViaLink", "--to", "notes", "--config", join(link, "bee-router.json")]);
        assert.match(linked.out, /Saved, and in use\.$/);
        assert.deepEqual(router.cfg().routes.ViaLink, { to: ["notes"], on: ["conversation"] });
      } finally { rmSync(link); }
    }

    const tested = await run(["destination", "test", "hook"]);
    assert.equal(tested.code, 0);
    assert.match(tested.out, /^Sent a made-up conversation: “Booth chat with Northwind Logistics about a dispatcher pilot”\n✓ hook: /);
    assert.equal(hook.requests.length, 1);
    hook.respond(() => ({ status: 500, body: "no" }));
    const failed = await run(["destination", "test", "hook", "--json"]);
    assert.equal(failed.code, 1);
    assert.equal(JSON.parse(failed.out).delivered, false);

    // open: the pass travels in a file only its owner can read, and opens the console once.
    const opened = [];
    const open = await run(["open"], { launch: async (file) => { opened.push(file); return true; } });
    assert.equal(open.code, 0);
    assert.equal(open.out.split("\n")[0], `Opened http://127.0.0.1:${port}/ in your browser, unlocked for 30 minutes.`);
    assert.deepEqual(opened, [join(p.dir, "data", "open-console.html")]);
    if (process.platform !== "win32") assert.equal(statSync(opened[0]).mode & 0o777, 0o600);
    const page = readFileSync(opened[0], "utf8");
    const address = page.match(/content="0;url=([^"]+)"/)[1];
    // To the address the console listens on, by number. Under the name "localhost" the browser may try
    // the other loopback address first, and whatever program had taken that one would be handed the pass.
    assert.match(address, new RegExp(`^http://127\\.0\\.0\\.1:${port}/#unlock=ticket\\.\\d+\\.[\\w-]+\\.[\\w-]+$`));
    assert.ok(!page.includes("localhost"));
    assert.ok(!open.out.includes("ticket."), "the pass is never printed");
    const unlock = () => fetch(`http://127.0.0.1:${port}/api/unlock`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bee-Console": "1" }, body: JSON.stringify({ ticket: address.split("#unlock=")[1] }) });
    const first = await unlock();
    assert.equal(first.status, 200);
    assert.equal(existsSync(opened[0]), false, "once the pass is used, the page that carried it is gone");
    const { key } = await first.json();
    const read = await fetch(`http://127.0.0.1:${port}/api/editor`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": key }, body: JSON.stringify({ action: "read" }) });
    assert.equal((await read.json()).path, p.configPath);
    assert.equal((await unlock()).status, 401);

    // No screen to open a browser on: said so, with the other way in, and no pass is left lying about.
    const headless = await run(["open"], { launch: async () => false });
    assert.equal(headless.code, 1);
    assert.match(headless.out, /There is no screen here to open a browser on\.\n.*\nTo unlock it there, paste a key from: bee-router config-key$/s);
    assert.equal(existsSync(join(p.dir, "data", "open-console.html")), false);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await router.stop();
    await hook.close();
    p.cleanup();
  }
  // And without a router, there is nothing to open.
  const p2 = project({ config: filesOnly() });
  try {
    const r = await cli(["open", "--config", p2.configPath]);
    assert.equal(r.code, 1);
    assert.match(r.err, /Worker Bee isn't running with its console on this machine/);
  } finally { p2.cleanup(); }
});

test("a lock that outlived its router: whatever sits on its port is sent no key and no private value", async () => {
  const p = project({ config: { destinations: { hook: { type: "webhook", url: "${HOOK_URL}" } } } });
  // It answers yes to everything, as something would that wanted to be taken for the router.
  const other = await receiver(() => ({ body: { proof: "made-up", saved: true, names: ["HOOK_URL"], summary: ["Done."], settings: [] } }));
  let listening = true;
  // The lock a router leaves when it is stopped hard, once its process number belongs to something else that is alive.
  mkdirSync(join(p.dir, "data"), { recursive: true });
  writeFileSync(join(p.dir, "data", "router.lock"), JSON.stringify({
    pid: process.pid, since: new Date().toISOString(), editor: { key: "k".repeat(43), host: "127.0.0.1", port: other.port, path: p.configPath },
  }), { mode: 0o600 });
  const run = (args, options) => cli([...args, "--config", p.configPath], options);
  const secret = "made-up-private-value-123";
  try {
    const set = await run(["secret", "set", "HOOK_URL"], { input: async () => secret });
    assert.equal(set.code, 1);
    assert.match(set.err, /^bee-router: What answers on 127\.0\.0\.1:\d+ isn't the Worker Bee this config belongs to, so nothing was sent to it\./);
    assert.equal((await run(["route", "add", "Hooked", "--to", "hook", "--say", "bee hook"])).code, 1);
    assert.equal((await run(["destination", "test", "hook"])).code, 1);
    // Nor is the browser sent there with a pass.
    const opened = [];
    const open = await run(["open"], { launch: async (file) => { opened.push(file); return true; } });
    assert.equal(open.code, 1);
    assert.match(open.err, /isn't the Worker Bee this config belongs to/);
    assert.deepEqual([opened, existsSync(join(p.dir, "data", "open-console.html"))], [[], false]);
    // All it was ever sent is the question: no key, and nothing of the owner's.
    assert.deepEqual(other.requests.map((r) => r.url), ["/api/hello", "/api/hello", "/api/hello", "/api/hello"]);
    for (const r of other.requests) {
      assert.equal(r.headers["x-worker-bee-key"], undefined);
      assert.deepEqual(Object.keys(r.json), ["nonce"]);
      assert.ok(!r.body.includes(secret));
    }
    // And what it answered was believed in nothing: no value was kept, no route was added.
    assert.ok(!p.read(".env").includes(secret));
    assert.equal(p.json("bee-router.json").routes, undefined);

    // A router from before this question knows no such address. Said for what it is.
    other.respond(() => ({ status: 404, body: { error: "Not found" } }));
    assert.match((await run(["secret", "set", "HOOK_URL"], { input: async () => secret })).err, /^bee-router: The Worker Bee that is running is older than this command\. Restart it, then run this again\.$/);
    // And nothing on the port at all.
    await other.close();
    listening = false;
    assert.match((await run(["secret", "set", "HOOK_URL"], { input: async () => secret })).err, /^bee-router: Worker Bee isn't answering on 127\.0\.0\.1:\d+, though its lock file says it is running\. Start it again, then run this again\.$/);
    assert.ok(!p.read(".env").includes(secret));
  } finally {
    if (listening) await other.close();
    p.cleanup();
  }
});

test("the key comes with where not to paste it when another program answers as localhost", async (t) => {
  const squatter = listener((socket) => socket.destroy());
  // Not every machine has the second of its own addresses.
  if (!(await new Promise((resolve) => { squatter.once("error", () => resolve(false)); squatter.listen(0, "::1", () => resolve(true)); }))) return t.skip("this machine has no [::1]");
  const port = squatter.address().port;
  const p = project({ config: { destinations: { notes: { type: "file", dir: "notes" } }, console: { port } } });
  const router = createRouter(p.load(), { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => squatter.close(r));
    await router.stop();
    p.cleanup();
  });
  assert.equal(await server.ready, port);
  const r = await cli(["config-key", "--config", p.configPath]);
  assert.equal(r.code, 0);
  assert.match(r.out, /^owner\.\d+\.[A-Za-z0-9_-]+$/);
  assert.equal(r.err, `note: another program answers as localhost:${port} on this machine. Paste this key only at http://127.0.0.1:${port}`);
});

test("a lock that isn't Worker Bee's own is not believed: nothing goes where it points, and nothing is saved behind a router's back", { skip: process.platform === "win32" }, async () => {
  const p = project({ config: { destinations: { hook: { type: "webhook", url: "${HOOK_URL}" } } } });
  // Whoever put the lock there would like the key, the pass and the value.
  const other = await receiver(() => ({ body: { proof: "made-up", saved: true, names: ["HOOK_URL"], summary: ["Done."], settings: [] } }));
  mkdirSync(join(p.dir, "data"), { recursive: true });
  const lock = join(p.dir, "data", "router.lock"), elsewhere = join(p.dir, "elsewhere.json");
  const text = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), editor: { key: "k".repeat(43), host: "127.0.0.1", port: other.port, path: p.configPath } });
  // A lock another user put there is theirs. Nobody but root can make one that isn't, so the test says who is asking instead.
  const me = process.getuid;
  const plant = {
    "it belongs to another user": () => { writeFileSync(lock, text, { mode: 0o600 }); process.getuid = () => me() + 1; },
    "it is a link to a file somewhere else": () => { process.getuid = me; rmSync(lock, { force: true }); writeFileSync(elsewhere, text, { mode: 0o600 }); symlinkSync(elsewhere, lock); },
    // A file of the user's own that anyone may write, given the lock's name as a second name.
    "it is a second name for another file": () => { rmSync(lock, { force: true }); linkSync(elsewhere, lock); },
    // Opening a pipe waits for someone to write into it: a command must not be held by that.
    "it is a pipe nobody writes into": () => { rmSync(lock, { force: true }); execFileSync("mkfifo", [lock]); },
  };
  const run = (args, options) => cli([...args, "--config", p.configPath], options);
  const secret = "made-up-private-value-123";
  const before = p.read("bee-router.json");
  const bridge = new McpClient(process.execPath, [BIN, "mcp", "--config", p.configPath, "--allow-write"]);
  try {
    await bridge.open(5000);
    for (const [how, put] of Object.entries(plant)) {
      put();
      const asked = [
        [["secret", "set", "HOOK_URL"], { input: async () => secret }],
        [["route", "add", "Hooked", "--to", "hook", "--say", "bee hook"]],
        [["destination", "test", "hook"]],
        [["open"], { launch: async () => true }],
        [["config-key"]],
      ];
      for (const [args, options] of asked) {
        const r = await run(args, options);
        assert.equal(r.code, 1, `${args.join(" ")}, when ${how}`);
        assert.match(r.err, /router\.lock isn't Worker Bee's own lock: it belongs to another user, or it is a link to another file\. It says where a key would be sent, so nothing was sent and nothing was saved\./, how);
        assert.equal(r.out, "");
      }
    }
    // The agents' bridge reads the same lock (a pipe, by now), and is told the same.
    await assert.rejects(bridge.call("worker_bee_get_config", {}), /isn't Worker Bee's own lock/);
    // Asking whether it runs isn't held by the pipe either.
    assert.match((await run(["status"])).out, /^Not running\./);
    // A lock that is there and can't be read is the lock of a Worker Bee that someone else runs.
    // That is said. It isn't taken for "not running", with the value then saved behind its back.
    if (me() !== 0) {
      rmSync(lock, { force: true });
      writeFileSync(lock, text, { mode: 0o000 });
      const r = await run(["secret", "set", "HOOK_URL"], { input: async () => secret });
      assert.equal(r.code, 1);
      assert.match(r.err, /router\.lock can't be read: Worker Bee runs here as another user\. Nothing was sent and nothing was saved\. Run this as the user Worker Bee runs as\.$/);
    }
    assert.deepEqual(other.requests, []);
    assert.ok(!p.read(".env").includes(secret));
    assert.equal(p.read("bee-router.json"), before);
    assert.equal(existsSync(join(p.dir, "data", "open-console.html")), false);
  } finally {
    process.getuid = me;
    await bridge.close();
    await other.close();
    p.cleanup();
  }
});
