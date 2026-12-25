import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { signatureHeaders } from "../src/sign.mjs";

test("github: matches the example in GitHub's webhook documentation", () => {
  const h = signatureHeaders({ scheme: "github", secret: "It's a Secret to Everybody" }, { body: "Hello, World!", id: "x" });
  assert.equal(h["X-Hub-Signature-256"], "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17");
});

test("standard-webhooks: matches the example in the Standard Webhooks / Svix documentation", () => {
  const h = signatureHeaders(
    { scheme: "standard-webhooks", secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw" },
    { body: '{"test": 2432232314}', id: "msg_p5jXN8AQM9LWM0D4loKWxJek", nowMs: 1614265330 * 1000 },
  );
  assert.equal(h["webhook-id"], "msg_p5jXN8AQM9LWM0D4loKWxJek");
  assert.equal(h["webhook-timestamp"], "1614265330");
  assert.equal(h["webhook-signature"], "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
});

test("hermes: timestamp and a hex HMAC of 'timestamp.body'", () => {
  const body = '{"event_type":"bee.conversation","id":"1"}';
  const h = signatureHeaders({ scheme: "hermes", secret: "route-secret" }, { body, id: "1", nowMs: 1_800_000_000_123 });
  assert.equal(h["X-Webhook-Timestamp"], "1800000000");
  assert.equal(h["X-Webhook-Signature-V2"], createHmac("sha256", "route-secret").update(`1800000000.${body}`).digest("hex"));
});

test("hmac-sha256: the default header, and a custom one", () => {
  const body = '{"a":1}';
  const hex = createHmac("sha256", "k").update(body).digest("hex");
  assert.deepEqual(signatureHeaders({ secret: "k" }, { body, id: "1" }), { "X-Bee-Router-Signature": `sha256=${hex}` });
  const b64 = createHmac("sha256", "k").update(body).digest("base64");
  assert.deepEqual(
    signatureHeaders({ scheme: "hmac-sha256", secret: "k", header: "X-Sig", prefix: "", encoding: "base64" }, { body, id: "1" }),
    { "X-Sig": b64 },
  );
});

test("no signing asked for, no headers; a scheme that doesn't exist or a missing secret is an error", () => {
  assert.deepEqual(signatureHeaders(undefined, { body: "x", id: "1" }), {});
  assert.throws(() => signatureHeaders({ scheme: "md5", secret: "k" }, { body: "x", id: "1" }), /no signing scheme "md5"/);
  assert.throws(() => signatureHeaders({ scheme: "github" }, { body: "x", id: "1" }), /needs a secret/);
});
