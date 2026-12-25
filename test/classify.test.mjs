import test from "node:test";
import assert from "node:assert/strict";
import { routePrompt, noisePrompt, commandQuestion, readCommandAnswer, createClassifier } from "../src/classify.mjs";
import { decide } from "../src/rules.mjs";
import { conv, said, sample, tmp, readFileSync, rmSync, join, FAKE_CLASSIFIER, FAKE_CLAUDE } from "../test-support/helpers.mjs";

const cfg = sample();
const SECRET = "SECRET_TRANSCRIPT_PHRASE_NEVER_IN_PROMPT";
const atHome = () => said(`${SECRET} talking about weekend dinner and groceries with family and the school plans for next week`, {
  primary_location: { address: "12 Example Street, Springfield", latitude: 42.15, longitude: -72.5 },
});

test("the question about a route has the summary, the time and the place, and never the transcript", () => {
  const prompt = routePrompt(atHome(), cfg, { place: { name: "Home", route: "Personal" } });
  assert.match(prompt, /^About the user: Runs partnerships at a logistics software company\. Married, two kids\.\n/);
  assert.match(prompt, /Which of the user's spaces does this recorded conversation belong in: Work, Personal\?/);
  assert.match(prompt, /\n- Work: Customers, prospects, colleagues, the product\.\n- Personal: Family, friends, home, health, errands\.\n/);
  assert.match(prompt, /Saved place hint: recorded at "Home" \(usually Personal\)/);
  assert.match(prompt, /Location: 12 Example Street, Springfield/);
  assert.match(prompt, /When: Tue, Mar 2, 2027, 9:00\sAM \(10 min\)/);
  assert.match(prompt, /Summary: Chat with Acme logistics lead about EDI\nSpoke with Dana/);
  assert.doesNotMatch(prompt, new RegExp(SECRET));
  assert.doesNotMatch(noisePrompt(atHome(), cfg, "Trade Expo 2027"), new RegExp(SECRET));
});

test("it is given the transcript only when the config says so", () => {
  const sees = sample((c) => { c.rules.classifier = { type: "command", run: ["x"], sees: "transcript" }; return c; });
  assert.match(routePrompt(atHome(), sees), new RegExp(`Transcript:\\nSam: ${SECRET}`));
  assert.match(noisePrompt(atHome(), sees, "x"), new RegExp(SECRET));
  assert.match(commandQuestion("route", atHome(), sees).conversation.transcript_text, new RegExp(SECRET));
  assert.equal(commandQuestion("route", atHome(), cfg).conversation.transcript_text, undefined);
});

test("the question about noise names the schedule, and a config can say what counts as worth keeping", () => {
  const p = noisePrompt(conv(), cfg, "Trade Expo 2027");
  assert.match(p, /This conversation was recorded during "Trade Expo 2027" and is about to be filed\./);
  assert.match(p, /Any real conversation, meeting, follow-up, or idea is NOT noise\./);
  assert.match(p, /When in doubt, answer noise: false\./);
  const own = sample((c) => { c.rules.classifier = { type: "claude-cli", keepHint: "Anything about a customer is NOT noise." }; return c; });
  assert.match(noisePrompt(conv(), own, "x"), /Anything about a customer is NOT noise\./);
  assert.doesNotMatch(noisePrompt(conv(), own, "x"), /Any real conversation/);
});

test("what a classifier program is asked", () => {
  const q = commandQuestion("route", conv(), cfg, { place: { name: "Home", route: "Personal", lat: 1, lng: 2 } });
  assert.equal(q.question, "route");
  assert.equal(q.nothing, "Nothing");
  assert.deepEqual(q.routes, [
    { name: "Work", description: "Customers, prospects, colleagues, the product." },
    { name: "Personal", description: "Family, friends, home, health, errands." },
  ]);
  assert.equal(q.conversation.id, "5001");
  assert.deepEqual(q.conversation.place_hint, { name: "Home", route: "Personal" });
  assert.equal(commandQuestion("noise", conv(), cfg, { context: "Trade Expo 2027" }).context, "Trade Expo 2027");
});

test("what a classifier program may answer", () => {
  const names = ["Work", "Personal"];
  assert.deepEqual(readCommandAnswer("route", '{"route":"work"}', names), { route: "Work", confident: true });
  assert.deepEqual(readCommandAnswer("route", '{"route":"Personal","confident":false}', names), { route: "Personal", confident: false });
  assert.deepEqual(readCommandAnswer("route", "thinking…\nPersonal\n", names), { route: "Personal", confident: true });
  assert.deepEqual(readCommandAnswer("route", '"Work"', names), { route: "Work", confident: true });
  assert.deepEqual(readCommandAnswer("route", '{"route":null}', names), { route: "Nothing", confident: true });
  assert.deepEqual(readCommandAnswer("route", "nothing", names), { route: "Nothing", confident: true });
  assert.deepEqual(readCommandAnswer("route", "skip", names), { route: "Nothing", confident: true });
  assert.throws(() => readCommandAnswer("route", "Hobbies", names), /"Hobbies", which isn't a route \(Work, Personal\)/);
  assert.deepEqual(readCommandAnswer("noise", '{"noise":true}', names), { noise: true, confident: true });
  assert.deepEqual(readCommandAnswer("noise", '{"noise":false,"confident":false}', names), { noise: false, confident: false });
  assert.deepEqual(readCommandAnswer("noise", "keep", names), { noise: false, confident: true });
  assert.deepEqual(readCommandAnswer("noise", "YES", names), { noise: true, confident: true });
  assert.throws(() => readCommandAnswer("noise", "maybe", names), /not \{"noise": true\|false\}/);
});

test("no classifier unless the config asks for one", () => {
  const none = createClassifier(() => cfg);
  assert.equal(none.enabled, false);
  assert.equal(none.label, "the classifier");
  const claude = createClassifier(() => sample((c) => { c.rules.classifier = { type: "claude-cli" }; return c; }));
  assert.equal(claude.enabled, true);
  assert.equal(claude.label, "Claude");
  const named = createClassifier(() => sample((c) => { c.rules.classifier = { type: "command", run: ["x"], label: "the sorter" }; return c; }));
  assert.equal(named.label, "the sorter");
});

test("a classifier program is run with the question on its standard input", async () => {
  const dir = tmp();
  const logPath = join(dir, "asked.jsonl");
  process.env.FAKE_CLASSIFIER_LOG = logPath;
  try {
    const withProgram = sample((c) => { c.rules.classifier = { type: "command", run: ["node", FAKE_CLASSIFIER], label: "the sorter" }; return c; });
    const cl = createClassifier(() => withProgram);
    assert.deepEqual(await cl.route(conv({ summary: "[work] a pricing call" })), { route: "Work", confident: true });
    assert.deepEqual(await cl.route(conv({ summary: "[home] dinner plans" })), { route: "Personal", confident: true });
    assert.deepEqual(await cl.route(conv({ summary: "[noise] a television" })), { route: "Nothing", confident: true });
    assert.deepEqual(await cl.noise(conv({ summary: "[noise] a television" }), "Trade Expo 2027"), { noise: true, confident: true });
    await assert.rejects(cl.route(conv({ summary: "[crash]" })), /exited 3: boom/);
    const asked = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(asked[0].question, "route");
    assert.equal(asked[0].conversation.summary, "[work] a pricing call");
    assert.equal(asked[3].question, "noise");
    assert.equal(asked[3].context, "Trade Expo 2027");

    // Through decide(): sure answers are used, a crash falls back and says why.
    assert.equal((await decide(conv({ summary: "[work] a pricing call" }), { cfg: withProgram, classifier: cl })).why, "the sorter's call");
    assert.equal((await decide(conv({ summary: "[unsure] hmm" }), { cfg: withProgram, classifier: cl })).why, "the sorter wasn't sure");
    assert.equal((await decide(conv({ summary: "[noise] tv" }), { cfg: withProgram, classifier: cl })).skip, "nothing worth keeping (the sorter's call)");
    const crashed = await decide(conv({ summary: "[crash]" }), { cfg: withProgram, classifier: cl });
    assert.equal(crashed.route, "Personal");
    assert.match(crashed.why, /^the sorter failed \(node .* exited 3: boom\)$/);
  } finally {
    delete process.env.FAKE_CLASSIFIER_LOG;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude Code is asked with no tools, no saved session, a fixed answer shape, and the prompt on standard input", async () => {
  const dir = tmp();
  const logPath = join(dir, "claude.jsonl");
  process.env.FAKE_CLAUDE_LOG = logPath;
  try {
    const withClaude = sample((c) => { c.rules.classifier = { type: "claude-cli", command: ["node", FAKE_CLAUDE], model: "haiku" }; return c; });
    const cl = createClassifier(() => withClaude);
    assert.deepEqual(await cl.route(conv({ summary: "[home] dinner plans" })), { route: "Personal", confident: true });
    assert.deepEqual(await cl.route(conv({ summary: "[work] [unsure]" })), { route: "Work", confident: false });
    assert.deepEqual(await cl.noise(conv({ summary: "[noise] tv" }), "Trade Expo 2027"), { noise: true, confident: true });
    const calls = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const [first] = calls;
    assert.deepEqual(first.argv.slice(0, 9), ["-p", "--model", "haiku", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--no-session-persistence"]);
    assert.deepEqual(JSON.parse(first.argv[first.argv.indexOf("--json-schema") + 1]).properties.space.enum, ["Work", "Personal", "Nothing"]);
    assert.equal(first.argv.at(-1), "Pick the space for the conversation on stdin.");
    assert.match(first.input, /Summary: Chat with Acme logistics lead about EDI\n\[home\] dinner plans/);
    assert.equal(calls[2].argv.at(-1), "Say whether the conversation on stdin is clearly noise.");
  } finally {
    delete process.env.FAKE_CLAUDE_LOG;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a change to the config applies to the next question", async () => {
  let current = sample((c) => { c.rules.classifier = { type: "none" }; return c; });
  const cl = createClassifier(() => current);
  assert.equal(cl.enabled, false);
  await assert.rejects(cl.route(conv()), /no classifier/);
  current = sample((c) => { c.rules.classifier = { type: "command", run: ["node", FAKE_CLASSIFIER] }; return c; });
  assert.equal(cl.enabled, true);
  assert.deepEqual(await cl.route(conv({ summary: "[home]" })), { route: "Personal", confident: true });
});
