import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { createRouter } from "../src/router.mjs";
import { startConsole } from "../src/console.mjs";
import { accessFor } from "../src/editor.mjs";
import { McpClient } from "../src/destinations/mcp.mjs";
import { BIN, project, sampleRaw, join, writeFileSync } from "../test-support/helpers.mjs";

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
  assert.equal((await agent.tools()).length, 3);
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

test("trusted stdio can only commit a current writable proposal, preserving unchanged fields", async t => {
  const { client, p, loaded, router } = await setup(t);
  const agent = await client(true);
  const reader = await client();
  const { version: base } = await agent.call("worker_bee_get_config", {});
  const preview = edits => agent.call("worker_bee_preview_config", { base, edits });
  const apply = id => agent.call("worker_bee_apply_config", { base, id });
  assert.equal((await agent.tools()).length, 4);
  for (const path of [["__proto__", "x"], ["rules", "tags", "0"], ["unknown"], ["constructor"]]) {
    await assert.rejects(preview([{ path, value: 1 }]));
  }
  const edits = [
    { path: ["destinations", "docs", "transcript"], value: false },
    { path: ["rules", "fallback"], value: null },
    { path: ["kinds", "memo"], remove: true },
  ];
  const proposal = await reader.call("worker_bee_preview_config", { base, edits });
  await assert.rejects(apply(proposal.id), /expired or was replaced/);
  const earlier = await preview(edits);
  const next = await preview(edits);
  await assert.rejects(apply(earlier.id), /expired or was replaced/);
  assert.equal((await apply(next.id)).saved, true);
  const saved = p.json("bee-router.json");
  assert.equal(saved.destinations.docs.transcript, false);
  assert.equal(saved.rules.fallback, null);
  assert.equal(saved.kinds.memo, undefined);
  assert.deepEqual(saved.destinations.docs.headers, loaded.raw.destinations.docs.headers);
  assert.equal(router.snapshot().pendingConfig, false);
  await assert.rejects(apply(next.id), /changed/);
});
