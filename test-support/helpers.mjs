// Shared by the tests. Every name, place and conversation in the tests is made up.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { loadConfig, normalize } from "../src/config.mjs";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..");
export const FIX = join(HERE, "fixtures");
export const FAKE_BEE = join(FIX, "fake-bee.mjs");
export const FAKE_MCP = join(FIX, "fake-mcp.mjs");
export const FAKE_CLASSIFIER = join(FIX, "fake-classifier.mjs");
export const FAKE_CLAUDE = join(FIX, "fake-claude.mjs");
export const BIN = join(ROOT, "bin", "bee-router.mjs");

/** Tuesday 2 March 2027, 09:00 in Chicago. */
export const T0 = Date.parse("2027-03-02T15:00:00Z");
/** Sunday 7 February 2027, 10:00 in New York: inside the sample schedule. */
export const EXPO = Date.parse("2027-02-07T15:00:00Z");
export const VENUE = { address: "Riverside Convention Center, Springfield", latitude: 42.1015, longitude: -72.5898 };

export function conv(o = {}) {
  const start = o.start_time ?? T0;
  return {
    id: 5001,
    start_time: start,
    end_time: start + 10 * 60_000,
    device_type: "Bee",
    state: "COMPLETED",
    short_summary: "Chat with Acme logistics lead about EDI",
    summary: "Spoke with Dana at Acme Logistics about replacing their legacy EDI network before Q2.\n\n- Wants pricing next week\n- Fifty trading partners",
    primary_location: null,
    transcriptions: [{
      id: 1, realtime: false, utterances: [
        { id: 1, spoken_at: start + 10_000, speaker: "Sam", text: "Thanks for stopping by the booth today, what brings you to the show this year?" },
        { id: 2, spoken_at: start + 30_000, speaker: "Unknown", text: "We need modern EDI for fifty trading partners and want pricing by next week if possible." },
      ],
    }],
    ...o,
  };
}

/** A conversation where one thing was said. */
export const said = (text, o = {}) => conv({
  ...o,
  transcriptions: [{ id: 1, realtime: false, utterances: [{ id: 1, spoken_at: (o.start_time ?? T0) + 5000, speaker: "Sam", text }] }],
});

export const words = (n, word = "word") => Array.from({ length: n }, (_, i) => `${word}${i}`).join(" ");

/** A config like a person with a work life and a home life would write. Nothing in it is real. */
export const sampleRaw = () => ({
  about: "Runs partnerships at a logistics software company. Married, two kids.",
  timeZone: "America/Chicago",
  destinations: {
    docs: { type: "webhook", url: "https://docs.example.com/hook" },
    agent: { type: "webhook", url: "https://agent.example.com/hook" },
  },
  routes: {
    Work: { to: "docs", description: "Customers, prospects, colleagues, the product." },
    Personal: { to: "agent", description: "Family, friends, home, health, errands." },
  },
  kinds: {
    prospect: {
      label: "Prospect / Lead", titlePrefix: "Prospect · ", heading: "Prospect & Context",
      noteLabel: "For the assistant", note: "Create or update this prospect and draft a follow-up.",
    },
    memo: { label: "Quick voice memo" },
  },
  rules: {
    minWords: 25,
    tags: [
      { phrases: ["off the record", "bee skip"], skip: true },
      { phrases: ["bee prospect", "bee lead"], route: "Work", kind: "prospect" },
      { phrases: ["bee work", "bee for work"], route: "Work" },
      { phrases: ["bee remind me", "bee memo"], route: "Personal", kind: "memo" },
      { phrases: ["bee personal"], route: "Personal" },
    ],
    schedules: [{
      name: "Trade Expo 2027", route: "Work", kind: "prospect", filterNoise: true,
      from: "2027-02-07", to: "2027-02-09", timeZone: "America/New_York", hours: "09:00-16:00",
      near: { lat: 42.1014, lng: -72.5899, radiusMeters: 800 },
    }],
    places: [],
    fallback: "Personal",
  },
});

export const sample = (change = (c) => c) => normalize(change(sampleRaw()) ?? {});

export const tmp = (name = "bee-router-test-") => mkdtempSync(join(tmpdir(), name));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until fn() is truthy. */
export async function until(fn, { timeoutMs = 5000, what = "the condition" } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/**
 * A local HTTP server that remembers what it was sent.
 * respond: (request) => { status, body, headers } or nothing for 200 {"ok":true}.
 */
export async function receiver(respond = null) {
  const requests = [];
  const state = { respond };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      let json = null;
      try { json = JSON.parse(body); } catch {}
      const seen = { method: req.method, url: req.url, headers: req.headers, body, json };
      requests.push(seen);
      const r = state.respond?.(seen) ?? {};
      const out = r.body === undefined ? { ok: true } : r.body;
      res.writeHead(r.status ?? 200, { "Content-Type": typeof out === "string" ? "text/plain" : "application/json", ...(r.headers ?? {}) });
      res.end(typeof out === "string" ? out : JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    respond(fn) { state.respond = fn; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/** A receiver that holds each request until the test answers it: answer(status, body). */
export async function held() {
  const requests = [], open = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      requests.push({ json: JSON.parse(body) });
      open.push((status = 200, out = { ok: true }) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(out)); });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`, requests,
    answer: (...a) => open.shift()(...a),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/**
 * A folder with a config, a .env and a pretend Bee account.
 * config: the raw config (bee.command is pointed at the fake Bee CLI); env: the .env file; world: what Bee has.
 */
export function project({ config, env = {}, world = {} } = {}) {
  const dir = tmp();
  const configPath = join(dir, "bee-router.json");
  const worldPath = join(dir, "world.json");
  const w = { timezone: "America/Chicago", conversations: [], todos: [], journals: [], daily_summaries: [], facts: [], clusters: [], ...world };
  // Written beside it and moved into place: the pretend Bee CLI never reads half a file. Windows
  // refuses the move for the moment that CLI has the old file open, so it is tried again.
  const save = () => {
    writeFileSync(`${worldPath}.new`, JSON.stringify(w));
    for (let tries = 0; ; tries++) {
      try { return renameSync(`${worldPath}.new`, worldPath); }
      catch (e) {
        if (!["EPERM", "EBUSY", "EACCES"].includes(e.code) || tries >= 50) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  };
  save();
  const raw = { ...config, bee: { finalizeGraceSeconds: 0, ...(config.bee ?? {}), command: ["node", FAKE_BEE, "--world", worldPath] } };
  writeFileSync(configPath, JSON.stringify(raw, null, 2));
  writeFileSync(join(dir, ".env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
  return {
    dir, configPath, worldPath, world: w,
    /** Changes what Bee has: setWorld((w) => { w.conversations.push(…) }) */
    setWorld(fn) { fn(w); save(); },
    load: () => loadConfig(configPath, { processEnv: {} }),
    read: (...p) => readFileSync(join(dir, ...p), "utf8"),
    json: (...p) => JSON.parse(readFileSync(join(dir, ...p), "utf8")),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export { mkdirSync, writeFileSync, readFileSync, rmSync, join };
