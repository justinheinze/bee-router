// The console's server: what it serves, what it refuses, and that it never hands out a secret.

import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createServer } from "node:http";
import { createServer as listener } from "node:net";
import { createHmac } from "node:crypto";
import { readdirSync, existsSync } from "node:fs";
import { createRouter } from "../src/router.mjs";
import { startConsole, otherLocalhost } from "../src/console.mjs";
import { accessFor } from "../src/editor.mjs";
import { conv, sampleRaw, receiver, project, until, T0, ROOT, readFileSync, writeFileSync, mkdirSync, join } from "../test-support/helpers.mjs";

const MIN = 60_000;
const ENV = { DOCS_URL_PATH: "macros-s-AKfy-deployment-id-123456", DOCS_TOKEN: "tok-1234567890", AGENT_TOKEN: "agent-bearer-777777", PAGER_KEY: "pager-key-55555555" };

/** One request, with any headers at all (fetch won't let a test set Host or Origin). */
function call(port, { method = "GET", path = "/", headers = {}, body = null, host = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = request({
      host, port, method, path,
      headers: { ...(data != null ? { "Content-Length": Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json, bytes: buf.length });
      });
    });
    req.on("error", reject);
    req.end(data ?? undefined);
  });
}
const write = (port, path, body = {}, { method = "POST", headers = {} } = {}) =>
  call(port, { method, path, body, headers: { "Content-Type": "application/json", "X-Bee-Console": "1", ...headers } });

async function setup({ change = (c) => c, world = {} } = {}) {
  const docs = await receiver(() => ({ body: { ok: true, url: "https://docs.example.com/d/abc" } }));
  const agent = await receiver();
  const pager = await receiver(() => ({ body: { id: "PAGE-1" } }));
  const c = sampleRaw();
  c.destinations = {
    docs: { type: "webhook", url: `${docs.url}/\${DOCS_URL_PATH}/exec`, body: { id: "{{id}}", title: "{{doc.title}}", token: "${DOCS_TOKEN}" }, response: { ok: "ok", link: "url" }, check: { body: { ping: true } } },
    agent: { type: "webhook", url: `${agent.url}/hook`, headers: { Authorization: "Bearer ${AGENT_TOKEN}" } },
    pager: { type: "webhook", url: `${pager.url}/page`, headers: { "X-Key": "${PAGER_KEY}" }, body: { status: "{{status}}", title: "{{title}}", ref: "{{opened.id}}" }, resolve: true },
  };
  c.routes = { Work: { to: "docs" }, Personal: { to: "agent" } };
  c.alerts = { to: "pager" };
  c.console = { quick: [{ label: "Prospects", route: "Work", kind: "prospect" }] };
  const p = project({ config: change(c) ?? c, env: ENV, world });
  const clock = { t: T0 };
  const router = createRouter(p.load(), { now: () => clock.t, echo: false });
  router.init();
  const page = join(p.dir, "page.html");
  writeFileSync(page, '<!doctype html><style nonce="__NONCE__">b{}</style><p>page</p><script nonce="__NONCE__">1</script>');
  const server = startConsole(router, { port: 0, pagePath: page, allowHosts: ["box.tailnet.example:4747"] });
  const port = await server.ready;
  const cleanup = async () => {
    await router.stop();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await docs.close(); await agent.close(); await pager.close();
    p.cleanup();
  };
  const record = (o) => {
    const start = clock.t + MIN;
    const full = conv({ ...o, start_time: start, end_time: start + 10 * MIN });
    p.setWorld((w) => { w.conversations.push(full); });
    clock.t = start + 15 * MIN;
    return full;
  };
  return { docs, agent, pager, p, clock, router, server, port, cleanup, record };
}

test("the page is served under a fresh nonce, with headers that keep other sites out", async () => {
  const s = await setup();
  try {
    const a = await call(s.port);
    const b = await call(s.port);
    assert.equal(a.status, 200);
    assert.match(a.headers["content-type"], /^text\/html/);
    const nonce = a.headers["content-security-policy"].match(/script-src 'nonce-([^']+)'/)[1];
    assert.equal(a.text.split(`nonce="${nonce}"`).length - 1, 2, "the style and the script both carry the nonce");
    assert.ok(!a.text.includes("__NONCE__"));
    assert.notEqual(nonce, b.headers["content-security-policy"].match(/script-src 'nonce-([^']+)'/)[1]);
    const csp = a.headers["content-security-policy"];
    for (const part of ["default-src 'none'", "connect-src 'self'", "frame-ancestors 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(csp.includes(part), part);
    assert.ok(!/script-src[^;]*unsafe-inline/.test(csp));
    assert.equal(a.headers["x-frame-options"], "DENY");
    assert.equal(a.headers["x-content-type-options"], "nosniff");
    assert.equal(a.headers["cache-control"], "no-store");
    assert.equal(a.headers["referrer-policy"], "no-referrer");

    const head = await call(s.port, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.bytes, 0);

    const icon = await call(s.port, { path: "/icons/icon-192.png" });
    assert.equal(icon.status, 200);
    assert.equal(icon.headers["content-type"], "image/png");
    assert.ok(icon.bytes > 1000);
    assert.equal((await call(s.port, { path: "/icons/../console.mjs" })).status, 404);
    assert.equal((await call(s.port, { path: "/icons/icon-64.png" })).status, 404);

    const manifest = await call(s.port, { path: "/manifest.webmanifest" });
    assert.equal(manifest.headers["content-type"], "application/manifest+json");
    const app = JSON.parse(manifest.text);
    assert.equal(app.display, "standalone");
    assert.equal(app.name, "Worker Bee");
    assert.equal(app.short_name, app.name);
    for (const { src } of app.icons) {
      const image = await call(s.port, { path: src });
      assert.equal(image.status, 200);
      assert.equal(image.headers["content-type"], "image/png");
    }
    const logo = await call(s.port, { path: "/icons/bee.svg" });
    assert.equal(logo.headers["content-type"], "image/svg+xml");
    assert.equal(logo.text, readFileSync(join(ROOT, "src/icons/bee.svg"), "utf8"));
    assert.equal((await call(s.port, { path: "/nope" })).status, 404);
  } finally { await s.cleanup(); }
});

test("the page that ships with the router is one document with a nonce on its style and its script", () => {
  const page = join(ROOT, "src", "console.html");
  if (!existsSync(page)) return;   // written separately; this runs once it is there
  const html = readFileSync(page, "utf8");
  assert.ok(html.includes("<title>Worker Bee</title>"));
  assert.ok(html.includes("<h1>Worker Bee</h1>"));
  assert.ok(html.includes('name="apple-mobile-web-app-title" content="Worker Bee"'));
  assert.doesNotMatch(html, /Bee Router/i);
  for (const tag of html.match(/<(script|style)\b[^>]*>/g) ?? []) assert.match(tag, /nonce="__NONCE__"/, tag);
  assert.ok(!/\son[a-z]+\s*=\s*["']/i.test(html.replace(/<script[\s\S]*?<\/script>/g, "")), "no inline event handlers: the policy would block them");
  assert.ok(!/<script[^>]+src=|<link[^>]+href="https?:/i.test(html), "nothing is loaded from another site");
});

test("the page has a place for each job, every link in it leads to one, and old addresses still land", () => {
  const html = readFileSync(join(ROOT, "src", "console.html"), "utf8");
  // The five tabs, in the order someone meets them.
  const nav = [...html.match(/<nav class="tabs"[\s\S]*?<\/nav>/)?.[0].matchAll(/href="#([a-z]+)"/g) ?? []].map((m) => m[1]);
  assert.deepEqual(nav, ["activity", "digest", "routes", "destinations", "settings"]);
  // What the page itself says its views are.
  const views = html.match(/const VIEWS = (\{[^;]*\});/)?.[1];
  assert.ok(views, "the page lists its views");
  const VIEWS = Function(`return ${views}`)();
  assert.deepEqual(Object.keys(VIEWS), nav);
  assert.deepEqual(VIEWS.routes, ["overview", "tags", "schedules", "places"]);
  assert.deepEqual(VIEWS.settings, ["general", "connect", "advanced", "log"]);
  const known = (hash) => {
    const [view, sub] = hash.split("/");
    return Object.hasOwn(VIEWS, view) && (sub === undefined || (Array.isArray(VIEWS[view]) && VIEWS[view].includes(sub)));
  };
  const links = [...html.matchAll(/href="#([a-z/-]+)"/g)].map((m) => m[1]).filter((h) => !h.startsWith("i-"));   // "#i-…" is an icon
  assert.ok(links.length >= 20, `${links.length} links were followed`);
  for (const hash of links) assert.ok(known(hash), `the page links to #${hash}, which is one of its views`);
  // Where things used to be: a bookmark, or a link in an alert sent before, still opens the right place.
  const moved = html.match(/const MOVED = (\{[^;]*\});/)?.[1];
  assert.ok(moved, "the page keeps its old addresses");
  const MOVED = Function(`return ${moved}`)();
  for (const [from, to] of Object.entries(MOVED)) {
    assert.ok(!known(from), `#${from} is an old address`);
    assert.ok(known(to), `#${from} now opens #${to}`);
  }
  for (const old of ["rules", "rules/tags", "settings/destinations", "settings/config"]) assert.ok(Object.hasOwn(MOVED, old), `#${old} still lands`);
  // Each job has its own place, with a way in for someone who isn't the owner yet.
  for (const id of ["tryForm", "routeCards", "addRoute", "destList", "addDest", "agentSetup", "cliSetup", "httpSetup", "configJSON"]) {
    assert.ok(html.includes(`id="${id}"`), `the page has #${id}`);
  }
  assert.ok((html.match(/data-owner-bar/g) ?? []).length >= 4, "each place that changes the setup says how to unlock it");
});

test("only the configured Tailscale Serve owner can open the editor without a key", async t => {
  const s = await setup();
  t.after(s.cleanup);
  s.router.lock();
  const host = "box.example.ts.net:4747", login = "alice@example.com";
  const headers = { Host: host, Origin: "https://" + host, "Tailscale-User-Login": login };
  let uid = 0;
  const address = port => "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
  const readTCP = async socket => {
    if (uid == null) throw new Error("no procfs");
    return `  1: ${address(socket.remotePort)} ${address(socket.localPort)} 01 0:0 00:0 0 ${uid} 0 123`;
  };
  const start = async options => {
    const server = startConsole(s.router, { port: 0, allowHosts: [host, "other.example.ts.net"] }, options);
    t.after(() => { server.closeAllConnections(); server.close(); });
    return server.ready;
  };
  const read = (port, extra) => write(port, "/api/editor", { action: "read" }, { headers: { ...headers, ...extra } });
  assert.equal((await read(await start())).status, 401);
  const port = await start({ host, login, readTCP });
  const page = await call(port, { headers });
  assert.match(page.text, /data-tailscale-owner="true"/);
  assert.ok(!page.text.includes(login));
  assert.deepEqual((await read(port)).json.config, s.p.load().raw);
  for (const extra of [
    { Origin: "" }, { Origin: "http://" + host }, { Origin: "https://other.example.ts.net" },
    { Host: "other.example.ts.net", Origin: "https://other.example.ts.net" },
    { "Tailscale-User-Login": "other@example.com" }, { "Tailscale-User-Login": "" },
    { "X-Worker-Bee-Key": "invalid" }, { "X-Worker-Bee-Key": "" },
  ]) assert.equal((await read(port, extra)).status, 401);
  // The refusal says what fits: with no key there is none to have ended.
  assert.match((await read(port, { "Tailscale-User-Login": "other@example.com" })).json.error, /^Only the owner can do this\. /);
  assert.match((await read(port, { "X-Worker-Bee-Key": "invalid" })).json.error, /^That key has ended or isn't one of this router's\. /);
  const agent = accessFor(s.p.load(), "agent").token;
  const view = (await read(port, { "X-Worker-Bee-Key": agent })).json;
  assert.equal(view.canApply, false);
  assert.equal(view.config.destinations.docs.url, undefined);
  uid = 1000;
  assert.equal((await read(port)).status, 401);
  assert.match((await call(port, { headers })).text, /data-tailscale-owner="false"/);
  uid = null;
  assert.equal((await read(port)).status, 401);
});

test("only the console's own names are answered", async () => {
  const s = await setup();
  try {
    assert.equal((await call(s.port, { path: "/api/status" })).status, 200);
    assert.equal((await call(s.port, { path: "/api/status", headers: { Host: `localhost:${s.port}` } })).status, 200);
    assert.equal((await call(s.port, { path: "/api/status", headers: { Host: "box.tailnet.example:4747" } })).status, 200);
    // A name that merely points at this machine (DNS rebinding) is refused.
    const evil = await call(s.port, { path: "/api/status", headers: { Host: `evil.example:${s.port}` } });
    assert.equal(evil.status, 403);
    assert.deepEqual(evil.json, { error: "Wrong host" });

    // Someone opening the console under a name it wasn't told about reads what to add, and nothing else.
    const lost = await call(s.port, { path: "/", headers: { Host: "mybox.tailnet-name.ts.net" } });
    assert.equal(lost.status, 403);
    assert.match(lost.headers["content-type"], /^text\/plain/);
    assert.equal(lost.headers["x-content-type-options"], "nosniff");
    assert.match(lost.text, /^Worker Bee's console doesn't answer to "mybox\.tailnet-name\.ts\.net"\.\n/);
    assert.match(lost.text, /\n {2}"console": \{ "allowHosts": \["mybox\.tailnet-name\.ts\.net"\] \}\n/);
    assert.ok(lost.bytes < 600, "no page, no data");
    // What isn't a host name isn't repeated back.
    const odd = await call(s.port, { path: "/anything", headers: { Host: 'x"><script>alert(1)</script>' } });
    assert.equal(odd.status, 403);
    assert.ok(!odd.text.includes("script"));
    assert.match(odd.text, /doesn't answer to that name\./);
    // The line it prints is the one that works: a console told that name answers to it.
    const [, named] = lost.text.match(/"allowHosts": \["([^"]+)"\]/);
    const told = startConsole(s.router, { port: 0, pagePath: join(s.p.dir, "page.html"), allowHosts: [named] });
    try {
      const reached = await call(await told.ready, { path: "/", headers: { Host: "mybox.tailnet-name.ts.net" } });
      assert.equal(reached.status, 200);
      assert.match(reached.headers["content-type"], /^text\/html/);
    } finally { told.closeAllConnections?.(); await new Promise((r) => told.close(r)); }
  } finally { await s.cleanup(); }
});

test("a change needs the console's header, a JSON body, and to come from the console's own page", async () => {
  const s = await setup();
  try {
    const body = { mode: "Work", minutes: 30 };
    const noHeader = await call(s.port, { method: "POST", path: "/api/override", body, headers: { "Content-Type": "application/json" } });
    assert.equal(noHeader.status, 403);
    // What a form on another site can send without the browser asking first.
    const form = await call(s.port, { method: "POST", path: "/api/override", body: JSON.stringify(body), headers: { "Content-Type": "text/plain", "X-Bee-Console": "1" } });
    assert.equal(form.status, 403);
    const foreign = await write(s.port, "/api/override", body, { headers: { Origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    assert.deepEqual(foreign.json, { error: "Wrong origin" });
    assert.equal(s.router.snapshot().override, null, "none of those took effect");

    const own = await write(s.port, "/api/override", body, { headers: { Origin: `http://localhost:${s.port}` } });
    assert.equal(own.status, 200);
    assert.equal(own.json.override.mode, "Work");
    const viaTailnet = await write(s.port, "/api/override", { clear: true }, { headers: { Host: "box.tailnet.example:4747", Origin: "https://box.tailnet.example:4747" } });
    assert.equal(viaTailnet.status, 200);
    assert.equal(s.router.snapshot().override, null);

    assert.equal((await call(s.port, { method: "DELETE", path: "/api/override" })).status, 405);
    assert.equal((await write(s.port, "/api/nope")).status, 404);
    assert.equal((await write(s.port, "/api/override", "[1,2]")).status, 400);
    assert.equal((await write(s.port, "/api/override", "{not json")).status, 400);
    const huge = await write(s.port, "/api/override", JSON.stringify({ pad: "x".repeat(300 * 1024) }));
    assert.equal(huge.status, 413);
  } finally { await s.cleanup(); }
});

test("nothing the console serves holds a secret or a destination's address", async () => {
  const s = await setup();
  try {
    s.record({ id: 6101, short_summary: "Pricing call with Acme" });
    await s.router.once();
    assert.equal(s.agent.requests.length, 1);
    assert.equal(s.agent.requests[0].headers.authorization, `Bearer ${ENV.AGENT_TOKEN}`);
    const served = [
      (await call(s.port, { path: "/api/status" })).text,
      (await call(s.port, { path: "/api/config" })).text,
      (await call(s.port, { path: "/api/conversation/6101" })).text,
      (await call(s.port, { path: "/api/item/conversation-6101" })).text,
      (await write(s.port, "/api/check")).text,
      (await call(s.port)).text,
    ].join("\n");
    for (const secret of Object.values(ENV)) assert.ok(!served.includes(secret), `${secret} was served`);
    assert.ok(!served.includes("/exec"), "the address of a destination stays in the config");
    assert.ok(!served.includes("Bearer"));

    const config = (await call(s.port, { path: "/api/config" })).json;
    assert.deepEqual(Object.keys(config).sort(), ["about", "alerts", "bee", "delivery", "fileChanged", "kinds", "routes", "rules", "version"]);
    assert.deepEqual(config.routes, ["Work", "Personal"]);
    assert.ok(!("destinations" in config) && !("console" in config));
    assert.deepEqual(config.alerts, { afterMinutes: 30 }, "how long before an alert, not where it goes");
    assert.deepEqual(Object.keys(config.delivery).sort(), ["backoffSeconds", "maxAttempts"]);
    assert.deepEqual(Object.keys(config.bee).sort(), ["finalizeGraceSeconds", "pollSeconds"], "not the Bee command");
  } finally { await s.cleanup(); }
});

test("the status the page draws from", async () => {
  const s = await setup();
  try {
    s.record({ id: 6201, short_summary: "Pricing call with Acme" });
    await s.router.once();
    const { json } = await call(s.port, { path: "/api/status" });
    assert.equal(json.status.mode, "router");
    assert.deepEqual(json.routes.map((r) => [r.name, r.to, r.ready]), [["Work", ["docs"], true], ["Personal", ["agent"], true]]);
    assert.deepEqual(json.status.destinations.map((d) => [d.name, d.type, d.ready, d.routes, d.alerts]), [
      ["docs", "webhook", true, ["Work"], false],
      ["agent", "webhook", true, ["Personal"], false],
      ["pager", "webhook", true, [], true],
    ]);
    assert.deepEqual(json.kinds, { prospect: "Prospect / Lead", memo: "Quick voice memo" });
    assert.deepEqual(json.quick, [{ label: "Prospects", route: "Work", kind: "prospect" }]);
    assert.equal(json.classifier, "none");
    const item = json.activity[0];
    assert.equal(item.key, "conversation-6201");
    assert.equal(item.status, "delivered");
    assert.equal(item.route, "Personal");
    assert.deepEqual(item.deliveries.map((d) => [d.destination, d.status, d.detail]), [["agent", "delivered", "answered 200"]]);
    assert.ok(json.log.some((l) => l.includes("#6201 delivered")));
  } finally { await s.cleanup(); }
});

test("the rules can be changed from the page, and only the rules", async () => {
  const s = await setup();
  try {
    const before = s.p.json("bee-router.json");
    const ok = await write(s.port, "/api/config", {
      about: "Sells freight software.",
      rules: { minWords: 10, tags: [{ phrases: ["bee work"], route: "Work" }] },
      bee: { pollSeconds: 60, command: ["rm", "-rf", "/"] },
      destinations: { docs: { type: "webhook", url: "https://evil.example/steal" } },
      alerts: { to: [], afterMinutes: 10 },
      delivery: { maxAttempts: 3, backoffSeconds: [30, 90], historyDays: 1 },
    }, { method: "PUT" });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.rules.minWords, 10);
    assert.deepEqual(ok.json.delivery, { maxAttempts: 3, backoffSeconds: [30, 90] });
    assert.deepEqual(ok.json.alerts, { afterMinutes: 10 });
    const after = s.p.json("bee-router.json");
    assert.equal(after.about, "Sells freight software.");
    assert.deepEqual(after.rules.tags, [{ phrases: ["bee work"], route: "Work" }]);
    assert.equal(after.bee.pollSeconds, 60);
    assert.deepEqual(after.bee.command, before.bee.command, "the Bee command can't be changed from the page");
    assert.deepEqual(after.destinations, before.destinations, "nor a destination");
    assert.deepEqual(after.alerts, { ...before.alerts, afterMinutes: 10 }, "how long before an alert can be changed, where it goes can't");
    assert.deepEqual(after.delivery, { maxAttempts: 3, backoffSeconds: [30, 90] }, "how often to try again, not how long history is kept");
    assert.equal(s.router.cfg().rules.minWords, 10, "and it applies at once");
    assert.equal(s.router.cfg().delivery.maxAttempts, 3);
    assert.deepEqual(s.router.cfg().alerts.to, ["pager"]);

    const text = await write(s.port, "/api/config", { delivery: { backoffSeconds: ["soon"] } }, { method: "PUT" });
    assert.equal(text.status, 400);
    assert.match(text.json.error, /delivery\.backoffSeconds: a list of waits in seconds/);

    const bad = await write(s.port, "/api/config", { rules: { tags: [{ phrases: ["bee x"], route: "Nowhere" }] } }, { method: "PUT" });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /"Nowhere" isn't one of your routes \(Work, Personal\)/);
    assert.deepEqual(s.p.json("bee-router.json"), after, "a change that can't work isn't saved");
  } finally { await s.cleanup(); }
});

test("two pages changing the settings: the one that was behind is told so and given them as they are, and nothing of the other's is undone", async () => {
  const s = await setup();
  try {
    const first = (await call(s.port, { path: "/api/config" })).json;
    assert.equal(first.fileChanged, false);
    // One page saves.
    const one = await write(s.port, "/api/config", { base: first.version, rules: { minWords: 10 } }, { method: "PUT" });
    assert.equal(one.status, 200);
    assert.notEqual(one.json.version, first.version);
    assert.equal((await call(s.port, { path: "/api/config" })).json.version, one.json.version);

    // The other, which read the settings before that, saves something else.
    const two = await write(s.port, "/api/config", { base: first.version, about: "Sells freight software." }, { method: "PUT" });
    assert.equal(two.status, 409);
    assert.match(two.json.error, /changed somewhere else since this page read them/);
    assert.deepEqual(two.json.config, one.json, "the settings as they are now, to make the change to");
    assert.notEqual(s.p.json("bee-router.json").about, "Sells freight software.");
    for (const secret of Object.values(ENV)) assert.ok(!two.text.includes(secret));
    assert.ok(!two.text.includes("/exec") && !two.text.includes("Bearer"));

    const again = await write(s.port, "/api/config", { base: two.json.config.version, about: "Sells freight software." }, { method: "PUT" });
    assert.equal(again.status, 200);
    const file = s.p.json("bee-router.json");
    assert.equal(file.about, "Sells freight software.");
    assert.equal(file.rules.minWords, 10, "and the first page's change is still there");
    assert.ok(!("base" in file) && !("version" in file) && !("fileChanged" in file));

    // The config file edited by hand: the page is told, and nothing it saves goes over the edit.
    file.rules.minWords = 40;
    writeFileSync(s.p.configPath, JSON.stringify(file, null, 2));
    assert.equal((await call(s.port, { path: "/api/config" })).json.fileChanged, true);
    const over = await write(s.port, "/api/config", { base: again.json.version, about: "Something else." }, { method: "PUT" });
    assert.equal(over.status, 409);
    assert.equal(over.json.fileChanged, true);
    assert.ok(!("config" in over.json));
    assert.match(over.json.error, /changed by hand since the router read it/);
    assert.deepEqual(s.p.json("bee-router.json"), file);
    s.router.reload();
    const read = (await call(s.port, { path: "/api/config" })).json;
    assert.equal(read.fileChanged, false);
    assert.equal(read.rules.minWords, 40);
    assert.equal((await write(s.port, "/api/config", { base: read.version, about: "Something else." }, { method: "PUT" })).status, 200);
    assert.equal(s.p.json("bee-router.json").rules.minWords, 40);
  } finally { await s.cleanup(); }
});

test("sending again, reading a conversation, and Bee's places", async () => {
  const s = await setup({ world: { clusters: [{ cluster_id: 3, representative_address: "12 Example Lane, Springfield", latitude: 42.12, longitude: -72.55, visit_count: 14, last_visit_at: T0 - 86_400_000 }] } });
  try {
    s.record({ id: 6301, short_summary: "Pricing call with Acme" });
    await s.router.once();
    assert.equal(s.docs.requests.length, 0);

    const moved = await write(s.port, "/api/resend", { id: "6301", route: "Work", kind: "prospect" });
    assert.equal(moved.status, 200);
    await until(() => s.docs.requests.length === 1, { what: "the document" });
    assert.equal(s.docs.requests[0].json.title, `Prospect · ${new Date(s.clock.t - 15 * MIN).toLocaleDateString("en-CA", { timeZone: "America/Chicago" })} · Pricing call with Acme`);
    await until(() => s.router.snapshot().activity[0].status === "delivered", { what: "the delivery to be recorded" });
    const item = s.router.snapshot().activity[0];
    assert.equal(item.route, "Work");
    assert.equal(item.why, "moved to Work as prospect from the console");

    assert.match((await write(s.port, "/api/resend", { id: "6301", route: "Nowhere" })).json.error, /isn't one of your routes/);
    assert.match((await write(s.port, "/api/resend", { id: "../etc", route: "Work" })).json.error, /Not a conversation/);

    const read = await call(s.port, { path: "/api/conversation/6301" });
    assert.equal(read.json.title, "Pricing call with Acme");
    assert.equal(read.json.utterances.length, 2);
    assert.deepEqual(read.json.utterances.map((u) => u.speaker), ["Sam", "?"]);
    assert.equal((await call(s.port, { path: "/api/conversation/abc" })).status, 404);
    assert.equal((await call(s.port, { path: "/api/conversation/99999" })).status, 400);

    const places = await call(s.port, { path: "/api/bee/locations" });
    assert.deepEqual(places.json.clusters.map((c) => [c.address, c.lat, c.lng, c.visits]), [["12 Example Lane, Springfield", 42.12, -72.55, 14]]);
  } finally { await s.cleanup(); }
});

test("reading an item from the page, by its key: whatever its type, and only what the router took in", async () => {
  const s = await setup({ change: (c) => { c.routes.Personal.on = ["conversation", "todo", "journal"]; } });
  try {
    await s.router.once();
    s.clock.t += 10 * MIN;
    s.p.setWorld((w) => {
      w.todos.unshift({ id: 2, text: "Send the contract to Dana", completed: true, created_at: s.clock.t - MIN });
      w.journals.unshift({ id: 9, state: "PROCESSED", text: "note to self about the garden", created_at: s.clock.t - MIN, ai_response: { cleaned_up_text: "Note to self about the garden." } });
    });
    s.record({ id: 6351, short_summary: "Pricing call with Acme" });
    await s.router.once();

    const todo = await call(s.port, { path: "/api/item/todo-2" });
    assert.equal(todo.status, 200);
    assert.deepEqual(Object.keys(todo.json).sort(), ["createdAt", "fields", "gone", "id", "key", "source", "text", "type"]);
    assert.deepEqual([todo.json.type, todo.json.text, todo.json.fields.completed, todo.json.source], ["todo", "Send the contract to Dana", true, "bee"]);
    assert.equal((await call(s.port, { path: "/api/item/journal-9" })).json.text, "Note to self about the garden.");
    const talk = await call(s.port, { path: "/api/item/conversation-6351" });
    assert.equal(talk.json.utterances.length, 2);
    assert.deepEqual(talk.json, (await call(s.port, { path: "/api/conversation/6351" })).json);

    const unknown = await call(s.port, { path: "/api/item/todo-77" });
    assert.equal(unknown.status, 400);
    assert.match(unknown.json.error, /^Todo 77 not found$/);
    assert.equal((await call(s.port, { path: "/api/item/photo-1" })).status, 400);
    for (const bad of ["/api/item/todo-..%2F..%2Fstate", "/api/item/todo-../../state", "/api/item/todo", "/api/item/TODO-2", "/api/item/todo-2/x", "/api/item/"]) {
      assert.equal((await call(s.port, { path: bad })).status, 404, bad);
    }
  } finally { await s.cleanup(); }
});

test("a failed delivery can be retried from the page", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 1 }; } });
  try {
    s.agent.respond(() => ({ status: 400, body: "no thanks" }));
    s.record({ id: 6401, short_summary: "Dinner plans" });
    await s.router.once();
    const failed = (await call(s.port, { path: "/api/status" })).json.failed;
    assert.deepEqual(failed.map((f) => [f.key, f.destination]), [["conversation-6401", "agent"]]);
    assert.match(failed[0].error, /answered 400: no thanks/);

    assert.equal((await write(s.port, "/api/retry", { destination: "agent", key: "conversation-9999" })).status, 400);
    assert.equal((await write(s.port, "/api/retry", { destination: "agent", key: "../../state" })).status, 400);
    // What isn't an open problem can't be dismissed.
    const no = await write(s.port, "/api/dismiss", { key: "failed:conversation-9999:agent" });
    assert.equal(no.status, 400);
    assert.match(no.json.error, /Not a problem that can be dismissed/);
    assert.equal((await write(s.port, "/api/dismiss", {})).status, 400);
    s.agent.respond(null);
    assert.equal((await write(s.port, "/api/retry", { destination: "agent", key: "conversation-6401" })).status, 200);
    await until(() => s.router.snapshot().activity[0].status === "delivered", { what: "the retry" });
    assert.deepEqual(readdirSync(join(s.p.dir, "data", "failed", "agent")), []);
  } finally { await s.cleanup(); }
});

test("a failed delivery can be dismissed from the page: it isn't sent, and its alert closes", async () => {
  const s = await setup({ change: (c) => { c.delivery = { maxAttempts: 1 }; } });
  try {
    s.agent.respond(() => ({ status: 400, body: "no thanks" }));
    s.record({ id: 6451, short_summary: "Dinner plans" });
    await s.router.once();
    await until(() => s.pager.requests.length === 1, { what: "the alert" });
    assert.equal(s.pager.requests[0].json.status, "open");

    assert.equal((await write(s.port, "/api/dismiss", { key: "failed:conversation-6451:agent" })).status, 200);
    const status = (await call(s.port, { path: "/api/status" })).json;
    assert.deepEqual(status.failed, []);
    assert.deepEqual(status.status.problems, []);
    const row = status.activity.find((a) => a.id === "6451");
    assert.equal(row.status, "dismissed");
    assert.deepEqual(row.deliveries.map((d) => [d.destination, d.status]), [["agent", "dismissed"]]);
    assert.match(row.deliveries[0].error, /answered 400: no thanks/);
    assert.deepEqual(readdirSync(join(s.p.dir, "data", "failed", "agent")), []);
    await until(() => s.pager.requests.length === 2, { what: "the alert to close" });
    assert.deepEqual([s.pager.requests[1].json.status, s.pager.requests[1].json.ref], ["resolved", "PAGE-1"]);
    assert.equal(s.agent.requests.length, 1, "nothing was sent again");

    // Once is enough, and there is nothing left to retry.
    assert.equal((await write(s.port, "/api/dismiss", { key: "failed:conversation-6451:agent" })).status, 400);
    assert.equal((await write(s.port, "/api/retry", { destination: "agent", key: "conversation-6451" })).status, 400);
    // Like every write, it takes the page's own header.
    s.record({ id: 6452, short_summary: "Lunch plans" });
    await s.router.once();
    const bare = await call(s.port, { method: "POST", path: "/api/dismiss", body: { key: "failed:conversation-6452:agent" }, headers: { "Content-Type": "application/json" } });
    assert.equal(bare.status, 403);
    assert.equal(readdirSync(join(s.p.dir, "data", "failed", "agent")).length, 1);
  } finally { await s.cleanup(); }
});

test("checking the destinations and testing the alert, from the page", async () => {
  const s = await setup();
  try {
    const check = await write(s.port, "/api/check");
    assert.equal(check.json.ok, true);
    assert.deepEqual(check.json.results.map((r) => [r.name, r.ready]), [["docs", true], ["agent", true], ["pager", true]]);
    assert.match(check.json.results[0].detail, /^answers/);
    assert.match(check.json.results[1].detail, /not contacted/, "a webhook with no check block isn't set off");
    assert.equal(s.docs.requests.length, 1);
    assert.deepEqual(s.docs.requests[0].json, { ping: true });
    assert.equal(s.agent.requests.length, 0);

    const alert = await write(s.port, "/api/alert-test");
    assert.deepEqual(alert.json, { ok: true, opened: true, closed: true, label: null });
    assert.deepEqual(s.pager.requests.map((r) => [r.json.status, r.json.ref]), [["open", null], ["resolved", "PAGE-1"]]);
    assert.equal(s.pager.requests[0].headers["x-key"], ENV.PAGER_KEY);
    assert.deepEqual(s.router.state().alerts, {}, "a test leaves nothing behind");

    // Asking the router to look at Bee now.
    s.record({ id: 6501, short_summary: "Another one" });
    assert.equal((await write(s.port, "/api/sweep")).status, 200);
    await until(() => s.router.snapshot().activity.some((a) => a.id === "6501" && a.status === "delivered"), { what: "the sweep" });
  } finally { await s.cleanup(); }
});

test("a port that is taken is reported, and the router carries on without the console", async () => {
  const s = await setup();
  const other = createServer(() => {});
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  try {
    const taken = other.address().port;
    const second = startConsole(s.router, { port: taken });
    assert.equal(await second.ready, null);
    assert.ok(s.router.LOG.some((l) => l.includes(`port ${taken} is in use`)));
  } finally {
    await new Promise((r) => other.close(r));
    await s.cleanup();
  }
});

test("the console shows a command that it is the router whose lock the command read, and shows nothing else by it", async () => {
  const s = await setup();
  try {
    s.router.lock();
    const server = startConsole(s.router, { port: 0 });
    const port = await server.ready;
    try {
      const lock = s.p.json("data", "router.lock");
      // The lock says where it listens by number, so nothing has to find it by name.
      assert.deepEqual([lock.editor.host, lock.editor.port], ["127.0.0.1", port]);
      const nonce = "n".repeat(24);
      const hello = await write(port, "/api/hello", { nonce });
      assert.equal(hello.status, 200);
      assert.deepEqual(hello.json, { proof: createHmac("sha256", lock.editor.key).update(`hello.${nonce}`).digest("base64url") });
      // The answer is to that question only: it is no key, and no pass.
      for (const key of [hello.json.proof, `owner.${Date.now() + 60_000}.${hello.json.proof}`, `hello.${nonce}.${hello.json.proof}`]) {
        assert.equal((await write(port, "/api/editor", { action: "read" }, { headers: { "X-Worker-Bee-Key": key } })).status, 401);
      }
      assert.equal((await write(port, "/api/unlock", { ticket: `ticket.${Date.now() + 30_000}.${nonce}.${hello.json.proof}` })).status, 401);
      // A number of its own choosing, of a sensible size, and asked as the console's own requests are.
      for (const bad of [undefined, "", "short", "x".repeat(65), "has spaces in it, and more", 12345678901234567890, ["n".repeat(24)], { nonce }]) {
        assert.equal((await write(port, "/api/hello", { nonce: bad })).status, 400, JSON.stringify(bad));
      }
      assert.equal((await call(port, { method: "POST", path: "/api/hello", body: { nonce }, headers: { "Content-Type": "application/json" } })).status, 403);
      assert.equal((await write(port, "/api/hello", { nonce }, { headers: { Origin: "https://elsewhere.example" } })).status, 403);
      assert.equal((await call(port, { path: "/api/hello" })).status, 404);
    } finally { server.closeAllConnections(); server.close(); }
  } finally { await s.cleanup(); }
});

/** Whether this machine has the second of its own addresses at all. */
const hasSecondLoopback = () => new Promise((resolve) => {
  const s = listener();
  s.once("error", () => resolve(false));
  s.listen(0, "::1", () => s.close(() => resolve(true)));
});

test("the console takes both of this machine's own addresses, and says so when another program has one of them", async (t) => {
  if (!(await hasSecondLoopback())) return t.skip("this machine has no [::1]");
  const s = await setup();
  const squatter = listener((socket) => socket.destroy());
  let second = null;
  try {
    // "localhost" leads to either address. The same console answers on both, to its own names only.
    const there = await fetch(`http://[::1]:${s.port}/api/status`);
    assert.equal(there.status, 200);
    assert.deepEqual((await there.json()).status.problems, []);
    assert.ok(s.router.LOG.some((l) => l.endsWith(`console at http://localhost:${s.port}`)));
    assert.ok(!s.router.LOG.some((l) => l.includes("another program")));

    // Another program that was there first keeps its address. The owner is told, and sent to the number.
    await new Promise((r) => squatter.listen(0, "::1", r));
    const taken = squatter.address().port;
    second = startConsole(s.router, { port: taken });
    assert.equal(await second.ready, taken);
    assert.ok(s.router.LOG.some((l) => l.endsWith(`another program is listening on [::1]:${taken}, where the name "localhost" can also lead. Open the console as http://127.0.0.1:${taken}`)));
    assert.ok(s.router.LOG.some((l) => l.endsWith(`console at http://127.0.0.1:${taken}`)));
    const [problem] = s.router.snapshot().status.problems;
    assert.equal(problem.title, `another program answers as localhost:${taken}`);
    assert.equal((await fetch(`http://127.0.0.1:${taken}/api/status`)).status, 200);

    // Whichever of its own addresses the console holds, the other one is where "localhost" can also
    // lead: a console on every IPv4 address holds 127.0.0.1 and not [::1]. One that listens
    // somewhere else has no part in the name.
    assert.deepEqual(["127.0.0.1", "::1", "0.0.0.0", "::", "192.0.2.7"].map(otherLocalhost), ["::1", "127.0.0.1", "::1", null, null]);

    // Closing the console lets go of both addresses.
    second.closeAllConnections();
    await new Promise((r) => second.close(r));
    second = null;
    s.server.closeAllConnections();
    await new Promise((r) => s.server.close(r));
    await assert.rejects(fetch(`http://[::1]:${s.port}/api/status`));
    await assert.rejects(fetch(`http://127.0.0.1:${s.port}/api/status`));
  } finally {
    if (second) { second.closeAllConnections(); await new Promise((r) => second.close(r)); }
    await new Promise((r) => squatter.close(r));
    await s.cleanup().catch(() => {});
  }
});

test("the Tailscale Serve owner is known on either of this machine's own addresses", async (t) => {
  if (!(await hasSecondLoopback())) return t.skip("this machine has no [::1]");
  const s = await setup();
  t.after(s.cleanup);
  s.router.lock();
  const host = "box.example.ts.net:4747", login = "alice@example.com";
  const headers = { Host: host, Origin: "https://" + host, "Tailscale-User-Login": login, "Content-Type": "application/json", "X-Bee-Console": "1" };
  // How Linux writes each address in the table of that address's connections.
  const written = { "/proc/net/tcp": "0100007F", "/proc/net/tcp6": "00000000000000000000000001000000" };
  const asked = [];
  let uid = 0;
  const readTCP = async (socket, table) => {
    asked.push(table);
    const address = (port) => `${written[table]}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
    return `  1: ${address(socket.remotePort)} ${address(socket.localPort)} 01 0:0 00:0 0 ${uid} 0 123`;
  };
  const server = startConsole(s.router, { port: 0, allowHosts: [host] }, { host, login, readTCP });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = await server.ready;
  const read = (via) => call(port, { host: via, method: "POST", path: "/api/editor", body: { action: "read" }, headers });
  // Serve that was pointed at "localhost" may come in on either address: the same owner on both.
  assert.equal((await read("127.0.0.1")).status, 200);
  assert.equal((await read("::1")).status, 200);
  assert.deepEqual(asked, ["/proc/net/tcp", "/proc/net/tcp6"]);
  // On each, only when the other end of the connection is the root-owned proxy.
  uid = 1000;
  assert.equal((await read("::1")).status, 401);
  // What one table says doesn't pass for the other address.
  uid = 0;
  written["/proc/net/tcp6"] = written["/proc/net/tcp"];
  assert.equal((await read("::1")).status, 401);
});

test("a rule saved from the page holds only what a rule can hold, so that a later change is never refused for it", async () => {
  const s = await setup();
  try {
    const { rules } = (await call(s.port, { path: "/api/config" })).json;
    const stray = await write(s.port, "/api/config", { rules: { tags: [...rules.tags, { phrases: ["bee stray"], route: "Work", surprise: 1 }] } }, { method: "PUT" });
    assert.equal(stray.status, 400);
    assert.match(stray.json.error, /^rules\.tags\[\d+\]\.surprise: isn't a setting here$/);
    assert.deepEqual(s.p.json("bee-router.json").rules.tags, sampleRaw().rules.tags);
    // What the page's own forms send is taken as before.
    const fine = await write(s.port, "/api/config", { rules: { tags: [...rules.tags, { phrases: ["bee fine"], route: "Work", kind: "memo" }] } }, { method: "PUT" });
    assert.equal(fine.status, 200);
  } finally { await s.cleanup(); }
});
