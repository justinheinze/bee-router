// The engine, end to end: a pretend Bee account, local receivers, and a clock the test moves.

import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { statSync, lstatSync, existsSync, readdirSync, appendFileSync, symlinkSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRouter } from "../src/router.mjs";
import { run, ProcessError } from "../src/proc.mjs";
import { conv, said, words, sampleRaw, receiver, held, project, until, sleep, T0, EXPO, VENUE, FIX, FAKE_MCP, FAKE_CLASSIFIER, readFileSync, writeFileSync, mkdirSync, rmSync, join } from "../test-support/helpers.mjs";

const MIN = 60_000;
const ENV = { DOCS_TOKEN: "tok-1234567890", HERMES_SECRET: "hermes-secret-9", TASKS_API_KEY: "tasks-key-4242" };

/** A work route to a document webhook, and a personal route to an agent and an archive folder. */
function configFor(docs, agent, change = (c) => c) {
  const c = sampleRaw();
  c.destinations = {
    docs: {
      type: "webhook", url: `${docs.url}/exec`,
      body: { id: "{{id}}", title: "{{doc.title}}", blocks: "{{doc.blocks}}", force: "{{resend}}", subfolder: "{{doc.subfolder}}", token: "${DOCS_TOKEN}" },
      response: { ok: "ok", error: "error", link: "url" },
    },
    agent: { type: "hermes", url: `${agent.url}/webhooks/bee`, secret: "${HERMES_SECRET}", stateDb: "hermes-state.db" },
    archive: { type: "file", dir: "archive/Personal" },
  };
  c.routes = { Work: { to: "docs" }, Personal: { to: ["agent", "archive"] } };
  return change(c) ?? c;
}

async function setup({ change, env = ENV, world = {}, options = {} } = {}) {
  const docs = await receiver(() => ({ body: { ok: true, url: "https://docs.example.com/d/abc" } }));
  const agent = await receiver(() => ({ status: 202, body: { status: "accepted" } }));
  const p = project({ config: configFor(docs, agent, change), env, world });
  const clock = { t: T0 };
  const routers = [];
  const make = (opts = {}) => {
    const r = createRouter(p.load(), { now: () => clock.t, echo: false, ...options, ...opts });
    routers.push(r);
    return r;
  };
  // stop() is waited for: what a router has under way finishes before its folder is taken away.
  const cleanup = async () => { await Promise.all(routers.map((r) => r.stop())); await docs.close(); await agent.close(); p.cleanup(); };
  /** Adds a conversation that started a minute after "now" and puts the clock after its end. */
  const record = (c) => {
    const start = clock.t + MIN;
    const full = { ...c, start_time: start, end_time: start + 10 * MIN };
    full.transcriptions = (full.transcriptions ?? []).map((t) => ({ ...t, utterances: t.utterances.map((u, i) => ({ ...u, spoken_at: start + (i + 1) * 5000 })) }));
    p.setWorld((w) => { w.conversations.push(full); });
    clock.t = start + 15 * MIN;
    return full;
  };
  return { docs, agent, p, clock, make, cleanup, record };
}

const key = (id) => `conversation-${id}`;

const journal = (p) => p.read("data", "deliveries.jsonl").trim().split("\n").map((l) => JSON.parse(l));
const queued = (p, dest) => { try { return readdirSync(join(p.dir, "data", "queue", dest)).filter((f) => f.endsWith(".json")); } catch { return []; } };

test("the first run starts from now: what Bee already has is left alone, unless asked to go back", async () => {
  const old = conv({ id: 4000, start_time: T0 - 60 * MIN, end_time: T0 - 50 * MIN });
  const s = await setup({ world: { conversations: [old] } });
  try {
    const r = s.make();
    await r.once();
    assert.equal(r.state().since, T0);
    assert.deepEqual(r.state().items, {});
    assert.equal(s.agent.requests.length, 0);
    if (process.platform !== "win32") assert.equal(statSync(join(s.p.dir, "data", "state.json")).mode & 0o777, 0o600);
    if (process.platform !== "win32") assert.equal(statSync(join(s.p.dir, "data")).mode & 0o777, 0o700);
    // A second router on the same data keeps the same starting point.
    s.clock.t += 5 * MIN;
    const again = s.make();
    await again.once();
    assert.equal(again.state().since, T0);
  } finally { await s.cleanup(); }

  const b = await setup({ world: { conversations: [old] } });
  try {
    const r = b.make({ backfill: true });
    await r.once();
    assert.equal(r.state().since, T0 - 90 * 86_400_000);   // as far back as delivery.historyDays
    assert.equal(r.state().items[key(4000)].route, "Personal");
    assert.equal(b.agent.requests.length, 1);
  } finally { await b.cleanup(); }
});

test("a look at Bee reads one page on a quiet day, and goes all the way back once an hour", async () => {
  const HOUR = 60 * MIN;
  // 230 conversations over the last days: more than two of the largest pages Bee gives.
  const all = Array.from({ length: 230 }, (_, i) => conv({ id: 3000 + i, start_time: T0 - (i + 1) * HOUR, end_time: T0 - (i + 1) * HOUR + 10 * MIN }));
  let lists = [];
  // Bee's list as the CLI gives it (newest first, in pages), without starting a process for each call.
  const bee = {
    async json(...args) {
      const [group, verb, ...rest] = args.map(String);
      const flag = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
      if (group === "conversations" && verb === "list") {
        lists.push(rest.join(" "));
        const limit = Number(flag("--limit")), from = Number(flag("--cursor") ?? 0);
        const sorted = [...all].sort((a, b) => b.start_time - a.start_time);
        return { conversations: sorted.slice(from, from + limit), next_cursor: from + limit < sorted.length ? String(from + limit) : null, timezone: "America/Chicago" };
      }
      if (group === "conversations" && verb === "get") return { conversation: all.find((c) => String(c.id) === rest[0]) ?? null };
      throw new Error(`not expected: bee ${args.join(" ")}`);
    },
  };
  const s = await setup({ options: { bee } });
  const look = async (r) => { lists = []; await r.once(); return lists; };
  try {
    // Asked to go back on its first run, it takes in all of them, not only the newest pages.
    const r = s.make({ backfill: true });
    assert.deepEqual(await look(r), ["--limit 100", "--limit 100 --cursor 100", "--limit 100 --cursor 200"]);
    assert.equal(Object.keys(r.state().items).length, 230);
    assert.equal(s.agent.requests.length, 230);

    // Nothing new: one small page.
    s.clock.t += 2 * MIN;
    assert.deepEqual(await look(r), ["--limit 20"]);

    // Something new: its page, then the next one, which has nothing new on it.
    all.push(conv({ id: 3500, start_time: s.clock.t, end_time: s.clock.t + 10 * MIN }));
    s.clock.t += 15 * MIN;
    assert.deepEqual(await look(r), ["--limit 20", "--limit 20 --cursor 20"]);
    assert.equal(r.state().items[key(3500)].to.agent.status, "delivered");

    // A recording that reaches Bee days late sits far down the list: the hourly look back finds it.
    all.push(conv({ id: 3600, start_time: T0 - 100 * HOUR - 30 * MIN, end_time: T0 - 100 * HOUR - 20 * MIN }));
    s.clock.t += 2 * MIN;
    assert.deepEqual(await look(r), ["--limit 20"]);
    assert.equal(r.state().items[key(3600)], undefined);
    s.clock.t += HOUR;
    assert.deepEqual(await look(r), ["--limit 100", "--limit 100 --cursor 100", "--limit 100 --cursor 200"]);
    assert.equal(r.state().items[key(3600)].to.agent.status, "delivered");
    assert.equal(s.agent.requests.length, 232);

    // A router started later on the same data knows when the last look back was.
    s.clock.t += 2 * MIN;
    assert.deepEqual(await look(s.make()), ["--limit 20"]);
  } finally { await s.cleanup(); }
});

test("a finished conversation goes to every destination of its route, once", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    const c = s.record(conv({ id: 5001 }));
    await r.once();

    // The agent got Hermes's body, signed.
    assert.equal(s.agent.requests.length, 1);
    const [req] = s.agent.requests;
    assert.equal(req.url, "/webhooks/bee");
    assert.equal(req.json.event_type, "bee.conversation");
    assert.equal(req.json.id, "5001");
    assert.equal(req.json.why, "no rule matched");
    assert.equal(req.json.minutes, 10);
    assert.match(req.json.transcript, /^Sam: Thanks for stopping by/);
    const ts = req.headers["x-webhook-timestamp"];
    assert.equal(req.headers["x-webhook-signature-v2"], createHmac("sha256", "hermes-secret-9").update(`${ts}.${req.body}`).digest("hex"));

    // The archive got a private Markdown file.
    const day = new Date(c.start_time).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    const file = join(s.p.dir, "archive", "Personal", `${day}-5001-chat-with-acme-logistics-lead-about-edi.md`);
    assert.match(readFileSync(file, "utf8"), /^# Chat with Acme logistics lead about EDI\n\n- \*\*Conversation ID:\*\* 5001\n/);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(s.docs.requests.length, 0);

    const item = r.state().items[key(5001)];
    assert.equal(item.route, "Personal");
    assert.equal(item.why, "no rule matched");
    assert.equal(item.title, "Chat with Acme logistics lead about EDI");
    assert.equal(item.minutes, 10);
    assert.equal(item.words, 31);
    assert.equal(item.to.agent.status, "delivered");
    assert.equal(item.to.agent.detail, "Hermes accepted it");
    assert.equal(item.to.archive.status, "delivered");
    assert.equal(item.to.archive.link, file);
    assert.deepEqual(queued(s.p, "agent"), []);
    assert.deepEqual(queued(s.p, "archive"), []);
    assert.deepEqual(journal(s.p).map((j) => `${j.key} ${j.destination} ${j.status} ${j.attempt}`), ["conversation-5001 agent delivered 1", "conversation-5001 archive delivered 1"]);

    // Looking again changes nothing.
    s.clock.t += 5 * MIN;
    await r.once();
    await s.make().once();
    assert.equal(s.agent.requests.length, 1);
    assert.equal(journal(s.p).length, 2);

    const snap = r.snapshot();
    assert.equal(snap.activity.length, 1);
    const row = snap.activity[0];
    assert.equal(row.status, "delivered");
    assert.equal(row.route, "Personal");
    assert.deepEqual(row.deliveries.map((d) => `${d.destination}:${d.status}`), ["agent:delivered", "archive:delivered"]);
    assert.equal(row.deliveries[0].label, `Hermes · 127.0.0.1:${s.agent.port}`);
    assert.ok(row.deliveredAt);
    assert.deepEqual(snap.waiting, []);
    assert.deepEqual(snap.failed, []);
    assert.deepEqual(snap.routes, [
      { name: "Work", on: ["conversation"], to: ["docs"], ready: true, missing: [] },
      { name: "Personal", on: ["conversation"], to: ["agent", "archive"], ready: true, missing: [] },
    ]);
    assert.deepEqual(snap.kinds, { prospect: "Prospect / Lead", memo: "Quick voice memo" });
    assert.equal(snap.timeZone, "America/Chicago");   // the one schedules run in, for a console opened somewhere else
  } finally { await s.cleanup(); }

  // With none in the config, it is this machine's.
  const b = await setup({ change: (c) => { delete c.timeZone; return c; } });
  try {
    assert.equal(b.make().snapshot().timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  } finally { await b.cleanup(); }
});

test("a spoken tag sends it to the work document with its kind; a schedule files it in a subfolder", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.record(said("Bee prospect. Just talked with Robin at Globex about testing next month.", { id: 5002 }));
    await r.once();
    const sent = s.docs.requests[0].json;
    assert.equal(sent.id, "5002");
    assert.match(sent.title, /^Prospect · \d{4}-\d{2}-\d{2} · Chat with Acme logistics lead about EDI$/);
    assert.strictEqual(sent.force, false);
    assert.strictEqual(sent.subfolder, null);
    assert.equal(sent.token, "tok-1234567890");
    assert.ok(sent.blocks.some((b) => b.type === "kv" && b.label === "Type" && b.text === "Prospect / Lead"));
    const item = r.state().items[key(5002)];
    assert.equal(item.route, "Work");
    assert.equal(item.kind, "prospect");
    assert.equal(item.why, 'said "bee prospect"');
    assert.equal(item.to.docs.link, "https://docs.example.com/d/abc");
    assert.equal(s.agent.requests.length, 0);
  } finally { await s.cleanup(); }

  // During the expo, at the venue.
  const e = await setup();
  try {
    e.clock.t = EXPO - 5 * MIN;
    const r = e.make();
    await r.once();
    e.p.setWorld((w) => { w.conversations.push(conv({ id: 5003, start_time: EXPO, end_time: EXPO + 10 * MIN, primary_location: VENUE })); });
    e.clock.t = EXPO + 15 * MIN;
    await r.once();
    const sent = e.docs.requests[0].json;
    assert.equal(sent.subfolder, "Trade Expo 2027");
    assert.equal(sent.title, "Prospect · 2027-02-07 · Chat with Acme logistics lead about EDI");
    assert.equal(r.state().items[key(5003)].why, "during Trade Expo 2027");
    assert.equal(r.state().items[key(5003)].kind, "prospect");
  } finally { await e.cleanup(); }
});

test("what is skipped is remembered, with the reason", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.record(said("Hello there, how are you?", { id: 6001 }));
    s.record(said(`Bee work. ${words(40)} this part is off the record ${words(40)}`, { id: 6002 }));
    await r.once();
    assert.equal(r.state().items[key(6001)].skipped, "only 5 words");
    assert.equal(r.state().items[key(6002)].skipped, 'said "off the record"');
    assert.equal(s.agent.requests.length + s.docs.requests.length, 0);
    const rows = r.snapshot().activity;
    assert.deepEqual(rows.map((x) => `${x.id}:${x.status}:${x.skipped}`), ['6002:skipped:said "off the record"', "6001:skipped:only 5 words"]);
    assert.deepEqual(rows[0].deliveries, []);
  } finally { await s.cleanup(); }
});

test("a conversation waits until Bee has finished it, and for its final transcript", async () => {
  const s = await setup({ change: (c) => { c.bee = { finalizeGraceSeconds: 120 }; return c; } });
  try {
    const r = s.make();
    await r.once();
    const start = s.clock.t + MIN;
    s.p.setWorld((w) => { w.conversations.push(conv({ id: 7001, start_time: start, end_time: start + 5 * MIN, state: "PROCESSING" })); });
    s.clock.t = start + 6 * MIN;
    await r.once();
    assert.equal(r.state().items[key(7001)], undefined);

    // Marked done, but only the live transcript and no full summary yet, 20 seconds after it ended.
    s.p.setWorld((w) => {
      Object.assign(w.conversations[0], { state: "COMPLETED", summary: "", transcriptions: [{ id: 1, realtime: true, utterances: [{ id: 1, spoken_at: start + 1000, text: words(30) }] }] });
    });
    s.clock.t = start + 5 * MIN + 20_000;
    await r.once();
    assert.equal(r.state().items[key(7001)], undefined);
    assert.match(r.LOG.at(-1), /#7001 waiting a moment for Bee to finish its transcript and summary/);
    r.stop();   // drops the timer that would look again in 30 seconds

    // Past the grace period: taken as it is.
    s.clock.t = start + 5 * MIN + 130_000;
    const later = s.make();
    await later.once();
    assert.equal(later.state().items[key(7001)].route, "Personal");
    assert.equal(s.agent.requests[0].json.bee_summary, "Chat with Acme logistics lead about EDI");
  } finally { await s.cleanup(); }
});

test("a delivery that fails is tried again later, then set aside, and Retry puts it back", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 3, backoffSeconds: [60, 120] }; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.docs.respond(() => ({ body: { ok: false, error: "the folder is gone" } }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5010 }));
    await r.once();
    assert.equal(s.docs.requests.length, 1);
    assert.equal(r.state().attempts["docs/conversation-5010"], 1);
    assert.equal(r.state().retryAfter["docs/conversation-5010"], s.clock.t + 60_000);
    assert.equal(r.state().items[key(5010)].to.docs.status, "waiting");
    assert.equal(r.state().items[key(5010)].to.docs.error, "docs said: the folder is gone");
    let snap = r.snapshot();
    assert.equal(snap.activity[0].status, "waiting");
    assert.deepEqual(snap.waiting.map((w) => [w.key, w.destination, w.attempts, w.retryAt]), [["conversation-5010", "docs", 1, new Date(s.clock.t + 60_000).toISOString()]]);

    // Too soon: not tried.
    s.clock.t += 30_000;
    await r.once();
    assert.equal(s.docs.requests.length, 1);
    // After the first wait, then after the second.
    s.clock.t += 31_000;
    await r.once();
    assert.equal(s.docs.requests.length, 2);
    assert.equal(r.state().retryAfter["docs/conversation-5010"], s.clock.t + 120_000);
    s.clock.t += 121_000;
    await r.once();
    assert.equal(s.docs.requests.length, 3);
    // The same delivery each time, for a receiver that wants to tell a retry from a new one.
    assert.equal(new Set(s.docs.requests.map((q) => q.headers["idempotency-key"])).size, 1);

    // Three attempts: set aside.
    assert.deepEqual(queued(s.p, "docs"), []);
    assert.ok(existsSync(join(s.p.dir, "data", "failed", "docs", "conversation-5010.json")));
    assert.equal(r.state().items[key(5010)].to.docs.status, "failed");
    assert.equal(r.state().retryAfter["docs/conversation-5010"], undefined);
    snap = r.snapshot();
    assert.equal(snap.activity[0].status, "failed");
    assert.deepEqual(snap.failed, [{ key: "conversation-5010", type: "conversation", id: "5010", destination: "docs", title: "Chat with Acme logistics lead about EDI", error: "docs said: the folder is gone" }]);
    assert.deepEqual(snap.status.problems.map((p) => p.key), ["failed:conversation-5010:docs"]);
    assert.match(snap.status.problems[0].title, /^couldn't deliver "Chat with Acme logistics lead about EDI" to docs$/);
    assert.deepEqual(journal(s.p).map((j) => `${j.status} ${j.attempt}`), ["retry 1", "retry 2", "failed 3"]);
    s.clock.t += 60 * MIN;
    await r.once();
    assert.equal(s.docs.requests.length, 3);

    // A restart remembers that it failed.
    const restarted = s.make();
    restarted.init();
    assert.deepEqual(restarted.snapshot().status.problems.map((p) => p.key), ["failed:conversation-5010:docs"]);
    restarted.stop();

    // Fixed: Retry delivers it.
    assert.throws(() => r.retry("docs", "conversation-9999"), /Not a failed delivery/);
    assert.throws(() => r.retry("../../etc", "passwd"), /Not a failed delivery/);
    s.docs.respond(() => ({ body: { ok: true, url: "https://docs.example.com/d/fixed" } }));
    r.retry("docs", "conversation-5010");
    await until(() => r.state().items[key(5010)].to.docs.status === "delivered", { what: "the retry to be delivered" });
    assert.equal(r.state().items[key(5010)].to.docs.link, "https://docs.example.com/d/fixed");
    assert.equal(r.state().attempts["docs/conversation-5010"], undefined);
    assert.deepEqual(r.snapshot().status.problems, []);
    assert.deepEqual(r.snapshot().failed, []);
  } finally { await s.cleanup(); }
});

test("a destination that is down makes its items wait, uses no attempts, and holds nothing else up", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.agent.respond(() => ({ status: 503, body: "" }));
    s.record(conv({ id: 5020 }));
    s.record(conv({ id: 5021, short_summary: "Dinner plans for Friday" }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5022 }));
    await r.once();
    // One try at the agent, then the rest of its queue waits; the archive and the work document are untouched by it.
    assert.equal(s.agent.requests.length, 1);
    assert.deepEqual(queued(s.p, "agent"), ["conversation-5020.json", "conversation-5021.json"]);
    assert.deepEqual(r.state().attempts, {});
    assert.equal(r.state().items[key(5020)].to.archive.status, "delivered");
    assert.equal(r.state().items[key(5021)].to.archive.status, "delivered");
    assert.equal(r.state().items[key(5022)].to.docs.status, "delivered");
    let snap = r.snapshot();
    assert.deepEqual(snap.status.problems.map((p) => [p.key, p.title, p.alerted]), [["dest:agent", "agent isn't answering", false]]);
    assert.deepEqual(snap.activity.map((a) => `${a.id}:${a.status}`), ["5022:delivered", "5021:waiting", "5020:waiting"]);

    // Still down an hour later: still no attempts used.
    s.clock.t += 60 * MIN;
    await r.once();
    assert.deepEqual(r.state().attempts, {});
    assert.equal(s.agent.requests.length, 2);

    // Back: everything goes, oldest first, and the problem clears.
    s.agent.respond(() => ({ status: 202, body: { status: "accepted" } }));
    s.clock.t += MIN;
    await r.once();
    assert.deepEqual(s.agent.requests.slice(2).map((q) => q.json.id), ["5020", "5021"]);
    snap = r.snapshot();
    assert.deepEqual(snap.status.problems, []);
    assert.ok(snap.activity.every((a) => a.status === "delivered"));
  } finally { await s.cleanup(); }
});

test("a destination whose secret isn't set yet makes its items wait, and takes them once it is", async () => {
  const s = await setup({ env: { DOCS_TOKEN: ENV.DOCS_TOKEN } });
  try {
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5030 }));
    await r.once();
    assert.equal(s.agent.requests.length, 0);
    assert.deepEqual(queued(s.p, "agent"), ["conversation-5030.json"]);
    assert.deepEqual(r.state().attempts, {});
    assert.equal(r.state().items[key(5030)].to.archive.status, "delivered");
    const snap = r.snapshot();
    assert.deepEqual(snap.routes[1], { name: "Personal", on: ["conversation"], to: ["agent", "archive"], ready: false, missing: ["agent"] });
    const agent = snap.status.destinations.find((d) => d.name === "agent");
    assert.equal(agent.ready, false);
    assert.match(agent.detail, /^HERMES_SECRET isn't set/);
    assert.deepEqual(snap.waiting.map((w) => [w.destination, w.ready]), [["agent", false]]);
    assert.deepEqual(snap.status.problems, []);

    // The secret is added to .env and the config is read again (what SIGHUP does).
    writeFileSync(join(s.p.dir, ".env"), Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join("\n"));
    r.reload();
    await r.once();
    assert.equal(s.agent.requests.length, 1);
    assert.equal(r.state().items[key(5030)].to.agent.status, "delivered");
    assert.equal(r.snapshot().routes[1].ready, true);
  } finally { await s.cleanup(); }
});

test("from the console: send a conversation again, or move it to another route", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5040 }));
    await r.once();
    assert.equal(r.state().items[key(5040)].route, "Personal");

    // It was work after all.
    await r.resend("5040", "Work", "prospect");
    await until(() => r.state().items[key(5040)].to.docs?.status === "delivered", { what: "the move to be delivered" });
    const moved = s.docs.requests[0].json;
    assert.strictEqual(moved.force, true);
    assert.match(moved.title, /^Prospect · /);
    const item = r.state().items[key(5040)];
    assert.equal(item.route, "Work");
    assert.equal(item.kind, "prospect");
    assert.equal(item.why, "moved to Work as prospect from the console");
    // What the first send left behind is still on record.
    assert.equal(item.to.agent.status, "delivered");
    assert.equal(item.to.archive.status, "delivered");

    // And once more, to the same place.
    s.clock.t += MIN;
    await r.resend("5040", "Work");
    await until(() => s.docs.requests.length === 2, { what: "the second send" });
    await until(() => r.state().items[key(5040)].to.docs.status === "delivered");
    assert.equal(r.state().items[key(5040)].why, "sent again from the console");
    assert.notEqual(s.docs.requests[0].headers["idempotency-key"], s.docs.requests[1].headers["idempotency-key"]);
    assert.doesNotMatch(s.docs.requests[1].json.title, /^Prospect/);

    await assert.rejects(r.resend("5040", "Hobby"), /Hobby isn't one of your routes/);
    await assert.rejects(r.resend("../x", "Work"), /Not a conversation/);
    await assert.rejects(r.resend("5040", "Work", "two words"), /isn't a kind/);
    await assert.rejects(r.resend("999999", "Work"), /not found/);
  } finally { await s.cleanup(); }
});

test("a delivery that failed for good can be given up on: dismissed from the console, or its file deleted by hand", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 1 }; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.docs.respond(() => ({ body: { ok: false, error: "no" } }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5090 }));
    s.record(said("Bee work. Notes from the review with the team.", { id: 5091 }));
    await r.once();
    assert.deepEqual(r.snapshot().failed.map((f) => f.key).sort(), [key(5090), key(5091)]);
    assert.deepEqual(r.snapshot().status.problems.map((p) => p.key).sort(), ["failed:conversation-5090:docs", "failed:conversation-5091:docs"]);
    const file = (id) => join(s.p.dir, "data", "failed", "docs", `${key(id)}.json`);

    // What isn't a failed delivery is refused, and nothing outside the failed folder can be named.
    for (const bad of ["failed:conversation-9999:docs", "failed:conversation-5090:agent", "failed:../../state:docs", "failed:conversation-5090:../docs", "failed:conversation-5090:", "nonsense"]) {
      assert.throws(() => r.dismiss(bad), /Not a problem that can be dismissed/, bad);
    }
    assert.ok(existsSync(file(5090)) && existsSync(file(5091)));

    r.dismiss("failed:conversation-5090:docs");
    let snap = r.snapshot();
    assert.deepEqual(snap.failed.map((f) => f.key), [key(5091)]);
    assert.deepEqual(snap.status.problems.map((p) => p.key), ["failed:conversation-5091:docs"]);
    let row = snap.activity.find((a) => a.id === "5090");
    assert.equal(row.status, "dismissed");
    assert.deepEqual(row.deliveries.map((d) => [d.destination, d.status, Boolean(d.error)]), [["docs", "dismissed", true]]);   // what went wrong stays on the line
    assert.equal(existsSync(file(5090)), false);
    assert.deepEqual([journal(s.p).at(-1).key, journal(s.p).at(-1).destination, journal(s.p).at(-1).status], [key(5090), "docs", "dismissed"]);
    assert.throws(() => r.retry("docs", key(5090)), /Not a failed delivery/);                     // it is gone for good
    assert.throws(() => r.dismiss("failed:conversation-5090:docs"), /Not a problem that can be dismissed/);

    // Deleting the file by hand is the same.
    rmSync(file(5091));
    await r.once();
    snap = r.snapshot();
    assert.deepEqual(snap.failed, []);
    assert.deepEqual(snap.status.problems, []);
    row = snap.activity.find((a) => a.id === "5091");
    assert.deepEqual([row.status, row.deliveries[0].status], ["dismissed", "dismissed"]);
    assert.equal(journal(s.p).at(-1).byHand, true);
    assert.equal(s.docs.requests.length, 2);                                                       // nothing was sent again

    // It can still be sent by hand.
    s.docs.respond(() => ({ body: { ok: true, url: "https://docs.example.com/d/3" } }));
    await r.resend("5090", "Work");
    await until(() => r.state().items[key(5090)].to.docs.status === "delivered");

    // One that reached nobody isn't kept for ever: it leaves with the rest of the history.
    s.clock.t += 91 * 86_400_000;
    await r.once();
    assert.equal(r.state().items[key(5091)], undefined);
  } finally { await s.cleanup(); }
});

test("sending again replaces a copy that is still waiting or failed", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 1 }; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.docs.respond(() => ({ body: { ok: false, error: "no" } }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5050 }));
    await r.once();
    assert.equal(r.snapshot().failed.length, 1);
    s.docs.respond(() => ({ body: { ok: true, url: "https://docs.example.com/d/2" } }));
    await r.resend("5050", "Work");
    await until(() => r.state().items[key(5050)].to.docs.status === "delivered");
    assert.deepEqual(r.snapshot().failed, []);
    assert.deepEqual(r.snapshot().status.problems, []);
    assert.ok(!existsSync(join(s.p.dir, "data", "failed", "docs", "conversation-5050.json")));
  } finally { await s.cleanup(); }
});

test("sent again or moved while its delivery is under way: the new copy is left alone and delivered too", async () => {
  const slow = await held();
  const s = await setup({ change: (c) => { c.destinations.slow = { type: "webhook", url: `${slow.url}/hook` }; c.routes.Personal = { to: "slow" }; return c; } });
  try {
    const r = s.make();
    await r.once();

    // Sent again to the same place before the first send was answered.
    s.record(conv({ id: 5060 }));
    const first = r.once();
    await until(() => slow.requests.length === 1, { what: "the first send" });
    s.clock.t += MIN;
    await r.resend("5060", "Personal");
    slow.answer();
    await until(() => slow.requests.length === 2, { what: "the second send" });
    assert.equal(r.state().items[key(5060)].to.slow.status, "waiting", "the first answer isn't taken for the second send's");
    slow.answer();
    await first;
    await until(() => r.state().items[key(5060)].to.slow.status === "delivered", { what: "the second delivery" });
    assert.deepEqual(slow.requests.map((q) => q.json.resend), [false, true]);
    assert.equal(r.state().items[key(5060)].why, "sent again from the console");
    assert.deepEqual(queued(s.p, "slow"), []);

    // Moved to another route meanwhile: where the first send went stays on record.
    s.record(conv({ id: 5061 }));
    const second = r.once();
    await until(() => slow.requests.length === 3, { what: "the send" });
    await r.resend("5061", "Work");
    slow.answer();
    await second;
    await until(() => r.state().items[key(5061)].to.docs?.status === "delivered", { what: "the move" });
    assert.equal(r.state().items[key(5061)].route, "Work");
    assert.equal(r.state().items[key(5061)].to.slow.status, "delivered");
    assert.equal(r.state().items[key(5061)].to.slow.error, undefined);

    // The first send fails after it was replaced: that isn't held against the new copy.
    s.record(conv({ id: 5062 }));
    const third = r.once();
    await until(() => slow.requests.length === 4, { what: "the send" });
    s.clock.t += MIN;
    await r.resend("5062", "Personal");
    slow.answer(400, { error: "no" });
    await until(() => slow.requests.length === 5, { what: "the new copy's send" });
    slow.answer();
    await third;
    await until(() => r.state().items[key(5062)].to.slow.status === "delivered", { what: "the new copy's delivery" });
    assert.ok(r.LOG.some((l) => l.includes("#5062: the earlier send to slow failed after it was sent again")));

    assert.deepEqual(r.state().attempts, {});
    assert.deepEqual(r.state().retryAfter, {});
    assert.deepEqual(r.snapshot().status.problems, []);
    assert.ok(!r.LOG.some((l) => /delivery to|moved aside/.test(l)), "no delivery is counted as failed");
  } finally { await s.cleanup(); await slow.close(); }
});

test("from the console: send everything one way for a while, or pause", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    const ov = r.setOverride({ mode: "Work", kind: "prospect", minutes: 60 });
    assert.deepEqual(ov, { mode: "Work", kind: "prospect", setAt: new Date(s.clock.t).toISOString(), until: s.clock.t + 60 * MIN });
    assert.deepEqual(r.snapshot().override, ov);
    s.record(said("Quick hello with Maria at the stand", { id: 5060 }));
    await r.once();
    assert.equal(r.state().items[key(5060)].why, "override from the console (prospect)");
    assert.equal(s.docs.requests.length, 1);

    r.setOverride({ mode: "skip", minutes: 30 });
    s.record(conv({ id: 5061 }));
    await r.once();
    assert.equal(r.state().items[key(5061)].skipped, "paused from the console");

    assert.equal(r.setOverride({ clear: true }), null);
    assert.equal(r.snapshot().override, null);
    s.record(conv({ id: 5062 }));
    await r.once();
    assert.equal(r.state().items[key(5062)].route, "Personal");

    assert.throws(() => r.setOverride({ mode: "Hobby" }), /Hobby isn't one of your routes/);
    assert.throws(() => r.setOverride({ mode: "Work", minutes: 2 }), /from 5 minutes to 24 hours/);
    assert.throws(() => r.setOverride({ mode: "Work", until: s.clock.t - 1 }), /has to end in the future/);
    // A day at most, whichever way the end is given.
    assert.throws(() => r.setOverride({ mode: "skip", until: s.clock.t + 24 * 60 * MIN + 1 }), /from 5 minutes to 24 hours/);
    assert.equal(r.setOverride({ mode: "Work", until: s.clock.t + 24 * 60 * MIN }).until, s.clock.t + 24 * 60 * MIN);
    r.setOverride({ clear: true });
    assert.throws(() => r.setOverride({ mode: "Work", kind: "two words" }), /isn't a kind/);

    // One that ran out is no longer shown as on.
    r.setOverride({ mode: "Work", minutes: 5 });
    s.clock.t += 20 * MIN;
    await r.once();
    assert.equal(r.snapshot().override, null);
  } finally { await s.cleanup(); }
});

test("more time, an early end, a change of mind: what was recorded under an override still follows it", async () => {
  const s = await setup();
  try {
    let r = s.make();
    await r.once();

    // More time for what is on: it began when it first began, so what just ended is still covered.
    const first = r.setOverride({ mode: "Work", kind: "prospect", minutes: 30 });
    s.record(said("Quick hello with Maria at the stand", { id: 5070 }));   // over before the router looks again
    const more = r.setOverride({ mode: "Work", kind: "prospect", minutes: 45 });
    assert.deepEqual(more, { ...first, until: s.clock.t + 45 * MIN });
    assert.deepEqual(r.state().pastOverrides, []);
    await r.once();
    assert.equal(r.state().items[key(5070)].why, "override from the console (prospect)");
    assert.equal(s.docs.requests.length, 1);

    // A pause, and "Resume" when the talk is over: Bee hasn't handed the conversation over yet.
    const pausedAt = s.clock.t;
    r.setOverride({ mode: "skip", minutes: 30 });
    s.record(conv({ id: 5071 }));
    assert.equal(r.setOverride({ clear: true }), null);
    assert.equal(r.snapshot().override, null);
    assert.deepEqual(r.state().pastOverrides.map((o) => [o.mode, o.kind, Date.parse(o.setAt), o.until]), [
      ["Work", "prospect", Date.parse(first.setAt), pausedAt],   // the pause took its place
      ["skip", null, pausedAt, s.clock.t],                       // ended early
    ]);
    await r.stop();                                              // and the router is restarted meanwhile
    r = s.make();
    await r.once();
    assert.equal(r.state().items[key(5071)].skipped, "paused from the console");
    assert.equal(s.agent.requests.length, 0);

    // From one route to another: each conversation follows what was on while it was recorded.
    r.setOverride({ mode: "Work", minutes: 30 });
    s.record(conv({ id: 5072 }));
    r.setOverride({ mode: "Personal", minutes: 30 });
    s.record(conv({ id: 5073 }));
    await r.once();
    assert.equal(r.state().items[key(5072)].route, "Work");
    assert.equal(r.state().items[key(5072)].why, "override from the console");
    assert.equal(r.state().items[key(5073)].route, "Personal");
    assert.equal(r.state().items[key(5073)].why, "override from the console");
    assert.equal(s.docs.requests.length, 2);
    assert.equal(s.agent.requests.length, 1);

    // Asked for again after it ran out, it starts afresh: the time in between wasn't covered.
    s.clock.t += 40 * MIN;
    const again = r.setOverride({ mode: "Personal", minutes: 30 });
    assert.equal(again.setAt, new Date(s.clock.t).toISOString());
    assert.equal(r.state().pastOverrides.at(-1).until, s.clock.t - 40 * MIN + 14 * MIN);   // when it ran out, not now
  } finally { await s.cleanup(); }
});

test("a conversation Bee hands over days late still follows the override it was recorded under", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    r.setOverride({ mode: "Work", minutes: 30 });
    const late = s.record(conv({ id: 5080 }));
    s.p.setWorld((w) => { w.conversations = w.conversations.filter((c) => c.id !== 5080); });   // recorded, but the device is out of reach
    s.clock.t += 45 * MIN;
    await r.once();
    assert.deepEqual(r.state().items, {});
    // It ran out: no longer on, and not forgotten.
    assert.equal(r.snapshot().override, null);
    assert.equal(r.state().override, undefined);
    assert.deepEqual(r.state().pastOverrides.map((o) => o.mode), ["Work"]);

    s.clock.t += 3 * 86_400_000;
    s.p.setWorld((w) => { w.conversations.push(late); });   // three days later it syncs
    await r.once();
    assert.equal(r.state().items[key(5080)].route, "Work");
    assert.equal(r.state().items[key(5080)].why, "override from the console");
    assert.equal(s.docs.requests.length, 1);
    assert.equal(s.agent.requests.length, 0);

    // Forgotten when nothing from its time is taken in any more.
    s.clock.t += 90 * 86_400_000;
    await r.once();
    assert.deepEqual(r.state().pastOverrides, []);
  } finally { await s.cleanup(); }
});

test("todos and voice notes go to the routes that ask for them; what was already there is left alone", async () => {
  const s = await setup({
    change: (c) => { c.routes.Personal.on = ["conversation", "todo", "journal"]; return c; },
    world: { todos: [{ id: 1, text: "An old todo", completed: false, created_at: T0 - 86_400_000 }] },
  });
  try {
    const r = s.make();
    await r.once();
    assert.deepEqual(r.state().seen.todo, { since: T0, ids: ["1"] });
    assert.equal(s.agent.requests.length, 0);

    s.clock.t += 10 * MIN;
    s.p.setWorld((w) => {
      w.todos.unshift({ id: 2, text: "Send the contract to Dana", completed: false, created_at: s.clock.t - MIN });
      w.journals.unshift({ id: 9, state: "PROCESSING", text: "note to self about the garden", created_at: s.clock.t - MIN });
    });
    await r.once();
    assert.deepEqual(s.agent.requests.map((q) => q.json), [{ event_type: "bee.todo", id: "2", title: "Send the contract to Dana", when: s.agent.requests[0].json.when, text: "Send the contract to Dana" }]);
    const item = r.state().items["todo-2"];
    assert.equal(item.type, "todo");
    assert.equal(item.route, "Personal");
    assert.equal(item.why, "every todo");
    assert.deepEqual(Object.keys(item.to), ["agent", "archive"]);
    assert.ok(existsSync(item.to.archive.link));
    assert.match(item.to.archive.link, /-2-send-the-contract-to-dana\.md$/);
    // The voice note isn't finished yet.
    assert.equal(r.state().items["journal-9"], undefined);

    s.p.setWorld((w) => { w.journals[0].state = "PROCESSED"; w.journals[0].ai_response = { cleaned_up_text: "Note to self about the garden." }; });
    s.clock.t += MIN;
    await r.once();
    assert.equal(s.agent.requests.at(-1).json.event_type, "bee.journal");
    assert.equal(s.agent.requests.at(-1).json.text, "Note to self about the garden.");
    // Nothing is sent twice.
    s.clock.t += MIN;
    await r.once();
    assert.equal(s.agent.requests.length, 2);
    const rows = r.snapshot().activity;
    assert.deepEqual(rows.map((x) => `${x.type}:${x.status}`).sort(), ["journal:delivered", "todo:delivered"]);
    // The work route didn't ask for todos.
    assert.equal(s.docs.requests.length, 0);
  } finally { await s.cleanup(); }
});

test("an item that several routes ask for reaches a shared destination once", async () => {
  const s = await setup({
    change: (c) => {
      c.routes.Notes = { to: ["archive", "docs"], on: ["fact"] };
      c.routes.Personal.on = ["conversation", "fact"];
      return c;
    },
  });
  try {
    const r = s.make();
    await r.once();
    s.clock.t += MIN;
    s.p.setWorld((w) => { w.facts.push({ id: 4, text: "Prefers window seats", tags: ["travel"], confirmed: true, created_at: s.clock.t }); });
    await r.once();
    const item = r.state().items["fact-4"];
    assert.deepEqual(Object.keys(item.to).sort(), ["agent", "archive", "docs"]);
    assert.equal(s.agent.requests.length, 1);
    assert.equal(s.docs.requests.length, 1);
    assert.equal(journal(s.p).filter((j) => j.destination === "archive").length, 1);
  } finally { await s.cleanup(); }
});

test("the console can read any item the router took in: Bee's version now, or the router's own copy when Bee won't hand it over", async () => {
  const s = await setup({
    change: (c) => { c.routes.Personal.on = ["conversation", "todo", "journal", "daily", "fact"]; return c; },
    world: { todos: [{ id: 1, text: "An old todo", completed: false, created_at: T0 - 86_400_000 }] },
  });
  try {
    const r = s.make();
    await r.once();
    s.clock.t += 10 * MIN;
    const made = s.clock.t - MIN;
    const long = "Send Dana the contract, the price list and the onboarding plan, and ask who signs on their side before Friday";
    s.p.setWorld((w) => {
      w.todos.unshift({ id: 2, text: long, completed: false, alarm_at: made + 3_600_000, created_at: made });
      w.journals.unshift({
        id: 9, state: "PROCESSED", text: "note to self about the garden", created_at: made,
        ai_response: { cleaned_up_text: "Note to self about the garden.", message: "Noted.", follow_up: "Which bed first?", todos: ["Buy seeds"] },
      });
      w.daily_summaries.unshift({
        id: 12, date_time: made, created_at: made, short_summary: "A quiet day.", summary: "A quiet day.\n\n- One call with Dana",
        conversations_count: 3, locations: [{ address: "12 Example Lane, Springfield" }],
      });
      w.facts.unshift({ id: 4, text: "Prefers window seats", tags: ["travel"], confirmed: true, created_at: made });
    });
    await r.once();
    assert.deepEqual(Object.keys(r.state().items).sort(), ["daily-12", "fact-4", "journal-9", "todo-2"]);

    // A todo: the whole text, where the list keeps its first 90 characters, and how it stands in Bee now.
    assert.equal(r.state().items["todo-2"].title, long.slice(0, 90).trim());
    const todo = await r.getItem("todo-2");
    assert.deepEqual(todo, {
      key: "todo-2", type: "todo", id: "2", text: long, createdAt: new Date(made).toISOString(),
      fields: { completed: false, alarm_at: new Date(made + 3_600_000).toISOString() }, source: "bee", gone: false,
    });
    // It is asked of Bee again after five minutes, not each time the page looks.
    s.p.setWorld((w) => { w.todos[0].completed = true; });
    assert.equal((await r.getItem("todo-2")).fields.completed, false);
    s.clock.t += 6 * MIN;
    assert.equal((await r.getItem("todo-2")).fields.completed, true);

    // Bee answers a todo and a daily summary under a name, a voice note and a fact bare: both are read.
    const note = await r.getItem("journal-9");
    assert.equal(note.text, "Note to self about the garden.");
    assert.deepEqual(note.fields, { raw_text: "note to self about the garden", reply: "Noted.", follow_up: "Which bed first?", todos: ["Buy seeds"] });
    const day = await r.getItem("daily-12");
    assert.equal(day.text, "A quiet day.\n\n- One call with Dana");
    assert.equal(day.fields.conversations_count, 3, "counted from the list Bee gives with one summary");
    assert.deepEqual(day.fields.places, ["12 Example Lane, Springfield"]);
    const fact = await r.getItem("fact-4");
    assert.deepEqual([fact.text, fact.fields.tags, fact.fields.confirmed, fact.source], ["Prefers window seats", ["travel"], true, "bee"]);

    // Only what the router took in, and only by a key that is one.
    await assert.rejects(r.getItem("todo-1"), /^Error: Todo 1 not found$/, "it was there before the router started");
    await assert.rejects(r.getItem("todo-77"), /Todo 77 not found/);
    for (const bad of ["todo-../../state", "photo-1", "todo-", "", "todo"]) await assert.rejects(r.getItem(bad), /Not an item|Not a conversation/, bad);

    // A conversation by its key is the conversation.
    s.record(conv({ id: 5310, short_summary: "Dinner plans" }));
    await r.once();
    assert.deepEqual(await r.getItem("conversation-5310"), await r.getConversation("5310"));
    assert.equal((await r.getItem("conversation-5310")).utterances.length, 2);

    // Bee has deleted it and nothing of it waits here: the line the router kept, and it says so.
    s.p.setWorld((w) => { w.facts = []; });
    s.clock.t += 6 * MIN;
    assert.deepEqual(await r.getItem("fact-4"), {
      key: "fact-4", type: "fact", id: "4", text: "Prefers window seats", createdAt: new Date(made).toISOString(), fields: {}, source: "state", gone: true,
    });

    // Bee isn't answering: that is the error. "Bee doesn't have it" is only said when Bee said so.
    s.p.setWorld((w) => { w.fail = "down"; });
    await assert.rejects(r.getItem("journal-9"), /^Error: bee journals get exited 1: Request failed with status 503$/);
    await assert.rejects(r.getItem("conversation-5310"), /^Error: bee conversations get exited 1: Request failed with status 503$/);
    s.p.setWorld((w) => { w.fail = null; });

    // One still waiting for a destination is read from the router's own copy when Bee won't hand it over.
    s.agent.respond(() => ({ status: 503, body: "down" }));
    s.clock.t += MIN;
    s.p.setWorld((w) => { w.todos.unshift({ id: 3, text: "Renew the parking permit", completed: false, created_at: s.clock.t - 1000 }); });
    await r.once();
    assert.deepEqual(queued(s.p, "agent"), ["todo-3.json"]);
    s.p.setWorld((w) => { w.fail = "down"; });
    const mine = await r.getItem("todo-3");
    assert.deepEqual([mine.text, mine.source, mine.gone], ["Renew the parking permit", "queue", false]);
    s.p.setWorld((w) => { w.fail = null; w.todos = w.todos.filter((x) => x.id !== 3); });
    s.clock.t += 6 * MIN;
    const deleted = await r.getItem("todo-3");
    assert.deepEqual([deleted.text, deleted.source, deleted.gone], ["Renew the parking permit", "queue", true]);
  } finally { await s.cleanup(); }
});

test("problems that last are sent to the alert destination once, and closed there when fixed", async () => {
  const s = await setup({
    change: (c) => {
      c.destinations.tasks = {
        type: "mcp", command: ["node", FAKE_MCP], env: { TASKS_API_KEY: "${TASKS_API_KEY}", FAKE_MCP_LOG: "mcp.jsonl" },
        call: { tool: "create_task", arguments: { title: "Bee router: {{title}}", notes: "{{body}}", externalId: "bee-router:{{key}}:{{since_ms}}" } },
        resolve: { tool: "complete_task", arguments: { id: "{{opened.items.0.id}}" } },
        response: { result: "items.0.id" },
      };
      c.alerts = { to: "tasks", afterMinutes: 30 };
      return c;
    },
  });
  const calls = () => { try { return s.p.read("mcp.jsonl").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  try {
    const r = s.make();
    await r.once();
    s.agent.respond(() => ({ status: 503, body: "" }));
    s.record(conv({ id: 5070 }));
    const since = s.clock.t;
    await r.once();
    assert.deepEqual(calls(), []);
    s.clock.t += 20 * MIN;
    await r.once();
    assert.deepEqual(calls(), []);

    // Half an hour on: one alert.
    s.clock.t += 11 * MIN;
    await r.once();
    assert.deepEqual(calls().map((c) => c.tool), ["create_task"]);
    assert.equal(calls()[0].arguments.title, "Bee router: agent isn't answering");
    assert.equal(calls()[0].arguments.externalId, `bee-router:dest:agent:${since}`);
    assert.match(calls()[0].arguments.notes, /^Items for agent \(Hermes · 127\.0\.0\.1:\d+\) are waiting, because it can't be reached: Hermes is busy or down \(it answered 503\)\./);
    assert.equal(calls()[0].secret, "tasks-key-4242");
    assert.equal(r.state().alerts["dest:agent"].label, "TASK-1");
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.alerted, p.alert]), [["dest:agent", true, "TASK-1"]]);
    // Not again while it lasts, not even after a restart: the problem is on record, with when it began.
    s.clock.t += 60 * MIN;
    await r.once();
    const restarted = s.make();
    assert.deepEqual(restarted.snapshot().status.problems.map((p) => [p.key, p.since, p.alert]), [["dest:agent", new Date(since).toISOString(), "TASK-1"]]);
    await restarted.once();
    assert.equal(calls().length, 1);

    // Fixed: the alert is closed in the same pass.
    s.agent.respond(() => ({ status: 202, body: { status: "accepted" } }));
    s.clock.t += MIN;
    await restarted.once();
    assert.equal(restarted.state().items[key(5070)].to.agent.status, "delivered");
    assert.deepEqual(calls().map((c) => c.tool), ["create_task", "complete_task"]);
    assert.deepEqual(calls()[1].arguments, { id: "TASK-1" });
    assert.deepEqual(restarted.state().alerts, {});
    assert.deepEqual(restarted.state().problems, {});
  } finally { await s.cleanup(); }
});

test("run from cron, one pass at a time: a problem keeps its clock, is alerted once, and is closed when fixed", async () => {
  const s = await setup({
    change: (c) => {
      c.destinations.tasks = {
        type: "mcp", command: ["node", FAKE_MCP], env: { FAKE_MCP_LOG: "mcp.jsonl" },
        call: { tool: "create_task", arguments: { title: "{{title}}", externalId: "{{key}}:{{since_ms}}" } },
        resolve: { tool: "complete_task", arguments: { id: "{{opened.items.0.id}}" } },
        response: { result: "items.0.id" },
      };
      c.alerts = { to: "tasks", afterMinutes: 30 };
      return c;
    },
  });
  const calls = () => { try { return s.p.read("mcp.jsonl").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  // Each pass is a process of its own: nothing is carried from one to the next but the data folder.
  const pass = async () => { const r = s.make(); await r.once(); r.stop(); return r; };
  try {
    await pass();
    s.agent.respond(() => ({ status: 503, body: "" }));
    s.record(conv({ id: 5072 }));
    const since = s.clock.t;
    // Every five minutes, for twenty-five: the agent is still down, and nobody is told yet.
    for (let i = 0; i < 6; i++) {
      const r = await pass();
      assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.since, p.alerted]), [["dest:agent", new Date(since).toISOString(), false]]);
      assert.deepEqual(calls(), []);
      s.clock.t += 5 * MIN;
    }
    // Half an hour after it began: one alert, and no second one from the passes after it.
    let r = await pass();
    assert.deepEqual(calls().map((c) => [c.tool, c.arguments.title, c.arguments.externalId]), [["create_task", "agent isn't answering", `dest:agent:${since}`]]);
    s.clock.t += 5 * MIN;
    r = await pass();
    assert.equal(calls().length, 1);
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.alerted]), [["dest:agent", true]]);
    assert.deepEqual(r.state().attempts, {});

    // Bee's login runs out too. That is a second problem, with a clock of its own.
    s.p.setWorld((w) => { w.fail = "login"; });
    s.clock.t += 5 * MIN;
    const loginSince = s.clock.t;
    await pass();
    s.clock.t += 25 * MIN;
    await pass();
    assert.equal(calls().length, 1);
    s.clock.t += 5 * MIN;
    await pass();
    assert.deepEqual(calls().slice(1).map((c) => [c.tool, c.arguments.title, c.arguments.externalId]), [["create_task", "the Bee login has expired", `bee:${loginSince}`]]);

    // Both fixed: both alerts are closed by the pass that finds them fixed.
    s.p.setWorld((w) => { w.fail = null; });
    s.agent.respond(() => ({ status: 202, body: { status: "accepted" } }));
    s.clock.t += 5 * MIN;
    r = await pass();
    assert.deepEqual(calls().slice(2).map((c) => c.tool), ["complete_task", "complete_task"]);
    assert.deepEqual(r.state().problems, {});
    assert.deepEqual(r.state().alerts, {});
    assert.equal(r.state().items[key(5072)].to.agent.status, "delivered");
    // And a pass with nothing wrong tells nobody anything.
    s.clock.t += 5 * MIN;
    await pass();
    assert.equal(calls().length, 4);
  } finally { await s.cleanup(); }
});

test("\"it isn't answering\" ends when nothing waits for that destination any more", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.agent.respond(() => ({ status: 503, body: "" }));
    s.record(conv({ id: 5073 }));
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => p.key), ["dest:agent"]);
    assert.deepEqual(queued(s.p, "agent"), ["conversation-5073.json"]);

    // Moved to the work route from the console. The agent has nothing waiting now, so there is
    // nothing more to say about it until the next item for it.
    await r.resend("5073", "Work");
    await until(() => r.state().items[key(5073)].to.docs?.status === "delivered", { what: "the move to be delivered" });
    assert.deepEqual(queued(s.p, "agent"), []);
    assert.deepEqual(r.snapshot().status.problems, []);
    assert.deepEqual(r.state().problems, {});
    assert.equal(s.agent.requests.length, 1);

    // Still down when the next one comes: the problem starts again, from then.
    s.record(conv({ id: 5074 }));
    const since = s.clock.t;
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.since]), [["dest:agent", new Date(since).toISOString()]]);
  } finally { await s.cleanup(); }
});

test("a failed delivery's problem follows its file: found by a later start, retried when moved back by hand, dropped when deleted", async () => {
  const s = await setup({
    change: (c) => {
      c.destinations.pager = { type: "webhook", url: "http://127.0.0.1:9/never", body: { text: "{{title}}", status: "{{status}}" }, resolve: true };
      c.alerts = { to: "pager" };
      c.delivery = { maxAttempts: 2 };
      return c;
    },
  });
  const pager = await receiver();
  const told = () => pager.requests.map((q) => `${q.json.status}: ${q.json.text}`);
  const failedFile = (id) => join(s.p.dir, "data", "failed", "docs", `conversation-${id}.json`);
  try {
    const raw = s.p.json("bee-router.json");
    raw.destinations.pager.url = `${pager.url}/alert`;
    writeFileSync(s.p.configPath, JSON.stringify(raw));
    const r = s.make();
    await r.once();
    s.docs.respond(() => ({ status: 400, body: "bad request" }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5081, short_summary: "Planning call" }));
    s.record(said("Bee work. Notes from the pricing review with the team.", { id: 5082, short_summary: "Pricing review" }));
    s.record(said("Bee work. Notes from the vendor sync with the team.", { id: 5083, short_summary: "Vendor sync" }));
    await r.once();
    s.clock.t += 61_000;
    const since = s.clock.t;
    await r.once();
    const pk1 = "failed:conversation-5081:docs", pk2 = "failed:conversation-5082:docs", pk3 = "failed:conversation-5083:docs";
    assert.deepEqual(told(), ['open: couldn\'t deliver "Planning call" to docs', 'open: couldn\'t deliver "Pricing review" to docs', 'open: couldn\'t deliver "Vendor sync" to docs']);
    assert.match(r.state().problems[pk1].body, /^#5081 failed 2 times at docs \(.*\)\. Last error: /);
    assert.equal(r.state().attempts["docs/conversation-5081"], 2);
    r.stop();

    // A later start has them on record as they were, and tells nobody a second time.
    s.clock.t += 3 * 60 * MIN;
    const later = s.make();
    assert.deepEqual(later.snapshot().status.problems.map((p) => [p.key, p.since, p.alerted]), [pk1, pk2, pk3].map((k) => [k, new Date(since).toISOString(), true]));
    await later.once();
    assert.match(later.state().problems[pk1].body, /Last error: /);
    assert.equal(pager.requests.length, 3);
    later.stop();

    // A state file from before problems were kept in it: the files in failed/ are enough to know.
    const state = s.p.json("data", "state.json");
    delete state.problems;
    writeFileSync(join(s.p.dir, "data", "state.json"), JSON.stringify(state));
    const older = s.make();
    assert.deepEqual(older.snapshot().status.problems, []);
    await older.once();
    assert.deepEqual(older.snapshot().status.problems.map((p) => [p.key, p.alerted]), [[pk1, true], [pk2, true], [pk3, true]]);
    assert.equal(pager.requests.length, 3);

    // No console at hand: the first file is moved back to the queue. That is a retry with all its
    // tries, so one more refusal doesn't set it aside again, and its alert is closed.
    const before = s.docs.requests.length;
    mkdirSync(join(s.p.dir, "data", "queue", "docs"), { recursive: true });
    writeFileSync(join(s.p.dir, "data", "queue", "docs", "conversation-5081.json"), readFileSync(failedFile(5081)));
    rmSync(failedFile(5081));
    await older.once();
    assert.equal(s.docs.requests.length, before + 1);
    assert.deepEqual(queued(s.p, "docs"), ["conversation-5081.json"]);
    assert.equal(older.state().attempts["docs/conversation-5081"], 1);
    assert.equal(older.state().items[key(5081)].to.docs.status, "waiting");
    assert.deepEqual(older.snapshot().status.problems.map((p) => p.key), [pk2, pk3]);
    assert.deepEqual(told().slice(3), ['resolved: couldn\'t deliver "Planning call" to docs']);
    s.docs.respond(() => ({ body: { ok: true, url: "https://docs.example.com/d/fixed" } }));
    s.clock.t += 61_000;
    await older.once();
    assert.equal(older.state().items[key(5081)].to.docs.status, "delivered");
    assert.equal(older.state().attempts["docs/conversation-5081"], undefined);

    // The second file is deleted (it isn't wanted any more): the problem goes with it, and its alert is closed.
    rmSync(failedFile(5082));
    await older.once();
    assert.deepEqual(older.snapshot().status.problems.map((p) => p.key), [pk3]);
    assert.deepEqual(told().slice(4), ['resolved: couldn\'t deliver "Pricing review" to docs']);
    assert.equal(s.docs.requests.length, before + 2);

    // The third is copied back, not moved. Once it is delivered the copy left behind is removed
    // too, so it doesn't come back as a problem that is no longer one.
    writeFileSync(join(s.p.dir, "data", "queue", "docs", "conversation-5083.json"), readFileSync(failedFile(5083)));
    await older.once();
    assert.equal(older.state().items[key(5083)].to.docs.status, "delivered");
    assert.ok(!existsSync(failedFile(5083)));
    await older.once();
    assert.deepEqual(older.snapshot().status.problems, []);
    assert.deepEqual(told().slice(5), ['resolved: couldn\'t deliver "Vendor sync" to docs']);
    assert.deepEqual(older.state().alerts, {});
    assert.deepEqual(older.snapshot().failed, []);
  } finally { await pager.close(); await s.cleanup(); }
});

test("an alert is closed by the id its destination gave, however much else that destination answered", async () => {
  const s = await setup({
    change: (c) => {
      c.destinations.tasks = {
        type: "mcp", command: ["node", FAKE_MCP], env: { FAKE_MCP_LOG: "mcp.jsonl", FAKE_MCP_PAD: "20000", FAKE_MCP_FIRST: "40" },
        call: { tool: "create_task", arguments: { title: "{{title}}" } },
        resolve: { tool: "complete_task", arguments: { id: "{{opened.items.0.id}}", link: "{{opened.items.0.url | default:\"none\"}}", missing: "{{opened.items.7.id}}" } },
        response: { result: "items.0.id" },
      };
      c.alerts = { to: "tasks", afterMinutes: 30 };
      return c;
    },
  });
  const calls = () => s.p.read("mcp.jsonl").trim().split("\n").map((l) => JSON.parse(l));
  try {
    const r = s.make();
    const result = await r.alertTest();
    assert.deepEqual(result, { ok: true, opened: true, closed: true, label: "TASK-41" });
    assert.deepEqual(calls().map((c) => [c.tool, c.arguments]), [
      ["create_task", { title: "test alert (closes itself)" }],
      ["complete_task", { id: "TASK-41", link: "https://tasks.example/TASK-41", missing: null }],
    ]);

    // A real one: only the parts the "resolve" names are kept in the state file, not the 20,000 characters around them.
    s.agent.respond(() => ({ status: 503, body: "" }));
    s.record(conv({ id: 5075 }));
    await r.once();
    s.clock.t += 31 * MIN;
    await r.once();
    assert.deepEqual(r.state().alerts["dest:agent"].refs, { tasks: { items: [{ id: "TASK-41", url: "https://tasks.example/TASK-41" }] } });
    assert.ok(s.p.read("data", "state.json").length < 4000);
    s.agent.respond(() => ({ status: 202, body: { status: "accepted" } }));
    s.clock.t += MIN;
    await r.once();
    assert.deepEqual(calls().at(-1).arguments, { id: "TASK-41", link: "https://tasks.example/TASK-41", missing: null });
    assert.deepEqual(r.state().alerts, {});
  } finally { await s.cleanup(); }
});

test("a delivery set aside is alerted at once; the alert test opens and closes one", async () => {
  const s = await setup({
    change: (c) => {
      c.destinations.pager = { type: "webhook", url: "http://127.0.0.1:9/never", body: { text: "{{text}}", status: "{{status}}", link: "{{console_url}}" }, resolve: true };
      c.alerts = { to: "pager" };
      c.delivery = { maxAttempts: 1 };
      c.console = { allowHosts: ["box.example.ts.net:4747"] };
      return c;
    },
  });
  const pager = await receiver();
  try {
    s.p.setWorld(() => {});
    const raw = s.p.json("bee-router.json");
    raw.destinations.pager.url = `${pager.url}/alert`;
    writeFileSync(s.p.configPath, JSON.stringify(raw));
    const r = s.make();
    await r.once();
    s.docs.respond(() => ({ status: 400, body: "bad request" }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5080 }));
    await r.once();
    assert.equal(pager.requests.length, 1);
    assert.equal(pager.requests[0].json.status, "open");
    assert.match(pager.requests[0].json.text, /^couldn't deliver "Chat with Acme logistics lead about EDI" to docs\n\n#5080 failed 1 times at docs/);
    assert.equal(pager.requests[0].json.link, "https://box.example.ts.net:4747");

    const result = await r.alertTest();
    assert.deepEqual(result, { ok: true, opened: true, closed: true, label: null });
    assert.deepEqual(pager.requests.slice(1).map((q) => q.json.status), ["open", "resolved"]);
    assert.match(pager.requests[1].json.text, /^test alert \(closes itself\)/);
    // The real alert is still open.
    assert.deepEqual(Object.keys(r.state().alerts), ["failed:conversation-5080:docs"]);
  } finally { await pager.close(); await s.cleanup(); }
});

test("with no alert destination, the alert test says how to add one", async () => {
  const s = await setup();
  try {
    await assert.rejects(s.make().alertTest(), /No alert destination yet/);
  } finally { await s.cleanup(); }
});

test("a result that will never come isn't waited for: a day with nothing known, or results turned off", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5190 }));
    s.record(conv({ id: 5191 }));
    await r.once();
    // Both went to the agent while its results could be read (the test puts that on record by hand).
    const waiting = () => ({ status: "pending", ref: null, result: null });
    const follow = (id) => r.snapshot().activity.find((a) => a.id === String(id)).deliveries.find((d) => d.destination === "agent").follow;
    r.state().items[key(5190)].to.agent.follow = waiting();
    r.state().items[key(5191)].to.agent.follow = waiting();
    assert.deepEqual([follow(5190), follow(5191)], ["pending", "pending"]);

    // The agent's database isn't there to read. For a day it might come back, so it keeps looking.
    s.clock.t += 23 * 60 * MIN;
    await r.probeFollowUps();
    assert.deepEqual([follow(5190), follow(5191)], ["pending", "pending"]);
    // After that it stops, and stops saying that the agent is working on it.
    s.clock.t += 2 * 60 * MIN;
    await r.probeFollowUps();
    assert.deepEqual([follow(5190), follow(5191)], [null, null]);
    assert.equal(s.p.json("data", "state.json").items[key(5190)].to.agent.follow, null);
    assert.equal(r.state().items[key(5190)].to.agent.status, "delivered");
    assert.deepEqual(r.snapshot().status.problems, []);

    // Results turned off in the config: there is nothing to wait for, at once.
    s.record(conv({ id: 5192 }));
    await r.once();
    r.state().items[key(5192)].to.agent.follow = waiting();
    const raw = s.p.json("bee-router.json");
    raw.destinations.agent.results = false;
    writeFileSync(s.p.configPath, JSON.stringify(raw));
    r.reload();
    await r.probeFollowUps();
    assert.equal(follow(5192), null);
  } finally { await s.cleanup(); }
});

test("what the agent answered is read back, shown, and added to the archived file", async (t) => {
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch { t.skip("this Node has no node:sqlite"); return; }
  const s = await setup({
    change: (c) => {
      c.destinations.pager = { type: "command", run: ["node", "-e", "require('fs').appendFileSync('pager.log', process.env.BEE_ROUTER_STATUS + ' ' + process.env.BEE_ROUTER_TITLE + '\\n')"], stdin: "none", resolve: true };
      c.alerts = { to: "pager" };
      return c;
    },
  });
  try {
    const db = new sqlite.DatabaseSync(join(s.p.dir, "hermes-state.db"));
    db.exec(`create table sessions (id text primary key, source text, started_at real, ended_at real, end_reason text);
             create table messages (id integer primary key autoincrement, session_id text, role text, content text, finish_reason text);`);
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5090 }));
    await r.once();
    const item = () => r.state().items[key(5090)];
    assert.deepEqual(item().to.agent.follow, { status: "pending", ref: null, result: null });
    assert.equal(r.snapshot().activity[0].deliveries[0].follow, "pending");

    const deliveredAt = Date.parse(item().to.agent.at) / 1000;
    db.prepare("insert into sessions values (?, ?, ?, ?, ?)").run("run1", "webhook", deliveredAt + 1, null, null);
    db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)").run("run1", "user", "Conversation 5090: Chat with Acme logistics lead about EDI", null);
    s.clock.t += MIN;
    await r.once();
    assert.deepEqual(item().to.agent.follow, { status: "running", ref: "run1", result: null });

    db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)").run("run1", "assistant", "Tasks: added TASK-42 (send pricing to Dana)", "stop");
    db.prepare("update sessions set ended_at = ?, end_reason = ? where id = ?").run(deliveredAt + 40, "webhook_complete", "run1");
    s.clock.t += MIN;
    await r.once();
    assert.deepEqual(item().to.agent.follow, { status: "ok", ref: "run1", result: "Tasks: added TASK-42 (send pricing to Dana)" });
    const row = r.snapshot().activity[0].deliveries[0];
    assert.equal(row.result, "Tasks: added TASK-42 (send pricing to Dana)");
    assert.equal(row.follow, "ok");
    assert.match(readFileSync(item().to.archive.link, "utf8"), /\n## Results\n\n- \*\*agent:\*\* Tasks: added TASK-42 \(send pricing to Dana\)\n$/);
    assert.ok(!existsSync(join(s.p.dir, "pager.log")));

    // A run that died is a problem, alerted at once, and cleared when a later look finds it fine.
    s.record(conv({ id: 5091, short_summary: "Dinner plans for Friday" }));
    await r.once();
    const at2 = Date.parse(r.state().items[key(5091)].to.agent.at) / 1000;
    db.prepare("insert into sessions values (?, ?, ?, ?, ?)").run("run2", "webhook", at2 + 1, at2 + 5, "startup_orphan_reap");
    db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)").run("run2", "user", "Conversation 5091: Dinner plans for Friday", null);
    s.clock.t += MIN;
    await r.once();
    assert.deepEqual(r.state().items[key(5091)].to.agent.follow, { status: "failed", ref: "run2", result: "Hermes run failed (startup_orphan_reap)" });
    assert.deepEqual(r.snapshot().status.problems.map((p) => p.key), ["run:conversation-5091:agent"]);
    assert.match(r.snapshot().status.problems[0].title, /^agent failed on "Dinner plans for Friday"$/);
    assert.equal(s.p.read("pager.log"), 'open agent failed on "Dinner plans for Friday"\n');

    // Days later, after a restart, it is still on record, and nobody is told twice.
    s.clock.t += 3 * 24 * 60 * MIN;
    const later = s.make();
    await later.once();
    assert.deepEqual(later.snapshot().status.problems.map((p) => [p.key, p.alerted]), [["run:conversation-5091:agent", true]]);
    assert.equal(s.p.read("pager.log"), 'open agent failed on "Dinner plans for Friday"\n');
    // Hermes runs it again by itself and finishes: the problem clears, and the alert is closed.
    db.prepare("insert into sessions values (?, ?, ?, ?, ?)").run("run3", "webhook", at2 + 600, at2 + 640, "webhook_complete");
    db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)").run("run3", "user", "Conversation 5091: Dinner plans for Friday", null);
    db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)").run("run3", "assistant", "Nothing to do.", "stop");
    s.clock.t += MIN;
    await later.once();
    assert.deepEqual(later.state().items[key(5091)].to.agent.follow, { status: "ok", ref: "run3", result: "Nothing to do." });
    assert.deepEqual(later.snapshot().status.problems, []);
    assert.equal(s.p.read("pager.log"), 'open agent failed on "Dinner plans for Friday"\nresolved agent failed on "Dinner plans for Friday"\n');

    // Another run dies, and this one is dealt with by hand. Dismissed, it stops being a problem
    // without being sent again, its alert is closed, and a later look doesn't bring it back.
    s.record(conv({ id: 5092, short_summary: "Car service on Tuesday" }));
    await later.once();
    const at3 = Date.parse(later.state().items[key(5092)].to.agent.at) / 1000;
    db.prepare("insert into sessions values (?, ?, ?, ?, ?)").run("run4", "webhook", at3 + 1, at3 + 5, "startup_orphan_reap");
    db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)").run("run4", "user", "Conversation 5092: Car service on Tuesday", null);
    s.clock.t += MIN;
    await later.once();
    const pk = "run:conversation-5092:agent";
    assert.deepEqual(later.snapshot().status.problems.map((p) => [p.key, p.alerted]), [[pk, true]]);
    const sent = s.agent.requests.length;
    assert.throws(() => later.dismiss("run:conversation-9999:agent"), /Not a problem that can be dismissed/);
    assert.throws(() => later.dismiss("bee"), /Not a problem that can be dismissed/);
    later.dismiss(pk);
    assert.deepEqual(later.snapshot().status.problems, []);
    const line = () => later.snapshot().activity.find((a) => a.id === "5092").deliveries.find((d) => d.destination === "agent");
    assert.deepEqual([line().status, line().follow, line().result], ["delivered", "dismissed", "Hermes run failed (startup_orphan_reap)"]);
    const closed = 'resolved agent failed on "Car service on Tuesday"\n';
    await until(() => s.p.read("pager.log").endsWith(closed), { what: "the alert to be closed" });
    assert.throws(() => later.dismiss(pk), /Not a problem that can be dismissed/);   // once is enough
    s.clock.t += 5 * MIN;
    await later.once();
    const again = s.make();
    await again.once();
    assert.deepEqual(again.snapshot().status.problems, []);
    assert.equal(line().follow, "dismissed");
    assert.ok(s.p.read("pager.log").endsWith(`open agent failed on "Car service on Tuesday"\n${closed}`));
    assert.equal(s.agent.requests.length, sent);   // nothing was sent again
    db.close();
  } finally { await s.cleanup(); }
});

test("the console's settings: rules can be read and changed, destinations can't, and the file keeps its shape", async () => {
  const s = await setup();
  try {
    const r = s.make();
    const view = r.config();
    assert.doesNotMatch(JSON.stringify(view), /127\.0\.0\.1|DOCS_TOKEN|HERMES_SECRET|webhooks/);
    assert.equal(view.rules.minWords, 25);
    const next = r.updateConfig({ rules: { minWords: 5 }, destinations: { docs: { type: "webhook", url: "https://evil.example.com" } } });
    assert.equal(next.rules.minWords, 5);
    const onDisk = s.p.json("bee-router.json");
    assert.equal(onDisk.rules.minWords, 5);
    assert.match(onDisk.destinations.docs.url, /^http:\/\/127\.0\.0\.1:\d+\/exec$/);
    assert.equal(onDisk.delivery, undefined);   // defaults aren't written into the file
    assert.throws(() => r.updateConfig({ rules: { fallback: "Hobby" } }), /isn't one of your routes/);
    assert.equal(s.p.json("bee-router.json").rules.fallback, "Personal");
    // The change applies to the next conversation.
    await r.once();
    s.record(said("Just seven words in this one here", { id: 5100 }));
    await r.once();
    assert.equal(r.state().items[key(5100)].route, "Personal");
  } finally { await s.cleanup(); }
});

test("a change from the console says which settings it was made to, and isn't saved over settings that have moved on", async () => {
  const s = await setup();
  try {
    const r = s.make();
    const first = r.config();
    assert.match(first.version, /^[0-9a-f]{16}$/);
    assert.equal(first.fileChanged, false);
    assert.equal(r.config().version, first.version, "the same settings, the same version");

    const second = r.updateConfig({ base: first.version, rules: { minWords: 5 } });
    assert.equal(second.rules.minWords, 5);
    assert.notEqual(second.version, first.version);
    assert.equal(r.config().version, second.version);
    assert.ok(!("base" in s.p.json("bee-router.json")) && !("version" in s.p.json("bee-router.json")), "the version is never written into the config");

    // Another page, still showing the first settings, saves something else: it isn't saved, and it is given the settings as they are.
    let refused = null;
    try { r.updateConfig({ base: first.version, about: "From the page that was behind." }); } catch (e) { refused = e; }
    assert.equal(refused?.conflict, true);
    assert.match(refused.message, /changed somewhere else since this page read them/);
    assert.equal(refused.config.version, second.version);
    assert.equal(refused.config.rules.minWords, 5);
    assert.ok(!refused.fileChanged);
    assert.notEqual(s.p.json("bee-router.json").about, "From the page that was behind.");
    assert.equal(r.config().version, second.version, "nothing changed");

    // Made again to the settings as they are, it is saved, and the other page's change is still there.
    const third = r.updateConfig({ base: refused.config.version, about: "From the page that was behind." });
    assert.equal(third.about, "From the page that was behind.");
    assert.equal(s.p.json("bee-router.json").rules.minWords, 5);

    // The version is of the settings themselves: put back as they were, it is the one they had. A restart keeps it.
    assert.equal(r.updateConfig({ base: third.version, rules: { minWords: 25 }, about: first.about }).version, first.version);
    assert.equal(s.make().config().version, first.version);
    // Something the page can't see or change isn't part of it.
    const file = s.p.json("bee-router.json");
    file.dataDir = "data";
    writeFileSync(s.p.configPath, JSON.stringify(file, null, 2));
    assert.equal(s.make().config().version, first.version);

    // A change that can't work is refused before anything else is looked at, as it always was.
    assert.throws(() => r.updateConfig(null), /Nothing to save/);
    assert.throws(() => r.updateConfig([]), /Nothing to save/);
  } finally { await s.cleanup(); }
});

test("a config file edited by hand is never saved over from the console: the router reads it again first", async () => {
  const s = await setup();
  try {
    const r = s.make();
    const version = r.config().version;
    // Rewritten with the same settings (other spacing): nothing has changed.
    writeFileSync(s.p.configPath, JSON.stringify(s.p.json("bee-router.json")));
    assert.equal(r.config().fileChanged, false);

    const edited = s.p.json("bee-router.json");
    edited.about = "Edited by hand.";
    edited.destinations.archive.dir = "archive/Mine";   // something the console can't see at all
    writeFileSync(s.p.configPath, JSON.stringify(edited, null, 2));
    assert.equal(r.config().fileChanged, true);
    assert.equal(r.config().about, sampleRaw().about, "the router still runs on what it read");

    for (const change of [{ rules: { minWords: 5 } }, { base: version, rules: { minWords: 5 } }, { base: "an old one", rules: { minWords: 5 } }]) {
      let refused = null;
      try { r.updateConfig(change); } catch (e) { refused = e; }
      assert.equal(refused?.conflict, true);
      assert.equal(refused.fileChanged, true);
      assert.equal(refused.config, undefined, "making the change again wouldn't help, so the settings aren't handed back");
      assert.match(refused.message, /changed by hand since the router read it\. Restart the router, or reload it/);
    }
    assert.deepEqual(s.p.json("bee-router.json"), edited, "the edit is still there");
    assert.equal(r.cfg().rules.minWords, 25);

    // Half written, or gone: also not something to save over.
    writeFileSync(s.p.configPath, '{ "about": "half');
    assert.equal(r.config().fileChanged, true);
    assert.throws(() => r.updateConfig({ rules: { minWords: 5 } }), /changed by hand/);
    assert.equal(s.p.read("bee-router.json"), '{ "about": "half');
    rmSync(s.p.configPath);
    assert.equal(r.config().fileChanged, true);
    assert.throws(() => r.updateConfig({ rules: { minWords: 5 } }), /changed by hand/);
    assert.ok(!existsSync(s.p.configPath));

    // Read again, the edit applies, and the console can save once more: its change on top of the edit.
    writeFileSync(s.p.configPath, JSON.stringify(edited, null, 2));
    r.reload();
    assert.equal(r.config().fileChanged, false);
    assert.equal(r.config().about, "Edited by hand.");
    const saved = r.updateConfig({ base: r.config().version, rules: { minWords: 5 } });
    assert.equal(saved.fileChanged, false);
    const onDisk = s.p.json("bee-router.json");
    assert.equal(onDisk.rules.minWords, 5);
    assert.equal(onDisk.about, "Edited by hand.");
    assert.equal(onDisk.destinations.archive.dir, "archive/Mine");
    // What the console itself wrote is not an edit by hand.
    assert.equal(r.config().fileChanged, false);
    assert.equal(r.updateConfig({ rules: { minWords: 6 } }).rules.minWords, 6);
  } finally { await s.cleanup(); }
});

test("how often a refused delivery is tried again can be changed from the console, and applies from the next refusal", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 4, backoffSeconds: [60, 600] }; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.docs.respond(() => ({ body: { ok: false, error: "the folder is full" } }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5200 }));
    await r.once();
    assert.equal(r.state().attempts["docs/conversation-5200"], 1);
    assert.equal(r.state().retryAfter["docs/conversation-5200"], s.clock.t + 60_000);
    assert.deepEqual(r.config().delivery, { maxAttempts: 4, backoffSeconds: [60, 600] });

    const saved = r.updateConfig({ base: r.config().version, delivery: { maxAttempts: 3, backoffSeconds: [30] } });
    assert.deepEqual(saved.delivery, { maxAttempts: 3, backoffSeconds: [30] });
    assert.deepEqual(s.p.json("bee-router.json").delivery, { maxAttempts: 3, backoffSeconds: [30] });
    // The wait already under way is kept; the one after it is the new one (it would have been ten minutes).
    s.clock.t += 61_000;
    await r.once();
    assert.equal(s.docs.requests.length, 2);
    assert.equal(r.state().retryAfter["docs/conversation-5200"], s.clock.t + 30_000);
    // And the third refusal is now the last (it would have been the fourth).
    s.clock.t += 31_000;
    await r.once();
    assert.equal(s.docs.requests.length, 3);
    assert.equal(r.state().items[key(5200)].to.docs.status, "failed");
    assert.deepEqual(queued(s.p, "docs"), []);
    assert.ok(existsSync(join(s.p.dir, "data", "failed", "docs", "conversation-5200.json")));
  } finally { await s.cleanup(); }
});

test("trying a conversation out: where it would go and what would be sent, with secrets hidden", async () => {
  const s = await setup();
  try {
    const r = s.make();
    const c = said("Bee prospect. Just talked with Robin at Globex about testing next month.", { id: 5110 });
    const plan = await r.plan({ conversation: c });
    assert.equal(plan.route, "Work");
    assert.equal(plan.kind, "prospect");
    assert.equal(plan.why, 'said "bee prospect"');
    assert.deepEqual(plan.deliveries.map((d) => [d.destination, d.type, d.ready]), [["docs", "webhook", true]]);
    const body = JSON.parse(plan.deliveries[0].request.body);
    assert.equal(body.token, "•••");
    assert.match(body.title, /^Prospect · /);
    assert.doesNotMatch(JSON.stringify(plan.deliveries), /tok-1234567890/);
    // Nothing was sent or remembered.
    assert.equal(s.docs.requests.length, 0);
    assert.ok(!existsSync(join(s.p.dir, "data", "state.json")));

    const personal = await r.plan({ conversation: conv({ id: 5111 }) });
    assert.deepEqual(personal.deliveries.map((d) => d.destination), ["agent", "archive"]);
    assert.match(personal.deliveries[0].request.headers["x-webhook-signature-v2"], /^[0-9a-f]{64}$/);
    assert.match(personal.deliveries[1].request.path, /archive[\\/]Personal[\\/].*-5111-chat-with-acme-logistics-lead-about-edi\.md$/);
    assert.deepEqual(await r.plan({ conversation: said("Too short", { id: 5112 }) }), { key: "conversation-5112", type: "conversation", skip: "only 2 words", words: 2 });
    assert.deepEqual(await r.plan({ type: "todo", item: { id: 3, text: "x" } }), { key: "todo-3", type: "todo", skip: "no route takes todos" });
    await assert.rejects(r.plan({ conversation: {} }), /it has no id/);

    // Delivering a plan sends it for real, once, and keeps it out of the queue and the console's feed.
    const sent = await r.deliverPlan(plan);
    assert.deepEqual(sent, [{ destination: "docs", delivered: true, link: "https://docs.example.com/d/abc", result: null, detail: "answered 200" }]);
    assert.equal(s.docs.requests.length, 1);
    assert.deepEqual(r.state().items, {});
    assert.ok(!existsSync(join(s.p.dir, "data", "queue")));
    assert.ok(!existsSync(join(s.p.dir, "data", "state.json")));
    const only = await r.deliverPlan(personal, { only: "archive" });
    assert.deepEqual(only.map((x) => [x.destination, x.delivered]), [["archive", true]]);
    assert.equal(s.agent.requests.length, 0);
    s.docs.respond(() => ({ body: { ok: false, error: "token tok-1234567890 refused" } }));
    assert.deepEqual(await r.deliverPlan(plan), [{ destination: "docs", delivered: false, error: "docs said: token ••• refused" }]);
    assert.deepEqual(journal(s.p).map((j) => `${j.destination} ${j.status} ${j.byHand}`), ["docs delivered true", "archive delivered true", "docs failed true"]);

    // Said by hand where it goes: the rules aren't asked.
    const forced = await r.plan({ conversation: said("Too short", { id: 5113 }) }, { route: "Work", kind: "prospect" });
    assert.equal(forced.why, "sent by hand as prospect");
    assert.deepEqual(forced.deliveries.map((d) => d.destination), ["docs"]);
    await assert.rejects(r.plan({ conversation: c }, { route: "Hobby" }), /Hobby isn't one of your routes \(Work, Personal\)/);
  } finally { await s.cleanup(); }
});

test("a dry run reads Bee's latest conversations and says where each would go, and nothing else", async () => {
  const s = await setup({ world: { conversations: [
    conv({ id: 4001, start_time: T0 - 3 * 3_600_000, end_time: T0 - 3 * 3_600_000 + 10 * MIN }),
    said("Bee work. Notes from the planning call with the team.", { id: 4002, start_time: T0 - 2 * 3_600_000, end_time: T0 - 2 * 3_600_000 + 10 * MIN }),
    said("Hi.", { id: 4003, start_time: T0 - 3_600_000, end_time: T0 - 3_600_000 + MIN }),
    conv({ id: 4004, start_time: T0 - 10 * MIN, end_time: null }),
  ] } });
  try {
    const rows = await s.make().dryRun(5);
    assert.deepEqual(rows.map((x) => [x.id, x.route, x.skip, x.why, x.to]), [
      ["4003", null, "only 1 words", null, []],
      ["4002", "Work", null, 'said "bee work"', ["docs"]],
      ["4001", "Personal", null, "no rule matched", ["agent", "archive"]],
    ]);
    assert.equal(s.docs.requests.length + s.agent.requests.length, 0);
    assert.ok(!existsSync(join(s.p.dir, "data")));
  } finally { await s.cleanup(); }
});

test("secrets stay out of the log, the state, the queue and the delivery log", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 2, backoffSeconds: [1] }; return c; } });
  try {
    const r = s.make();
    await r.once();
    // The receiver echoes the credential back in its error.
    s.docs.respond((req) => ({ status: 403, body: `token ${req.json.token} is not allowed` }));
    s.agent.respond((req) => ({ status: 401, body: `signature ${req.headers["x-webhook-signature-v2"]} with secret hermes-secret-9 is wrong` }));
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5120 }));
    s.record(conv({ id: 5121 }));
    await r.once();
    s.clock.t += 5000;
    await r.once();
    const everything = [
      r.LOG.join("\n"), JSON.stringify(r.snapshot()), s.p.read("data", "state.json"), s.p.read("data", "deliveries.jsonl"),
      ...readdirSync(join(s.p.dir, "data", "failed", "docs")).map((f) => s.p.read("data", "failed", "docs", f)),
    ].join("\n");
    assert.doesNotMatch(everything, /tok-1234567890|hermes-secret-9/);
    assert.match(everything, /token ••• is not allowed/);
    assert.match(everything, /with secret ••• is wrong/);
  } finally { await s.cleanup(); }
});

test("old history is forgotten after delivery.historyDays, but never something still owed", async () => {
  const s = await setup({ change: (c) => { c.delivery = { historyDays: 30 }; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5130 }));
    await r.once();
    s.agent.respond(() => ({ status: 503, body: "" }));
    s.record(conv({ id: 5131 }));
    await r.once();
    s.clock.t += 31 * 86_400_000;
    await r.start();
    r.stop();
    assert.equal(r.state().items[key(5130)], undefined);
    assert.ok(r.state().items[key(5131)]);
    // It also stops looking that far back, so a forgotten conversation isn't taken for a new one.
    assert.equal(r.state().since, s.clock.t - 30 * 86_400_000);
  } finally { await s.cleanup(); }
});

test("when Bee can't be read, it is said why, and it clears by itself", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    s.p.setWorld((w) => { w.fail = "login"; });
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.title]), [["bee", "the Bee login has expired"]]);
    assert.equal(r.problems().bee.body.split("\n")[0], 'The router can\'t read Bee: bee conversations list exited 1: Not logged in. Run "bee login" first.');
    s.p.setWorld((w) => { w.fail = "down"; });
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.title]), [["bee", "Bee isn't answering"]]);
    // Bee's servers answer with an error page. What is said, here and in the log, is the reason's
    // first line: not the page, and not the usage text the CLI prints after it.
    s.p.setWorld((w) => { w.fail = "Request failed: 502\n<html>\n<head><title>502 Bad Gateway</title></head>\n</html>"; });
    await r.once();
    assert.equal(r.problems().bee.body.split("\n")[0], "The router couldn't list Bee conversations: bee conversations list exited 1: Request failed: 502");
    for (const said of [r.problems().bee.body, r.LOG.join("\n")]) assert.doesNotMatch(said, /<html>|<head>|--json|--limit|List conversations/);
    assert.ok(r.LOG.some((l) => l.endsWith("sweep failed: bee conversations list exited 1: Request failed: 502")), r.LOG.slice(-3).join(" | "));
    s.p.setWorld((w) => { w.fail = null; });
    await r.once();
    assert.deepEqual(r.snapshot().status.problems, []);
  } finally { await s.cleanup(); }
});

test("a setup that takes only todos still says when Bee can't be read, and a restart doesn't forget it", async () => {
  const s = await setup({ change: (c) => ({ destinations: { agent: c.destinations.agent }, routes: { Todos: { to: "agent", on: ["todo"] } } }) });
  try {
    const r = s.make();
    await r.once();
    assert.deepEqual(r.snapshot().status.problems, []);
    s.p.setWorld((w) => { w.fail = "login"; });
    s.clock.t += MIN;
    const since = s.clock.t;
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.title]), [["bee", "the Bee login has expired"]]);
    r.stop();

    s.clock.t += 5 * MIN;
    const restarted = s.make();
    assert.deepEqual(restarted.snapshot().status.problems.map((p) => [p.key, p.since]), [["bee", new Date(since).toISOString()]]);
    s.p.setWorld((w) => { w.fail = "down"; });
    await restarted.once();
    assert.deepEqual(restarted.snapshot().status.problems.map((p) => [p.key, p.title, p.since]), [["bee", "Bee isn't answering", new Date(since).toISOString()]]);
    assert.match(restarted.state().problems.bee.body, /^The router couldn't list Bee todos: /);
    s.p.setWorld((w) => { w.fail = null; });
    await restarted.once();
    assert.deepEqual(restarted.snapshot().status.problems, []);
  } finally { await s.cleanup(); }
});

test("one kind of item that Bee won't list is a problem, and the others are still taken in", async () => {
  const s = await setup({ change: (c) => { c.routes.Personal.on = ["conversation", "todo", "fact"]; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.p.setWorld((w) => { w.failOnly = "todos"; });
    s.record(conv({ id: 5135 }));
    s.p.setWorld((w) => { w.facts.push({ id: 6, text: "Prefers window seats", tags: ["travel"], confirmed: true, created_at: s.clock.t }); });
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => [p.key, p.title]), [["bee", "Bee isn't answering"]]);
    assert.match(r.state().problems.bee.body, /^The router couldn't list Bee todos: /);
    assert.equal(r.state().items[key(5135)].to.agent.status, "delivered");
    assert.equal(r.state().items["fact-6"].to.agent.status, "delivered");
    // Conversations reading fine doesn't clear it: the todos still can't be read.
    s.clock.t += 2 * MIN;
    await r.once();
    assert.deepEqual(r.snapshot().status.problems.map((p) => p.key), ["bee"]);
    s.p.setWorld((w) => { w.failOnly = null; });
    await r.once();
    assert.deepEqual(r.snapshot().status.problems, []);
  } finally { await s.cleanup(); }
});

test("items queued for a destination that was removed from the config are pointed out, not lost", async () => {
  const s = await setup();
  try {
    const r = s.make();
    await r.once();
    mkdirSync(join(s.p.dir, "data", "queue", "oldhook"), { recursive: true });
    writeFileSync(join(s.p.dir, "data", "queue", "oldhook", "conversation-1.json"), "{}");
    await r.once();
    const [p] = r.snapshot().status.problems;
    assert.equal(p.key, "gone:oldhook");
    assert.equal(p.title, '1 item waiting for "oldhook", which isn\'t in the config');
    assert.ok(existsSync(join(s.p.dir, "data", "queue", "oldhook", "conversation-1.json")));
    rmSync(join(s.p.dir, "data", "queue", "oldhook"), { recursive: true });
    await r.once();
    assert.deepEqual(r.snapshot().status.problems, []);
  } finally { await s.cleanup(); }
});

test("a route whose destinations only take other kinds skips the conversation and says so", async () => {
  const s = await setup({ change: (c) => { c.routes.Work.to = [{ destination: "docs", kinds: ["prospect"] }]; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.record(said("Bee work. Notes from the planning call with the team.", { id: 5140 }));
    s.record(said("Bee prospect. Just talked with Robin at Globex about testing next month.", { id: 5141 }));
    await r.once();
    assert.equal(r.state().items[key(5140)].skipped, "Work has no destination for it");
    assert.equal(r.state().items[key(5141)].to.docs.status, "delivered");
  } finally { await s.cleanup(); }
});

test("a classifier program sorts what no rule places", async () => {
  const s = await setup({ change: (c) => { c.rules.classifier = { type: "command", run: ["node", FAKE_CLASSIFIER], label: "the sorter" }; return c; } });
  try {
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5150, summary: "[work] pricing call" }));
    s.record(conv({ id: 5151, summary: "[noise] a television in the background" }));
    s.record(conv({ id: 5152, summary: "[unsure] could be anything" }));
    await r.once();
    assert.equal(r.state().items[key(5150)].why, "the sorter's call");
    assert.equal(r.state().items[key(5150)].route, "Work");
    assert.equal(r.state().items[key(5151)].skipped, "nothing worth keeping (the sorter's call)");
    assert.equal(r.state().items[key(5152)].why, "the sorter wasn't sure");
    assert.equal(r.state().items[key(5152)].route, "Personal");
    assert.equal(r.snapshot().classifier, "command");
  } finally { await s.cleanup(); }
});

test("running: the live stream wakes it, a dropped stream is reconnected, and stop() ends it", async () => {
  const s = await setup({ options: { timing: { settleMs: 30, reconnectSeconds: 0.05, aliveMs: 40 } } });
  try {
    const r = s.make();
    await r.start();
    await until(() => r.status.stream === "connected", { what: "the stream to connect" });
    assert.deepEqual(r.snapshot().status.problems, []);
    // Bee announces a finished conversation.
    s.record(conv({ id: 5160 }));
    s.p.setWorld((w) => { w.streamTick = 1; w.streamId = 5160; });
    await until(() => r.state().items[key(5160)]?.to.agent.status === "delivered", { what: "the announced conversation to be delivered" });
    assert.ok(r.status.lastEventAt);

    // The stream drops, and comes back.
    s.p.setWorld((w) => { w.streamExit = 1; });
    await until(() => r.status.stream === "reconnecting", { what: "the stream to drop" });
    assert.deepEqual(r.snapshot().status.problems.map((p) => p.key), ["stream"]);
    s.p.setWorld((w) => { w.streamExit = null; });
    await until(() => r.status.stream === "connected", { what: "the stream to reconnect" });
    assert.deepEqual(r.snapshot().status.problems, []);
    await r.stop();
    assert.equal(r.status.stream, "connected");   // stopping is not an error
    assert.deepEqual(r.snapshot().status.problems, []);
  } finally { await s.cleanup(); }
});

test("stop() waits for the delivery under way and records it; nothing new is begun, and a send the shutdown cut short costs no try", async () => {
  const slow = await held();
  const s = await setup({ change: (c) => { c.destinations.slow = { type: "webhook", url: `${slow.url}/hook` }; c.routes.Personal = { to: "slow" }; return c; } });
  const lockFile = join(s.p.dir, "data", "router.lock");
  try {
    const r = s.make();
    await r.once();
    s.record(conv({ id: 5170 }));
    s.record(conv({ id: 5171 }));
    const started = r.start();   // its first look takes both in and begins to deliver them
    await until(() => slow.requests.length === 1, { what: "the first send" });

    let done = false;
    const stopped = r.stop().then(() => { done = true; });
    await sleep(80);
    assert.equal(done, false, "the send under way is waited for");
    assert.ok(existsSync(lockFile), "and the data folder is held meanwhile");
    slow.answer();
    await stopped;
    await started;
    // The one that had gone out is on record. The other was never begun: it waits for the next start.
    assert.equal(s.p.json("data", "state.json").items[key(5170)].to.slow.status, "delivered");
    assert.equal(r.state().items[key(5171)].to.slow.status, "waiting");
    assert.deepEqual(queued(s.p, "slow"), ["conversation-5171.json"]);
    assert.ok(!existsSync(lockFile));

    // A stopped router begins nothing: no look, no delivery, no alert.
    await r.sweep();
    await r.drain();
    await r.checkAlerts();
    await sleep(50);
    assert.equal(slow.requests.length, 1);

    // The next start sends what was left, and doesn't send the first one again.
    const next = s.make();
    const running = next.start();
    await until(() => slow.requests.length === 2, { what: "the other one's send" });
    // This time the destination fails as the router is going down: that isn't held against the item.
    const ending = next.stop();
    slow.answer(500, { error: "going down" });
    await ending;
    await running;
    assert.deepEqual(slow.requests.map((q) => q.json.id), ["5170", "5171"]);
    assert.equal(next.state().items[key(5171)].to.slow.status, "waiting");
    assert.deepEqual(next.state().attempts, {});
    assert.deepEqual(next.state().retryAfter, {});
    assert.deepEqual(next.state().problems, {});
    assert.ok(next.LOG.some((l) => l.includes("#5171: the delivery to slow was cut short by the router stopping")));
    assert.deepEqual(queued(s.p, "slow"), ["conversation-5171.json"]);

    // And the start after that delivers it.
    const last = s.make();
    const pass = last.once();
    await until(() => slow.requests.length === 3, { what: "the send after the restart" });
    slow.answer();
    await pass;
    assert.equal(last.state().items[key(5171)].to.slow.status, "delivered");
    assert.deepEqual(queued(s.p, "slow"), []);
  } finally { await s.cleanup(); await slow.close(); }
});

test("a conversation being sorted when the router is stopped is left for the next start to decide", async () => {
  let asked = 0, end;
  const cut = new Promise((_, reject) => { end = reject; });
  // The sorter is asked and gives no answer until the test ends it, as a shutdown would.
  const gated = (cmd, args, opts) => (args.includes(FAKE_CLASSIFIER) ? (asked++, cut) : run(cmd, args, opts));
  const s = await setup({ change: (c) => { c.rules.classifier = { type: "command", run: ["node", FAKE_CLASSIFIER], label: "the sorter" }; return c; } });
  try {
    const r = s.make({ run: gated });
    await r.once();
    s.record(conv({ id: 5180, summary: "[work] pricing call" }));
    const started = r.start();
    await until(() => asked === 1, { what: "the sorter to be asked" });
    const stopped = r.stop();
    end(new ProcessError("the sorter was ended (SIGTERM)"));
    await stopped;
    await started;
    // A sorter that fails is otherwise taken as "not sure", and the conversation goes to the fallback. Not now.
    assert.equal(r.state().items[key(5180)], undefined);
    assert.equal(s.p.json("data", "state.json").items[key(5180)], undefined);
    assert.deepEqual([queued(s.p, "docs"), queued(s.p, "agent")], [[], []]);
    assert.deepEqual(r.state().problems, {});

    // The next start asks again, and this time is answered.
    const next = s.make();
    await next.once();
    assert.equal(next.state().items[key(5180)].route, "Work");
    assert.equal(next.state().items[key(5180)].why, "the sorter's call");
  } finally { await s.cleanup(); }
});

// The real CLI is a launcher that starts the real program and waits for it: stopping the launcher
// alone leaves that program running and the stream open. So this is tried both ways.
for (const [how, program] of [["", null], [", through the CLI's launcher", join(FIX, "fake-bee-launcher.mjs")]]) {
  test(`the stream asks only for the events its routes use, and reconnects when that changes${how}`, async () => {
    const s = await setup({ options: { timing: { settleMs: 30, reconnectSeconds: 0.05, aliveMs: 40 } }, world: { log: null } });
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const pidsPath = join(s.p.dir, "bee.pids");
    const programs = () => { try { return readFileSync(pidsPath, "utf8").split("\n").filter((l) => l.startsWith("stream ")).map((l) => Number(l.split(" ")[1])); } catch { return []; } };
    try {
      const logPath = join(s.p.dir, "bee.log");
      s.p.setWorld((w) => { w.log = logPath; w.pids = pidsPath; });
      if (program) {
        const raw = s.p.json("bee-router.json");
        raw.bee.command[1] = program;
        writeFileSync(s.p.configPath, JSON.stringify(raw));
      }
      const r = s.make();
      await r.start();
      await until(() => r.status.stream === "connected");
      const streams = () => readFileSync(logPath, "utf8").split("\n").filter((l) => l.startsWith("stream"));
      assert.deepEqual(streams(), ["stream --types update-conversation-summary,update-conversation --json"]);
      // A todo route is added by hand and the config is read again.
      const raw = s.p.json("bee-router.json");
      raw.routes.Personal.on = ["conversation", "todo"];
      writeFileSync(s.p.configPath, JSON.stringify(raw));
      r.reload();
      await until(() => streams().length === 2, { what: "the stream to restart" });
      assert.equal(streams()[1], "stream --types update-conversation-summary,update-conversation,todo-created,todo-updated --json");
      await until(() => r.status.stream === "connected");
      assert.deepEqual(r.snapshot().status.problems, []);
      // The one it replaced is gone, and stopping leaves none behind.
      await until(() => programs().length === 2 && !alive(programs()[0]), { what: "the first stream's program to stop" });
      assert.ok(alive(programs()[1]));
      await r.stop();
      await until(() => !alive(programs()[1]), { what: "the second stream's program to stop" });
    } finally {
      for (const pid of programs()) { try { process.kill(pid, "SIGKILL"); } catch {} }
      await s.cleanup();
    }
  });
}

test("a live stream that can't be opened isn't taken for a working one: it is tried less and less often, its problem stays open, and Bee isn't asked for it", async () => {
  const page = "Stream failed: 502 <html>\n<head><title>502 Bad Gateway</title></head>\n<body>\n<center><h1>502 Bad Gateway</h1></center>\n</body>\n</html>";
  const s = await setup({ options: { timing: { settleMs: 20, reconnectSeconds: 0.05, aliveMs: 60 } }, world: { streamFail: page, log: null } });
  const seen = new Set();
  let watching;
  try {
    const logPath = join(s.p.dir, "bee.log");
    s.p.setWorld((w) => { w.log = logPath; });
    const calls = (what) => readFileSync(logPath, "utf8").split("\n").filter((l) => l.startsWith(what)).length;
    const r = s.make();
    watching = setInterval(() => seen.add(r.status.stream), 2);
    await r.start();
    await until(() => r.problems().stream, { what: "the first try to fail" });
    const { since } = r.problems().stream;
    const looks = calls("conversations list");
    s.clock.t += 7 * MIN;   // a problem opened again would begin now
    await until(() => calls("stream") >= 4, { what: "four tries" });
    await sleep(150);   // time for a look at Bee, had the last try asked for one

    // The CLI prints its usage text where events come. That is not Bee saying something.
    assert.ok(!seen.has("connected"), `it was shown as ${[...seen].join(", ")}`);
    assert.equal(r.status.stream, "reconnecting");
    assert.equal(r.status.lastEventAt, null);
    assert.equal(calls("conversations list"), looks, "no look at Bee was asked for");
    // One problem, as old as the first failure, that says why in a line.
    assert.deepEqual(r.snapshot().status.problems.map((x) => x.key), ["stream"]);
    assert.equal(r.problems().stream.since, since);
    assert.match(r.problems().stream.body, /^`bee stream` keeps ending \(last exit code 1: Stream failed: 502 <html>\), so new items only arrive/);
    // Each wait is twice the last.
    const waits = r.LOG.map((l) => l.match(/bee stream ended \(1\); reconnecting in ([\d.]+)s$/)?.[1]).filter(Boolean);
    assert.deepEqual(waits.slice(0, 3), ["0.1", "0.2", "0.4"]);
    // The log has the reason once a try, on one line: no error page, no usage text.
    const reasons = r.LOG.filter((l) => l.includes(" bee stream: ")).map((l) => l.replace(/^\S+ /, ""));
    assert.deepEqual([...new Set(reasons)], ["bee stream: Stream failed: 502 <html>"]);
    assert.ok(reasons.length >= 4 && reasons.length <= calls("stream"));
    assert.doesNotMatch(r.LOG.join("\n"), /<head>|<\/html>|bee stream --|Stream events as they happen/);

    // Bee answers again: connected, and the problem is gone.
    s.p.setWorld((w) => { w.streamFail = null; });
    await until(() => r.status.stream === "connected", { timeoutMs: 10_000, what: "the stream to connect once it can" });
    assert.deepEqual(r.snapshot().status.problems, []);
  } finally {
    clearInterval(watching);
    await s.cleanup();
  }
});

test("while Bee can't be read, its live connection being down is the same trouble: one alert, and the connection is tried the moment Bee answers", async () => {
  // Twenty seconds between tries, so a stream that comes back within a few was tried early.
  const s = await setup({
    options: { timing: { settleMs: 30, reconnectSeconds: 20, aliveMs: 40 } },
    change: (c) => {
      c.destinations.pager = { type: "webhook", url: "http://127.0.0.1:9/never", body: { text: "{{title}}", status: "{{status}}" }, resolve: true };
      c.alerts = { to: "pager", afterMinutes: 30 };
      return c;
    },
  });
  const pager = await receiver();
  const told = () => pager.requests.map((q) => `${q.json.status}: ${q.json.text}`);
  try {
    const raw = s.p.json("bee-router.json");
    raw.destinations.pager.url = `${pager.url}/alert`;
    writeFileSync(s.p.configPath, JSON.stringify(raw));
    const r = s.make();
    // A look at Bee, and its outcome. Asked for while another look is under way, it comes a second later.
    const look = async (beeDown) => { await r.sweep(); await until(() => Boolean(r.problems().bee) === beeDown, { what: `a look at Bee that finds it ${beeDown ? "out of reach" : "answering"}` }); };
    await r.start();
    await until(() => r.status.stream === "connected", { what: "the stream to connect" });

    // The login expires. Neither the look at Bee nor its stream works, and both have lasted long enough to be told.
    s.p.setWorld((w) => { w.fail = "login"; w.streamFail = 'Not logged in. Run "bee login" first.'; });
    await until(() => r.problems().stream, { what: "the stream to drop" });
    await look(true);
    assert.deepEqual(Object.keys(r.problems()).sort(), ["bee", "stream"]);
    s.clock.t += 31 * MIN;
    await r.checkAlerts();
    assert.deepEqual(told(), ["open: the Bee login has expired"]);

    // Logged in again. The stream doesn't wait out its twenty seconds.
    s.p.setWorld((w) => { w.fail = null; w.streamFail = null; });
    await look(false);
    await until(() => r.status.stream === "connected", { timeoutMs: 5000, what: "the stream to be tried at once" });
    await r.checkAlerts();
    assert.deepEqual(told(), ["open: the Bee login has expired", "resolved: the Bee login has expired"]);
    assert.deepEqual(r.snapshot().status.problems, []);

    // The other way round: the connection goes first, Bee after it, and the connection stays down
    // when Bee is back. Then it is a trouble of its own, counted from when Bee answered.
    s.p.setWorld((w) => { w.streamFail = "Stream failed: 503 Service Unavailable"; });
    await until(() => r.problems().stream, { what: "the stream to drop again" });
    const { since } = r.problems().stream;
    s.p.setWorld((w) => { w.fail = "down"; });
    await look(true);
    s.clock.t += 31 * MIN;
    await r.checkAlerts();
    assert.deepEqual(told().slice(2), ["open: Bee isn't answering"]);
    s.p.setWorld((w) => { w.fail = null; });
    await look(false);
    await r.checkAlerts();
    assert.deepEqual(told().slice(2), ["open: Bee isn't answering", "resolved: Bee isn't answering"]);
    s.clock.t += 29 * MIN;
    await r.checkAlerts();
    assert.equal(told().length, 4, "not yet: half an hour from when Bee answered");
    // A restart doesn't forget from when that is counted.
    await r.stop();
    const restarted = s.make();
    await restarted.start();
    await until(() => restarted.status.stream === "reconnecting", { what: "the restarted router's stream to fail as well" });
    await restarted.checkAlerts();
    assert.equal(told().length, 4, "nor after a restart");
    s.clock.t += 2 * MIN;
    await restarted.checkAlerts();
    assert.deepEqual(told().slice(4), ["open: the live connection to Bee is down"]);
    assert.equal(restarted.problems().stream.since, since, "and it is still on record as down since it dropped");
  } finally { await pager.close(); await s.cleanup(); }
});

test("the live connection isn't called down while that is being found out: not before a run has tried it, nor while a try is under way", async () => {
  const s = await setup({
    options: { timing: { settleMs: 30, reconnectSeconds: 20, aliveMs: 40 } },
    change: (c) => {
      c.destinations.pager = { type: "webhook", url: "http://127.0.0.1:9/never", body: { text: "{{title}}", status: "{{status}}" }, resolve: true };
      c.alerts = { to: "pager", afterMinutes: 30 };
      return c;
    },
  });
  const pager = await receiver();
  const told = () => pager.requests.map((q) => `${q.json.status}: ${q.json.text}`);
  try {
    const raw = s.p.json("bee-router.json");
    raw.destinations.pager.url = `${pager.url}/alert`;
    writeFileSync(s.p.configPath, JSON.stringify(raw));
    const look = async (r, beeDown) => { await r.sweep(); await until(() => Boolean(r.problems().bee) === beeDown, { what: `a look at Bee that finds it ${beeDown ? "out of reach" : "answering"}` }); };

    // The router is stopped with the connection down, and started three quarters of an hour later.
    // What is on record is that long ago. That says nothing of the connection now: it hasn't been tried.
    const first = s.make();
    await first.start();
    await until(() => first.status.stream === "connected", { what: "the stream to connect" });
    s.p.setWorld((w) => { w.streamFail = "Stream failed: 503 Service Unavailable"; });
    await until(() => first.problems().stream, { what: "the stream to drop" });
    await first.stop();
    s.clock.t += 45 * MIN;
    s.p.setWorld((w) => { w.streamFail = null; });
    const r = s.make();
    assert.deepEqual(r.snapshot().status.problems.map((p) => p.key), ["stream"]);
    await r.checkAlerts();
    assert.deepEqual(told(), [], "not before this run has tried");
    await r.start();
    await until(() => r.status.stream === "connected", { what: "the stream to connect after the restart" });
    await r.checkAlerts();
    assert.deepEqual(told(), []);
    assert.deepEqual(r.snapshot().status.problems, []);

    // The connection drops and stays down. Just before that is told, Bee stops answering for a moment.
    const blip = async () => {
      s.p.setWorld((w) => { w.streamFail = "Stream failed: 503 Service Unavailable"; });
      await until(() => r.problems().stream, { what: "the stream to drop" });
      s.clock.t += 29 * MIN;
      s.p.setWorld((w) => { w.fail = "down"; });
      await look(r, true);
      s.clock.t += 2 * MIN;
      await r.checkAlerts();
    };
    await blip();
    assert.deepEqual(told(), [], "while Bee isn't answering nothing is said of its connection, and Bee has only just stopped");
    // Bee answers and the stream can be opened again. It is tried at once, and the check that
    // comes with that look at Bee doesn't call it down while it is being tried.
    s.p.setWorld((w) => { w.fail = null; w.streamFail = null; });
    await look(r, false);
    await r.checkAlerts();
    await until(() => r.status.stream === "connected", { timeoutMs: 5000, what: "the stream to be tried at once" });
    await r.checkAlerts();
    assert.deepEqual(told(), [], "it was back before anybody was told, so nobody is");
    assert.deepEqual(r.snapshot().status.problems, []);

    // The same, but this time the try neither connects nor ends. It is waited for, though not for
    // long: half a minute on, the connection is called down, as it has been for half an hour.
    await blip();
    s.p.setWorld((w) => { w.fail = null; w.streamFail = null; w.streamHello = "none"; });
    await look(r, false);
    await r.checkAlerts();
    assert.equal(r.status.stream, "connecting");
    assert.deepEqual(told(), [], "the try has only just begun");
    s.clock.t += 31_000;
    await r.checkAlerts();
    assert.deepEqual(told(), ["open: the live connection to Bee is down"]);
    // Its first event shows it was working after all.
    s.p.setWorld((w) => { w.streamTick = (w.streamTick ?? 0) + 1; delete w.streamHello; });
    await until(() => r.status.stream === "connected", { timeoutMs: 5000, what: "the stream's first event" });
    await r.checkAlerts();
    assert.deepEqual(told().slice(1), ["resolved: the live connection to Bee is down"]);

    // And once more, with a stream that still can't be opened when Bee answers. Nobody heard of
    // Bee's blip, so the connection has been down for as long as it has: told the moment that try
    // has failed, without waiting for the next look at Bee.
    await blip();
    const { since } = r.problems().stream;
    assert.equal(told().length, 2);
    s.p.setWorld((w) => { w.fail = null; });
    await look(r, false);
    await r.checkAlerts();
    await until(() => told().length > 2, { timeoutMs: 5000, what: "the alert, once the try has failed" });
    assert.deepEqual(told().slice(2), ["open: the live connection to Bee is down"]);
    assert.equal(r.problems().stream.since, since, "on record as down since it dropped");
    assert.equal(r.status.stream, "reconnecting");
  } finally { await pager.close(); await s.cleanup(); }
});

test("what stands under the lock's name and isn't a lock is cleared away, and an open data folder is said", { skip: process.platform === "win32" }, async () => {
  const s = await setup();
  try {
    const dataDir = join(s.p.dir, "data"), lock = join(dataDir, "router.lock"), elsewhere = join(s.p.dir, "elsewhere.json");
    mkdirSync(dataDir, { recursive: true });
    // A link to a file that names a process that is alive. It is somebody's file, not a lock that is held.
    writeFileSync(elsewhere, JSON.stringify({ pid: process.ppid }));
    symlinkSync(elsewhere, lock);
    let r = s.make();
    r.lock();
    assert.ok(lstatSync(lock).isFile(), "the lock is a file of its own again");
    assert.equal(JSON.parse(readFileSync(lock, "utf8")).pid, process.pid);
    assert.deepEqual(JSON.parse(readFileSync(elsewhere, "utf8")), { pid: process.ppid }, "what the link pointed at is left as it was");
    await r.stop();
    // A pipe. Opening one waits for somebody to write into it, and starting must not.
    execFileSync("mkfifo", [lock]);
    r = s.make();
    r.lock();
    assert.ok(lstatSync(lock).isFile());
    await r.stop();
    // A data folder that others can change is said at the start, by how open it is.
    for (const [mode, told] of [[0o770, "can be changed by everyone in its group"], [0o777, "can be changed by every user of this machine"], [0o700, null]]) {
      chmodSync(dataDir, mode);
      r = s.make();
      r.lock();
      const said = r.LOG.filter((l) => l.includes("Keep it yours alone"));
      if (told) assert.ok(said.length === 1 && said[0].endsWith(`the data folder ${dataDir} ${told}. Keep it yours alone: chmod 700 "${dataDir}"`), `${mode.toString(8)}: ${said}`);
      else assert.deepEqual(said, []);
      await r.stop();
    }
  } finally { await s.cleanup(); }
});

test("one router per data folder: a second process is refused, a crashed one's lock is taken over", async () => {
  const s = await setup();
  try {
    const dataDir = join(s.p.dir, "data");
    mkdirSync(dataDir, { recursive: true });
    // Held by a process that is alive (this test's parent will do).
    writeFileSync(join(dataDir, "router.lock"), JSON.stringify({ pid: process.ppid }));
    await assert.rejects(s.make().once(), /Another bee-router is already running on .*\(process \d+\)\. Stop it first/);
    await assert.rejects(s.make().start(), /Another bee-router is already running/);
    // Held by a process that is gone.
    writeFileSync(join(dataDir, "router.lock"), JSON.stringify({ pid: 2 ** 22 - 3 }));
    const r = s.make();
    await r.once();
    assert.ok(!existsSync(join(dataDir, "router.lock")));
    await r.start();
    assert.equal(JSON.parse(readFileSync(join(dataDir, "router.lock"), "utf8")).pid, process.pid);
    await r.stop();
    assert.ok(!existsSync(join(dataDir, "router.lock")));
  } finally { await s.cleanup(); }
});
