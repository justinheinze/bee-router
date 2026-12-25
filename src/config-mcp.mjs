// Local MCP server. stdout is exclusively newline-delimited JSON-RPC.
// Only fixed operations reach the router. The client never supplies a URL or access key.
import { createInterface } from "node:readline";
import { once } from "node:events";
import { VERSION } from "./version.mjs";
import { schema, check } from "./schema.mjs";
import { accessFor } from "./editor.mjs";

const fields = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const base = { type: "string", minLength: 1, description: "version from worker_bee_get_config" };
const edit = fields({
  path: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
  value: { description: "JSON value to set. Replace arrays as a whole. Omit when removing." },
  remove: { type: "boolean", description: "Set true to remove this field instead." },
}, ["path"]);

function tools(write) {
  const tools = [
    { name: "worker_bee_get_config", description: "Read active routing settings and version. Destinations show types and referenced variable names only. Do not write this view back.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    { name: "worker_bee_schema", description: "Read the JSON Schema for the router config, including destination types and route fields.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    {
      name: "worker_bee_preview_config",
      description: 'Validate edits and stage one proposal in Settings → Config for 30 minutes. Replaces the previous proposal. No disk changes. Example edit: {"path":["rules","minWords"],"value":30}. Use \${NAME} references, never credentials.',
      inputSchema: fields({ base, edits: { type: "array", minItems: 1, items: edit } }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ];
  if (write) tools.push({
    name: "worker_bee_apply_config",
    description: "Apply the exact preview after user approval. Changes routing immediately and can run programs. Pass the same base and the returned proposal id.",
    inputSchema: fields({ base, id: { type: "string", minLength: 1 } }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  });
  return tools;
}

async function call(loaded, write, name, args) {
  if (name === "worker_bee_schema") return schema;
  const { host, port, token } = accessFor(loaded, write ? "writer" : "agent");
  const ip = ["::", "::1"].includes(host) ? "[::1]" : "127.0.0.1";
  const action = name === "worker_bee_get_config" ? "read" : name === "worker_bee_preview_config" ? "propose" : "commit";
  const response = await fetch(`http://${ip}:${port}/api/editor`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": token },
    body: JSON.stringify({ action, base: args.base, edits: args.edits, id: args.id }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "The router refused the change.");
  return data;
}

export async function serveMcp(loaded, write) {
  const list = tools(write);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let initialized = false;

  async function handle(line) {
    let req;
    const error = (code, message) => ({ error: { code, message } });
    try { req = JSON.parse(line); } catch { return { id: null, ...error(-32700, "Parse error") }; }
    if (req?.jsonrpc !== "2.0" || typeof req.method !== "string") return { id: null, ...error(-32600, "Invalid request") };
    const { id, method, params } = req;
    if (id == null) return; // notifications have no response
    if (typeof id !== "string" && !Number.isInteger(id)) return { id: null, ...error(-32600, "Invalid id") };
    if (method === "ping") return { id, result: {} };
    if (method === "initialize") {
      const version = params?.protocolVersion;
      if (!version) return { id, ...error(-32602, "Missing protocolVersion") };
      initialized = true;
      return { id, result: {
        protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(version) ? version : "2025-06-18",
        capabilities: { tools: {} }, serverInfo: { name: "worker-bee", version: VERSION },
      } };
    }
    if (!initialized) return { id, ...error(-32600, "Initialize first") };
    if (method === "tools/list") return { id, result: { tools: list } };
    if (method !== "tools/call") return { id, ...error(-32601, "Method not found") };
    const tool = list.find(t => t.name === params?.name);
    if (!tool) return { id, ...error(-32602, "Unknown or disabled tool") };
    const args = params.arguments ?? {};
    try {
      const errors = check(args, tool.inputSchema, "arguments");
      if (errors.length) throw new Error(errors[0]);
      const data = await call(loaded, write, tool.name, args);
      return { id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } };
    } catch (e) {
      return { id, result: { isError: true, content: [{ type: "text", text: e.message }] } };
    }
  }
  for await (const line of input) {
    if (!line.trim()) continue;
    const response = await handle(line);
    if (response && !process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...response }) + "\n")) await once(process.stdout, "drain");
  }
}
