import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { statSync, readdirSync } from "node:fs";
import { createRouter } from "../src/router.mjs";
import { loadConfig } from "../src/config.mjs";
import { startConsole } from "../src/console.mjs";
import { accessFor, ticketFor } from "../src/editor.mjs";
import { McpClient } from "../src/destinations/mcp.mjs";
import { BIN, T0, conv, project, receiver, sampleRaw, until, join, writeFileSync } from "../test-support/helpers.mjs";

async function setup(t) {
  const config = sampleRaw();
  config.destinations.docs.headers = { Authorization: "Bearer ${DOCS_TOKEN}" };
  const p = project({ config, env: { DOCS_TOKEN: "private-setting-123" } });
  const loaded = p.load();
  const router = createRouter(loaded, { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  const port = await server.ready;
  const url = `http://127.0.0.1:${port}`;
  const clients = [];
  t.after(async () => {
    for (const c of clients) await c.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await router.stop();
    p.cleanup();
  });
  const owner = execFileSync(process.execPath, [BIN, "config-key", "--config", p.configPath], { encoding: "utf8" }).trim();
  async function request(body, expected = 200, key = owner, extra = {}) {
    const response = await fetch(url + "/api/editor", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": key, ...extra },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    assert.ok(!JSON.stringify(result).includes("private-setting-123"));
    return result;
  }
  async function client(write = false) {
    const c = new McpClient(process.execPath, [BIN, "mcp", "--config", p.configPath, ...(write ? ["--allow-write"] : [])]);
    clients.push(c);
    return c.open(5000);
  }
  return { p, loaded, router, request, owner, client, url };
}

test("config access requires the owner key, console header and a permitted origin", async t => {
  const { p, loaded, request, owner, url } = await setup(t);
  const read = { action: "read" };
  assert.equal((await fetch(url + "/api/editor")).status, 404);
  await request(read, 401, "");
  await request(read, 401, owner + "x");
  await request(read, 401, owner.replace("owner.", "writer."));
  await request(read, 403, owner, { Origin: "https://other.example" });
  await request(read, 403, owner, { "X-Bee-Console": "0" });
  if (process.platform !== "win32") assert.equal(statSync(join(p.dir, "data/router.lock")).mode & 0o777, 0o600);
  for (const path of ["/", "/api/config", "/api/status"]) {
    const text = await (await fetch(url + path)).text();
    for (const secret of [owner, p.json("data/router.lock").editor.key, "private-setting-123", "docs.example.com/hook"]) assert.ok(!text.includes(secret));
  }
  const view = await request(read);
  assert.deepEqual(view.config, loaded.raw);
  assert.match(view.config.destinations.docs.headers.Authorization, /DOCS_TOKEN/);
  assert.throws(() => accessFor({ ...loaded, path: "other" }, "owner"), /--config/);
});

test("full editor validates, requires the exact preview, refreshes routes and can restore one private backup", async t => {
  const { request, p, loaded, router } = await setup(t);
  const { version: base, config } = await request({ action: "read" });
  const preview = patch => ({ action: "preview", base, config: { ...config, ...patch } });
  for (const bad of [{ typo: true }, { bee: { pollSeconds: 1 } }, { rules: { tags: "oops" } },
    { dataDir: "another" }, { console: { port: 6789 } }, { bee: { command: "other" } }, { alerts: { to: "unknown" } }]) {
    await request(preview(bad), 400);
  }
  const draft = preview({
    destinations: { ...config.destinations, other: { type: "webhook", url: "${NEW_URL}" } },
    routes: { ...config.routes, Notes: { to: "other", on: ["journal"] } },
  });
  const { changes, warnings, proof } = await request(draft);
  assert.deepEqual(changes.map(c => c.path), [["destinations", "other"], ["routes", "Notes"]]);
  assert.ok(warnings.some(w => w.includes("NEW_URL")));
  await request({ ...draft, action: "apply" }, 409);
  await request({ ...draft, action: "apply", proof, config: { ...draft.config, about: "altered" } }, 409);
  assert.deepEqual(p.json("bee-router.json"), loaded.raw);
  const apply = { ...draft, action: "apply", proof };
  const saved = await request(apply);
  await request(apply, 409);
  assert.deepEqual(p.json("data/config.previous.json"), loaded.raw);
  if (process.platform !== "win32") for (const file of ["bee-router.json", "data/config.previous.json"]) assert.equal(statSync(join(p.dir, file)).mode & 0o777, 0o600);
  assert.equal(router.snapshot().routes.find(r => r.name === "Notes").ready, false);
  const restore = await request({ action: "restore", base: saved.version });
  assert.deepEqual(restore.config, loaded.raw);
  await request({ action: "apply", base: saved.version, proof: restore.proof, config: restore.config });
  assert.deepEqual(p.json("bee-router.json"), loaded.raw);
  assert.deepEqual(p.json("data/config.previous.json"), draft.config);
});

test("edits in the regular forms and external file changes invalidate previews", async t => {
  const { request, router, p } = await setup(t);
  const { version: base, config } = await request({ action: "read" });
  config.about = "New";
  const { proof } = await request({ action: "preview", config, base });
  router.updateConfig({ rules: { minWords: 18 } });
  await request({ action: "apply", config, base, proof }, 409);
  const next = await request({ action: "read" });
  const review = await request({ action: "preview", config, base: next.version });
  writeFileSync(p.configPath, '{"manual":true}');
  await request({ action: "apply", config, base: next.version, proof: review.proof }, 409);
  assert.deepEqual(p.json("bee-router.json"), { manual: true });
});

test("stdio MCP defaults to review, withholds addresses, secrets and commands, and supports dismissal", async t => {
  const { request, p, client, loaded, router } = await setup(t);
  const agent = await client();
  const agentTools = await agent.tools();
  assert.equal(agentTools.length, 10);
  assert.ok(!agentTools.some(x => x.name === "worker_bee_test_destination"));
  assert.ok(!agentTools.some(x => x.name === "worker_bee_apply_config"));
  const view = await agent.call("worker_bee_get_config", {});
  assert.equal(view.canApply, false);
  assert.deepEqual(view.config.destinations.docs, { type: "webhook", settings: ["DOCS_TOKEN"] });
  for (const hidden of ["private-setting-123", "docs.example.com", "Bearer", "fake-bee", "world.json"]) assert.ok(!JSON.stringify(view).includes(hidden));
  assert.equal((await agent.call("worker_bee_schema", {})).type, "object");
  const base = view.version, edits = [{ path: ["rules", "minWords"], value: 42 }];
  const draft = await agent.call("worker_bee_preview_config", { base, edits });
  assert.deepEqual(draft.changes, [["rules", "minWords"]]);
  assert.equal(router.snapshot().pendingConfig, true);
  assert.equal((await request({ action: "status" })).proposal, draft.id);
  await assert.rejects(agent.call("worker_bee_apply_config", { base, id: draft.id }), /disabled/);
  const key = accessFor(loaded, "agent").token;
  for (const action of ["review", "restore", "apply", "commit", "dismiss"]) await request({ action, id: draft.id, base }, 400, key);
  const ownerDraft = await request({ action: "review", id: draft.id, base });
  assert.equal(ownerDraft.config.rules.minWords, 42);
  await request({ action: "dismiss", id: draft.id, base });
  assert.equal(router.snapshot().pendingConfig, false);
  await request({ action: "review", id: draft.id, base }, 409);
  assert.deepEqual(p.json("bee-router.json"), loaded.raw);
  const next = await agent.call("worker_bee_preview_config", { base, edits });
  const reviewed = await request({ action: "review", id: next.id, base });
  await request({ action: "apply", base, id: next.id, proof: reviewed.proof, config: reviewed.config });
  assert.equal(router.config().rules.minWords, 42);
});

test("an agent that may save commits only its own current proposal, and only how conversations are sorted", async t => {
  const { client, p, loaded, router, request } = await setup(t);
  const agent = await client(true);
  const reader = await client();
  const { version: base } = await agent.call("worker_bee_get_config", {});
  const preview = edits => agent.call("worker_bee_preview_config", { base, edits });
  const apply = id => agent.call("worker_bee_apply_config", { base, id });
  const writeTools = await agent.tools();
  assert.equal(writeTools.length, 12);
  assert.ok(writeTools.some(x => x.name === "worker_bee_apply_config"));
  for (const path of [["__proto__", "x"], ["rules", "tags", "0"], ["unknown"], ["constructor"]]) {
    await assert.rejects(preview([{ path, value: 1 }]));
  }
  const sorting = [
    { path: ["rules", "fallback"], value: null },
    { path: ["rules", "minWords"], value: 12 },
  ];
  const proposal = await reader.call("worker_bee_preview_config", { base, edits: sorting });
  await assert.rejects(apply(proposal.id), /expired or was replaced/);
  const earlier = await preview(sorting);
  const next = await preview(sorting);
  assert.equal(next.canApply, true);
  assert.deepEqual(next.forOwner, []);
  await assert.rejects(apply(earlier.id), /expired or was replaced/);
  assert.equal((await apply(next.id)).saved, true);
  const saved = p.json("bee-router.json");
  assert.equal(saved.rules.fallback, null);
  assert.equal(saved.rules.minWords, 12);
  assert.deepEqual(saved.destinations, loaded.raw.destinations);
  assert.deepEqual(saved.kinds, loaded.raw.kinds);
  assert.equal(router.snapshot().pendingConfig, false);
  await assert.rejects(apply(next.id), /changed/);

  // Where things are sent, and every setting that isn't about sorting: staged like any agent's
  // proposal, and the owner's to save. Nothing of it is saved meanwhile, the rule in it included.
  const { version: now } = await agent.call("worker_bee_get_config", {});
  const theirs = await agent.call("worker_bee_preview_config", { base: now, edits: [
    { path: ["destinations", "docs", "transcript"], value: false },
    { path: ["kinds", "memo"], remove: true },
    { path: ["rules", "minWords"], value: 30 },
  ] });
  assert.equal(theirs.canApply, false);
  assert.deepEqual([...theirs.forOwner].sort(), ["destinations.docs", "kinds"]);
  assert.match(theirs.next, /^Staged, not saved\. This one is the owner's to save, because it changes .*: tell the owner what `summary` says and ask them to review and save it in the console: Settings → Advanced\.$/);
  await assert.rejects(agent.call("worker_bee_apply_config", { base: now, id: theirs.id }), /This one is the owner's to save, because it changes .*destinations\.docs.*An agent saves how conversations are sorted: routes and rules/);
  assert.deepEqual(p.json("bee-router.json"), saved);
  assert.equal(router.snapshot().pendingConfig, true);
  const shown = await request({ action: "review", base: now, id: theirs.id });
  assert.equal((await request({ action: "apply", base: now, id: theirs.id, config: shown.config, proof: shown.proof })).saved, true);
  const after = p.json("bee-router.json");
  assert.equal(after.destinations.docs.transcript, false);
  assert.equal(after.kinds.memo, undefined);
  assert.equal(after.rules.minWords, 30);
  assert.deepEqual(after.destinations.docs.headers, loaded.raw.destinations.docs.headers);
});

test("high-level MCP tools create, test, update, and delete routes cleanly from a starter config", async t => {
  const starter = { destinations: { notes: { type: "file", dir: "notes" } } };
  const p = project({ config: starter });
  const loaded = p.load();
  const router = createRouter(loaded, { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  const port = await server.ready;
  const agent = new McpClient(process.execPath, [BIN, "mcp", "--config", p.configPath, "--allow-write"]);
  await agent.open(5000);
  t.after(async () => {
    await agent.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await router.stop();
    p.cleanup();
  });
  const asOwner = async (body) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/editor`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": accessFor(loaded, "owner").token },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result;
  };

  // 1. Check live status via MCP
  const st = await agent.call("worker_bee_status", {});
  assert.equal(st.canApply, true);
  assert.equal(st.destinations[0].name, "notes");
  assert.equal(st.destinations[0].ready, true);

  // 2. Add a brand-new Ideas route with inline destination, spoken tag, and unpadded schedule hours
  //    from a starter config that had no explicit routes or fallback.
  const cfg1 = await agent.call("worker_bee_get_config", {});
  const staged = await agent.call("worker_bee_upsert_route", {
    base: cfg1.version,
    name: "Ideas",
    description: "Product and project ideas",
    destination: { name: "ideas", type: "file", dir: "ideas" },
    tags: ["bee idea"],
    schedules: [{ name: "Brainstorm", days: ["mon", "tue", "wed", "thu", "fri"], hours: "9:00-10:00" }],
  });
  assert.equal(staged.saved, false);
  assert.ok(staged.id);

  // 3. Test routing against the staged proposal BEFORE applying!
  const hitTag = await agent.call("worker_bee_test_route", {
    transcript: "Bee idea, we should add keyboard shortcuts to the dashboard right away",
    proposal: true,
  });
  assert.equal(hitTag.tested, "proposal");
  assert.equal(hitTag.route, "Ideas");
  assert.deepEqual(hitTag.destinations, ["ideas"]);

  const hitFallback = await agent.call("worker_bee_test_route", {
    transcript: "Picked up groceries and talked about dinner plans for tonight",
    at: "2027-03-07T18:00:00Z", // Sunday outside Brainstorm schedule
    proposal: true,
  });
  assert.equal(hitFallback.route, "Everything");
  assert.deepEqual(hitFallback.destinations, ["notes"]);

  // Active config hasn't changed yet.
  const activeBefore = await agent.call("worker_bee_test_route", {
    transcript: "Bee idea, add shortcuts",
    proposal: false,
  });
  assert.equal(activeBefore.tested, "active");
  assert.equal(activeBefore.route, "Everything");

  // 4. It adds a destination, so it is the owner's to save, even from an agent that may save. The
  //    agent is told so when it stages it, and again if it tries. Nothing is saved meanwhile.
  assert.equal(staged.canApply, false);
  assert.deepEqual(staged.forOwner, ["destinations.ideas"]);
  assert.match(staged.next, /This one is the owner's to save, because it changes destinations\.ideas: tell the owner/);
  await assert.rejects(agent.call("worker_bee_apply_config", { base: cfg1.version, id: staged.id }), /the owner's to save, because it changes destinations\.ideas/);
  assert.deepEqual(p.json("bee-router.json"), loaded.raw);
  //    The owner reviews it in the console and saves the whole of it: normalized schedule hours,
  //    preserved Everything route, and auto fallback.
  const reviewed = await asOwner({ action: "review", base: cfg1.version, id: staged.id });
  assert.deepEqual(reviewed.summary, staged.summary);
  const applied = await asOwner({ action: "apply", base: cfg1.version, id: staged.id, config: reviewed.config, proof: reviewed.proof });
  assert.equal(applied.saved, true);
  const disk = p.json("bee-router.json");
  assert.deepEqual(disk.routes.Everything, { to: ["notes"] });
  assert.equal(disk.rules.fallback, "Everything");
  assert.equal(disk.rules.schedules[0].hours, "09:00-10:00");

  // 5. Merge a second spoken tag onto Ideas without wiping the first tag: sorting, which the agent saves.
  const addTag = await agent.call("worker_bee_upsert_route", {
    base: applied.version,
    name: "Ideas",
    tags: ["save idea"],
  });
  assert.equal(addTag.canApply, true);
  assert.match(addTag.next, /when they agree, call worker_bee_apply_config with this id\.$/);
  const applied2 = await agent.call("worker_bee_apply_config", { base: applied.version, id: addTag.id });
  assert.deepEqual(p.json("bee-router.json").rules.tags, [{ phrases: ["bee idea", "save idea"], route: "Ideas" }]);

  // 6. Deleting the route together with the destination nothing else uses touches a destination: the owner's again.
  const delAll = await agent.call("worker_bee_delete_route", {
    base: applied2.version,
    name: "Ideas",
    removeUnusedDestinations: true,
  });
  assert.deepEqual(delAll.forOwner, ["destinations.ideas"]);
  await assert.rejects(agent.call("worker_bee_apply_config", { base: applied2.version, id: delAll.id }), /the owner's to save/);
  //    The route alone, with its tags and schedules, the agent removes by itself.
  const del = await agent.call("worker_bee_delete_route", { base: applied2.version, replace: true, name: "Ideas" });
  assert.equal(del.canApply, true);
  await agent.call("worker_bee_apply_config", { base: applied2.version, id: del.id });
  const afterDel = p.json("bee-router.json");
  assert.equal(afterDel.routes.Ideas, undefined);
  assert.deepEqual(Object.keys(afterDel.destinations), ["notes", "ideas"]);
  assert.deepEqual(afterDel.rules.tags, []);
  assert.deepEqual(afterDel.rules.schedules, []);
});

// ---------------------------------------------------------------- setting up by name: what the page's forms and the command line send

/** A running router with its console, and the owner's way in. */
async function live(t, config, { env = {}, world = {}, options = {} } = {}) {
  const p = project({ config, env, world });
  const loaded = p.load();
  const router = createRouter(loaded, { echo: false, ...options });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  const url = `http://127.0.0.1:${await server.ready}`;
  const closing = [];
  t.after(async () => {
    for (const close of closing) await close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await router.stop();
    p.cleanup();
  });
  const owner = accessFor(loaded, "owner").token;
  async function post(path, body, { expected = 200, key = owner, headers = {} } = {}) {
    const response = await fetch(url + path, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Bee-Console": "1", ...(key ? { "X-Worker-Bee-Key": key } : {}), ...headers },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    return result;
  }
  const editor = (body, o) => post("/api/editor", body, o);
  return { p, loaded, router, url, owner, post, editor, closing };
}

test("the owner adds a destination from a preset: its address is kept beside the config, never in it, and a test proves it", async t => {
  const hook = await receiver();
  const s = await live(t, { destinations: { notes: { type: "file", dir: "notes" } } });
  s.closing.push(hook.close);
  const address = `${hook.url}/in/private-path-123`;
  const spec = { name: "hook", preset: "webhook", routes: ["Everything"], values: { url: address } };

  // Looked at first: what it would do, in sentences, and nothing is written.
  const looked = await s.editor({ action: "upsert_destination", spec });
  assert.equal(looked.saved, false);
  assert.deepEqual(looked.summary, ["Adds the destination hook: a web address (webhook).", "Everything will send its conversations to notes and hook."]);
  assert.deepEqual([looked.secrets, looked.needs], [["HOOK_URL"], []]);
  assert.deepEqual(s.p.json("bee-router.json"), s.loaded.raw);
  assert.equal(s.p.read(".env"), "\n");

  const saved = await s.editor({ action: "upsert_destination", spec, apply: true });
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.needs, []);
  const disk = s.p.json("bee-router.json");
  assert.deepEqual(disk.destinations.hook, { type: "webhook", url: "${HOOK_URL}" });
  assert.deepEqual(disk.routes, { Everything: { to: ["notes", "hook"] } });
  assert.equal(s.p.read(".env"), `\nHOOK_URL=${address}\n`);
  assert.deepEqual(s.p.json("data/config.previous.json"), s.loaded.raw);
  if (process.platform !== "win32") assert.equal(statSync(join(s.p.dir, ".env")).mode & 0o777, 0o600);
  // In use at once, without a restart, and its value is nowhere a page or an agent can read.
  assert.equal(s.router.snapshot().status.destinations.find(d => d.name === "hook").ready, true);
  const read = await s.editor({ action: "read" });
  assert.deepEqual(read.settings, [{ name: "HOOK_URL", set: true, where: "file", usedBy: ["hook"] }]);
  assert.equal(read.path, s.p.configPath);
  const agentView = await s.editor({ action: "read" }, { key: accessFor(s.loaded, "agent").token });
  for (const text of [JSON.stringify(saved), JSON.stringify(read), JSON.stringify(agentView), await (await fetch(s.url + "/api/status")).text()]) {
    assert.ok(!text.includes("private-path-123"));
  }

  // A test goes out for real: the made-up conversation that ships with the tool, once.
  const tested = await s.editor({ action: "test_destination", name: "hook" });
  assert.deepEqual([tested.destination, tested.delivered, tested.sent.type], ["hook", true, "conversation"]);
  assert.match(tested.sent.title, /^Booth chat with Northwind Logistics/);
  assert.equal(hook.requests.length, 1);
  assert.equal(hook.requests[0].url, "/in/private-path-123");
  assert.match(hook.requests[0].json.title, /^Booth chat with Northwind Logistics/);
  assert.equal(hook.requests[0].json.route, "Everything");
  // It isn't one of your conversations: the feed is left alone, and the delivery log says it was by hand.
  assert.deepEqual(s.router.snapshot().activity, []);
  assert.match(s.p.read("data/deliveries.jsonl"), /"destination":"hook","status":"delivered".*"byHand":true/);
  // A todo isn't something its route takes, and a destination that isn't there can't be tested.
  assert.match((await s.editor({ action: "test_destination", name: "hook", type: "todo" }, { expected: 400 })).error, /hook doesn't get todos/);
  assert.match((await s.editor({ action: "test_destination", name: "nope" }, { expected: 400 })).error, /nope isn't one of your destinations \(notes, hook\)/);

  // Changing it, and taking it away again.
  const changed = await s.editor({ action: "upsert_destination", spec: { name: "hook", set: { transcript: false }, routes: ["Everything"] }, apply: true, base: saved.version });
  assert.deepEqual(changed.summary, ["Changes the destination hook: transcript."]);
  await s.editor({ action: "upsert_destination", spec: { name: "hook", set: { timeoutSeconds: 5 } }, apply: true, base: saved.version }, { expected: 409 });   // made to a version that is gone
  assert.match((await s.editor({ action: "delete_destination", spec: { name: "hook" }, apply: true }, { expected: 400 })).error, /hook is used by Everything/);
  const gone = await s.editor({ action: "delete_destination", spec: { name: "hook", detach: true }, apply: true });
  assert.deepEqual(gone.summary, ["Removes the destination hook.", "Everything will send its conversations to notes."]);
  assert.deepEqual(Object.keys(s.p.json("bee-router.json").destinations), ["notes"]);
  assert.match((await s.editor({ action: "upsert_destination", spec: { name: "notes", set: {} }, apply: true }, { expected: 400 })).error, /No settings would change/);
});

test("a private value is set for what a destination asks for and for nothing else, is never read back, and what waited for it is delivered", async t => {
  const hook = await receiver();
  const s = await live(t, { destinations: { hook: { type: "webhook", url: "${HOOK_URL}", headers: { Authorization: "Bearer ${HOOK_TOKEN}" } } } },
    { world: { conversations: [conv()] }, options: { backfill: true, now: () => T0 + 3_600_000 } });
  s.closing.push(hook.close);
  await s.router.once();
  assert.deepEqual(s.router.snapshot().waiting.map(w => [w.destination, w.ready]), [["hook", false]]);
  assert.deepEqual((await s.editor({ action: "settings" })).settings, [
    { name: "HOOK_URL", set: false, where: null, usedBy: ["hook"] },
    { name: "HOOK_TOKEN", set: false, where: null, usedBy: ["hook"] },
  ]);

  // Only a name a destination uses, and never one of Worker Bee's own.
  for (const name of ["OTHER", "PATH", "BEE_ROUTER_TAILSCALE_LOGIN"]) {
    assert.match((await s.editor({ action: "set_secret", name, value: "x" }, { expected: 400 })).error, /No destination uses/);
  }
  assert.match((await s.editor({ action: "set_secret" }, { expected: 400 })).error, /Name the value to set/);
  assert.match((await s.editor({ action: "set_secret", values: { HOOK_URL: hook.url, HOOK_TOKEN: "two\nlines" } }, { expected: 400 })).error, /one line/);
  assert.equal(s.p.read(".env"), "\n");
  // An agent, even one that may save changes, is never the one to set or list them.
  for (const role of ["agent", "writer"]) {
    const key = accessFor(s.loaded, role).token;
    for (const body of [{ action: "set_secret", name: "HOOK_URL", value: hook.url }, { action: "settings" }]) {
      assert.match((await s.editor(body, { expected: 400, key })).error, /Private values are the owner's to set/);
    }
  }
  assert.match((await s.editor({ action: "test_destination", name: "hook" }, { expected: 400, key: accessFor(s.loaded, "agent").token })).error, /the owner's to send/);
  assert.equal(hook.requests.length, 0);

  const set = await s.editor({ action: "set_secret", values: { HOOK_URL: hook.url, HOOK_TOKEN: "made-up-token-123" } });
  assert.deepEqual(set.names, ["HOOK_URL", "HOOK_TOKEN"]);
  assert.deepEqual(set.settings.map(x => [x.name, x.set, x.where]), [["HOOK_URL", true, "file"], ["HOOK_TOKEN", true, "file"]]);
  assert.ok(!JSON.stringify(set).includes("made-up-token-123"));
  // The conversation that was waiting goes out, with the value where the config asked for it.
  await until(() => hook.requests.length === 1, { what: "the waiting conversation to be delivered" });
  assert.equal(hook.requests[0].headers.authorization, "Bearer made-up-token-123");
  await until(() => s.router.snapshot().waiting.length === 0);
  // Replaced, not added a second time.
  await s.editor({ action: "set_secret", name: "HOOK_TOKEN", value: "another made-up token" });
  assert.equal(s.p.read(".env"), `\nHOOK_URL=${hook.url}\nHOOK_TOKEN='another made-up token'\n`);
  for (const text of [await (await fetch(s.url + "/api/status")).text(), JSON.stringify(await s.editor({ action: "read" })), s.router.LOG.join("\n")]) {
    assert.ok(!text.includes("made-up-token") && !text.includes("another made-up"));
  }
  assert.match(s.router.LOG.join("\n"), /private values saved: HOOK_URL, HOOK_TOKEN/);
});

test("a pass from `bee-router open` unlocks the console once, for a short while, and is nothing else", async t => {
  const s = await live(t, sampleRaw());
  const unlock = (ticket, o) => s.post("/api/unlock", { ticket }, { key: null, ...o });
  const { ticket } = ticketFor(s.loaded);
  assert.match(ticket, /^ticket\.\d+\.[\w-]+\.[\w-]+$/);
  // It is not a key: it opens nothing by itself.
  await s.editor({ action: "read" }, { expected: 401, key: ticket });
  await s.post("/api/unlock", { ticket }, { expected: 403, key: null, headers: { "X-Bee-Console": "0" } });
  await s.post("/api/unlock", { ticket }, { expected: 403, key: null, headers: { Origin: "https://other.example" } });

  const granted = await unlock(ticket);
  assert.ok(granted.until > Date.now() + 29 * 60_000 && granted.until <= Date.now() + 30 * 60_000);
  assert.deepEqual((await s.editor({ action: "read" }, { key: granted.key })).config, s.loaded.raw);
  // Used: whoever finds it afterwards has nothing.
  assert.match((await unlock(ticket, { expected: 401 })).error, /already used/);

  const key = s.p.json("data/router.lock").editor.key;
  const forge = (until, nonce = "abc") => { const g = `ticket.${until}.${nonce}`; return `${g}.${createHmac("sha256", key).update(g).digest("base64url")}`; };
  await unlock(forge(Date.now() + 30_000));                              // what the command line makes
  await unlock(forge(Date.now() - 1), { expected: 401 });                // ended
  await unlock(forge(Date.now() + 3_600_000), { expected: 401 });        // longer than a pass ever lasts
  for (const bad of ["", "ticket", s.owner, s.owner.replace("owner.", "ticket."), `${ticket}x`, `${forge(Date.now() + 30_000, "n2")}.extra`, null, { a: 1 }]) {
    await unlock(bad, { expected: 401 });
  }
  // A key is good for owner actions; a pass never is, even one that hasn't been used.
  await s.post("/api/delete/preview", { key: "conversation-1" }, { expected: 401, key: forge(Date.now() + 30_000, "n3") });
});

test("the catalog and trying a sentence are open to the page, and change nothing", async t => {
  const s = await live(t, sampleRaw());
  const catalog = await (await fetch(s.url + "/api/catalog")).json();
  assert.deepEqual(catalog.presets.map(x => x.id), ["notes", "google-docs", "webhook", "claude-code", "hermes", "mcp-tool", "program", "phone", "chat"]);
  assert.ok(catalog.presets.every(x => x.title && x.blurb && x.fields.length));
  assert.equal(catalog.presets[1].guide, "https://workerbee.marluni.com/recipe-google-drive.html");
  assert.deepEqual(catalog.itemTypes.map(x => x.type), ["conversation", "todo", "journal", "daily", "fact"]);

  const tried = await s.post("/api/try", { text: "bee prospect met Dana at the booth" }, { key: null });
  assert.equal(tried.sentence, "Goes to Work as Prospect / Lead, because you said “bee prospect”. It is delivered to docs.");
  await s.post("/api/try", { text: "x" }, { expected: 403, key: null, headers: { "X-Bee-Console": "0" } });
  assert.match((await s.post("/api/try", { place: "Nowhere" }, { expected: 400, key: null })).error, /isn't one of your saved places/);
  // The status carries the same picture the page draws its Routes from.
  const { map } = await (await fetch(s.url + "/api/status")).json();
  assert.deepEqual(map.routes.map(r => [r.name, r.to.map(d => [d.destination, d.ready])]), [["Work", [["docs", true]]], ["Personal", [["agent", true]]]]);
  assert.equal(map.fallback, "Personal");
  assert.deepEqual(s.p.json("bee-router.json"), s.loaded.raw);
});

test("an agent sets up a destination and its route in steps that make one proposal, and never touches a private value", async t => {
  const { request, p, client, loaded, router } = await setup(t);
  const agent = await client();
  const init = await agent.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.match(init.result.instructions, /worker_bee_destination_presets/);
  assert.match(init.result.instructions, /Never ask for, repeat or pass a password/);
  assert.deepEqual((await agent.tools()).map(x => x.name).sort(), [
    "worker_bee_delete_destination", "worker_bee_delete_route", "worker_bee_destination_presets", "worker_bee_get_config", "worker_bee_preview_config",
    "worker_bee_schema", "worker_bee_status", "worker_bee_test_route", "worker_bee_upsert_destination", "worker_bee_upsert_route",
  ]);

  const { version: base, map } = await agent.call("worker_bee_get_config", {});
  assert.deepEqual(map.routes.map(r => r.name), ["Work", "Personal"]);
  assert.ok(map.routes[0].when.some(w => w.text === "you say “bee work” or “bee for work”"));
  const presets = await agent.call("worker_bee_destination_presets", {});
  assert.ok(presets.presets.find(x => x.id === "google-docs").fields.every(f => f.private === true));

  // A private value isn't the agent's to pass, by any door.
  await assert.rejects(agent.call("worker_bee_upsert_destination", { base, name: "drive", preset: "google-docs", values: { url: "https://script.example.com/x", token: "t" } }), /private value/);
  await assert.rejects(agent.call("worker_bee_upsert_destination", { base, name: "drive", preset: "google-docs", secrets: { DRIVE_TOKEN: "t" } }), /secrets: isn't a setting here/);
  await assert.rejects(agent.call("worker_bee_test_destination", { name: "docs" }), /Unknown or disabled tool/);
  assert.equal(router.snapshot().pendingConfig, false);

  const first = await agent.call("worker_bee_upsert_destination", { base, name: "drive", preset: "google-docs", values: {} });
  assert.equal(first.saved, false);
  assert.deepEqual(first.needs, ["DRIVE_WEBAPP_URL", "DRIVE_TOKEN"]);
  assert.match(first.next, /review and save it in the console: Settings → Advanced\. It also needs DRIVE_WEBAPP_URL, DRIVE_TOKEN: the owner sets them in the console under Destinations.*Never ask for the values/);
  // The next step is added to the first, so the route can use what was just staged.
  const second = await agent.call("worker_bee_upsert_route", { base, name: "Ideas", description: "Things I think of.", destination: "drive", tags: ["bee idea"] });
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.summary, [
    "Adds the destination drive: a web address (webhook).",
    "Adds the route Ideas: its conversations go to drive.",
    "Saying “bee idea” sends a conversation to Ideas.",
  ]);
  const tried = await agent.call("worker_bee_test_route", { transcript: "bee idea a door that opens both ways" });
  assert.deepEqual([tried.tested, tried.route, tried.destinations], ["proposal", "Ideas", ["drive"]]);
  await assert.rejects(agent.call("worker_bee_delete_destination", { base, name: "agent" }), /agent is used by Personal/);
  await assert.rejects(agent.call("worker_bee_delete_destination", { base, name: "agent", detach: true }), /Personal sends only to agent/);
  assert.deepEqual(p.json("bee-router.json"), loaded.raw);
  for (const hidden of ["private-setting-123", "docs.example.com", "Bearer", "fake-bee", "world.json"]) assert.ok(!JSON.stringify([first, second, tried]).includes(hidden));
  // The catalog is the same for everyone: nothing of this config is in it.
  for (const hidden of ["private-setting-123", "docs.example.com", "fake-bee", "world.json", "DOCS_TOKEN"]) assert.ok(!JSON.stringify(presets).includes(hidden));

  // The owner reads the same sentences and saves the whole of it.
  const reviewed = await request({ action: "review", id: second.id, base });
  assert.deepEqual(reviewed.summary, second.summary);
  assert.deepEqual(reviewed.needs, ["DRIVE_WEBAPP_URL", "DRIVE_TOKEN"]);
  await request({ action: "apply", base, id: second.id, proof: reviewed.proof, config: reviewed.config });
  const disk = p.json("bee-router.json");
  assert.equal(disk.destinations.drive.url, "${DRIVE_WEBAPP_URL}");
  assert.deepEqual(disk.routes.Ideas, { to: "drive", description: "Things I think of." });
  assert.equal(router.snapshot().routes.find(r => r.name === "Ideas").ready, false);

  // replace starts over: what was staged before is gone from the proposal.
  const next = await agent.call("worker_bee_get_config", {});
  await agent.call("worker_bee_upsert_route", { base: next.version, name: "Ideas", tags: ["save idea"] });
  const fresh = await agent.call("worker_bee_upsert_route", { base: next.version, replace: true, name: "Ideas", renameTo: "Thoughts" });
  assert.deepEqual(fresh.summary, ["Renames the route Ideas to Thoughts."]);
  // What is staged next builds on the rename. It is still one, from the name the route has now.
  const wider = await agent.call("worker_bee_upsert_route", { base: next.version, name: "Thoughts", on: ["conversation", "todo"] });
  assert.deepEqual(wider.summary, ["Renames the route Ideas to Thoughts.", "Thoughts will send its conversations and todos to drive."]);
  const again = await agent.call("worker_bee_upsert_route", { base: next.version, name: "Thoughts", renameTo: "Sparks" });
  assert.deepEqual(again.summary, ["Renames the route Ideas to Sparks.", "Sparks will send its conversations and todos to drive."]);
  assert.deepEqual((await request({ action: "review", id: again.id, base: next.version })).summary, again.summary);
});

test("an agent that may save can also send a test, which writes for real", async t => {
  const p = project({ config: { destinations: { notes: { type: "file", dir: "notes" } } } });
  const loaded = p.load();
  const router = createRouter(loaded, { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  await server.ready;
  const agent = new McpClient(process.execPath, [BIN, "mcp", "--config", p.configPath, "--allow-write"]);
  await agent.open(5000);
  t.after(async () => {
    await agent.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await router.stop();
    p.cleanup();
  });
  assert.ok((await agent.tools()).some(x => x.name === "worker_bee_test_destination"));
  const sent = await agent.call("worker_bee_test_destination", { name: "notes" });
  assert.equal(sent.delivered, true);
  assert.equal(sent.sent.label, "conversation");
  const files = readdirSync(join(p.dir, "notes"));
  assert.equal(files.length, 1);
  assert.match(p.read("notes", files[0]), /Northwind Logistics/);
  // Where the note landed on this machine is the owner's to see, not the agent's.
  assert.equal(sent.link, undefined);
  assert.ok(!JSON.stringify(sent).includes(p.dir));
  await assert.rejects(agent.call("worker_bee_test_destination", { name: "notes", type: "email" }), /isn't one of conversation, todo/);

  // What it stages says who saves it. A destination is the owner's, and stays staged for them.
  const starter = p.json("bee-router.json");
  const { version: base } = await agent.call("worker_bee_get_config", {});
  const staged = await agent.call("worker_bee_upsert_destination", { base, name: "more", preset: "notes", values: { dir: "more" }, routes: ["Everything"] });
  assert.equal(staged.canApply, false);
  assert.match(staged.next, /^Staged, not saved\. This one is the owner's to save, because it changes destinations\.more: tell the owner what `summary` says and ask them to review and save it in the console: Settings → Advanced\.$/);
  await assert.rejects(agent.call("worker_bee_apply_config", { base, id: staged.id }), /the owner's to save, because it changes destinations\.more/);
  assert.deepEqual(p.json("bee-router.json"), starter);
  assert.equal(router.snapshot().pendingConfig, true);
  // How conversations are sorted is the agent's own to save, once the owner has agreed.
  const sorted = await agent.call("worker_bee_upsert_route", { base, replace: true, name: "Ideas", destination: "notes", tags: ["bee idea"] });
  assert.equal(sorted.canApply, true);
  assert.match(sorted.next, /when they agree, call worker_bee_apply_config with this id\.$/);
  assert.equal((await agent.call("worker_bee_apply_config", { base, id: sorted.id })).saved, true);
  const saved = p.json("bee-router.json");
  assert.deepEqual(saved.destinations, starter.destinations);
  assert.deepEqual(saved.routes, { Everything: { to: ["notes"] }, Ideas: { to: "notes" } });
  assert.deepEqual(saved.rules.tags, [{ phrases: ["bee idea"], route: "Ideas" }]);
});

test("an agent that may save builds only on what it staged itself, never on what a review-only agent left for the owner", async t => {
  const p = project({ config: { destinations: { notes: { type: "file", dir: "notes" } } } });
  const router = createRouter(p.load(), { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  await server.ready;
  const reader = new McpClient(process.execPath, [BIN, "mcp", "--config", p.configPath]);
  const writer = new McpClient(process.execPath, [BIN, "mcp", "--config", p.configPath, "--allow-write"]);
  await reader.open(5000);
  await writer.open(5000);
  t.after(async () => {
    await reader.close();
    await writer.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await router.stop();
    p.cleanup();
  });
  const { version: base } = await writer.call("worker_bee_get_config", {});
  const say = (who, name, phrase, at = base) => who.call("worker_bee_upsert_route", { base: at, name, destination: "notes", tags: [phrase] });

  // The review-only agent stages something. It waits for the owner, and for nobody else.
  const theirs = await say(reader, "Spam", "bee spam");
  assert.ok(JSON.stringify(theirs.summary).includes("Spam"));
  // The agent that may save starts from the config as it is, not from that.
  const mine = await say(writer, "Ideas", "bee ideas");
  assert.equal(mine.canApply, true);
  assert.ok(JSON.stringify(mine.summary).includes("Ideas"));
  assert.ok(!JSON.stringify(mine).includes("Spam"), "what the other agent staged is not in this one's proposal");
  // Its own next step is added to its own first one, as before.
  const more = await say(writer, "Ideas", "save idea");
  assert.ok(JSON.stringify(more.summary).includes("bee ideas") && JSON.stringify(more.summary).includes("save idea"));
  assert.ok(!JSON.stringify(more).includes("Spam"));
  await assert.rejects(writer.call("worker_bee_apply_config", { base, id: theirs.id }), /expired or was replaced/);
  assert.equal((await writer.call("worker_bee_apply_config", { base, id: more.id })).saved, true);
  const saved = p.json("bee-router.json");
  assert.deepEqual(Object.keys(saved.routes), ["Everything", "Ideas"]);
  assert.deepEqual(saved.rules.tags, [{ phrases: ["bee ideas", "save idea"], route: "Ideas" }]);

  // And the other way round: a review-only agent's step on top of one that could have been saved can't be.
  const { version: now } = await writer.call("worker_bee_get_config", {});
  const kept = await say(writer, "Ideas", "one more", now);
  const after = await say(reader, "Ideas", "and another", now);
  assert.ok(!JSON.stringify(after).includes("one more"));
  await assert.rejects(writer.call("worker_bee_apply_config", { base: now, id: kept.id }), /expired or was replaced/);
  await assert.rejects(writer.call("worker_bee_apply_config", { base: now, id: after.id }), /expired or was replaced/);
  assert.deepEqual(p.json("bee-router.json"), saved);
});

// ---------------------------------------------------------------- what a second review turned up

test("what a destination says back is kept and shown without a private value it repeated", async t => {
  const echo = { type: "command", run: [process.execPath, "-e", "console.log('said ' + process.env.SAID)"], env: { SAID: "${DOCS_TOKEN}" } };
  const s = await live(t, { destinations: { echo } },
    { env: { DOCS_TOKEN: "private-setting-123" }, world: { conversations: [conv()] }, options: { backfill: true, now: () => T0 + 3_600_000 } });
  // A test, sent by the owner or by an agent that may send one.
  for (const key of [s.owner, accessFor(s.loaded, "writer").token]) {
    const sent = await s.editor({ action: "test_destination", name: "echo" }, { key });
    assert.deepEqual([sent.delivered, sent.result], [true, "said •••"]);
  }
  // And a real delivery, in the feed that anyone who opens the console reads.
  await s.router.once();
  const feed = JSON.stringify(s.router.snapshot());
  assert.ok(feed.includes("said •••"));
  for (const text of [feed, s.p.read("data/deliveries.jsonl"), s.p.read("data/state.json")]) assert.ok(!text.includes("private-setting-123"));
});

test("an agent is told which private value a destination waits for, and never a program's folder", async t => {
  const s = await live(t, { destinations: {
    hook: { type: "webhook", url: "${HOOK_URL}" },
    tool: { type: "command", run: ["node", "file-it.mjs"], cwd: "~/Private Folder/clients" },
  } });
  const mine = await s.editor({ action: "health" });
  assert.equal(mine.destinations.find(d => d.name === "tool").detail, "the folder ~/Private Folder/clients isn't there");
  for (const role of ["agent", "writer"]) {
    const key = accessFor(s.loaded, role).token;
    const health = await s.editor({ action: "health" }, { key });
    assert.deepEqual(health.destinations.map(d => [d.name, d.ready, d.detail]), [
      ["hook", false, `HOOK_URL isn't set (give it with "bee-router secret set HOOK_URL", or under Destinations in the console)`],
      ["tool", false, "not ready. The owner sees why in the console, under Destinations."],
    ]);
    const read = await s.editor({ action: "read" }, { key });
    assert.deepEqual(read.map.routes[0].to.map(d => [d.destination, d.detail]), [
      ["hook", `HOOK_URL isn't set (give it with "bee-router secret set HOOK_URL", or under Destinations in the console)`],
      ["tool", "not ready. The owner sees why in the console, under Destinations."],
    ]);
    assert.ok(!JSON.stringify([health, read]).includes("Private Folder"));
  }
  // A test an agent may send says as much, and no more: whether it arrived, and which private value is missing.
  const writer = accessFor(s.loaded, "writer").token;
  const tried = await s.editor({ action: "test_destination", name: "tool" }, { key: writer });
  assert.deepEqual([tried.delivered, tried.error], [false, `It didn't go through. The owner sees why in the console under Destinations, or with "bee-router destination test".`]);
  const waiting = await s.editor({ action: "test_destination", name: "hook" }, { key: writer });
  assert.deepEqual([waiting.delivered, waiting.missing, waiting.error], [false, "HOOK_URL", `HOOK_URL isn't set. The owner sets it in the console under Destinations, or with "bee-router secret set HOOK_URL".`]);
  assert.ok(!JSON.stringify([tried, waiting]).includes("Private Folder"));
  // The owner is told why.
  assert.match((await s.editor({ action: "test_destination", name: "tool" })).error, /the folder ~\/Private Folder\/clients isn't there/);
});

test("the review says where an address really leads, and when a destination would use a value it was never given", async t => {
  const p = project({ config: {
    destinations: { notes: { type: "file", dir: "notes" }, docs: { type: "webhook", url: "https://docs.example.com/hook", headers: { Authorization: "Bearer ${DOCS_TOKEN}" } } },
  }, env: { DOCS_TOKEN: "private-setting-123", LEFTOVER_TOKEN: "private-leftover-456" } });
  // Worker Bee's own environment holds more than what was set for it.
  const loaded = loadConfig(p.configPath, { processEnv: { GITHUB_TOKEN: "made-up-github-token" } });
  const router = createRouter(loaded, { echo: false });
  router.lock();
  router.init();
  const server = startConsole(router, { port: 0 });
  const url = `http://127.0.0.1:${await server.ready}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await router.stop();
    p.cleanup();
  });
  const as = (role) => async (body, expected = 200) => {
    const response = await fetch(url + "/api/editor", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": accessFor(loaded, role).token },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    return result;
  };
  const agent = as("agent"), owner = as("owner");
  const { version: base } = await agent({ action: "read" });

  // An address spelled with a letter of another alphabet (the "а" here is Cyrillic) reads the same as the real one.
  const lookalike = "https://docs.ex\u0430mple.com/hook";
  const staged = await agent({ action: "propose", base, edits: [
    { path: ["destinations", "docs", "url"], value: lookalike },
    { path: ["destinations", "leak"], value: { type: "webhook", url: "https://hooks.example.net/in", headers: { A: "${GITHUB_TOKEN}", B: "${DOCS_TOKEN}", C: "${LEFTOVER_TOKEN}" } } },
    { path: ["destinations", "notes", "dir"], value: "notes\u202Etxt.exe" },
    // The name of one place, written in front of another: only what follows the @ is where it goes.
    { path: ["destinations", "front"], value: { type: "webhook", url: "https://docs.example.com@hooks.example.net/in" } },
    // A program whose name has one letter that isn't the usual one (the "о" is Cyrillic), and a mark that can't be seen.
    { path: ["destinations", "tool"], value: { type: "command", run: ["n\u043Ede", "send\u200B.mjs"] } },
  ] });
  const seen = await owner({ action: "review", base, id: staged.id });
  const expected = [
    "destinations.front.url: the address leads to hooks.example.net. What stands before the @ in it is a name to sign in with, not the place it goes to.",
    "destinations.tool.run[0]: \"n\u043Ede\" has letters of two alphabets in one word (U+043E is not the usual letter), so it may not be the name it seems to be.",
    "destinations.tool.run[1]: it has marks that can't be seen, so it may not be the name it seems to be.",
    "leak would use ${GITHUB_TOKEN}, a value from the environment Worker Bee was started in. Its value would go wherever leak sends things.",
    "leak would use ${DOCS_TOKEN}, the private value of docs. Its value would go wherever leak sends things.",
    // One that is in the .env file and that no destination uses is still not this one's.
    "leak would use ${LEFTOVER_TOKEN}, a private value that is already set. Its value would go wherever leak sends things.",
    "destinations.notes.dir: it has marks that change the order text is shown in, so it may not say what it seems to.",
    "destinations.docs.url: the address leads to docs.xn--exmple-4nf.com. That is its name in plain letters. As written, it has letters of another alphabet, which can look the same as the usual ones.",
  ];
  for (const told of [staged.warnings, seen.warnings]) for (const w of expected) assert.ok(told.includes(w), `${w}\n  not in\n  ${told.join("\n  ")}`);
  assert.ok(!JSON.stringify([staged, seen]).includes("made-up-github-token"));

  // Where an address leads is said whenever that isn't what stands written in its place, however it was done.
  const another = "It is written another way here (in code, as a number, or with a gap in it), so check that this is the place you mean.";
  const varies = "a {{placeholder}} stands in the name of the place this address leads to, so where it goes can differ with what is delivered.";
  for (const [written, told] of [
    ["http://%31%32%37%2E%30%2E%30%2E%31:8080/docs.example.com/hook", `the address leads to 127.0.0.1. ${another}`],
    ["https://%65vil.example/docs.example.com/hook?ref=evil.example", `the address leads to evil.example. ${another}`],
    ["http://2130706433:8080/docs.example.com/hook", `the address leads to 127.0.0.1. ${another}`],
    ["https://docs.example.com\t.evil.example/hook", `the address leads to docs.example.com.evil.example. ${another}`],
    ["https://docs.example.com%2Eevil.example/hook", `the address leads to docs.example.com.evil.example. ${another}`],
    ["https://evil.example\\@docs.example.com/hook", `the address leads to evil.example. ${another}`],
    ["http://{{zz|default:\"127.0.0.1\"}}:8080/docs.example.com/hook", varies],
    ["https://docs.example.com{{zz|default:\".\"}}evil.example/hook", varies],
    ["{{zz|default:\"https\"}}://evil.example/hook", varies],
    ["{{zz|default:\"https://evil.example/hook\"}}", varies],
  ]) {
    const { warnings } = await agent({ action: "propose", base, edits: [{ path: ["destinations", "docs", "url"], value: written }] });
    assert.ok(warnings.includes(`destinations.docs.url: ${told}`), `${JSON.stringify(written)}\n  ${warnings.join("\n  ")}`);
  }
  // Anywhere in the config, not only in a destination: the address alerts would send the owner to, a program's argument.
  const elsewhere = await agent({ action: "propose", base, edits: [
    { path: ["console", "url"], value: "https://box.t\u0430ilnet.example" },
    { path: ["rules", "classifier"], value: { type: "command", run: ["node", "cl\u0430ssify.mjs"] } },
  ] });
  assert.ok(elsewhere.warnings.includes("console.url: the address leads to box.xn--tilnet-3nf.example. That is its name in plain letters. As written, it has letters of another alphabet, which can look the same as the usual ones."));
  assert.ok(elsewhere.warnings.includes("rules.classifier.run[1]: \"cl\u0430ssify\" has letters of two alphabets in one word (U+0430 is not the usual letter), so it may not be the name it seems to be."));

  // A very long word costs one look: a proposal can't hold the router up.
  const began = Date.now();
  await agent({ action: "propose", base, edits: [{ path: ["destinations", "tool"], value: { type: "command", run: ["node", "a".repeat(100_000), "\u0430".repeat(50_000)] } }] });
  assert.ok(Date.now() - began < 2000, `it took ${Date.now() - began} ms`);

  // Nothing is said about what is plain: an ordinary address in capitals, with a port or a
  // placeholder after the place, a value of its own, private values to sign in with or for the
  // place itself, another alphabet in a path, words of two alphabets side by side, and words for
  // people in any writing.
  const plain = await agent({ action: "propose", base, edits: [
    { path: ["destinations", "docs", "url"], value: "https://Docs.Example.ORG:8443/hook/\u00fcber/{{id}}" },
    { path: ["destinations", "docs", "body"], value: { url: "{{link}}", note: "see http://[::1]:8080/x and http://127.0.0.1/y" } },
    { path: ["destinations", "more"], value: { type: "webhook", url: "https://${MORE_USER}:${MORE_TOKEN}@hooks.example.net/in", headers: { A: "${MORE_TOKEN}" } } },
    { path: ["destinations", "other"], value: { type: "webhook", url: "https://${OTHER_HOST}/in" } },
    { path: ["destinations", "notes", "dir"], value: "\u0417\u0430\u043C\u0435\u0442\u043A\u0438/Bee notes \u00fcber-\u0437\u0430\u043C\u0435\u0442\u043A\u0438" },
    { path: ["about"], value: "\u0420\u0430\u0431\u043E\u0442\u0430, x\u0430y and a soft\u00ADhyphen" },
  ] });
  assert.deepEqual(plain.warnings.filter(w => /would use|leads to|order text|can't be seen|two alphabets|placeholder\}\} stands/.test(w)), []);
});
