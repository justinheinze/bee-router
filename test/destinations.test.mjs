import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { statSync, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { adapterFor, ADAPTER_TYPES, readiness, requireSettings, DeliveryError } from "../src/destinations/index.mjs";
import { inspectHermesSession } from "../src/destinations/hermes.mjs";
import { safeName } from "../src/destinations/file.mjs";
import { conversationEnvelope, simpleEnvelope, alertEnvelope } from "../src/envelope.mjs";
import { MissingSetting } from "../src/template.mjs";
import { conv, said, sample, receiver, tmp, T0, EXPO, VENUE, FIX, FAKE_MCP, readFileSync, writeFileSync, rmSync, join } from "../test-support/helpers.mjs";

const cfg = sample();
const NOW = T0 + 3_600_000;
const ENV = { DOCS_TOKEN: "tok-1234567890", HOOK_SECRET: "s3cret-value-1", HERMES_SECRET: "hermes-secret-9", TASKS_API_KEY: "tasks-key-4242", DOCS_URL: "" };

const ctxFor = (dir, over = {}) => ({
  env: (n) => ({ ...ENV, ...(over.vars ?? {}) })[n] || undefined,
  secrets: new Set(), configDir: dir, dataDir: join(dir, "data"), version: "test", fetch: globalThis.fetch, nowMs: () => NOW, log: () => {}, ...over,
});
const envelope = (c = conv(), decision = { route: "Work", why: "Claude's call" }, opts = {}) =>
  conversationEnvelope(c, decision, cfg, { destination: "docs", nowMs: NOW, queuedAt: "2027-03-02T15:20:00.000Z", ...opts });
const problem = { key: "dest:agent", title: "agent isn't answering", body: "Items for agent are waiting.", since: T0 };
const openAlert = () => alertEnvelope(problem, { status: "open", consoleUrl: "http://localhost:4747", nowMs: NOW });
const fixedAlert = (opened = null) => alertEnvelope(problem, { status: "resolved", consoleUrl: "http://localhost:4747", opened, nowMs: NOW });
const fails = async (promise, pattern, { transient }) => {
  await assert.rejects(promise, (e) => {
    assert.ok(e instanceof DeliveryError, `a DeliveryError, not ${e?.name}: ${e?.message}`);
    assert.match(e.message, pattern);
    assert.equal(e.transient, transient, `transient for "${e.message}"`);
    return true;
  });
};

test("the kinds of destination", () => {
  assert.deepEqual(ADAPTER_TYPES, ["webhook", "command", "file", "mcp", "hermes"]);
  assert.equal(adapterFor("constructor"), null);
  assert.equal(adapterFor("fax"), null);
  for (const t of ADAPTER_TYPES) {
    const a = adapterFor(t);
    for (const fn of ["validate", "describe", "options", "deliver", "preview"]) assert.equal(typeof a[fn], "function", `${t}.${fn}`);
  }
});

test("a destination whose ${SETTING} isn't set is not ready, and says which one", () => {
  const dir = tmp();
  try {
    const d = { name: "docs", type: "webhook", url: "${DOCS_URL}", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } };
    const notYet = readiness(d, ctxFor(dir));
    assert.equal(notYet.ready, false);
    assert.match(notYet.detail, /^DOCS_URL isn't set \(give it with "bee-router secret set DOCS_URL", or under Destinations in the console\)$/);
    assert.throws(() => requireSettings(d, ctxFor(dir)), MissingSetting);
    const ctx = ctxFor(dir, { vars: { DOCS_URL: "https://docs.example.com/hook" } });
    assert.deepEqual(readiness(d, ctx), { ready: true, detail: "set up" });
    assert.ok(ctx.secrets.has("tok-1234567890"));
    assert.equal(readiness({ name: "x", type: "fax" }, ctx).ready, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- webhook

test("webhook: with no body template, the whole payload is posted as JSON", async () => {
  const dir = tmp();
  const rx = await receiver();
  try {
    const d = { name: "docs", type: "webhook", url: `${rx.url}/hook` };
    const out = await adapterFor("webhook").deliver(d, envelope(), ctxFor(dir));
    assert.deepEqual(out, { link: null, result: null, detail: "answered 200", ref: { ok: true } });
    const [req] = rx.requests;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/hook");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers["user-agent"], "bee-router/test");
    assert.equal(req.headers["x-bee-router-event"], "bee.conversation");
    assert.equal(req.headers["idempotency-key"], `conversation-5001:docs:${Date.parse("2027-03-02T15:20:00.000Z")}`);
    assert.equal(req.headers["x-bee-router-delivery"], req.headers["idempotency-key"]);
    assert.equal(req.json.event, "bee.conversation");
    assert.equal(req.json.title, "Chat with Acme logistics lead about EDI");
    assert.equal(req.json.transcript.length, 2);
    assert.ok(!("markdown" in req.json) && !("bee" in req.json));
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: a body template keeps types, reads secrets from the environment, and maps the answer", async () => {
  const dir = tmp();
  const rx = await receiver(() => ({ body: { ok: true, url: "https://docs.example.com/d/abc", message: "created" } }));
  try {
    const d = {
      name: "docs", type: "webhook", url: `${rx.url}/exec`,
      body: { id: "{{id}}", title: "{{doc.title}}", blocks: "{{doc.blocks}}", force: "{{resend}}", subfolder: "{{doc.subfolder}}", minutes: "{{minutes}}", token: "${DOCS_TOKEN}", note: "{{route}}: {{title | truncate:12}}" },
      response: { ok: "ok", error: "error", link: "url", result: "message" },
    };
    const env = envelope(conv({ start_time: EXPO, primary_location: VENUE }), { route: "Work", kindHint: "prospect", why: "during Trade Expo 2027", schedule: { name: "Trade Expo 2027" } }, { resend: true });
    const out = await adapterFor("webhook").deliver(d, env, ctxFor(dir));
    assert.equal(out.link, "https://docs.example.com/d/abc");
    assert.equal(out.result, "created");
    const sent = rx.requests[0].json;
    assert.equal(sent.id, "5001");
    assert.equal(sent.title, "Prospect · 2027-02-07 · Chat with Acme logistics lead about EDI");
    assert.ok(Array.isArray(sent.blocks) && sent.blocks[0].type === "title");
    assert.strictEqual(sent.force, true);
    assert.strictEqual(sent.minutes, 10);
    assert.equal(sent.subfolder, "Trade Expo 2027");
    assert.equal(sent.token, "tok-1234567890");
    assert.equal(sent.note, "Work: Chat with A…");
    // Nothing recorded during a schedule: the subfolder is null, not the text "null".
    await adapterFor("webhook").deliver(d, envelope(), ctxFor(dir));
    assert.strictEqual(rx.requests[1].json.subfolder, null);
    assert.strictEqual(rx.requests[1].json.force, false);
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: a text body is sent as text; extra headers are added; a header never carries a line break", async () => {
  const dir = tmp();
  const rx = await receiver();
  try {
    const d = { name: "chat", type: "webhook", url: `${rx.url}/in`, method: "put", body: "{{title}}\n{{summary | truncate:20}}", headers: { Authorization: "Bearer ${DOCS_TOKEN}", "X-Title": "{{title}}" } };
    await adapterFor("webhook").deliver(d, envelope(conv({ short_summary: "Line one\r\nX-Injected: yes — naïve ☃" })), ctxFor(dir));
    const [req] = rx.requests;
    assert.equal(req.method, "PUT");
    assert.equal(req.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(req.headers.authorization, "Bearer tok-1234567890");
    assert.equal(req.headers["x-injected"], undefined);
    assert.match(req.headers["x-title"], /^Line one X-Injected: yes \? na.ve \?$/);
    assert.equal(req.body, "Line one X-Injected: yes — naïve ☃\nSpoke with Dana at …");
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: words from a conversation are never read as placeholders", async () => {
  const dir = tmp();
  const rx = await receiver();
  try {
    const spoken = "The password is ${DOCS_TOKEN} and the template says {{summary}} and $${X}";
    const d = { name: "docs", type: "webhook", url: `${rx.url}/hook`, body: { text: "{{transcript_text}}", title: "T: {{title}}" } };
    await adapterFor("webhook").deliver(d, envelope(said(spoken, { short_summary: "About ${DOCS_TOKEN} {{id}}" })), ctxFor(dir));
    assert.equal(rx.requests[0].json.text, `Sam: ${spoken}`);
    assert.equal(rx.requests[0].json.title, "T: About ${DOCS_TOKEN} {{id}}");
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: signing covers the exact bytes sent", async () => {
  const dir = tmp();
  const rx = await receiver();
  const hook = adapterFor("webhook");
  try {
    const base = { name: "n8n", type: "webhook", url: `${rx.url}/hook` };
    await hook.deliver({ ...base, sign: { secret: "${HOOK_SECRET}" } }, envelope(), ctxFor(dir));
    await hook.deliver({ ...base, sign: { scheme: "github", secret: "${HOOK_SECRET}" } }, envelope(), ctxFor(dir));
    await hook.deliver({ ...base, sign: { scheme: "standard-webhooks", secret: "${HOOK_SECRET}" } }, envelope(), ctxFor(dir));
    await hook.deliver({ ...base, sign: { secret: "${HOOK_SECRET}", header: "X-Sig", prefix: "", encoding: "base64" } }, envelope(), ctxFor(dir));
    await hook.deliver({ ...base, sign: { scheme: "hermes", secret: "${HOOK_SECRET}" } }, envelope(), ctxFor(dir));
    const mac = (msg, enc = "hex") => createHmac("sha256", "s3cret-value-1").update(msg).digest(enc);
    const [plainSig, github, standard, custom, hermes] = rx.requests;
    assert.equal(plainSig.headers["x-bee-router-signature"], `sha256=${mac(plainSig.body)}`);
    assert.equal(github.headers["x-hub-signature-256"], `sha256=${mac(github.body)}`);
    const ts = String(Math.floor(NOW / 1000));
    assert.equal(standard.headers["webhook-timestamp"], ts);
    assert.equal(standard.headers["webhook-id"], standard.headers["idempotency-key"]);
    assert.equal(standard.headers["webhook-signature"], `v1,${mac(`${standard.headers["webhook-id"]}.${ts}.${standard.body}`, "base64")}`);
    assert.equal(custom.headers["x-sig"], mac(custom.body, "base64"));
    assert.equal(hermes.headers["x-webhook-timestamp"], ts);
    assert.equal(hermes.headers["x-webhook-signature-v2"], mac(`${ts}.${hermes.body}`));
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: down is not the same as refused", async () => {
  const dir = tmp();
  const rx = await receiver();
  const hook = adapterFor("webhook");
  const d = { name: "docs", type: "webhook", url: `${rx.url}/hook`, headers: { Authorization: "Bearer ${DOCS_TOKEN}" }, response: { ok: "ok", error: "error" } };
  try {
    rx.respond(() => ({ status: 503, body: "upstream" }));
    await fails(hook.deliver(d, envelope(), ctxFor(dir)), /^docs is busy or down \(it answered 503\)$/, { transient: true });
    rx.respond(() => ({ status: 429, body: "slow down" }));
    await fails(hook.deliver(d, envelope(), ctxFor(dir)), /answered 429/, { transient: true });
    // The answer echoes the credential: it is taken out of the message.
    rx.respond((req) => ({ status: 401, body: `bad token ${req.headers.authorization}` }));
    await fails(hook.deliver(d, envelope(), ctxFor(dir)), /^docs answered 401: bad token Bearer •••$/, { transient: false });
    rx.respond(() => ({ status: 200, body: { ok: false, error: "the folder is gone" } }));
    await fails(hook.deliver(d, envelope(), ctxFor(dir)), /^docs said: the folder is gone$/, { transient: false });
    rx.respond(() => ({ status: 200, body: "<html>Sign in</html>" }));
    await fails(hook.deliver(d, envelope(), ctxFor(dir)), /answered 200 but not with JSON, so there is no "ok" to read/, { transient: false });
    // Without "response", any 2xx is delivered, whatever it says.
    rx.respond(() => ({ status: 202, body: "<html>fine</html>" }));
    assert.equal((await hook.deliver({ ...d, response: undefined }, envelope(), ctxFor(dir))).detail, "answered 202");
  } finally { await rx.close(); }
  // A port nothing listens on.
  const gone = await receiver();
  await gone.close();
  await fails(hook.deliver({ ...d, url: `${gone.url}/hook` }, envelope(), ctxFor(dir)), /^docs can't be reached: nothing is listening there$/, { transient: true });
  await fails(hook.deliver({ ...d, url: "notaurl" }, envelope(), ctxFor(dir)), /isn't a web address/, { transient: false });
  rmSync(dir, { recursive: true, force: true });
});

test("webhook: no answer in time counts as down", async () => {
  const dir = tmp();
  const rx = await receiver();
  rx.respond(() => null);
  const slow = (await import("node:http")).createServer(() => {});   // accepts and never answers
  await new Promise((r) => slow.listen(0, "127.0.0.1", r));
  try {
    const d = { name: "slow", type: "webhook", url: `http://127.0.0.1:${slow.address().port}/`, timeoutSeconds: 1 };
    await fails(adapterFor("webhook").deliver(d, envelope(), ctxFor(dir)), /^slow can't be reached: no answer within 1 seconds$/, { transient: true });
  } finally { slow.closeAllConnections(); slow.close(); await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: a redirect is followed, as a Google Apps Script web app needs", async () => {
  const dir = tmp();
  const rx = await receiver((req) => (req.url === "/exec"
    ? { status: 302, headers: { Location: "/echo?id=1" }, body: "" }
    : { status: 200, body: { ok: true, url: "https://docs.example.com/d/1" } }));
  try {
    const d = { name: "drive", type: "webhook", url: `${rx.url}/exec`, response: { ok: "ok", link: "url" } };
    const out = await adapterFor("webhook").deliver(d, envelope(), ctxFor(dir));
    assert.equal(out.link, "https://docs.example.com/d/1");
    assert.deepEqual(rx.requests.map((r) => `${r.method} ${r.url}`), ["POST /exec", "GET /echo?id=1"]);
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: `check` only contacts a destination that says how", async () => {
  const dir = tmp();
  const rx = await receiver(() => ({ body: { ok: true, folder: "Bee Conversations" } }));
  const hook = adapterFor("webhook");
  try {
    const d = { name: "drive", type: "webhook", url: `${rx.url}/exec`, response: { ok: "ok" } };
    assert.match((await hook.check(d, ctxFor(dir))).detail, /not contacted/);
    assert.equal(rx.requests.length, 0);
    const out = await hook.check({ ...d, check: { body: { ping: true, token: "${DOCS_TOKEN}" }, detail: "folder" } }, ctxFor(dir));
    assert.equal(out.detail, "answers: Bee Conversations");
    assert.deepEqual(rx.requests[0].json, { ping: true, token: "tok-1234567890" });
    assert.equal(rx.requests[0].headers["x-bee-router-event"], "bee-router.check");
    rx.respond(() => ({ body: { ok: false, error: "unauthorized" } }));
    await fails(hook.check({ ...d, check: { body: { ping: true } } }, ctxFor(dir)), /drive said: unauthorized/, { transient: false });
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: an alert is sent when a problem starts, and again when it is fixed only if asked", async () => {
  const dir = tmp();
  const rx = await receiver();
  const hook = adapterFor("webhook");
  try {
    const d = { name: "pager", type: "webhook", url: `${rx.url}/alert`, body: { text: "{{text}}", status: "{{status}}" } };
    await hook.deliver(d, openAlert(), ctxFor(dir));
    assert.deepEqual(rx.requests[0].json, { text: "agent isn't answering\n\nItems for agent are waiting.", status: "open" });
    assert.deepEqual(await hook.deliver(d, fixedAlert(), ctxFor(dir)), { skipped: true });
    assert.equal(rx.requests.length, 1);
    await hook.deliver({ ...d, resolve: true }, fixedAlert(), ctxFor(dir));
    assert.equal(rx.requests[1].json.status, "resolved");
    assert.match(rx.requests[1].json.text, /^Fixed: agent isn't answering/);
    await hook.deliver({ ...d, resolve: { url: `${rx.url}/done`, body: { close: "{{opened.id}}" } } }, fixedAlert({ id: "A-17" }), ctxFor(dir));
    assert.equal(rx.requests[2].url, "/done");
    assert.deepEqual(rx.requests[2].json, { close: "A-17" });
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: preview shows the request without sending it", () => {
  const dir = tmp();
  try {
    const d = { name: "docs", type: "webhook", url: "https://docs.example.com/hook", sign: { secret: "${HOOK_SECRET}" }, body: { t: "{{title}}" } };
    const p = adapterFor("webhook").preview(d, envelope(), ctxFor(dir));
    assert.equal(p.method, "POST");
    assert.equal(p.url, "https://docs.example.com/hook");
    assert.equal(p.body, '{"t":"Chat with Acme logistics lead about EDI"}');
    assert.match(p.headers["x-bee-router-signature"], /^sha256=[0-9a-f]{64}$/);
    assert.equal(adapterFor("webhook").describe(d, ctxFor(dir)), "Webhook · docs.example.com");
    assert.equal(adapterFor("webhook").describe({ ...d, url: "${DOCS_URL}" }, ctxFor(dir)), "Webhook");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("webhook: what the config check refuses", () => {
  const v = (d) => adapterFor("webhook").validate({ name: "x", type: "webhook", ...d }, "destinations.x");
  assert.throws(() => v({}), /destinations\.x\.url: where should it be sent\?/);
  assert.throws(() => v({ url: "not a url" }), /isn't a web address/);
  assert.throws(() => v({ url: "https://a.example.com", method: "GET" }), /method: POST, PUT, PATCH/);
  assert.throws(() => v({ url: "https://a.example.com", headers: { "Bad Header": "x" } }), /"Bad Header" can't be a header's name/);
  assert.throws(() => v({ url: "https://a.example.com", headers: { A: 1 } }), /headers: write them as/);
  assert.throws(() => v({ url: "https://a.example.com", sign: { scheme: "md5", secret: "${S}" } }), /sign\.scheme: one of hmac-sha256, github, standard-webhooks, hermes/);
  assert.throws(() => v({ url: "https://a.example.com", sign: {} }), /sign: it needs a secret/);
  assert.throws(() => v({ url: "https://a.example.com", response: { status: "ok" } }), /response: names fields of the answer/);
  assert.throws(() => v({ url: "https://a.example.com", body: { t: "{{title | shout}}" } }), /there is no filter "shout"/);
  assert.throws(() => v({ url: "https://a.example.com", body: "{{ }}" }), /names nothing/);
  assert.throws(() => v({ url: "https://a.example.com", timeoutSeconds: 0 }), /timeoutSeconds: 1 to 900/);
  assert.deepEqual(v({ url: "${HOOK_URL}", headers: { Authorization: "Bearer ${T}" }, sign: { secret: "${S}" } }), []);
});

// ---------------------------------------------------------------- command

const ECHO = join(FIX, "echo.mjs");

test("command: the payload on standard input, the item in the environment, each placeholder one argument", async () => {
  const dir = tmp();
  try {
    const outFile = join(dir, "got.json");
    const d = { name: "agent", type: "command", run: ["node", ECHO, "--title", "{{title}}", "--route={{route}}", "{{minutes}}"], env: { ECHO_OUT: outFile, API_KEY: "${TASKS_API_KEY}" } };
    const nasty = 'Lunch"; rm -rf ~ #$(whoami) `id` && echo';
    const out = await adapterFor("command").deliver(d, envelope(conv({ short_summary: nasty }), { route: "Work", kind: "prospect", why: 'said "bee prospect"' }), ctxFor(dir));
    assert.deepEqual(out, { link: null, result: "filed as NOTE-7", detail: "exited 0" });
    const got = JSON.parse(readFileSync(outFile, "utf8"));
    assert.deepEqual(got.argv, ["--title", nasty, "--route=Work", "10"]);
    assert.equal(JSON.parse(got.stdin).title, nasty);
    assert.equal(got.env.BEE_ROUTER_EVENT, "bee.conversation");
    assert.equal(got.env.BEE_ROUTER_TYPE, "conversation");
    assert.equal(got.env.BEE_ROUTER_ID, "5001");
    assert.equal(got.env.BEE_ROUTER_ROUTE, "Work");
    assert.equal(got.env.BEE_ROUTER_KIND, "prospect");
    assert.equal(got.env.BEE_ROUTER_TITLE, nasty);
    assert.equal(got.env.BEE_ROUTER_DESTINATION, "docs");
    assert.match(got.env.BEE_ROUTER_DELIVERY_ID, /^conversation-5001:docs:/);
    assert.equal(got.env.API_KEY, "tasks-key-4242");
    assert.equal(realpathSync(got.cwd), realpathSync(dir));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("command: what goes on standard input", async () => {
  const dir = tmp();
  try {
    const outFile = join(dir, "got.json");
    const run = async (stdin) => {
      await adapterFor("command").deliver({ name: "agent", type: "command", run: ["node", ECHO], stdin, env: { ECHO_OUT: outFile } }, envelope(), ctxFor(dir));
      return JSON.parse(readFileSync(outFile, "utf8")).stdin;
    };
    assert.match(await run("markdown"), /^# Chat with Acme logistics lead about EDI\n\n- \*\*Conversation ID:\*\* 5001/);
    assert.match(await run("text"), /^Chat with Acme logistics lead about EDI\n/);
    assert.equal(await run("none"), "");
    assert.equal(await run("{{title}} ({{minutes}} min)"), "Chat with Acme logistics lead about EDI (10 min)");
    assert.equal(JSON.parse(await run(undefined)).event, "bee.conversation");
    // A template that is one placeholder for a list is sent as JSON.
    assert.deepEqual(JSON.parse(await run("{{speakers}}")), ["Sam"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("command: exit codes, and what it printed", async () => {
  const dir = tmp();
  const cmd = adapterFor("command");
  try {
    const d = (env, extra = {}) => ({ name: "agent", type: "command", run: ["node", ECHO], env, ...extra });
    await fails(cmd.deliver(d({ ECHO_EXIT: "75" }), envelope(), ctxFor(dir)), /^agent said to try again later$/, { transient: true });
    await fails(cmd.deliver(d({ ECHO_EXIT: "2", ECHO_SAY: "no such list" }), envelope(), ctxFor(dir)), /^node echo\.mjs exited 2: no such list$/, { transient: false });
    await fails(cmd.deliver({ name: "agent", type: "command", run: ["definitely-not-a-program-xyz"] }, envelope(), ctxFor(dir)), /^definitely-not-a-program-xyz isn't installed, or isn't on the PATH$/, { transient: true });
    // The credential doesn't leak through an error message.
    await fails(cmd.deliver(d({ ECHO_EXIT: "1", ECHO_SAY: "rejected key ${TASKS_API_KEY}" }), envelope(), ctxFor(dir)), /rejected key •••$/, { transient: false });
    const json = await cmd.deliver(d({ ECHO_SAY: '{"result":"Filed as NOTE-9","link":"https://notes.example.com/9","extra":1}' }), envelope(), ctxFor(dir));
    assert.deepEqual(json, { link: "https://notes.example.com/9", result: "Filed as NOTE-9", detail: "exited 0", ref: { result: "Filed as NOTE-9", link: "https://notes.example.com/9", extra: 1 } });
    assert.equal((await cmd.deliver(d({}, { result: false }), envelope(), ctxFor(dir))).result, null);
    assert.equal((await cmd.deliver(d({ ECHO_SAY: "   " }), envelope(), ctxFor(dir))).result, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("command: alerts say whether the problem is open or fixed", async () => {
  const dir = tmp();
  const cmd = adapterFor("command");
  try {
    const outFile = join(dir, "got.json");
    const d = { name: "notify", type: "command", run: ["node", ECHO, "{{title}}"], stdin: "text", env: { ECHO_OUT: outFile } };
    await cmd.deliver(d, openAlert(), ctxFor(dir));
    let got = JSON.parse(readFileSync(outFile, "utf8"));
    assert.deepEqual(got.argv, ["agent isn't answering"]);
    assert.equal(got.env.BEE_ROUTER_STATUS, "open");
    assert.equal(got.env.BEE_ROUTER_EVENT, "bee-router.alert");
    assert.deepEqual(await cmd.deliver(d, fixedAlert(), ctxFor(dir)), { skipped: true });
    await cmd.deliver({ ...d, resolve: { run: ["node", ECHO, "done", "{{key}}"] } }, fixedAlert(), ctxFor(dir));
    got = JSON.parse(readFileSync(outFile, "utf8"));
    assert.deepEqual(got.argv, ["done", "dest:agent"]);
    assert.equal(got.env.BEE_ROUTER_STATUS, "resolved");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("command: preview, and what the config check refuses", () => {
  const dir = tmp();
  try {
    const cmd = adapterFor("command");
    const p = cmd.preview({ name: "agent", type: "command", run: ["claude", "-p", "File {{title}}"], stdin: "markdown" }, envelope(), ctxFor(dir));
    assert.deepEqual(p.run, ["claude", "-p", "File Chat with Acme logistics lead about EDI"]);
    assert.match(p.stdin, /^# Chat with Acme/);
    assert.equal(cmd.describe({ run: ["/usr/local/bin/claude", "-p"] }), "Command · claude");
    const v = (d) => cmd.validate({ name: "x", type: "command", ...d }, "destinations.x");
    assert.throws(() => v({}), /destinations\.x\.run: the program and its arguments/);
    assert.throws(() => v({ run: [] }), /run: the program/);
    assert.throws(() => v({ run: ["x"], stdin: "yaml" }), /stdin: "yaml" isn't one of json, markdown, text, none, and has no \{\{placeholder\}\} in it/);
    assert.throws(() => v({ run: ["x"], env: { A: 1 } }), /env: write it as/);
    assert.throws(() => v({ run: ["x", "{{title | nope}}"] }), /there is no filter "nope"/);
    // A shell script with a placeholder in it would run spoken words as commands.
    assert.throws(() => v({ run: ["bash", "-c", "notify-send {{title}}"] }), /would run words from a conversation as commands/);
    assert.throws(() => v({ run: ["/bin/sh", "-ec", "echo {{summary}} >> log"] }), /would run words from a conversation as commands/);
    assert.deepEqual(v({ run: ["bash", "-c", 'notify-send "$BEE_ROUTER_TITLE"'] }), []);
    assert.deepEqual(v({ run: ["bash", "script.sh", "{{title}}"] }), []);
    assert.deepEqual(v({ run: "my-script" }), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- file

test("file: one private Markdown file per item, named by day, id and title", async () => {
  const dir = tmp();
  const file = adapterFor("file");
  try {
    const d = { name: "archive", type: "file", dir: "archive/Personal" };
    const env = envelope(conv({ short_summary: "Chat with Acme: logistics lead — about EDI & pricing, next steps for Q2!!" }), { route: "Personal", why: "Claude's call" });
    const out = await file.deliver(d, env, ctxFor(dir));
    const path = join(dir, "archive", "Personal", "2027-03-02-5001-chat-with-acme-logistics-lead-about-edi-pricing-ne.md");
    assert.deepEqual(out, { link: path, result: null, detail: "wrote 2027-03-02-5001-chat-with-acme-logistics-lead-about-edi-pricing-ne.md" });
    assert.equal(readFileSync(path, "utf8"), env.markdown);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "archive", "Personal")).mode & 0o777, 0o700);
    // Sending it again writes the same file.
    await file.deliver(d, envelope(conv({ short_summary: "Chat with Acme: logistics lead — about EDI & pricing, next steps for Q2!!", summary: "Changed." }), { route: "Personal", why: "sent again from the console" }), ctxFor(dir));
    assert.match(readFileSync(path, "utf8"), /Changed\./);
    assert.equal(file.describe(d), "Files · archive/Personal");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("file: formats, your own name and content, a folder per route", async () => {
  const dir = tmp();
  const file = adapterFor("file");
  try {
    const env = envelope(conv({ start_time: EXPO, primary_location: VENUE }), { route: "Work", why: "during Trade Expo 2027", schedule: { name: "Trade Expo 2027" } });
    const asJson = await file.deliver({ name: "raw", type: "file", dir: "out", format: "json", filename: "bee-{{id}}" }, env, ctxFor(dir));
    assert.equal(asJson.link, join(dir, "out", "bee-5001.json"));
    assert.equal(JSON.parse(readFileSync(asJson.link, "utf8")).schedule.name, "Trade Expo 2027");
    const asText = await file.deliver({ name: "t", type: "file", dir: "out", format: "text", subfolder: "{{route}}/{{schedule.name}}" }, env, ctxFor(dir));
    assert.equal(asText.link, join(dir, "out", "Work", "Trade Expo 2027", "2027-02-07-5001-chat-with-acme-logistics-lead-about-edi.txt"));
    assert.match(readFileSync(asText.link, "utf8"), /^Chat with Acme logistics lead about EDI\n/);
    const own = await file.deliver({ name: "o", type: "file", dir: "out", extension: ".org", content: "* {{title}}\n{{summary | truncate:10}}\n" }, env, ctxFor(dir));
    assert.equal(readFileSync(own.link, "utf8"), "* Chat with Acme logistics lead about EDI\nSpoke wit…\n");
    assert.ok(own.link.endsWith(".org"));
    const home = file.preview({ name: "h", type: "file", dir: "~/notes/bee" }, env, ctxFor(dir));
    assert.equal(home.path, join(homedir(), "notes", "bee", "2027-02-07-5001-chat-with-acme-logistics-lead-about-edi.md"));
    assert.equal(home.content, env.markdown);
    assert.ok(!existsSync(home.path));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("file: a title or a subfolder can't climb out of the folder", async () => {
  const dir = tmp();
  const file = adapterFor("file");
  try {
    const sneaky = conv({ short_summary: "../../../etc/passwd" });
    const a = await file.deliver({ name: "a", type: "file", dir: "out", filename: "{{title}}" }, envelope(sneaky), ctxFor(dir));
    assert.equal(a.link, join(dir, "out", "etc passwd.md"));
    const b = await file.deliver({ name: "b", type: "file", dir: "out", subfolder: "{{title}}", filename: "x" }, envelope(sneaky), ctxFor(dir));
    assert.equal(b.link, join(dir, "out", "etc", "passwd", "x.md"));
    const c = await file.deliver({ name: "c", type: "file", dir: "out", subfolder: "..", filename: ".." }, envelope(sneaky), ctxFor(dir));
    assert.equal(c.link, join(dir, "out", "conversation-5001.md"));
    assert.equal(safeName('a/b\\c:d*e?"f<g>h|i'), "a b c d e f g h i");
    assert.equal(safeName("...hidden. "), "hidden");
    assert.equal(safeName("x".repeat(300)).length, 120);
    assert.equal(safeName("CON"), "_CON");
    assert.equal(safeName("nul.txt"), "_nul.txt");
    assert.equal(safeName("com1"), "_com1");
    assert.equal(safeName("a".repeat(119) + ".b"), "a".repeat(119));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("file: the other types, and an item Bee gives no date for", async () => {
  const dir = tmp();
  const file = adapterFor("file");
  try {
    const d = { name: "notes", type: "file", dir: "notes", subfolder: "{{type}}" };
    const todo = await file.deliver(d, simpleEnvelope("todo", { id: 10, text: "Send the contract to Dana", created_at: T0 }, cfg, { nowMs: NOW }), ctxFor(dir));
    assert.equal(todo.link, join(dir, "notes", "todo", "2027-03-02-10-send-the-contract-to-dana.md"));
    const fact = await file.deliver(d, simpleEnvelope("fact", { id: 4, text: "Prefers window seats" }, cfg, { nowMs: NOW }), ctxFor(dir));
    assert.equal(fact.link, join(dir, "notes", "fact", "fact-4-prefers-window-seats.md"));
    const daily = await file.deliver(d, simpleEnvelope("daily", { id: 3, date_time: Date.parse("2026-12-18T05:59:59.999Z"), summary: "A long day." }, cfg, { nowMs: NOW }), ctxFor(dir));
    assert.equal(daily.link, join(dir, "notes", "daily", "2026-12-17-3-daily-summary-2026-12-17.md"));
    await fails(file.deliver(d, openAlert(), ctxFor(dir)), /writes files and can't take alerts/, { transient: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("file: a result reported later by another destination is added to the file", async () => {
  const dir = tmp();
  const file = adapterFor("file");
  try {
    const d = { name: "archive", type: "file", dir: "archive" };
    const { link } = await file.deliver(d, envelope(), ctxFor(dir));
    const before = readFileSync(link, "utf8");
    assert.equal(file.annotate(d, link, [{ destination: "agent", result: "Tasks: added\n TASK-42" }]), true);
    assert.equal(readFileSync(link, "utf8"), `${before.trimEnd()}\n\n## Results\n\n- **agent:** Tasks: added TASK-42\n`);
    // A later answer replaces the section; it is never added twice.
    file.annotate(d, link, [{ destination: "agent", result: "Tasks: nothing to do" }, { destination: "crm", result: "updated" }]);
    assert.equal(readFileSync(link, "utf8"), `${before.trimEnd()}\n\n## Results\n\n- **agent:** Tasks: nothing to do\n- **crm:** updated\n`);
    if (process.platform !== "win32") assert.equal(statSync(link).mode & 0o777, 0o600);
    assert.equal(file.annotate(d, join(dir, "gone.md"), [{ destination: "a", result: "x" }]), false);
    assert.equal(file.annotate(d, link, []), false);
    assert.equal(file.annotate({ ...d, format: "json" }, link, [{ destination: "a", result: "x" }]), false);
    assert.equal(file.annotate({ ...d, results: false }, link, [{ destination: "a", result: "x" }]), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("file: what the config check refuses", () => {
  const v = (d) => adapterFor("file").validate({ name: "x", type: "file", ...d }, "destinations.x");
  assert.throws(() => v({}), /destinations\.x\.dir: which folder\?/);
  assert.throws(() => v({ dir: "notes/{{route}}" }), /the folder is fixed\. Use "subfolder"/);
  assert.throws(() => v({ dir: "notes", format: "yaml" }), /format: one of markdown, json, text/);
  assert.throws(() => v({ dir: "notes", extension: "md" }), /extension: like "\.md"/);
  assert.throws(() => v({ dir: "notes", filename: "{{title | nope}}" }), /there is no filter "nope"/);
  assert.deepEqual(v({ dir: "~/notes", subfolder: "{{route}}", filename: "{{day}}-{{title | slug}}" }), []);
});

// ---------------------------------------------------------------- mcp

const mcpDest = (dir, extra = {}) => ({
  name: "tasks", type: "mcp", command: ["node", FAKE_MCP],
  env: { TASKS_API_KEY: "${TASKS_API_KEY}", FAKE_MCP_LOG: join(dir, "mcp.jsonl") },
  call: { tool: "create_task", arguments: { title: "{{title}}", notes: "{{summary | truncate:30}}", minutes: "{{minutes}}", tags: "{{speakers}}" } },
  response: { link: "items.0.url", result: "items.0.id" },
  ...extra,
});
const mcpCalls = (dir) => readFileSync(join(dir, "mcp.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("mcp: calls one tool on a server started for the call", async () => {
  const dir = tmp();
  try {
    const out = await adapterFor("mcp").deliver(mcpDest(dir), envelope(), ctxFor(dir));
    assert.deepEqual(out, { link: "https://tasks.example/TASK-1", result: "TASK-1", detail: "called create_task", ref: { items: [{ id: "TASK-1", url: "https://tasks.example/TASK-1" }] } });
    assert.deepEqual(mcpCalls(dir), [{
      tool: "create_task",
      arguments: { title: "Chat with Acme logistics lead about EDI", notes: "Spoke with Dana at Acme Logis…", minutes: 10, tags: ["Sam"] },
      secret: "tasks-key-4242",
    }]);
    assert.equal(adapterFor("mcp").describe(mcpDest(dir)), "MCP tool · create_task");
    assert.deepEqual(adapterFor("mcp").preview(mcpDest(dir), envelope(), ctxFor(dir)).arguments.tags, ["Sam"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mcp: an alert opens a task, and fixing the problem closes the task the first call made", async () => {
  const dir = tmp();
  const mcp = adapterFor("mcp");
  try {
    const d = mcpDest(dir, {
      call: { tool: "create_task", arguments: { title: "Bee router: {{title}}", notes: "{{body}}", externalId: "bee-router:{{key}}:{{since_ms}}" } },
      resolve: { tool: "complete_task", arguments: { id: "{{opened.items.0.id}}" } },
    });
    const opened = await mcp.deliver(d, openAlert(), ctxFor(dir));
    assert.equal(opened.result, "TASK-1");
    const closed = await mcp.deliver(d, fixedAlert(opened.ref), ctxFor(dir));
    assert.equal(closed.detail, "called complete_task");
    assert.deepEqual(closed.ref, { ok: true, id: "TASK-1" });
    const calls = mcpCalls(dir);
    assert.deepEqual(calls[0].arguments, { title: "Bee router: agent isn't answering", notes: "Items for agent are waiting.", externalId: `bee-router:dest:agent:${T0}` });
    assert.deepEqual(calls[1], { tool: "complete_task", arguments: { id: "TASK-1" }, secret: "tasks-key-4242" });
    // No "resolve": nothing is sent when it is fixed.
    assert.deepEqual(await mcp.deliver(mcpDest(dir), fixedAlert(opened.ref), ctxFor(dir)), { skipped: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mcp: a tool that says no is a failed attempt; a server that won't start is a wait", async () => {
  const dir = tmp();
  const mcp = adapterFor("mcp");
  try {
    const refused = mcpDest(dir, { env: { FAKE_MCP_FAIL: "tool", FAKE_MCP_LOG: join(dir, "mcp.jsonl") } });
    await fails(mcp.deliver(refused, envelope(), ctxFor(dir)), /^tasks: create_task: the list is full$/, { transient: false });
    await fails(mcp.deliver(mcpDest(dir, { call: { tool: "no_such_tool" } }), envelope(), ctxFor(dir)), /^tasks: no_such_tool: no tool no_such_tool$/, { transient: false });
    await fails(mcp.deliver(mcpDest(dir, { command: ["definitely-not-a-program-xyz"] }), envelope(), ctxFor(dir)), /isn't installed, or isn't on the PATH/, { transient: true });
    await fails(mcp.deliver(mcpDest(dir, { command: ["node", "-e", "console.error('bad credentials'); process.exit(1)"] }), envelope(), ctxFor(dir)), /the MCP server stopped: bad credentials/, { transient: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mcp: `check` starts the server and makes sure the tools exist", async () => {
  const dir = tmp();
  const mcp = adapterFor("mcp");
  try {
    assert.equal((await mcp.check(mcpDest(dir), ctxFor(dir))).detail, "answers, and has create_task");
    const both = mcpDest(dir, { resolve: { tool: "complete_task", arguments: {} } });
    assert.equal((await mcp.check(both, ctxFor(dir))).detail, "answers, and has create_task and complete_task");
    await fails(mcp.check(mcpDest(dir, { call: { tool: "make_coffee" } }), ctxFor(dir)), /the server has no tool "make_coffee" \(it has create_task, complete_task\)/, { transient: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mcp: {latest} picks the newest version folder of a server that installs versions side by side", async () => {
  const dir = tmp();
  try {
    for (const v of ["0.9.0", "0.10.2", "0.10.11", "notes"]) {
      const { mkdirSync, copyFileSync } = await import("node:fs");
      mkdirSync(join(dir, "bridge", v), { recursive: true });
      if (v !== "0.9.0") copyFileSync(FAKE_MCP, join(dir, "bridge", v, "server.mjs"));
    }
    writeFileSync(join(dir, "bridge", "0.10.11", "marker"), "newest");
    const d = mcpDest(dir, { command: ["node", join(dir, "bridge", "{latest}", "server.mjs")] });
    assert.deepEqual(readiness(d, ctxFor(dir)), { ready: true, detail: "set up" });
    assert.equal((await adapterFor("mcp").deliver(d, envelope(), ctxFor(dir))).result, "TASK-1");
    const missing = readiness(mcpDest(dir, { command: ["node", join(dir, "nothing-here", "{latest}", "server.mjs")] }), ctxFor(dir));
    assert.equal(missing.ready, false);
    assert.match(missing.detail, /there is no folder/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mcp: what the config check refuses", () => {
  const v = (d) => adapterFor("mcp").validate({ name: "x", type: "mcp", ...d }, "destinations.x");
  assert.throws(() => v({}), /destinations\.x\.command: the program that starts the MCP server/);
  assert.throws(() => v({ command: ["npx", "{{title}}"], call: { tool: "t" } }), /no \{\{placeholders\}\} here/);
  assert.throws(() => v({ command: ["npx", "x"] }), /destinations\.x\.call: name the tool/);
  assert.throws(() => v({ command: ["npx", "x"], call: { tool: "t", arguments: [] } }), /call\.arguments: write them as/);
  assert.throws(() => v({ command: ["npx", "x"], call: { tool: "t" }, resolve: {} }), /destinations\.x\.resolve: name the tool/);
  assert.throws(() => v({ command: ["npx", "x"], call: { tool: "t" }, response: { ok: "ok" } }), /response: names fields of the tool's answer/);
  assert.deepEqual(v({ command: "my-mcp-server", call: { tool: "t", arguments: { a: "{{title}}" } } }), []);
});

// ---------------------------------------------------------------- hermes

test("hermes: the body its route prompt fills in, signed the way Hermes checks", async () => {
  const dir = tmp();
  const rx = await receiver(() => ({ status: 202, body: { status: "accepted" } }));
  try {
    const d = { name: "hermes", type: "hermes", url: `${rx.url}/webhooks/bee`, secret: "${HERMES_SECRET}", stateDb: "no-hermes.db" };
    const c = conv({ primary_location: { address: "12 Example Street, Springfield", latitude: 42.15, longitude: -72.5 } });
    const env = conversationEnvelope(c, { route: "Personal", kind: "memo", why: 'said "bee remind me"', place: { name: "Home" } }, cfg, { destination: "hermes", nowMs: NOW, options: adapterFor("hermes").options(d) });
    const out = await adapterFor("hermes").deliver(d, env, ctxFor(dir));
    assert.deepEqual(out, { link: null, result: null, detail: "Hermes accepted it", follow: false });
    // With Hermes's database in reach, the run it started is followed up; "results": false turns that off.
    // A Node that can't read the database (before 22.13) promises no result: nothing would ever fill it in.
    const readable = await import("node:sqlite").then(() => true, () => false);
    writeFileSync(join(dir, "hermes.db"), "");
    assert.equal((await adapterFor("hermes").deliver({ ...d, stateDb: "hermes.db" }, env, ctxFor(dir))).follow, readable);
    assert.equal((await adapterFor("hermes").deliver({ ...d, stateDb: "hermes.db", results: false }, env, ctxFor(dir))).follow, false);
    const [req] = rx.requests;
    assert.equal(req.url, "/webhooks/bee");
    assert.deepEqual(req.json, {
      event_type: "bee.conversation",
      id: "5001",
      title: "Chat with Acme logistics lead about EDI",
      when: env.when,
      started_at: "2027-03-02T15:00:00.000Z",
      minutes: 10,
      place: "Home (12 Example Street, Springfield)",
      why: 'said "bee remind me" (quick voice memo)',
      bee_summary: c.summary,
      transcript: "Sam: Thanks for stopping by the booth today, what brings you to the show this year?\n?: We need modern EDI for fifty trading partners and want pricing by next week if possible.",
    });
    const ts = String(Math.floor(NOW / 1000));
    assert.equal(req.headers["x-webhook-timestamp"], ts);
    assert.equal(req.headers["x-webhook-signature-v2"], createHmac("sha256", "hermes-secret-9").update(`${ts}.${req.body}`).digest("hex"));
    assert.equal(adapterFor("hermes").describe(d, ctxFor(dir)), `Hermes · 127.0.0.1:${rx.port}`);
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("hermes: an empty conversation still fills every field, and a long transcript is cut", async () => {
  const dir = tmp();
  const rx = await receiver();
  try {
    const d = { name: "hermes", type: "hermes", url: `${rx.url}/webhooks/bee`, secret: "${HERMES_SECRET}", maxTranscriptChars: 100, stateDb: "no-hermes.db" };
    const hermes = adapterFor("hermes");
    assert.deepEqual(hermes.options({}), { transcript: undefined, maxTranscriptChars: 80_000 });
    const empty = conversationEnvelope(conv({ summary: "", short_summary: "", transcriptions: [] }), { route: "Personal", why: "no rule matched" }, cfg, { nowMs: NOW, options: hermes.options(d) });
    await hermes.deliver(d, empty, ctxFor(dir));
    assert.equal(rx.requests[0].json.bee_summary, "(no summary)");
    assert.equal(rx.requests[0].json.transcript, "(no transcript)");
    assert.equal(rx.requests[0].json.place, "unknown");
    assert.equal(rx.requests[0].json.title, "Conversation 5001");
    const long = conversationEnvelope(conv(), { route: "Personal", why: "x" }, cfg, { nowMs: NOW, options: hermes.options(d) });
    await hermes.deliver(d, long, ctxFor(dir));
    assert.match(rx.requests[1].json.transcript, /\n\[… transcript cut at 100 characters\]$/);
    assert.equal(rx.requests[1].json.transcript.length, 100 + "\n[… transcript cut at 100 characters]".length);
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("hermes: the other types and alerts have bodies of their own", async () => {
  const dir = tmp();
  const rx = await receiver();
  const hermes = adapterFor("hermes");
  try {
    const d = { name: "hermes", type: "hermes", url: `${rx.url}/webhooks/bee`, secret: "${HERMES_SECRET}", stateDb: "no-hermes.db" };
    const todo = simpleEnvelope("todo", { id: 10, text: "Send the contract to Dana", created_at: T0 }, cfg, { nowMs: NOW });
    await hermes.deliver(d, todo, ctxFor(dir));
    assert.deepEqual(rx.requests[0].json, { event_type: "bee.todo", id: "10", title: "Send the contract to Dana", when: todo.when, text: "Send the contract to Dana" });
    await hermes.deliver(d, openAlert(), ctxFor(dir));
    assert.deepEqual(rx.requests[1].json, { event_type: "bee-router.alert", status: "open", key: "dest:agent", title: "agent isn't answering", body: "Items for agent are waiting.", since: "2027-03-02T15:00:00.000Z" });
    assert.deepEqual(await hermes.deliver(d, fixedAlert(), ctxFor(dir)), { skipped: true });
    // Your own body replaces the preset.
    await hermes.deliver({ ...d, body: { event_type: "bee.note", text: "{{title}}" } }, envelope(), ctxFor(dir));
    assert.deepEqual(rx.requests[2].json, { event_type: "bee.note", text: "Chat with Acme logistics lead about EDI" });
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("hermes: a wrong route or secret is said plainly; a busy Hermes is a wait", async () => {
  const dir = tmp();
  const rx = await receiver(() => ({ status: 404, body: "not found" }));
  const hermes = adapterFor("hermes");
  try {
    const d = { name: "hermes", type: "hermes", url: `${rx.url}/webhooks/bee`, secret: "${HERMES_SECRET}", stateDb: "no-hermes.db" };
    await fails(hermes.deliver(d, envelope(), ctxFor(dir)), /^Hermes said 404: the route or its secret is wrong, or the webhook route isn't set up$/, { transient: false });
    rx.respond(() => ({ status: 401, body: "bad signature" }));
    await fails(hermes.deliver(d, envelope(), ctxFor(dir)), /^Hermes answered 401: bad signature$/, { transient: false });
    rx.respond(() => ({ status: 503, body: "" }));
    await fails(hermes.deliver(d, envelope(), ctxFor(dir)), /^Hermes is busy or down \(it answered 503\)$/, { transient: true });
    // Hermes answers 200 for what it drops. An event its route doesn't list would be lost quietly: refused.
    rx.respond(() => ({ status: 200, body: { status: "ignored", event: "bee.conversation" } }));
    await fails(hermes.deliver(d, envelope(), ctxFor(dir)), /^Hermes ignored it: the webhook route doesn't take "bee\.conversation" events\. Add it to the route's "events" list, or take that list out$/, { transient: false });
    // A filter or script on the route is the owner's choice, and a repeat is already there: both are done, with nothing to wait for.
    rx.respond(() => ({ status: 200, body: { status: "ignored", reason: "filter", route: "bee" } }));
    assert.deepEqual(await hermes.deliver(d, envelope(), ctxFor(dir)), { link: null, result: "Hermes's filter skipped it", detail: "Hermes ignored it", follow: false });
    rx.respond(() => ({ status: 200, body: { status: "duplicate", delivery_id: "x" } }));
    assert.deepEqual(await hermes.deliver(d, envelope(), ctxFor(dir)), { link: null, result: null, detail: "Hermes had it already", follow: false });
    rx.respond((req) => (req.url === "/health" ? { status: 200, body: { ok: true } } : { status: 404, body: "" }));
    assert.deepEqual(await hermes.check(d, ctxFor(dir)), { detail: "webhook answers" });
    assert.equal(rx.requests.at(-1).method, "GET");
    rx.respond(() => ({ status: 500, body: "" }));
    await fails(hermes.check(d, ctxFor(dir)), /Hermes's webhook isn't answering \(500\)/, { transient: true });
  } finally { await rx.close(); }
  await fails(hermes.check({ name: "hermes", type: "hermes", url: "http://127.0.0.1:1/webhooks/bee", secret: "x" }, ctxFor(dir)), /Hermes's webhook isn't running|can't be reached/, { transient: true });
  rmSync(dir, { recursive: true, force: true });
});

test("hermes: it has to be on this machine unless the config says otherwise", () => {
  const v = (d) => adapterFor("hermes").validate({ name: "h", type: "hermes", ...d }, "destinations.h");
  assert.throws(() => v({ secret: "${S}" }), /destinations\.h\.url: Hermes's webhook address/);
  assert.throws(() => v({ url: "http://127.0.0.1:8644/webhooks/bee" }), /destinations\.h\.secret: the webhook route's secret/);
  assert.throws(() => v({ url: "https://hermes.example.com/webhooks/bee", secret: "${S}" }), /this has to be Hermes's webhook on this machine/);
  assert.throws(() => v({ url: "http://127.0.0.1:8644/other", secret: "${S}" }), /on this machine/);
  assert.deepEqual(v({ url: "http://127.0.0.1:8644/webhooks/bee", secret: "${S}" }), []);
  assert.deepEqual(v({ url: "http://localhost:8644/p/work/webhooks/bee-notes", secret: "${S}" }), []);
  assert.deepEqual(v({ url: "https://hermes.example.com/webhooks/bee", secret: "${S}", remote: true }), []);
  assert.match(v({ url: "http://127.0.0.1:8644/webhooks/bee", secret: "written-here" })[0], /the secret is written in the config/);
  assert.throws(() => v({ url: "http://127.0.0.1:8644/webhooks/bee", secret: "${S}", stallMinutes: 0 }), /stallMinutes: 1 or more/);
  // An address kept in .env is checked when it is used.
  const dir = tmp();
  try {
    const d = { name: "h", type: "hermes", url: "${HERMES_URL}", secret: "${HERMES_SECRET}" };
    assert.deepEqual(v(d), []);
    assert.equal(readiness(d, ctxFor(dir, { vars: { HERMES_URL: "https://elsewhere.example.com/webhooks/bee" } })).ready, false);
    assert.equal(readiness(d, ctxFor(dir, { vars: { HERMES_URL: "http://127.0.0.1:8644/webhooks/bee" } })).ready, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("hermes: what became of a run", () => {
  const deliveredAtMs = 1_700_000_000_000;
  const at = (s) => deliveredAtMs / 1000 + s;
  const ok = inspectHermesSession({ session: { id: "s1", started_at: at(1), ended_at: at(20), end_reason: "webhook_complete" }, reply: "Tasks: added\nTASK-42", deliveredAtMs, nowMs: deliveredAtMs + 60_000 });
  assert.deepEqual(ok, { status: "ok", result: "Tasks: added TASK-42", ref: "s1", alert: false });
  const reaped = inspectHermesSession({ session: { id: "s2", started_at: at(1), ended_at: at(15), end_reason: "startup_orphan_reap" }, reply: null, deliveredAtMs, nowMs: deliveredAtMs + 60_000 });
  assert.deepEqual(reaped, { status: "failed", result: "Hermes run failed (startup_orphan_reap)", ref: "s2", alert: true });
  const empty = inspectHermesSession({ session: { id: "s3", started_at: at(1), ended_at: at(15), end_reason: "webhook_complete" }, reply: "  ", deliveredAtMs, nowMs: deliveredAtMs + 60_000 });
  assert.deepEqual(empty, { status: "failed", result: "Hermes run failed (finished without a reply)", ref: "s3", alert: true });
  const running = inspectHermesSession({ session: { id: "s4", started_at: at(1), ended_at: null }, reply: null, deliveredAtMs, nowMs: deliveredAtMs + 5 * 60_000 });
  assert.deepEqual(running, { status: "running", result: null, ref: "s4", alert: false });
  const stalled = inspectHermesSession({ session: { id: "s4", started_at: at(1), ended_at: null }, reply: null, deliveredAtMs, nowMs: deliveredAtMs + 16 * 60_000 });
  assert.equal(stalled.status, "stalled");
  assert.equal(stalled.alert, true);
  assert.match(stalled.result, /still unfinished after 16 min/);
  assert.deepEqual(inspectHermesSession({ session: null, reply: null, deliveredAtMs, nowMs: deliveredAtMs + 3 * 60_000 }), { status: "pending", result: null, ref: null, alert: false });
  assert.deepEqual(inspectHermesSession({ session: null, reply: null, deliveredAtMs, nowMs: deliveredAtMs + 11 * 60_000 }), { status: "missing", result: "No Hermes webhook run started within 10 min", ref: null, alert: true });
});

test("hermes: the result line is read from Hermes's own database, read only", async (t) => {
  let sqlite;
  try { sqlite = await import("node:sqlite"); } catch { t.skip("this Node has no node:sqlite"); return; }
  const dir = tmp();
  const rx = await receiver();
  const hermes = adapterFor("hermes");
  try {
    const dbFile = join(dir, "state.db");
    // A relative path starts at the config's folder.
    const d = { name: "hermes", type: "hermes", url: `${rx.url}/webhooks/bee`, secret: "${HERMES_SECRET}", stateDb: "state.db" };
    // No database here: nothing to follow, and nothing to read.
    assert.equal((await hermes.deliver(d, envelope(), ctxFor(dir))).follow, false);
    assert.equal(await hermes.probe(d, { id: "5001", deliveredAt: new Date(NOW).toISOString() }, ctxFor(dir)), null);

    const db = new sqlite.DatabaseSync(dbFile);
    db.exec(`create table sessions (id text primary key, source text, started_at real, ended_at real, end_reason text);
             create table messages (id integer primary key autoincrement, session_id text, role text, content text, finish_reason text);`);
    const session = db.prepare("insert into sessions values (?, ?, ?, ?, ?)");
    const message = db.prepare("insert into messages (session_id, role, content, finish_reason) values (?, ?, ?, ?)");
    const delivered = { id: "5001", deliveredAt: new Date(NOW).toISOString() };
    assert.equal((await hermes.deliver(d, envelope(), ctxFor(dir))).follow, true);
    assert.equal((await hermes.deliver({ ...d, results: false }, envelope(), ctxFor(dir))).follow, false);
    assert.equal((await hermes.deliver(d, simpleEnvelope("todo", { id: 1, text: "x" }, cfg, { nowMs: NOW }), ctxFor(dir))).follow, false);

    assert.equal((await hermes.probe(d, delivered, ctxFor(dir))).status, "pending");
    assert.equal((await hermes.probe(d, delivered, ctxFor(dir, { nowMs: () => NOW + 11 * 60_000 }))).status, "missing");

    // An older run of the same conversation, a run for another one, and a chat that merely mentions it: none of them count.
    session.run("old", "webhook", NOW / 1000 - 3600, NOW / 1000 - 3500, "webhook_complete");
    message.run("old", "user", "Conversation 5001: Chat with Acme", null);
    message.run("old", "assistant", "Tasks: old answer", "stop");
    session.run("other", "webhook", NOW / 1000 + 2, NOW / 1000 + 9, "webhook_complete");
    message.run("other", "user", "Conversation 50010: something else", null);
    message.run("other", "assistant", "Tasks: other answer", "stop");
    session.run("chat", "cli", NOW / 1000 + 3, NOW / 1000 + 9, null);
    message.run("chat", "user", "what happened to Conversation 5001: Chat?", null);
    assert.equal((await hermes.probe(d, delivered, ctxFor(dir))).status, "pending");

    session.run("run1", "webhook", NOW / 1000 + 1, null, null);
    message.run("run1", "user", "A Bee conversation just finished.\nConversation 5001: Chat with Acme logistics lead about EDI\n…", null);
    assert.deepEqual(await hermes.probe(d, delivered, ctxFor(dir, { nowMs: () => NOW + 60_000 })), { status: "running", result: null, ref: "run1", alert: false });
    assert.equal((await hermes.probe(d, delivered, ctxFor(dir, { nowMs: () => NOW + 20 * 60_000 }))).status, "stalled");

    message.run("run1", "assistant", "", "tool_calls");
    message.run("run1", "assistant", "Tasks: added TASK-42 (send pricing to Dana)", "stop");
    db.prepare("update sessions set ended_at = ?, end_reason = ? where id = ?").run(NOW / 1000 + 40, "webhook_complete", "run1");
    assert.deepEqual(await hermes.probe(d, delivered, ctxFor(dir, { nowMs: () => NOW + 60_000 })), { status: "ok", result: "Tasks: added TASK-42 (send pricing to Dana)", ref: "run1", alert: false });
    db.prepare("update sessions set end_reason = ? where id = ?").run("startup_orphan_reap", "run1");
    assert.deepEqual(await hermes.probe(d, delivered, ctxFor(dir, { nowMs: () => NOW + 60_000 })), { status: "failed", result: "Hermes run failed (startup_orphan_reap)", ref: "run1", alert: true });
    // Turned off: not "can't tell just now" (null), but "there is nothing to wait for".
    assert.equal(await hermes.probe({ ...d, results: false }, delivered, ctxFor(dir)), false);
    db.close();
  } finally { await rx.close(); rmSync(dir, { recursive: true, force: true }); }
});
