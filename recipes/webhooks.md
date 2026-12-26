# Webhooks: n8n, Zapier, Make, Pipedream, your own server

A webhook destination posts each item as JSON to an address. Every automation tool has a "start
when a request arrives" trigger, and that is all this needs.

```sh
bee-router init --example webhook
```

```json
{
  "destinations": {
    "hook": { "type": "webhook", "url": "${WEBHOOK_URL}" }
  }
}
```

Put the address in `.env` as `WEBHOOK_URL=https://...`. The address of a hook is usually the only
thing protecting it, so it belongs there and not in the config.

Already running Worker Bee? Add the hook to the setup you have. In the console, open
**Destinations**, select **Add a destination** and pick **An automation or your own server**. Or
in a terminal:

```sh
bee-router destination add hook --preset webhook --route Everything
```

You are asked for the address, and it is kept in `.env` as `HOOK_URL`. `--route` names the route
that sends to the hook. `Everything` is the one a setup has until you write routes of your own, and
`bee-router routes` lists yours.

Most of these tools want to see one request before they let you build the rest of the flow. Send
a made-up conversation whenever one asks for a sample:

```sh
bee-router test --sample --deliver
```

## n8n

1. Add a **Webhook** node. Method `POST`, any path. Under Authentication choose **Header Auth** and
   make a credential with name `Authorization` and value `Bearer <a long random token>`.
2. Copy the **Production URL** into `.env` as `WEBHOOK_URL`, and the token as `N8N_TOKEN`.
3. Send the header:

   ```json
   "hook": {
     "type": "webhook",
     "url": "${WEBHOOK_URL}",
     "headers": { "Authorization": "Bearer ${N8N_TOKEN}" }
   }
   ```

4. Activate the workflow. (The Test URL only answers while the editor is listening.)

In later nodes the fields are under `body`: `{{ $json.body.title }}`, `{{ $json.body.summary }}`,
`{{ $json.body.transcript_text }}`.

## Zapier

Use the **Webhooks by Zapier** trigger with **Catch Hook** and put its address in `WEBHOOK_URL`.
Zapier flattens nested JSON, and a long list (the transcript, line by line) becomes unwieldy
there, so send a flat body:

```json
"hook": {
  "type": "webhook",
  "url": "${WEBHOOK_URL}",
  "body": {
    "id": "{{id}}",
    "title": "{{title}}",
    "summary": "{{summary}}",
    "when": "{{when}}",
    "place": "{{place_text}}",
    "route": "{{route}}",
    "transcript": "{{transcript_text | truncate:20000}}"
  }
}
```

## Make

Add **Webhooks › Custom webhook**, copy its address into `WEBHOOK_URL`, press "Redetermine data
structure" and run `bee-router test --sample --deliver` so Make learns the fields.

## Pipedream

Start a workflow with the **HTTP / Webhook** trigger and put its address in `WEBHOOK_URL`. The
payload is `steps.trigger.event.body`.

## Your own server

The payload is in the [README](../README.md#the-payload). Three headers help a receiver:

- `X-Bee-Router-Event`: `bee.conversation`, `bee.todo`, `bee.journal`, `bee.daily`, `bee.fact`,
  or `bee-router.alert`.
- `Idempotency-Key` (also sent as `X-Bee-Router-Delivery`): the same on every retry of one
  delivery. If you have seen it, answer 200 and do nothing.
- `X-Bee-Router-Signature`, when you add `"sign": { "secret": "${WEBHOOK_SECRET}" }`.

What to answer:

| You answer | The router |
|---|---|
| any `2xx` | marks it delivered |
| `429` or `5xx` | waits and sends it again later, without counting a retry |
| anything else | counts a retry; after five, sets the item aside and alerts you |

If you answer with JSON, the router can show parts of it in the console:
`"response": { "link": "url", "result": "message" }` shows your `url` as a link on the item and
your `message` beside it. Add `"ok": "ok"` and the delivery only counts when your `ok` field is true.

### Checking the signature

The signature is the HMAC-SHA256 of the body, exactly as it arrived, with your secret. Check it
before parsing the JSON.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

// rawBody: the bytes of the request body, before any JSON parsing.
function isFromBeeRouter(rawBody, signatureHeader, secret) {
  const expected = Buffer.from("sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(signatureHeader ?? "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

```python
import hashlib, hmac

def is_from_bee_router(raw_body: bytes, signature_header: str, secret: str) -> bool:
    expected = "sha256=" + hmac.new(secret.encode(), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature_header or "", expected)
```

This scheme signs the body only. The body carries `sent_at` and `delivery_id`, so a receiver that
worries about a captured request being sent again can refuse old ones and ones it has seen. Or use
`"scheme": "standard-webhooks"`, which signs a timestamp along with the body and is checked by the
[Standard Webhooks](https://www.standardwebhooks.com) libraries.

### Letting `check` reach it

`bee-router check` never contacts a plain webhook, because a request would set your workflow off.
If your receiver can tell a ping from the real thing, say what to send:

```json
"check": { "body": { "ping": true }, "detail": "status" }
```

`detail` names a field of your answer to print, e.g. "answers: ok".

## Sending less

```json
"hook": { "type": "webhook", "url": "${WEBHOOK_URL}", "transcript": false }
```

leaves the transcript out and sends the summary, the time and the place. `"maxTranscriptChars":
20000` keeps it but cuts it.
