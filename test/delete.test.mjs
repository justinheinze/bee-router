// Deleting routed copies of an item: adapters, router tombstones, Tailscale/owner console gating, and CLI.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createServer, request as httpRequest } from "node:http";
import { loadConfig } from "../src/config.mjs";
import { createRouter } from "../src/router.mjs";
import { startConsole } from "../src/console.mjs";
import { adapterFor } from "../src/destinations/index.mjs";
import { conversationEnvelope } from "../src/envelope.mjs";
import { main } from "../src/cli.mjs";
import { tmp, FAKE_BEE, FAKE_MCP, FIX, conv } from "../test-support/helpers.mjs";
const ECHO = join(FIX, "echo.mjs");

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

test("file adapter deletes its written file, tolerates already-gone, and refuses paths outside dir", async () => {
  const dir = tmp("del-file-");
  try {
    const file = adapterFor("file");
    const d = { name: "notes", type: "file", dir: "notes" };
    const ctx = { configDir: dir, env: () => null, secrets: new Set() };
    const env = conversationEnvelope(conv({ id: 42, short_summary: "Private note" }), { route: "Personal", why: "test" }, { timeZone: "America/Chicago", kinds: {} }, { destination: "notes" });
    const out = await file.deliver(d, env, ctx);
    assert.ok(existsSync(out.link));

    const removed = await file.remove(d, { link: out.link }, ctx);
    assert.equal(removed.removed, true);
    assert.ok(!existsSync(out.link));

    const again = await file.remove(d, { link: out.link }, ctx);
    assert.equal(again.removed, true);
    assert.match(again.detail, /already gone/);

    const outside = join(dir, "secret.txt");
    writeFileSync(outside, "keep");
    await assert.rejects(() => file.remove(d, { link: outside }, ctx), /refuses to delete/);
    assert.ok(existsSync(outside));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("webhook, mcp, and command adapters run configured delete handlers with ref and link", async () => {
  const dir = tmp("del-adapters-");
  const seen = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, msg: "trashed" }));
    });
  });
  const port = await listen(srv);
  try {
    const ctx = { configDir: dir, env: (k) => (k === "TOK" ? "secret-tok" : null), secrets: new Set(), version: "test" };

    // Webhook POST with body
    const wh = adapterFor("webhook");
    const wd = {
      name: "drive", type: "webhook", url: `http://127.0.0.1:${port}/drive`,
      response: { ok: "ok", result: "msg" },
      delete: { body: { delete: true, token: "${TOK}", id: "{{id}}", doc: "{{ref.docId}}" } },
    };
    assert.equal(wh.canRemove(wd), true);
    const wr = await wh.remove(wd, { key: "conversation-9", type: "conversation", id: "9", ref: { docId: "abc" } }, ctx);
    assert.equal(wr.removed, true);
    assert.equal(wr.detail, "trashed");
    assert.deepEqual(JSON.parse(seen[0].body), { delete: true, token: "secret-tok", id: "9", doc: "abc" });

    // Webhook REST DELETE without body
    const wd2 = {
      name: "api", type: "webhook", url: `http://127.0.0.1:${port}/items`,
      delete: { method: "DELETE", url: `http://127.0.0.1:${port}/items/{{ref.id}}` },
    };
    await wh.remove(wd2, { key: "todo-5", type: "todo", id: "5", ref: { id: "t-5" } }, ctx);
    assert.equal(seen[1].method, "DELETE");
    assert.equal(seen[1].url, "/items/t-5");
    assert.equal(seen[1].body, "");

    // Command adapter delete
    const cmd = adapterFor("command");
    const cd = {
      name: "script", type: "command", run: [process.execPath, ECHO],
      delete: { run: [process.execPath, "-e", "console.log('del:' + process.env.BEE_ROUTER_ID + ':' + process.env.BEE_ROUTER_LINK)"], stdin: "none" },
    };
    const cr = await cmd.remove(cd, { key: "conversation-9", type: "conversation", id: "9", link: "https://ex/9" }, ctx);
    assert.equal(cr.removed, true);
    assert.equal(cr.detail, "del:9:https://ex/9");

    // MCP adapter delete
    const mcp = adapterFor("mcp");
    const logFile = join(dir, "mcp.jsonl");
    const md = {
      name: "tasks", type: "mcp",
      command: [process.execPath, FAKE_MCP],
      env: { FAKE_MCP_LOG: logFile },
      call: { tool: "create_task", arguments: { title: "{{title}}" } },
      delete: { tool: "complete_task", arguments: { id: "{{ref.id}}" } },
    };
    assert.equal(mcp.canRemove(md), true);
    const mr = await mcp.remove(md, { key: "todo-5", type: "todo", id: "5", ref: { id: "TASK-5" } }, ctx);
    assert.equal(mr.removed, true);
    const logged = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(logged.at(-1), { tool: "complete_task", arguments: { id: "TASK-5" }, secret: null });
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("router deleteItem removes files, calls webhook delete, flags manual destinations, keeps tombstone, and deletes todos from Bee", async () => {
  const dir = tmp("del-router-");
  const deleted = [];
  const srv = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const j = JSON.parse(body || "{}");
      if (j.delete) deleted.push(j);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, url: `https://docs.example/${j.id}`, id: `doc-${j.id}` }));
    });
  });
  const port = await listen(srv);
  try {
    const world = join(dir, "world.json");
    const c1 = conv({ id: 501, short_summary: "Delete me", start_time: Date.now() - 60_000, end_time: Date.now() - 30_000 });
    writeFileSync(world, JSON.stringify({
      timezone: "America/Chicago",
      conversations: [c1],
      todos: [{ id: 77, text: "Buy milk", created_at: Date.now() - 10_000, completed: false }],
    }));
    const cfgPath = join(dir, "bee-router.json");
    writeFileSync(cfgPath, JSON.stringify({
      bee: { command: [process.execPath, FAKE_BEE, "--world", world], finalizeGraceSeconds: 0 },
      destinations: {
        archive: { type: "file", dir: "notes" },
        drive: {
          type: "webhook", url: `http://127.0.0.1:${port}/drive`,
          body: { id: "{{id}}", title: "{{title}}" },
          response: { ok: "ok", link: "url" },
          delete: { body: { delete: true, id: "{{id}}", refId: "{{ref.id}}" } },
        },
        manual: { type: "webhook", url: `http://127.0.0.1:${port}/manual` },
      },
      routes: {
        All: { to: ["archive", "drive", "manual"], on: ["conversation", "todo"] },
      },
    }));

    const loaded = loadConfig(cfgPath);
    const router = createRouter(loaded, { echo: false, backfill: true });
    await router.once();

    const snap1 = router.snapshot();
    const convItem = snap1.activity.find((x) => x.key === "conversation-501");
    assert.equal(convItem.status, "delivered");
    const filePath = convItem.deliveries.find((d) => d.destination === "archive").link;
    assert.ok(existsSync(filePath));

    // Preview plan
    const plan = router.planDelete("501");
    assert.equal(plan.key, "conversation-501");
    assert.equal(plan.destinations.find((d) => d.destination === "archive").action, "delete");
    assert.equal(plan.destinations.find((d) => d.destination === "drive").action, "delete");
    assert.equal(plan.destinations.find((d) => d.destination === "manual").action, "manual");
    assert.equal(plan.bee.supported, false);

    // Execute delete
    const res = await router.deleteItem("501");
    assert.equal(existsSync(filePath), false);
    assert.deepEqual(deleted, [{ delete: true, id: "501", refId: "doc-501" }]);
    assert.equal(res.results.find((r) => r.destination === "archive").status, "deleted");
    assert.equal(res.results.find((r) => r.destination === "drive").status, "deleted");
    assert.equal(res.results.find((r) => r.destination === "manual").status, "skipped");
    assert.equal(router.snapshot().activity.find((x) => x.key === "conversation-501").status, "deleted");

    // Polling Bee again does NOT re-deliver the tombstoned conversation.
    await router.once();
    assert.equal(existsSync(filePath), false);

    // Todo delete with fromBee: true
    const todoPlan = router.planDelete("todo-77");
    assert.equal(todoPlan.bee.supported, true);
    const todoRes = await router.deleteItem("todo-77", { fromBee: true });
    assert.equal(todoRes.bee.deleted, true);
    assert.equal(router.snapshot().activity.find((x) => x.key === "todo-77").status, "deleted");
  } finally {
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("console /api/delete endpoints are gated behind Tailscale Serve owner or owner config-key (review token rejected)", async () => {
  const dir = tmp("del-console-");
  try {
    const world = join(dir, "world.json");
    const c1 = conv({ id: 901, short_summary: "Gated delete", start_time: Date.now() - 60_000, end_time: Date.now() - 30_000 });
    writeFileSync(world, JSON.stringify({ timezone: "America/Chicago", conversations: [c1] }));
    const cfgPath = join(dir, "bee-router.json");
    writeFileSync(cfgPath, JSON.stringify({
      bee: { command: [process.execPath, FAKE_BEE, "--world", world], finalizeGraceSeconds: 0 },
      destinations: { archive: { type: "file", dir: "notes" } },
      console: { port: 0, allowHosts: ["box.tail.ts.net:4747"] },
    }));
    const loaded = loadConfig(cfgPath);
    const router = createRouter(loaded, { echo: false, backfill: true });
    router.lock();
    await router.once();

    const hex = (p) => "0100007F:" + p.toString(16).toUpperCase().padStart(4, "0");
    let rootSocket = true;
    const server = startConsole(router, { host: "127.0.0.1", port: 0, allowHosts: ["box.tail.ts.net:4747"] }, {
      host: "box.tail.ts.net:4747",
      login: "owner@example.com",
      readTCP: (socket) => `  0: ${hex(socket.remotePort)} ${hex(socket.localPort)} 01 0:0 0:0 0 ${rootSocket ? 0 : 1000}\n`,
    });
    const port = await server.ready;
    const base = `http://127.0.0.1:${port}`;
    const post = (path, body, extra = {}) => new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = httpRequest({
        host: "127.0.0.1", port, path, method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), "X-Bee-Console": "1", ...extra },
      }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode, json: async () => JSON.parse(data || "{}") }));
      });
      req.on("error", reject);
      req.end(payload);
    });

    try {
      // Unauthenticated: 401
      assert.equal((await post("/api/delete/preview", { key: "conversation-901" })).status, 401);
      assert.equal((await post("/api/delete", { key: "conversation-901" })).status, 401);

      // Review-only MCP token: 401 (cannot delete!)
      const { accessFor } = await import("../src/editor.mjs");
      const review = accessFor(loaded, "review").token;
      assert.equal((await post("/api/delete/preview", { key: "conversation-901" }, { "X-Worker-Bee-Key": review })).status, 401);
      assert.equal((await post("/api/delete", { key: "conversation-901" }, { "X-Worker-Bee-Key": review })).status, 401);

      // Non-root Tailscale spoof: 401
      rootSocket = false;
      assert.equal((await post("/api/delete/preview", { key: "conversation-901" }, {
        Host: "box.tail.ts.net:4747", Origin: "https://box.tail.ts.net:4747", "Tailscale-User-Login": "owner@example.com",
      })).status, 401);

      // Wrong Tailscale user: 401
      rootSocket = true;
      assert.equal((await post("/api/delete/preview", { key: "conversation-901" }, {
        Host: "box.tail.ts.net:4747", Origin: "https://box.tail.ts.net:4747", "Tailscale-User-Login": "other@example.com",
      })).status, 401);

      // Verified Tailscale Serve owner: 200 on preview!
      const prevRes = await post("/api/delete/preview", { key: "conversation-901" }, {
        Host: "box.tail.ts.net:4747", Origin: "https://box.tail.ts.net:4747", "Tailscale-User-Login": "owner@example.com",
      });
      assert.equal(prevRes.status, 200);
      const plan = await prevRes.json();
      assert.equal(plan.key, "conversation-901");
      assert.equal(plan.destinations[0].action, "delete");

      // CLI `bee-router delete` routes through the live console using the owner key.
      const lines = [];
      const code = await main(["delete", "901", "--config", cfgPath], { out: (l = "") => lines.push(l), err: (l = "") => lines.push(l) });
      assert.equal(code, 0, lines.join("\n"));
      assert.match(lines.join("\n"), /✓ archive: deleted/);
      assert.equal(router.snapshot().activity.find((x) => x.key === "conversation-901").status, "deleted");

      // Permanent delete via Tailscale Serve owner erases the item from Activity, state.items, and deliveries.jsonl,
      // while keeping an invisible purged ID so polling Bee does not re-deliver it.
      const purgeRes = await post("/api/delete", { key: "conversation-901", purge: true }, {
        Host: "box.tail.ts.net:4747", Origin: "https://box.tail.ts.net:4747", "Tailscale-User-Login": "owner@example.com",
      });
      assert.equal(purgeRes.status, 200);
      const purged = await purgeRes.json();
      assert.equal(purged.purged, true);
      assert.equal(router.snapshot().activity.find((x) => x.key === "conversation-901"), undefined);
      assert.equal(router.state().items["conversation-901"], undefined);
      assert.ok(router.state().purged["conversation-901"] > 0);
      assert.ok(!readFileSync(router.paths.journal, "utf8").includes("conversation-901"));

      // Polling Bee again does NOT re-import or re-deliver the permanently deleted conversation.
      await router.once();
      assert.equal(router.snapshot().activity.find((x) => x.key === "conversation-901"), undefined);
    } finally {
      server.close();
      router.unlock();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
