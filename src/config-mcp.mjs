// Local MCP server. stdout is exclusively newline-delimited JSON-RPC.
// Only fixed operations reach the router. The client never supplies a URL or access key.
import { createInterface } from "node:readline";
import { once } from "node:events";
import { VERSION } from "./version.mjs";
import { schema, check } from "./schema.mjs";
import { askRouter } from "./editor.mjs";

const fields = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const base = { type: "string", minLength: 1, description: "version from worker_bee_get_config" };
const replace = { type: "boolean", description: "Default false: the change is added to the proposal already staged, so several steps make one proposal. true discards what was staged and starts over." };

// Said to the agent once, when it connects.
const INSTRUCTIONS = [
  "Worker Bee sorts what a Bee wearable records into routes, and delivers each route to its destinations (a folder of notes, a webhook, a program, an MCP tool, Hermes Agent).",
  "Start with worker_bee_get_config: its `map` says in plain words what brings a conversation to each route and where each route delivers. worker_bee_status says what is set up and what is waiting.",
  "To add somewhere to send things: worker_bee_destination_presets, then worker_bee_upsert_destination (prefer a preset). To sort conversations: worker_bee_upsert_route. Then check your work with worker_bee_test_route.",
  "Nothing you do is saved by itself. Each change is added to one staged proposal, and the owner reviews and saves it in the console under Settings → Advanced (the console is the page Worker Bee serves, http://localhost:4747 unless they moved it). If this server was started with --allow-write, worker_bee_apply_config saves a proposal that only changes how conversations are sorted (routes and rules), once the owner has agreed in the conversation. A change to a destination or to anything else stays the owner's to save in the console: the tool's answer says which it is.",
  "Never ask for, repeat or pass a password, token, or private address. Write ${NAME} where one is needed, or leave a preset's private fields out. The result's `needs` lists the names still missing: tell the owner to set them in the console under Destinations, or with `bee-router secret set NAME` in a terminal.",
].join("\n");
const edit = fields({
  path: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
  value: { description: "JSON value to set. Replace arrays as a whole. Omit when removing." },
  remove: { type: "boolean", description: "Set true to remove this field instead." },
}, ["path"]);

function tools(write) {
  const tools = [
    { name: "worker_bee_get_config", description: "Read active routing settings and version, with `map`: in plain words, what brings a conversation to each route and where each route delivers. Destinations show types and referenced variable names only. Do not write this view back.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    { name: "worker_bee_status", description: "Check live Worker Bee health, stream connection, destination readiness (including missing .env variables), and pending/failed delivery counts. Returns no transcripts or secrets.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    { name: "worker_bee_schema", description: "Read the JSON Schema for the router config, including destination types and route fields.", inputSchema: fields({}), annotations: { readOnlyHint: true } },
    {
      name: "worker_bee_upsert_route",
      description: 'Create or update a complete route in one step and stage it for review in Settings → Advanced. Prefer this for natural-language requests like "Add an Ideas route triggered by \'bee idea\' that saves to ~/Ideas". Automatically preserves existing routes, merges tags/schedules/places, and sets rules.fallback when needed. Use ${NAME} for secrets, never raw credentials.',
      inputSchema: fields({
        base, replace,
        name: { type: "string", minLength: 1, description: 'Route name, e.g. "Ideas", "Work", or "Personal".' },
        renameTo: { type: "string", minLength: 1, description: "Give an existing route this name instead. Its tags, schedules, places and the fallback follow it." },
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
        base, replace,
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
        place: { type: "string", description: "Optional name of a saved place, or of a schedule that has a venue, in place of lat and lng." },
        proposal: { type: "boolean", description: "Test against the staged proposal (default true when a proposal exists; false forces active config)." },
      }, []),
      annotations: { readOnlyHint: true },
    },
    {
      name: "worker_bee_destination_presets",
      description: "List what a destination can be: the presets to start one from (a folder of notes, Google Docs, an automation such as n8n or Zapier, Claude Code, Hermes Agent, an MCP tool, a program, alerts to a phone or a chat channel) with the questions each asks, and the settings of each destination type. Read it before adding a destination.",
      inputSchema: fields({}),
      annotations: { readOnlyHint: true },
    },
    {
      name: "worker_bee_upsert_destination",
      description: 'Add a destination or change one, staged for the owner to review. Three ways: a preset with the answers to its questions ({"name":"notes","preset":"notes","values":{"dir":"~/Notes/Bee"}}); the whole destination with its type, for what no preset covers; or single settings of one that exists (set, unset). `routes` says which routes send to it. Never pass a password, token or private address: leave a preset\'s private fields out, or write ${NAME}. The result\'s `needs` names what the owner then sets under Destinations in the console, or with `bee-router secret set NAME`.',
      inputSchema: fields({
        base, replace,
        name: { type: "string", minLength: 1, description: 'The destination\'s name: yours to choose for a new one, e.g. "notes" or "drive". It can\'t be changed afterwards.' },
        preset: { type: "string", description: "For a new destination: a preset id from worker_bee_destination_presets." },
        values: { type: "object", description: "The answers to the preset's questions, by key. Leave private ones out." },
        destination: { type: "object", description: 'The whole destination as the config writes it, with "type" (see worker_bee_schema). Replaces one of the same name.' },
        set: { type: "object", description: 'Settings to change on a destination that exists, e.g. {"transcript": false}.' },
        unset: { type: "array", items: { type: "string", minLength: 1 }, description: "Settings to take off it, back to their defaults." },
        routes: { type: "array", items: { type: "string", minLength: 1 }, description: "The routes that send to it: exactly these, so it is taken out of any other. Omit to leave that as it is." },
        alerts: { type: "boolean", description: "true: it takes Worker Bee's alerts. false: it stops taking them." },
      }, ["base", "name"]),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "worker_bee_delete_destination",
      description: "Stage removing a destination. Refused while a route or the alerts still send to it, unless detach is true, which also takes it out of them. A route is never left with nowhere to send: give it another destination first.",
      inputSchema: fields({
        base, replace,
        name: { type: "string", minLength: 1, description: "Name of the destination to remove." },
        detach: { type: "boolean", description: "Default false: also take it out of the routes and alerts that use it." },
      }, ["base", "name"]),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    {
      name: "worker_bee_preview_config",
      description: 'Low-level config patch: validate path edits and stage one proposal in Settings → Advanced for 30 minutes. Replaces the previous proposal. No disk changes. Example edit: {"path":["rules","minWords"],"value":30}. Use ${NAME} references, never credentials.',
      inputSchema: fields({ base, edits: { type: "array", minItems: 1, items: edit } }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ];
  if (write) tools.push({
    name: "worker_bee_apply_config",
    description: "Save the staged proposal after the owner has agreed to it. For proposals that only change how conversations are sorted: routes, tags, schedules, places and the other rules. One that changes a destination, a program Worker Bee runs or any other setting is refused, and stays staged for the owner to save in the console. Routing changes at once. Pass the same base and the proposal's id.",
    inputSchema: fields({ base, id: { type: "string", minLength: 1 } }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  }, {
    name: "worker_bee_test_destination",
    description: "Send one made-up item to a destination, for real, to prove its address, program or folder works. Whatever is there acts on it: a file is written, an automation runs, an agent starts. Ask the owner first. It tests the saved configuration, not a staged proposal. You are told whether it arrived and what the destination answered; when it didn't arrive, the owner sees why in the console under Destinations.",
    inputSchema: fields({
      name: { type: "string", minLength: 1, description: "The destination to send to." },
      type: { type: "string", enum: ["conversation", "todo", "journal", "daily", "fact"], description: "Which made-up item. Default: one its routes take." },
    }, ["name"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  });
  return tools;
}

// The tools that stage one named change, and the router's word for each.
const STAGES = {
  worker_bee_upsert_route: "upsert_route", worker_bee_delete_route: "delete_route",
  worker_bee_upsert_destination: "upsert_destination", worker_bee_delete_destination: "delete_destination",
};

async function call(loaded, write, name, args) {
  if (name === "worker_bee_schema") return schema;
  let payload;
  if (name === "worker_bee_get_config") payload = { action: "read" };
  else if (name === "worker_bee_status") payload = { action: "health" };
  else if (name === "worker_bee_test_route") payload = { action: "test_route", proposal: args.proposal, input: args };
  else if (name === "worker_bee_destination_presets") payload = { action: "catalog" };
  else if (name === "worker_bee_test_destination") payload = { action: "test_destination", name: args.name, type: args.type };
  else if (STAGES[name]) {
    const { base: b, replace: r, ...spec } = args;
    payload = { action: STAGES[name], base: b, replace: r, spec };
  } else if (name === "worker_bee_preview_config") payload = { action: "propose", base: args.base, edits: args.edits };
  else payload = { action: "commit", base: args.base, id: args.id };

  // Asked of the running router, once it has shown it is that router: an agent is never handed
  // what some other program on the port says.
  const data = await askRouter(loaded, write ? "writer" : "agent", "/api/editor", payload);
  // What to do with a staged proposal, said where the agent will read it.
  if (data.saved === false && data.id) {
    const inConsole = "tell the owner what `summary` says and ask them to review and save it in the console: Settings → Advanced.";
    data.next = (!write ? `Staged, not saved. T${inConsole.slice(1)}`
      : data.forOwner?.length ? `Staged, not saved. This one is the owner's to save, because it changes ${data.forOwner.join(", ")}: ${inConsole}`
        : "Staged, not saved. Tell the owner what `summary` says; when they agree, call worker_bee_apply_config with this id.")
      + (data.needs?.length ? ` It also needs ${data.needs.join(", ")}: the owner sets ${data.needs.length > 1 ? "them" : "it"} in the console under Destinations, or with \`bee-router secret set NAME\`. Never ask for the value${data.needs.length > 1 ? "s" : ""}.` : "");
  }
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
        capabilities: { tools: {} }, serverInfo: { name: "worker-bee", version: VERSION }, instructions: INSTRUCTIONS,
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
