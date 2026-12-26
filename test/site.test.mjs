import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../site/build.mjs";
import { blocks, DOCS } from "../test-support/docs.mjs";
import { catalog, DOCS as SITE } from "../src/setup.mjs";

function site(t) {
  const dir = mkdtempSync(join(tmpdir(), "worker-bee-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  build(dir);
  return new Map(readdirSync(dir).map(name => [name, readFileSync(join(dir, name), "utf8")]));
}

test("docs navigation, anchors, assets and search targets resolve under a project subpath", t => {
  const files = site(t);
  const check = (from, link) => {
    if (/^https?:\/\//.test(link)) return;
    const [name, id] = link.split("#");
    const target = files.get(name || from);
    assert.ok(target, from + " references " + link);
    if (id) assert.ok(target.includes('id="' + id + '"'), from + " references " + link);
  };
  for (const [file, html] of files) {
    if (!file.endsWith(".html")) continue;
    assert.equal(html.match(/<h1 /g)?.length, 1, file);
    assert.ok(html.includes('href="' + file + '" aria-current="page"'));
    assert.doesNotMatch(html, /%\w+%/);
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
    assert.equal(new Set(ids).size, ids.length, file);
    for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/g)) check(file, link);
  }
  const index = JSON.parse(files.get("search.js").match(/^window.docs = (.*);/)[1]);
  for (const entry of index) check("search.js", entry.url);
  assert.ok(index.some(item => item.url === "recipe-google-drive.html" && item.text.includes("Google")));
  assert.match(files.get("index.html"), /Your first delivery/);
  assert.match(files.get("index.html"), /data-os-tabs/);
  assert.match(files.get("index.html"), /data-os="unix"/);
  assert.match(files.get("index.html"), /data-os="windows"/);
  assert.match(files.get("index.html"), /npm\.cmd/);
  assert.match(files.get("index.html"), /bee-router\.cmd/);
  assert.equal(files.get("CNAME")?.trim(), "workerbee.marluni.com");
  assert.match(files.get("llms.txt") ?? "", /worker_bee_upsert_route/);
  assert.match(files.get("index.html"), /llms\.txt/);
});

test("every published CLI and recipe example copies exactly as written", t => {
  const files = site(t);
  const snippets = [];
  for (const [file, html] of files) {
    if (!file.endsWith(".html")) continue;
    for (const [, code] of html.matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)) {
      snippets.push(code.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
    }
  }
  // The README opens with an ASCII diagram. It lives above the first guide.
  const examples = DOCS.flatMap(doc => blocks(doc).filter(b => doc !== "README.md" || b.lang || !b.code.includes("Bee CLI ──▶")));
  assert.deepEqual(snippets.sort(), examples.map(b => b.code).sort());
});

test("every docs page the console and the presets point at is on the site", t => {
  const files = site(t);
  const page = readFileSync(new URL("../src/console.html", import.meta.url), "utf8");
  const named = [
    ...[...page.matchAll(/data-doc="([^"]+)"/g)].map(m => m[1]),
    ...[...page.matchAll(/\bdoc\("([^"]+)"\)/g)].map(m => m[1]),
    ...catalog().presets.map(p => p.guide).filter(Boolean).map(g => { assert.ok(g.startsWith(SITE), g); return g.slice(SITE.length); }),
  ];
  // If these drop to nothing, the test has stopped looking.
  assert.ok(named.length >= 10, `${named.length} links were followed`);
  for (const name of named) assert.ok(files.has(name.split("#")[0]), `the site has ${name}`);
  // The pages each audience is sent to: the console's, the agents', the commands' and the HTTP calls'.
  for (const name of ["setup.html", "console.html", "agents.html", "commands.html", "http-api.html"]) assert.ok(files.has(name), name);
});
