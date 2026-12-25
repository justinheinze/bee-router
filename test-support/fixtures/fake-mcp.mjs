#!/usr/bin/env node
// A stand-in MCP server, for tests: two tools, and a log of every call in the file named by FAKE_MCP_LOG.
// The task numbers start after FAKE_MCP_FIRST, so a second server doesn't hand out the first one's ids.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";

const log = (x) => { if (process.env.FAKE_MCP_LOG) appendFileSync(process.env.FAKE_MCP_LOG, JSON.stringify(x) + "\n"); };
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let n = Number(process.env.FAKE_MCP_FIRST ?? 0);

createInterface({ input: process.stdin }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
  } else if (m.method === "tools/list") {
    send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "create_task", inputSchema: { type: "object" } }, { name: "complete_task", inputSchema: { type: "object" } }] } });
  } else if (m.method === "tools/call") {
    log({ tool: m.params.name, arguments: m.params.arguments, secret: process.env.TASKS_API_KEY ?? null });
    if (process.env.FAKE_MCP_FAIL === "tool") {
      send({ jsonrpc: "2.0", id: m.id, result: { isError: true, content: [{ type: "text", text: "the list is full" }] } });
    } else if (m.params.name === "create_task") {
      const id = `TASK-${++n}`;
      // FAKE_MCP_PAD: a server that answers with a great deal more than the id (the list's columns, the whole item).
      const pad = Number(process.env.FAKE_MCP_PAD ?? 0);
      const extra = pad ? { list: { columns: Array.from({ length: Math.ceil(pad / 50) }, (_, i) => ({ id: `col-${i}`, name: "x".repeat(40) })) } } : {};
      send({ jsonrpc: "2.0", id: m.id, result: { structuredContent: { ...extra, items: [{ id, url: `https://tasks.example/${id}` }] }, content: [{ type: "text", text: `created ${id}` }] } });
    } else if (m.params.name === "complete_task") {
      send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, id: m.params.arguments.id }) }] } });
    } else {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `no tool ${m.params.name}` } });
    }
  }
});
