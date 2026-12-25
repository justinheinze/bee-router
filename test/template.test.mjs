import test from "node:test";
import assert from "node:assert/strict";
import { render, lookup, references, checkTemplate, redact, parseEnvFile, parseExpression, MissingSetting } from "../src/template.mjs";

const data = {
  id: "42",
  title: "Lunch with Dana",
  minutes: 12,
  resend: false,
  place: { name: "Home", address: "1 Main St" },
  schedule: null,
  speakers: ["Sam", "?"],
  transcript: [{ speaker: "Sam", text: "Hello {{title}} and ${SECRET}" }],
};

test("a string that is one placeholder keeps the value's type", () => {
  assert.equal(render("{{minutes}}", data), 12);
  assert.equal(render("{{resend}}", data), false);
  assert.deepEqual(render("{{place}}", data), { name: "Home", address: "1 Main St" });
  assert.deepEqual(render(" {{ speakers }} ", data), ["Sam", "?"]);
  assert.equal(render("{{schedule.name}}", data), null);
  assert.equal(render("{{nothing.here}}", data), null);
});

test("placeholders inside text become text", () => {
  assert.equal(render("#{{id}}: {{title}} ({{minutes}} min)", data), "#42: Lunch with Dana (12 min)");
  assert.equal(render("at {{schedule.name}}.", data), "at .");
  assert.equal(render("who: {{speakers}}", data), 'who: ["Sam","?"]');
});

test("objects and arrays are filled all the way down, keys are left alone", () => {
  const out = render({ "{{id}}": ["{{title}}", { n: "{{minutes}}", fixed: 3, none: null }] }, data);
  assert.deepEqual(out, { "{{id}}": ["Lunch with Dana", { n: 12, fixed: 3, none: null }] });
});

test("filters", () => {
  assert.equal(render("{{title | upper}}", data), "LUNCH WITH DANA");
  assert.equal(render("{{title | lower | slug}}", data), "lunch-with-dana");
  assert.equal(render("{{title | truncate:6}}", data), "Lunch…");
  assert.equal(render("{{schedule.name | default:'no show'}}", data), "no show");
  assert.equal(render('{{place.name | default:"x|y"}}', data), "Home");
  assert.equal(render('{{nope | default:"x|y"}}', data), "x|y");
  assert.equal(render("{{speakers | join:' and '}}", data), "Sam and ?");
  assert.equal(render("q={{title | urlencode}}", data), "q=Lunch%20with%20Dana");
  assert.equal(render("{{place | json}}", data), '{"name":"Home","address":"1 Main St"}');
  assert.throws(() => render("{{title | shout}}", data), /no filter "shout"/);
  assert.deepEqual(parseExpression(" a.b | default:\"x: y\" | upper "), {
    path: "a.b", filters: [{ name: "default", arg: "x: y" }, { name: "upper", arg: undefined }],
  });
});

test("text from a conversation is never read as a placeholder", () => {
  const out = render("{{transcript.0.text}} / ${SECRET}", data, { env: () => "s3cret-value" });
  assert.equal(out, "Hello {{title}} and ${SECRET} / s3cret-value");
});

test("settings come from the environment, are collected as secrets, and are missed loudly", () => {
  const secrets = new Set();
  const env = (n) => ({ TOKEN: "tok-123456", URL: "https://x.test/hook" }[n]);
  assert.equal(render("${URL}?t=${TOKEN}", {}, { env, secrets }), "https://x.test/hook?t=tok-123456");
  assert.deepEqual([...secrets].sort(), ["https://x.test/hook", "tok-123456"]);
  assert.throws(() => render("${MISSING}", {}, { env }), (e) => e instanceof MissingSetting && e.setting === "MISSING");
  assert.equal(render("$${NAME} costs $5", {}, { env }), "${NAME} costs $5");
});

test("lookup reads own properties only", () => {
  assert.equal(lookup(data, "constructor"), undefined);
  assert.equal(lookup(data, "place.__proto__"), undefined);
  assert.equal(lookup(data, "title.length"), 15);
  assert.equal(lookup(data, "speakers.1"), "?");
  assert.equal(lookup({ f() {} }, "f"), undefined);
});

test("a lazy getter is read only when a template asks for it", () => {
  let built = 0;
  const env = { id: "1" };
  Object.defineProperty(env, "markdown", { get() { built++; return "# doc"; }, enumerable: false });
  assert.equal(JSON.stringify(env), '{"id":"1"}');
  assert.equal(built, 0);
  assert.equal(render("{{markdown}}", env), "# doc");
  assert.equal(built, 1);
});

test("references lists what a template needs", () => {
  const r = references({ url: "${DRIVE_URL}", body: { a: "{{doc.blocks}}", b: "x {{title | upper}} ${T}", c: "$${NOT}" } });
  assert.deepEqual([...r.settings].sort(), ["DRIVE_URL", "T"]);
  assert.deepEqual([...r.paths].sort(), ["doc.blocks", "title"]);
});

test("checkTemplate finds typos before anything is sent", () => {
  assert.doesNotThrow(() => checkTemplate({ a: ["{{title | truncate:10}}", 3, null] }));
  assert.throws(() => checkTemplate({ a: "{{title | trunc:10}}" }), /no filter "trunc"/);
  assert.throws(() => checkTemplate("{{ }}"), /names nothing/);
});

test("redact removes secrets from messages", () => {
  assert.equal(redact("POST https://x.test/hook?t=tok-123456 failed", ["tok-123456", "ab"]), "POST https://x.test/hook?t=••• failed");
});

test("parseEnvFile", () => {
  const env = parseEnvFile('# comment\nA=1\nexport B="two words"\nC=\'x#y\'\nD=plain # note\n\nbad line\nE=\n');
  assert.deepEqual(env, { A: "1", B: "two words", C: "x#y", D: "plain", E: "" });
});
