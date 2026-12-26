import { readFileSync } from "node:fs";

export const schema = JSON.parse(readFileSync(new URL("../schema/bee-router.schema.json", import.meta.url), "utf8"));
const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);

/**
 * A small JSON Schema checker: only the keywords the schema uses. Returns what is wrong, as
 * ["rules.minWord: isn't a setting here", …]; an empty list means it fits.
 */
const KEYWORDS = new Set([
  "$schema", "$ref", "title", "description", "default", "type", "enum", "const", "pattern", "minLength", "minimum", "maximum",
  "properties", "required", "additionalProperties", "propertyNames", "minProperties", "items", "minItems",
  "anyOf", "allOf", "not", "if", "then", "definitions",
]);
export function check(value, s, path = "") {
  const at = path || "the config";
  for (const k of Object.keys(s)) if (!KEYWORDS.has(k)) throw new Error(`the config checker doesn't know the keyword "${k}" (at ${at})`);
  if (s.$ref) {
    const target = s.$ref.replace(/^#\/definitions\//, "");
    if (!Object.hasOwn(schema.definitions, target)) throw new Error(`${s.$ref} leads nowhere`);
    const { $ref, ...rest } = s;
    return [...check(value, schema.definitions[target], path), ...check(value, rest, path)];
  }
  const out = [];
  // 1e999 is a number while it is read and null once it is written to a file.
  if (typeof value === "number" && !Number.isFinite(value)) return [`${at}: is too large a number`];
  const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
  if (s.type) {
    const want = [].concat(s.type), have = typeOf(value);
    if (!want.includes(have) && !(have === "integer" && want.includes("number"))) return [`${at}: is ${have}, not ${want.join(" or ")}`];
  }
  if (s.enum && !s.enum.some((x) => x === value)) out.push(`${at}: ${JSON.stringify(value)} isn't one of ${s.enum.join(", ")}`);
  if ("const" in s && value !== s.const) out.push(`${at}: has to be ${JSON.stringify(s.const)}`);
  if (typeof value === "string") {
    if (s.pattern && !new RegExp(s.pattern).test(value)) out.push(`${at}: "${value}" doesn't look right`);
    if (s.minLength != null && value.length < s.minLength) out.push(`${at}: is empty`);
  }
  if (typeof value === "number") {
    if (s.minimum != null && value < s.minimum) out.push(`${at}: is less than ${s.minimum}`);
    if (s.maximum != null && value > s.maximum) out.push(`${at}: is more than ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems != null && value.length < s.minItems) out.push(`${at}: needs at least ${s.minItems}`);
    if (s.items) value.forEach((x, i) => out.push(...check(x, s.items, `${path}[${i}]`)));
  }
  if (isObject(value)) {
    for (const k of s.required ?? []) if (!Object.hasOwn(value, k)) out.push(`${at}: needs "${k}"`);
    if (s.minProperties != null && Object.keys(value).length < s.minProperties) out.push(`${at}: is empty`);
    for (const [k, v] of Object.entries(value)) {
      const here = path ? `${path}.${k}` : k;
      if (s.propertyNames && check(k, s.propertyNames, here).length) out.push(`${here}: can't be a name here`);
      if (s.properties && Object.hasOwn(s.properties, k)) out.push(...check(v, s.properties[k], here));
      else if (s.additionalProperties === false) out.push(`${here}: isn't a setting here`);
      else if (isObject(s.additionalProperties)) out.push(...check(v, s.additionalProperties, here));
    }
  }
  if (s.anyOf && !s.anyOf.some((x) => !check(value, x, path).length)) {
    // Say what is wrong with the alternative it was most likely meant to be: one of the right type.
    const wrongType = (errors) => errors.length === 1 && errors[0].startsWith(`${at}: is `);
    const tried = s.anyOf.map((x) => check(value, x, path));
    out.push(...(tried.filter((e) => !wrongType(e)).sort((a, b) => a.length - b.length)[0] ?? tried[0]));
  }
  for (const x of s.allOf ?? []) out.push(...check(value, x, path));
  if (s.not && !check(value, s.not, path).length) out.push(`${at}: isn't allowed`);
  if (s.if && !check(value, s.if, path).length && s.then) out.push(...check(value, s.then, path));
  return out;
}
