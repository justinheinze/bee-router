// mcp: calls one tool on an MCP server for each item. The server is a program started for the
// call, speaking MCP over standard input and output (the "stdio" transport).
//
//   "tasks": {
//     "type": "mcp",
//     "command": ["node", "~/tools/tasks-mcp/server.js"],     the program that starts the server
//     "env": { "TASKS_API_KEY": "${TASKS_API_KEY}" },                       optional
//     "call": { "tool": "create_task", "arguments": { "title": "{{title}}", "notes": "{{summary}}" } },
//     "response": { "link": "url", "result": "identifier" },                 optional: fields of the tool's answer
//     "resolve": { "tool": "complete_task", "arguments": { "id": "{{opened.id}}" } },   optional, for alerts
//     "timeoutSeconds": 60                                                    optional
//   }
//
// Used for alerts, "call" runs when a problem starts and "resolve" when it is fixed; {{opened}} is
// what the first call answered, so the second can name the task the first one made.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { existsSync } from "node:fs";
import { render, lookup, checkTemplate, redact } from "../template.mjs";
import { commandLine, expandHome } from "../proc.mjs";
import { DeliveryError } from "./errors.mjs";

const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);

/** A minimal MCP client: start the server, initialize, call tools, stop it. */
export class McpClient {
  constructor(cmd, args = [], { env = null, cwd = undefined, version = "dev" } = {}) {
    Object.assign(this, { cmd, args, env, cwd, version, waiting: new Map(), n: 0, err: "", closed: false });
  }

  async open(timeoutMs = 30_000) {
    this.p = spawn(this.cmd, this.args, {
      windowsHide: true, stdio: ["pipe", "pipe", "pipe"], cwd: this.cwd, env: this.env ? { ...process.env, ...this.env } : process.env,
    });
    const failAll = (message, extra = {}) => {
      this.closed = true;
      for (const r of this.waiting.values()) r({ error: { message, ...extra } });
      this.waiting.clear();
    };
    this.p.stderr.on("data", (d) => { this.err = (this.err + d).slice(-2000); });
    this.p.stdin.on("error", () => {});
    createInterface({ input: this.p.stdout }).on("line", (line) => {
      let m; try { m = JSON.parse(line); } catch { return; }
      if (m.id == null || !this.waiting.has(m.id)) return;
      this.waiting.get(m.id)(m);
      this.waiting.delete(m.id);
    });
    this.p.on("error", (e) => failAll(e.code === "ENOENT" ? `${this.cmd} isn't installed, or isn't on the PATH` : e.message, { unavailable: true }));
    this.p.on("close", () => failAll(`the MCP server stopped${this.err.trim() ? `: ${this.err.trim().slice(-300)}` : ""}`, { unavailable: true }));
    const init = await this.rpc("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bee-router", version: this.version },
    }, timeoutMs);
    if (init.error) throw Object.assign(new Error(init.error.message), { unavailable: true });
    this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return this;
  }

  rpc(method, params, timeoutMs = 60_000) {
    return new Promise((done) => {
      if (this.closed) { done({ error: { message: "the MCP server isn't running", unavailable: true } }); return; }
      const id = ++this.n;
      const timer = setTimeout(() => { this.waiting.delete(id); done({ error: { message: `${method} didn't answer within ${Math.round(timeoutMs / 1000)} seconds`, timedOut: true } }); }, timeoutMs);
      this.waiting.set(id, (m) => { clearTimeout(timer); done(m); });
      this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  /** Calls a tool and returns its answer: the structured content, or its text parsed as JSON, or the text. */
  async call(name, args, timeoutMs = 60_000) {
    const m = await this.rpc("tools/call", { name, arguments: args }, timeoutMs);
    if (m.error) throw Object.assign(new Error(`${name}: ${m.error.message}`), { unavailable: Boolean(m.error.unavailable), timedOut: Boolean(m.error.timedOut) });
    const text = (m.result?.content ?? []).map((x) => x.text ?? "").join("\n");
    if (m.result?.isError) throw new Error(`${name}: ${text.slice(0, 300) || "the tool reported an error"}`);
    if (m.result?.structuredContent) return m.result.structuredContent;
    try { return JSON.parse(text); } catch { return text; }
  }

  async tools(timeoutMs = 30_000) {
    const m = await this.rpc("tools/list", {}, timeoutMs);
    if (m.error) throw Object.assign(new Error(m.error.message), { unavailable: Boolean(m.error.unavailable) });
    return m.result?.tools ?? [];
  }

  async close() {
    this.closed = true;
    const p = this.p;
    if (!p?.pid || p.exitCode !== null || p.signalCode !== null) return;
    // The working directory stays locked on Windows until the process exits.
    const exited = new Promise(resolve => p.once("exit", resolve));
    try { p.stdin.end(); if (p.kill()) await exited; } catch {}
  }
}

function client(d, ctx) {
  const opts = { env: ctx.env, secrets: ctx.secrets };
  const list = (Array.isArray(d.command) ? d.command : [d.command]).map((a) => String(render(a, {}, opts)));
  const { cmd, args } = commandLine(list);
  const env = d.env ? Object.fromEntries(Object.entries(render(d.env, {}, opts)).map(([k, v]) => [k, String(v ?? "")])) : null;
  const cwd = d.cwd ? resolve(ctx.configDir ?? ".", expandHome(String(render(d.cwd, {}, opts)))) : ctx.configDir;
  return new McpClient(cmd, args, { env, cwd, version: ctx.version });
}

const specFor = (d, env) => (env.type === "alert" && env.status === "resolved" ? d.resolve ?? null : d.call);

async function withClient(d, ctx, fn) {
  const c = client(d, ctx);
  try {
    await c.open();
    return await fn(c);
  } catch (e) {
    const message = redact(e.message, ctx.secrets);
    // The server not starting is a setup problem: wait. A tool that says no counts as an attempt.
    throw new DeliveryError(`${d.name}: ${message}`, { transient: Boolean(e.unavailable) });
  } finally {
    await c.close();
  }
}

export default {
  type: "mcp",

  validate(d, where) {
    const list = typeof d.command === "string" ? [d.command] : d.command;
    if (!Array.isArray(list) || !list.length || list.some((x) => typeof x !== "string") || !list[0]) {
      throw new Error(`${where}.command: the program that starts the MCP server, like ["node", "~/tools/tasks-mcp/server.js"]`);
    }
    if (list.some((x) => /\{\{/.test(x))) throw new Error(`${where}.command: the server is started the same way for every item, so no {{placeholders}} here`);
    const tool = (v, key) => {
      if (!isObject(v) || typeof v.tool !== "string" || !v.tool) throw new Error(`${where}.${key}: name the tool, like { "tool": "create_task", "arguments": { "title": "{{title}}" } }`);
      if (v.arguments != null && !isObject(v.arguments)) throw new Error(`${where}.${key}.arguments: write them as { "name": "value" }`);
    };
    tool(d.call, "call");
    if (d.resolve != null) tool(d.resolve, "resolve");
    if (d.delete != null) tool(d.delete, "delete");
    if (d.env != null && (!isObject(d.env) || Object.values(d.env).some((v) => typeof v !== "string"))) throw new Error(`${where}.env: write it as { "NAME": "value" }`);
    if (d.response != null && (!isObject(d.response) || Object.entries(d.response).some(([k, v]) => !["link", "result"].includes(k) || typeof v !== "string"))) {
      throw new Error(`${where}.response: names fields of the tool's answer, like { "link": "url", "result": "identifier" }`);
    }
    if (d.timeoutSeconds != null && !(d.timeoutSeconds >= 1 && d.timeoutSeconds <= 900)) throw new Error(`${where}.timeoutSeconds: 1 to 900`);
    if (d.transcript != null && typeof d.transcript !== "boolean") throw new Error(`${where}.transcript: true or false`);
    if (d.maxTranscriptChars != null && !(d.maxTranscriptChars >= 100)) throw new Error(`${where}.maxTranscriptChars: 100 or more`);
    try { checkTemplate([d.call, d.resolve, d.delete, d.env]); } catch (e) { throw new Error(`${where}: ${e.message}`); }
    return [];
  },

  ready(d, ctx) {
    const c = client(d, ctx);   // resolves ~ and {latest}: throws if the server's program isn't there
    if (d.cwd && !existsSync(c.cwd)) throw new Error(`the folder ${d.cwd} isn't there`);
  },

  describe: (d) => `MCP tool · ${d.call?.tool ?? "?"}`,
  options: (d) => ({ transcript: d.transcript, maxTranscriptChars: d.maxTranscriptChars }),
  canRemove: (d) => Boolean(d.delete),

  async remove(d, delivery, ctx) {
    if (!d.delete) return { skipped: true, detail: "no delete handler configured" };
    const env = {
      event: "bee-router.delete",
      type: delivery.type,
      id: delivery.id,
      key: delivery.key,
      route: delivery.route ?? null,
      kind: delivery.kind ?? null,
      title: delivery.title ?? "",
      destination: d.name,
      delivery_id: `delete:${delivery.key}:${d.name}:${ctx.nowMs?.() ?? Date.now()}`,
      link: delivery.link ?? null,
      result: delivery.result ?? null,
      ref: delivery.ref ?? null,
    };
    const args = render(d.delete.arguments ?? {}, env, { env: ctx.env, secrets: ctx.secrets });
    const out = await withClient(d, ctx, (c) => c.call(d.delete.tool, args, (d.timeoutSeconds ?? 60) * 1000));
    const result = typeof out === "string" && out.trim() ? out.trim().split(/\r?\n/).at(-1).slice(0, 200) : null;
    return { removed: true, detail: result ?? `called ${d.delete.tool}` };
  },

  async deliver(d, env, ctx) {
    const spec = specFor(d, env);
    if (!spec) return { skipped: true };
    const args = render(spec.arguments ?? {}, env, { env: ctx.env, secrets: ctx.secrets });
    const out = await withClient(d, ctx, (c) => c.call(spec.tool, args, (d.timeoutSeconds ?? 60) * 1000));
    const pick = (path) => {
      if (!path || !isObject(out)) return null;
      const v = lookup(out, path);
      return v == null || v === "" ? null : typeof v === "string" ? v : JSON.stringify(v);
    };
    return {
      link: pick(d.response?.link),
      result: pick(d.response?.result)?.slice(0, 400) ?? (typeof out === "string" && out.trim() ? out.trim().split(/\r?\n/).at(-1).slice(0, 400) : null),
      detail: `called ${spec.tool}`,
      ref: out,
    };
  },

  preview(d, env, ctx) {
    const spec = specFor(d, env) ?? d.call;
    return { tool: spec.tool, arguments: render(spec.arguments ?? {}, env, { env: ctx.env, secrets: ctx.secrets }) };
  },

  async check(d, ctx) {
    const tools = await withClient(d, ctx, (c) => c.tools());
    const names = tools.map((t) => t.name);
    const wanted = [d.call?.tool, d.resolve?.tool, d.delete?.tool].filter(Boolean);
    for (const t of wanted) {
      if (!names.includes(t)) throw new DeliveryError(`${d.name}: the server has no tool "${t}" (it has ${names.slice(0, 12).join(", ") || "none"})`);
    }
    return { detail: `answers, and has ${wanted.join(" and ")}` };
  },
};
