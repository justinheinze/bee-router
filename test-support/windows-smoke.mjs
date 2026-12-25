// Windows runner only. Exercise a packed global install with a fictional Bee
// account. The only call to the real Bee executable prints its version.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmp, until, FAKE_BEE } from "./helpers.mjs";
import { windowsBee } from "../src/bee.mjs";

const prefix = process.env.npm_config_prefix;
const bee = windowsBee(process.env.PATH);
assert.ok(bee && bee.startsWith(prefix), "find the npm installation of bee.exe");
execFileSync(bee, ["--version"], { stdio: "inherit" });

const bin = join(prefix, "node_modules", "bee-router", "bin", "bee-router.mjs");
const cwd = tmp("Worker Bee's test & notes ");
const cli = (...args) => execFileSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8" });
const config = join(cwd, "bee-router.json");
const lock = join(cwd, "data", "router.lock");
const service = action => cli("service", action, "--name", `smoke-${process.pid}`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const readLock = () => { try { return JSON.parse(readFileSync(lock, "utf8")); } catch { return null; } };
let failed = false;
try {
  cli("init");
  const raw = JSON.parse(readFileSync(config, "utf8"));
  raw.destinations.notes.dir = "notes";
  raw.console = { port: 0 };
  const world = join(cwd, "world.json");
  writeFileSync(world, JSON.stringify({ timezone: "America/Chicago", conversations: [], pids: join(cwd, "pids") }));
  raw.bee = { command: [process.execPath, FAKE_BEE, "--world", world] };
  writeFileSync(config, JSON.stringify(raw));
  assert.match(cli("test", "--sample", "--deliver"), /notes: wrote/);
  assert.ok(readdirSync(join(cwd, "notes")).some(name => name.endsWith(".md")));
  console.log("Packaged sample delivery passed");
  console.log(service("install"));
  await until(() => readLock()?.editor?.port, { timeoutMs: 20000, what: "the scheduled task to start Worker Bee and its console" });
  const { pid, editor } = readLock();
  const url = `http://127.0.0.1:${editor.port}/api/status`;
  await until(async () => (await (await fetch(url)).json()).status.stream === "connected", { timeoutMs: 15000, what: "the scheduled stream" });
  assert.match(service("status"), /Installed and running/);
  const stream = Number(readFileSync(join(cwd, "pids"), "utf8").match(/^stream (\d+)/m)[1]);
  console.log(service("uninstall"));
  await until(() => !alive(pid) && !alive(stream), { what: "the scheduled process and stream to stop" });
  assert.ok(existsSync(config));
  console.log("Scheduled console, stream and uninstall passed");
} catch (e) {
  failed = true;
  throw e;
} finally {
  try { service("uninstall"); } catch (e) { if (!failed) throw e; console.error("cleanup uninstall:", e.message); }
  try { rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 }); }
  catch (e) { if (!failed) throw e; console.error("cleanup rmSync:", e.message); }
}
