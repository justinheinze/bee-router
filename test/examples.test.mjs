// The starting points `bee-router init --example <name>` offers. Each has to be a config with
// nothing to fix, and has to do something with the made-up items that ship with the tool.
// Nothing is delivered here, and no model is asked: the classifier is a pretend one.

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { main } from "../src/cli.mjs";
import { loadConfig, normalize, inspect } from "../src/config.mjs";
import { readiness } from "../src/destinations/index.mjs";
import { references, parseEnvFile } from "../src/template.mjs";
import { ROOT, FAKE_CLAUDE, tmp, readFileSync, writeFileSync, rmSync, join } from "../test-support/helpers.mjs";

const EXAMPLES = readdirSync(join(ROOT, "examples")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
const SAMPLES = readdirSync(join(ROOT, "samples")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
const raw = (name) => JSON.parse(readFileSync(join(ROOT, "examples", `${name}.json`), "utf8"));

async function cli(args, { cwd } = {}) {
  const out = [], err = [];
  const code = await main(args, { out: (s = "") => out.push(s), err: (s = "") => err.push(s), env: {}, cwd });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A value that passes for the setting: an address where one is wanted, a long word otherwise. */
const pretend = (name) => (/URL$/.test(name) ? `https://example.com/${name.toLowerCase()}` : `pretend-${name.toLowerCase()}-0123456789`);

test("the examples and the samples that ship", () => {
  assert.deepEqual(EXAMPLES, ["agent", "obsidian", "starter", "tasks", "webhook", "work-and-personal"]);
  assert.deepEqual(SAMPLES, ["conversation", "daily", "fact", "journal", "todo"]);
});

for (const name of EXAMPLES) {
  test(`example ${name}: nothing to fix, and it says in a sentence what it sets up`, () => {
    const example = raw(name);
    assert.ok(typeof example.$comment === "string" && example.$comment.length > 20, "it starts with a $comment");
    assert.deepEqual(inspect(normalize(example)), { errors: [], warnings: [] });
    // Nothing secret is written in an example: addresses of hooks and keys are ${SETTINGS}.
    assert.doesNotMatch(JSON.stringify(example), /hooks\.slack\.com|script\.google\.com\/macros|Bearer [A-Za-z0-9]/);
  });

  test(`example ${name}: init writes it, names its settings, and every destination is ready once they are filled in`, async () => {
    const dir = tmp();
    try {
      const made = await cli(["init", dir, "--example", name]);
      assert.equal(made.code, 0, made.err);
      const configPath = join(dir, "bee-router.json");
      assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), raw(name));

      // The .env it wrote has a line for each setting the example uses, and no values.
      const wanted = [...references(raw(name)).settings].sort();
      const envPath = join(dir, ".env");
      if (process.platform !== "win32") assert.equal(statSync(envPath).mode & 0o777, 0o600);
      const written = parseEnvFile(readFileSync(envPath, "utf8"));
      assert.deepEqual(Object.keys(written).sort(), wanted);
      assert.ok(Object.values(written).every((v) => v === ""), "no value is filled in for you");

      // Before the settings are filled in, a destination that needs one says which.
      const before = loadConfig(configPath, { processEnv: {} });
      const ctxOf = (loaded) => ({ env: loaded.env, secrets: new Set(), configDir: loaded.dir, dataDir: loaded.dataDir, version: "test" });
      for (const [dest, d] of Object.entries(before.cfg.destinations)) {
        const needs = [...references(d).settings];
        const r = readiness({ ...d, name: dest }, ctxOf(before));
        assert.equal(r.ready, needs.length === 0, `${dest}: ${r.detail}`);
        if (needs.length) assert.match(r.detail, new RegExp(`^${needs[0]} isn't set`));
      }

      writeFileSync(envPath, wanted.map((n) => `${n}=${pretend(n)}`).join("\n") + "\n", { mode: 0o600 });
      const after = loadConfig(configPath, { processEnv: {} });
      for (const [dest, d] of Object.entries(after.cfg.destinations)) {
        assert.deepEqual(readiness({ ...d, name: dest }, ctxOf(after)), { ready: true, detail: "set up" }, dest);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test(`example ${name}: what it would send for each made-up item`, async () => {
    const dir = tmp();
    try {
      // The example as written, except that a classifier is the pretend one: no model is asked in a test.
      const example = raw(name);
      if (example.rules?.classifier?.type === "claude-cli") example.rules.classifier.command = ["node", FAKE_CLAUDE];
      writeFileSync(join(dir, "bee-router.json"), JSON.stringify(example, null, 2));
      writeFileSync(join(dir, ".env"), [...references(example).settings].map((n) => `${n}=${pretend(n)}`).join("\n") + "\n", { mode: 0o600 });

      const sent = {};
      for (const type of SAMPLES) {
        const r = await cli(["test", "--sample", type, "--json", "--config", join(dir, "bee-router.json")]);
        assert.equal(r.code, 0, `${type}: ${r.err}`);
        const plan = JSON.parse(r.out);
        assert.equal(plan.results, null, "nothing is delivered without --deliver");
        if (plan.skip) { assert.match(plan.skip, /^no route takes /, `${type}: ${plan.skip}`); continue; }
        assert.ok(plan.deliveries.length >= 1, `${type} has somewhere to go`);
        for (const d of plan.deliveries) {
          assert.equal(d.ready, true, `${type} → ${d.destination}: ${d.detail}`);
          assert.equal(d.error, null, `${type} → ${d.destination}`);
          assert.ok(d.request && typeof d.request === "object", `${type} → ${d.destination} shows what it would send`);
          // What is shown never holds a setting's value.
          assert.doesNotMatch(JSON.stringify(d.request), /pretend-[a-z_]+-0123456789/, `${type} → ${d.destination}`);
        }
        sent[type] = plan;
      }
      assert.ok(Object.keys(sent).length >= 1, "the example does something with at least one kind of item");
      const expected = {
        "agent": ["conversation"], "obsidian": ["conversation", "daily", "journal", "todo"], "starter": ["conversation"],
        "tasks": ["todo"], "webhook": ["conversation"], "work-and-personal": ["conversation"],
      };
      assert.deepEqual(Object.keys(sent).sort(), expected[name]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test("example work-and-personal: the sample conversation is a prospect at the expo, and a personal one is archived too", async () => {
  const dir = tmp();
  try {
    const example = raw("work-and-personal");
    example.rules.classifier.command = ["node", FAKE_CLAUDE];
    example.timeZone = "America/Chicago";
    writeFileSync(join(dir, "bee-router.json"), JSON.stringify(example, null, 2));
    writeFileSync(join(dir, ".env"), [...references(example).settings].map((n) => `${n}=${pretend(n)}`).join("\n") + "\n", { mode: 0o600 });
    const config = ["--config", join(dir, "bee-router.json")];

    const work = JSON.parse((await cli(["test", "--sample", "--json", ...config])).out);
    assert.deepEqual([work.route, work.kind, work.why], ["Work", "prospect", "during Trade Expo 2027"]);
    assert.deepEqual(work.deliveries.map((d) => d.destination), ["drive"]);
    const body = JSON.parse(work.deliveries[0].request.body);
    assert.equal(body.token, "•••");
    assert.equal(body.title, "Prospect · 2027-02-07 · Booth chat with Northwind Logistics about a dispatcher pilot");
    assert.equal(body.subfolder, "Trade Expo 2027");
    assert.ok(Array.isArray(body.blocks) && body.blocks.length > 5);

    // Sent by hand to the other route: the agent and the private archive, and nothing for Drive.
    const personal = JSON.parse((await cli(["test", "--sample", "--json", "--route", "Personal", ...config])).out);
    assert.deepEqual(personal.deliveries.map((d) => [d.destination, d.type]), [["hermes", "hermes"], ["archive", "file"]]);
    assert.equal(personal.deliveries[1].request.path, join(dir, "archive", "Personal", "2027-02-07-9001-booth-chat-with-northwind-logistics-about-a-dispat.md"));
    const hermes = personal.deliveries[0].request;
    assert.equal(hermes.url, "http://127.0.0.1:8644/webhooks/bee");
    assert.deepEqual(Object.keys(JSON.parse(hermes.body)), ["event_type", "id", "title", "when", "started_at", "minutes", "place", "why", "bee_summary", "transcript"]);
    assert.ok(hermes.headers["x-webhook-signature-v2"], "signed the way Hermes checks");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
