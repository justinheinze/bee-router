// Destinations: where an item can be sent. Each kind is one small file with the same few functions:
//
//   validate(dest, where)        throws on a config that can't work; may return a list of warnings
//   ready(dest, ctx)             throws when it isn't set up yet (a ${SETTING} is missing). Items wait, using no attempts.
//   describe(dest, ctx)          a few words for the console: "Webhook · hooks.example.com"
//   deliver(dest, envelope, ctx) sends one payload. Returns { link, result, detail, ref, follow }.
//                                Throws DeliveryError; with transient: true the destination is down
//                                and the item waits without using up an attempt.
//   preview(dest, envelope, ctx) what deliver would send, for `bee-router test`
//   check(dest, ctx)             optional: is it reachable right now?
//   probe(dest, delivery, ctx)   optional: what became of a delivery later on. null when that
//                                can't be told just now, false when there is nothing to wait for.
//
// dest is the config entry plus its name. ctx is { env, secrets, configDir, dataDir, version, fetch, nowMs, log }.

import { references, MissingSetting } from "../template.mjs";
import { DeliveryError } from "./errors.mjs";
import webhook from "./webhook.mjs";
import command from "./command.mjs";
import file from "./file.mjs";
import mcp from "./mcp.mjs";
import hermes from "./hermes.mjs";

export { DeliveryError };

const ADAPTERS = { webhook, command, file, mcp, hermes };
export const ADAPTER_TYPES = Object.keys(ADAPTERS);

export const adapterFor = (type) => (Object.hasOwn(ADAPTERS, type) ? ADAPTERS[type] : null);

/** Throws MissingSetting for the first ${NAME} this destination uses that isn't set. */
export function requireSettings(dest, ctx) {
  for (const name of references(dest).settings) {
    const v = ctx.env(name);
    if (v == null || v === "") throw new MissingSetting(name);
    ctx.secrets?.add(String(v));
  }
}

/**
 * Is this destination set up? { ready, detail, missing } without throwing. missing: the name of
 * the private value it is waiting for, when that is what it lacks.
 */
export function readiness(dest, ctx) {
  const adapter = adapterFor(dest.type);
  if (!adapter) return { ready: false, detail: `"${dest.type}" isn't a kind of destination` };
  try {
    requireSettings(dest, ctx);
    adapter.ready?.(dest, ctx);
    return { ready: true, detail: "set up" };
  } catch (e) {
    return { ready: false, detail: e.message, ...(e instanceof MissingSetting ? { missing: e.setting } : {}) };
  }
}
