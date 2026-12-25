// The Bee CLI as the router uses it: its answers, its refusals and its live stream.
//
// The pretend CLI behaves as the real one (0.9.0) was seen to when run against a made-up server:
// a command that fails gives its reason on stderr, prints how it is used on stdout, and exits 1;
// a stream prints a line on connecting (blank, when the server's hello carries nothing) and then
// one line of JSON an event; and the CLI is a launcher that starts the real program and waits.

import test from "node:test";
import assert from "node:assert/strict";
import { createBee, windowsBee, isLoginError, isGone, firstLine } from "../src/bee.mjs";
import { run, ProcessError } from "../src/proc.mjs";
import { project, until, sleep, FAKE_BEE, FIX, readFileSync, join } from "../test-support/helpers.mjs";

const LAUNCHER = join(FIX, "fake-bee-launcher.mjs");
const account = (world = {}) => project({ config: {}, world });
const cli = (p, program = FAKE_BEE) => ["node", program, "--world", p.worldPath];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The process ids the pretend CLI wrote down, for the calls that began with this word. */
const pidsOf = (p, what) => { try { return readFileSync(join(p.dir, "pids"), "utf8").split("\n").filter((l) => l.startsWith(`${what} `)).map((l) => Number(l.split(" ")[1])); } catch { return []; } };

/** Starts the stream and keeps what it reported, with the time each thing came. */
function listen(bee, types = ["update-conversation"]) {
  const got = { lines: [], said: [], closed: null, started: Date.now() };
  const at = () => Date.now() - got.started;
  got.handle = bee.stream(types, {
    onLine: (line) => got.lines.push({ line, at: at() }),
    onStderr: (line) => got.said.push(line),
    onClose: (code) => { got.closed = { code, at: at() }; },
  });
  return got;
}

test("a refusal is one line: the reason the CLI gave, and never its usage text", async () => {
  const p = account();
  try {
    const bee = createBee(() => cli(p));
    const gone = await bee.json("conversations", "get", "999").catch((e) => e);
    assert.ok(gone instanceof ProcessError);
    assert.equal(gone.message, "bee conversations get exited 1: Conversation not found");
    assert.equal(gone.code, 1);
    assert.match(gone.stdout, /\[--json\]/, "what it printed is kept, for whoever wants all of it");
    assert.ok(isGone(gone));

    // A reason of several lines, as when Bee's servers answer with an error page: its first line.
    p.setWorld((w) => { w.fail = "Request failed: first line of the reason\n<html>\n<body>502 Bad Gateway</body>\n</html>"; });
    const long = await bee.json("conversations", "list", "--limit", "5").catch((e) => e);
    assert.equal(long.message, "bee conversations list exited 1: Request failed: first line of the reason");
    assert.equal(long.stderr.trim().split("\n").length, 4, "the rest of it is kept too");
    assert.ok(!isLoginError(long) && !isGone(long));

    p.setWorld((w) => { w.fail = "login"; });
    const login = await bee.json("me").catch((e) => e);
    assert.equal(login.message, 'bee me exited 1: Not logged in. Run "bee login" first.');
    assert.ok(isLoginError(login));

    p.setWorld((w) => { w.fail = "down"; });
    assert.equal((await bee.json("todos", "list").catch((e) => e)).message, "bee todos list exited 1: Request failed with status 503");
    for (const e of [gone, long, login]) assert.doesNotMatch(e.message, /\n|--json|--limit|List /);
  } finally { p.cleanup(); }
});

test("a refusal's reason is found whatever surrounds it, and the kind of refusal is still told", async () => {
  const failing = (stderr, stdout = "bee me [--json]\n\nShow who is logged in.\n", code = 1) => createBee(() => "bee", {
    runner: async () => { throw new ProcessError(`bee me --json exited ${code}: ${stderr.trim().slice(0, 400)}`, { code, stdout, stderr }); },
  });
  const said = async (...a) => (await failing(...a).json("me").catch((e) => e));

  // Node's own warnings come first when the CLI's launcher has something to complain about.
  assert.equal((await said("(node:4242) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.\n(Use `node --trace-deprecation ...` to show where the warning was created)\nRequest failed with status 500\n")).message,
    "bee me exited 1: Request failed with status 500");
  // Nothing said: only that it failed. The usage on stdout is not a reason.
  const silent = await said("", "bee me [--json]\n\nShow who is logged in.\n", 3);
  assert.equal(silent.message, "bee me exited 3, and didn't say why");
  // A reason that goes on and on is cut.
  const cut = (await said(`${"x".repeat(900)}\n`)).message;
  assert.ok(cut.length < 280 && cut.endsWith("…"), cut);
  // "Log in again" and "Bee doesn't have it" are read from all of the reason, as before.
  const later = await said("Request refused\nYour session has expired: run bee login\n");
  assert.equal(later.message, "bee me exited 1: Request refused");
  assert.ok(isLoginError(later));
  assert.ok(isGone(await said("Request refused\nTodo not found.\n")));
  assert.ok(!isGone(await said("Request failed with status 500\n")));

  // Not a refusal by the CLI: it never ran, or ran too long. Said in one line already, and passed on as it is.
  const never = new ProcessError("bee isn't installed, or isn't on the PATH", { notFound: true });
  assert.equal(await createBee(() => "bee", { runner: async () => { throw never; } }).json("me").catch((e) => e), never);

  assert.equal(firstLine("\n  \nfirst\nsecond"), "first");
  assert.equal(firstLine(""), "");
  assert.equal(firstLine(null), "");
});

test("an answer that isn't JSON says so in one line", async () => {
  const bee = createBee(() => "bee", { runner: async () => "<html>\n<body>Sign in</body>\n</html>\n" });
  await assert.rejects(bee.json("conversations", "list"), /^Error: bee conversations list didn't answer with JSON: <html>$/);
});

test("the stream: an event is a line of JSON, and the line printed on connecting counts once the stream has lasted", async () => {
  const p = account();
  const streams = [];
  const open = (aliveMs) => { const got = listen(createBee(() => cli(p), { aliveMs })); streams.push(got); return got; };
  try {
    // The server's hello carries nothing, so the CLI prints a blank line. Counted, but only after a moment.
    const blank = open(300);
    await until(() => blank.lines.length === 1, { what: "the blank line to count" });
    assert.ok(blank.lines[0].at >= 300, `counted after ${blank.lines[0].at} ms`);
    assert.equal(blank.lines[0].line, "");
    // An event counts at once.
    p.setWorld((w) => { w.streamTick = 1; w.streamId = 7; });
    await until(() => blank.lines.length === 2, { what: "the event" });
    assert.deepEqual(JSON.parse(blank.lines[1].line), { conversation_id: 7, short_summary: "updated" });
    blank.handle.kill();
    await until(() => blank.closed, { what: "the stream to stop" });
    assert.deepEqual(blank.said, []);

    // A hello that is an event counts at once: long before the moment is over.
    p.setWorld((w) => { w.streamHello = "json"; });
    const json = open(60_000);
    await until(() => json.lines.length === 1, { what: "the hello" });
    json.handle.kill();
    await until(() => json.closed);

    // A hello in words is like a blank one.
    p.setWorld((w) => { w.streamHello = "ok"; });
    const word = open(250);
    await until(() => word.lines.length === 1, { what: "the word to count" });
    assert.ok(word.lines[0].at >= 250);
    word.handle.kill();
    await until(() => word.closed);

    // No hello at all: nothing counts until an event comes.
    p.setWorld((w) => { w.streamHello = "none"; });
    const none = open(50);
    await sleep(600);
    assert.deepEqual(none.lines, []);
    p.setWorld((w) => { w.streamTick = 2; });
    await until(() => none.lines.length === 1, { what: "the first event" });
    none.handle.kill();
    await until(() => none.closed);
  } finally {
    for (const s of streams) s.handle.kill();
    p.cleanup();
  }
});

test("the stream: one that fails is never a sign of life, and says why once, in one line", async () => {
  const page = "Stream failed: 502 <html>\n<head><title>502 Bad Gateway</title></head>\n<body>\n<center><h1>502 Bad Gateway</h1></center>\n</body>\n</html>";
  const p = account({ streamFail: page });
  const streams = [];
  const open = (aliveMs = 150) => { const got = listen(createBee(() => cli(p), { aliveMs })); streams.push(got); return got; };
  try {
    // It can't be opened. The usage text the CLI prints as it goes is not an event.
    const refused = open();
    await until(() => refused.closed, { what: "the stream to end" });
    await sleep(300);
    assert.deepEqual(refused.lines, []);
    assert.deepEqual(refused.said, ["Stream failed: 502 <html>"]);
    assert.equal(refused.closed.code, 1);

    // It connects, and breaks before it has lasted: the line printed on connecting doesn't count either.
    p.setWorld((w) => { w.streamFail = null; });
    const broke = open(1500);
    await sleep(250);   // connected by now, its blank line printed
    p.setWorld((w) => { w.streamFail = "ECONNRESET: The socket connection was closed unexpectedly."; });
    await until(() => broke.closed, { what: "the stream to break" });
    await sleep(1700);
    assert.deepEqual(broke.lines, []);
    assert.deepEqual(broke.said, ["ECONNRESET: The socket connection was closed unexpectedly."]);

    // The server ends it without a word, at once.
    p.setWorld((w) => { w.streamFail = null; w.streamExit = 0; });
    const ended = open();
    await until(() => ended.closed);
    await sleep(300);
    assert.deepEqual([ended.lines, ended.said, ended.closed.code], [[], [], 0]);
  } finally {
    for (const s of streams) s.handle.kill();
    p.cleanup();
  }
});

test("the CLI is a launcher in front of the real program: stopping the stream stops both", async () => {
  const p = account({ streamHello: "json" });
  p.setWorld((w) => { w.pids = join(p.dir, "pids"); });
  let program;
  try {
    const got = listen(createBee(() => cli(p, LAUNCHER), { aliveMs: 50 }));
    await until(() => got.lines.length === 1, { what: "the stream to connect" });
    [program] = pidsOf(p, "stream");
    assert.ok(alive(program));
    got.handle.kill();
    await until(() => got.closed, { timeoutMs: 3000, what: "the stream to be over once it is stopped" });
    await until(() => !alive(program), { timeoutMs: 3000, what: "the program behind the launcher to stop" });
    got.handle.kill();   // stopping what has stopped does nothing
  } finally {
    if (program) { try { process.kill(program, "SIGKILL"); } catch {} }
    p.cleanup();
  }
});

test("a command that runs too long is reported when the time is up, though what it started is still running", async () => {
  const p = account({ hang: true });
  p.setWorld((w) => { w.pids = join(p.dir, "pids"); });
  try {
    const began = Date.now();
    const e = await run("node", [LAUNCHER, "--world", p.worldPath, "me", "--json"], { timeoutMs: 1000 }).catch((x) => x);
    assert.ok(e instanceof ProcessError && e.timedOut, String(e));
    assert.match(e.message, /^node took longer than 1 seconds$/);
    assert.ok(Date.now() - began < 5000, `reported after ${Date.now() - began} ms`);
  } finally {
    for (const pid of pidsOf(p, "me")) { try { process.kill(pid, "SIGKILL"); } catch {} }
    p.cleanup();
  }
});

test("Windows uses the native npm executable, skipping the command wrapper", async () => {
  const p = account();
  const { mkdirSync, writeFileSync } = await import("node:fs");
  try {
    const prefix = join(p.dir, "Program Files");
    const pkg = join(prefix, "node_modules", "@beeai", "cli", "dist", "platforms", "windows-x64");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(prefix, "bee.cmd"), "");
    assert.equal(windowsBee(prefix, "x64"), null);
    writeFileSync(join(pkg, "bee.exe"), "");
    assert.equal(windowsBee(`missing;${prefix}`, "x64"), join(pkg, "bee.exe"));
    writeFileSync(join(prefix, "bee.exe"), "");
    assert.equal(windowsBee(prefix), join(prefix, "bee.exe"));
  } finally { p.cleanup(); }
});
