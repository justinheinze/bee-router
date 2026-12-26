// The commands the docs show, checked against the tool: a command that isn't one, an option it
// doesn't take or a preset that isn't there would send a reader, or an agent, the wrong way.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { main, parseArgs } from "../src/cli.mjs";
import { catalog } from "../src/setup.mjs";
import { ADAPTER_TYPES } from "../src/destinations/index.mjs";
import { blocks, DOCS } from "../test-support/docs.mjs";
import { ROOT, tmp, readFileSync, rmSync, join } from "../test-support/helpers.mjs";

/** The agents' guide is a doc too: an agent runs what it shows. */
const SOURCES = [...DOCS, "site/llms.txt"];

/** One line of shell as its words, up to a comment, a pipe, a redirect or "&&". Null when a quote never closes. */
function wordsOf(line) {
  const out = [];
  let cur = null, quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur ??= ""; continue; }
    if (/\s/.test(ch)) { if (cur != null) { out.push(cur); cur = null; } continue; }
    if (cur == null && (ch === "#" || ch === "|" || ch === "<" || ch === ">" || ch === ";" || line.startsWith("&&", i))) break;
    cur = (cur ?? "") + ch;
  }
  if (quote) return null;
  if (cur != null) out.push(cur);
  return out;
}

/** Every line of the docs' terminal examples that runs bee-router: [{ doc, line, args }]. */
function shown() {
  const out = [];
  for (const doc of SOURCES) {
    for (const b of blocks(doc)) {
      // "text" blocks are transcripts: there a command is the line after a "$ ".
      if (!["sh", "powershell", "text"].includes(b.lang)) continue;
      b.code.split("\n").forEach((raw, i) => {
        const m = raw.match(b.lang === "text" ? /^\$ bee-router(?:\.cmd)?(?=\s|$)(.*)$/ : /^\s*bee-router(?:\.cmd)?(?=\s|$)(.*)$/);
        if (m) out.push({ doc, line: b.line + 1 + i, text: raw.trim(), args: wordsOf(m[1]) });
      });
    }
  }
  return out;
}

const PARTS = {
  route: ["add", "set", "remove", "test"],
  destination: ["presets", "add", "set", "remove", "test"],
  secret: ["set"],
  service: ["install", "uninstall", "status", "print"],
};

test("every bee-router command the docs show is one the tool has, with options it takes", async () => {
  const help = [];
  assert.equal(await main(["help"], { out: (line = "") => help.push(line), err: () => {} }), 0);
  const commands = new Set(help.join("\n").split("\n").map((l) => l.match(/^ {2}([a-z][a-z-]+)(?= )/)?.[1]).filter(Boolean));
  for (const also of ["run", "help", "version"]) commands.add(also);
  const presets = catalog().presets.map((p) => p.id);
  const examples = readdirSync(join(ROOT, "examples")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));

  const lines = shown();
  // If these drop to nothing, the test has stopped looking.
  assert.ok(lines.length >= 40, `${lines.length} commands were found in the docs`);
  const used = new Set();
  for (const { doc, line, text, args } of lines) {
    const where = `${doc}:${line}: ${text}`;
    assert.ok(args, `${where}: a quote is never closed`);
    let parsed;
    assert.doesNotThrow(() => { parsed = parseArgs(args); }, where);
    const { flags, rest } = parsed;
    const command = rest[0] ?? "run";
    assert.ok(commands.has(command), `${where}: "${command}" isn't a command`);
    used.add(command);
    if (PARTS[command]) assert.ok(PARTS[command].includes(rest[1]), `${where}: ${command} takes ${PARTS[command].join(", ")}`);
    if (flags.preset) assert.ok(presets.includes(flags.preset), `${where}: there is no preset "${flags.preset}"`);
    if (flags.example) assert.ok(examples.includes(flags.example), `${where}: there is no example "${flags.example}"`);
    if (command === "destination" && flags.type) assert.ok(ADAPTER_TYPES.includes(flags.type), `${where}: "${flags.type}" isn't a kind of destination`);
    // A private value on a command line stays in the shell's history: the docs never show one.
    if (command === "secret") assert.equal(rest.length, 3, `${where}: the value doesn't go on the command line`);
  }
  // Each way of setting up from a terminal is shown somewhere. ("mcp" is shown as an agent's settings, in JSON.)
  for (const command of ["open", "routes", "route", "destinations", "destination", "secrets", "secret", "check", "init", "config-key"]) {
    assert.ok(used.has(command), `the docs show "bee-router ${command}" in an example`);
  }
});

test("the setup an agent is shown in its guide works as written, from a fresh start", async () => {
  const guide = blocks("site/llms.txt");
  const steps = guide.find((b) => b.lang === "sh" && b.code.includes("bee-router destination add"));
  assert.ok(steps, "the guide shows how to add a destination");
  const dir = tmp();
  try {
    const run = async (args) => {
      const out = [], err = [];
      const code = await main(args, { out: (s = "") => out.push(s), err: (s = "") => err.push(s), env: {}, cwd: dir, ask: null, input: async () => "", launch: async () => false });
      return { code, out: out.join("\n"), err: err.join("\n") };
    };
    assert.equal((await run(["init"])).code, 0);
    const said = [];
    for (const raw of steps.code.split("\n")) {
      const m = raw.match(/^bee-router(?=\s)(.*)$/);
      if (!m) continue;
      const r = await run(wordsOf(m[1]));
      assert.equal(r.code, 0, `${raw.trim()}\n${r.out}\n${r.err}`);
      said.push(r.out);
    }
    assert.ok(said.length >= 5, `${said.length} commands were run`);
    const all = said.join("\n");
    assert.match(all, /Adds the destination ideas: files in a folder\./);
    assert.match(all, /Adds the route Ideas: its conversations go to ideas\./);
    assert.match(all, /Goes to Ideas, because you said “bee idea”\. It is delivered to ideas\./);
    const saved = JSON.parse(readFileSync(join(dir, "bee-router.json"), "utf8"));
    assert.deepEqual(saved.routes.Ideas, { to: "ideas", description: "Things to build or write" });
    assert.deepEqual(saved.rules.tags, [{ phrases: ["bee idea"], route: "Ideas" }]);
    // Setting it up delivered nothing and made no folder for notes.
    assert.equal(existsSync(join(dir, "Ideas")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
