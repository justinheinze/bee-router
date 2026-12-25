// Signing a webhook, so the receiver knows it came from this router and nobody changed it.
//
//   hmac-sha256        X-Bee-Router-Signature: sha256=<hex HMAC of the body>      (the default)
//   github             X-Hub-Signature-256: sha256=<hex HMAC of the body>        (GitHub's scheme)
//   standard-webhooks  webhook-id, webhook-timestamp, webhook-signature: v1,<base64 HMAC of "id.timestamp.body">
//   hermes             X-Webhook-Timestamp, X-Webhook-Signature-V2: <hex HMAC of "timestamp.body">
//
// The signature covers the exact bytes sent, so sign the body string that goes on the wire.

import { createHmac } from "node:crypto";

export const SCHEMES = ["hmac-sha256", "github", "standard-webhooks", "hermes"];

const hmac = (key, message, encoding) => createHmac("sha256", key).update(message).digest(encoding);

/**
 * sign: { scheme, secret, header?, prefix?, encoding? }   (secret already filled in)
 * Returns the headers to add.
 */
export function signatureHeaders(sign, { body, id, nowMs = Date.now() }) {
  if (!sign) return {};
  const scheme = sign.scheme ?? "hmac-sha256";
  const secret = sign.secret;
  if (typeof secret !== "string" || !secret) throw new Error("a signed webhook needs a secret");
  const ts = String(Math.floor(nowMs / 1000));

  if (scheme === "github") return { "X-Hub-Signature-256": `sha256=${hmac(secret, body, "hex")}` };

  if (scheme === "hermes") {
    return { "X-Webhook-Timestamp": ts, "X-Webhook-Signature-V2": hmac(secret, `${ts}.${body}`, "hex") };
  }

  if (scheme === "standard-webhooks") {
    // The secret is base64 after "whsec_"; one without the prefix is used as plain text.
    const key = secret.startsWith("whsec_") ? Buffer.from(secret.slice(6), "base64") : Buffer.from(secret, "utf8");
    return {
      "webhook-id": String(id),
      "webhook-timestamp": ts,
      "webhook-signature": `v1,${hmac(key, `${id}.${ts}.${body}`, "base64")}`,
    };
  }

  if (scheme === "hmac-sha256") {
    const encoding = sign.encoding ?? "hex";
    if (!["hex", "base64"].includes(encoding)) throw new Error(`sign.encoding is "hex" or "base64", not "${encoding}"`);
    return { [sign.header ?? "X-Bee-Router-Signature"]: `${sign.prefix ?? "sha256="}${hmac(secret, body, encoding)}` };
  }

  throw new Error(`there is no signing scheme "${scheme}" (${SCHEMES.join(", ")})`);
}
