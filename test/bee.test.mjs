// The Bee CLI as the router uses it: its answers and its refusals.
//
// The pretend CLI behaves as the real one (0.9.0) was seen to when run against a made-up server:
// a command that fails gives its reason on stderr, prints how it is used on stdout, and exits 1.

import test from "node:test";
import assert from "node:assert/strict";
import { createBee, isLoginError, isGone, firstLine } from "../src/bee.mjs";
import { ProcessError } from "../src/proc.mjs";
import { project, FAKE_BEE } from "../test-support/helpers.mjs";

const account = (world = {}) => project({ config: {}, world });
const cli = (p) => ["node", FAKE_BEE, "--world", p.worldPath];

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
