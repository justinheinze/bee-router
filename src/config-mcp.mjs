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
    { name: "worker_bee_status", description: "Check live Worker Bee health, stream connection, destination readiness (including missing .env variables), and pending/failed delivery counts. Returns no transcripts or secrets.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    { name: "worker_bee_schema", description: "Read the JSON Schema for the router config, including destination types and route fields.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    {
      name: "worker_bee_upsert_route",
      description: 'Create or update a complete route in one step and stage it for review in Settings → Config. Prefer this for natural-language requests like "Add an Ideas route triggered by \'bee idea\' that saves to ~/Ideas". Automatically preserves existing routes, merges tags/schedules/places, and sets rules.fallback when needed. Use ${NAME} for secrets, never raw credentials.',
      inputSchema: fields({
        base,
        name: { type: "string", minLength: 1, description: 'Route name, e.g. "Ideas", "Work", or "Personal".' },
        description: { type: "string", description: "Plain-English description of what belongs in this route (used by the AI classifier)." },
        on: {
          description: 'Item types to route: "conversation" (default), "todo", "journal", "daily", "fact", or an array of them.',
          anyOf: [{ type: "string" }, { type: "array", minItems: 1, items: { type: "string" } }],
        },
        destination: {
          description: 'Existing destination name (e.g. "notes"), an array of names, or a new destination object with "name" and "type" (e.g. {"name":"ideas","type":"file","dir":"~/Ideas"}).',
        },
        tags: {
          type: "array",
          description: 'Spoken trigger phrases to add for this route, e.g. ["bee idea"] or [{"phrase":"bee prospect","kind":"prospect"}]. Merges with existing tags.',
          items: { anyOf: [{ type: "string", minLength: 1 }, { type: "object" }] },
        },
        schedules: {
          type: "array",
          description: 'Time/date/venue schedules to add for this route, e.g. [{"name":"Work hours","days":["mon","tue","wed","thu","fri"],"hours":"09:00-17:00"}]. Merges with existing schedules.',
          items: { type: "object" },
        },
        places: {
          type: "array",
          description: 'Saved locations to add for this route, e.g. [{"name":"Office","lat":37.7,"lng":-122.4,"radiusMeters":150,"mode":"hint"}]. Merges with existing places.',
          items: { type: "object" },
        },
        fallback: {
          description: 'Optional fallback route name for unmatched conversations, or null to skip unmatched conversations.',
          anyOf: [{ type: "string" }, { type: "null" }],
        },
      }, ["base", "name"]),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "worker_bee_delete_route",
      description: "Stage removing a route and cleaning up any tags, schedules, places, quick buttons, or fallback references pointing to it.",
      inputSchema: fields({
        base,
        name: { type: "string", minLength: 1, description: "Name of the route to remove." },
        removeRules: { type: "boolean", description: "Default true: also remove tags, schedules, and places targeting this route." },
        removeUnusedDestinations: { type: "boolean", description: "Default false: also delete destinations that are no longer used by any route or alert." },
        fallback: {
          description: "Optional replacement fallback route name (or null to skip) if the deleted route was the fallback.",
          anyOf: [{ type: "string" }, { type: "null" }],
        },
      }, ["base", "name"]),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "worker_bee_test_route",
      description: "Simulate how a sample conversation or item would be routed under the staged proposal (default if one is pending) or active config. Use this after proposing a route to verify it matches as intended.",
      inputSchema: fields({
        type: { type: "string", enum: ["conversation", "todo", "journal", "daily", "fact"], description: "Item type to test. Default: conversation." },
        title: { type: "string", description: "Sample short summary or title." },
        summary: { type: "string", description: "Sample summary text." },
        transcript: { type: "string", description: 'Sample spoken words (e.g. "Bee idea, add keyboard shortcuts to the dashboard").' },
        at: { type: "string", description: 'Optional ISO timestamp for testing schedules, e.g. "2027-03-02T15:00:00Z".' },
        lat: { type: "number", description: "Optional latitude for testing saved places." },
        lng: { type: "number", description: "Optional longitude for testing saved places." },
        address: { type: "string", description: "Optional address text." },
        proposal: { type: "boolean", description: "Test against the staged proposal (default true when a proposal exists; false forces active config)." },
      }, []),
      annotations: { readOnlyHint: true },
    },
    {
      name: "worker_bee_preview_config",
      description: 'Low-level config patch: validate path edits and stage one proposal in Settings → Config for 30 minutes. Replaces the previous proposal. No disk changes. Example edit: {"path":["rules","minWords"],"value":30}. Use ${NAME} references, never credentials.',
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
  let payload;
  if (name === "worker_bee_get_config") payload = { action: "read" };
  else if (name === "worker_bee_status") payload = { action: "health" };
  else if (name === "worker_bee_test_route") payload = { action: "test_route", proposal: args.proposal, input: args };
  else if (name === "worker_bee_upsert_route") {
    const { base: b, ...routeSpec } = args;
    payload = { action: "upsert_route", base: b, routeSpec };
  } else if (name === "worker_bee_delete_route") {
    const { base: b, ...routeSpec } = args;
    payload = { action: "delete_route", base: b, routeSpec };
  } else if (name === "worker_bee_preview_config") payload = { action: "propose", base: args.base, edits: args.edits };
  else payload = { action: "commit", base: args.base, id: args.id };

  const response = await fetch(`http://${ip}:${port}/api/editor`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", "X-Bee-Console": "1", "X-Worker-Bee-Key": token },
    body: JSON.stringify(payload),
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
