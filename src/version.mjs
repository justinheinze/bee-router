import { readFileSync } from "node:fs";

/** The version in package.json. */
export const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "dev"; }
  catch { return "dev"; }
})();
