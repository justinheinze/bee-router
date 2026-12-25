// Running the router in the background and at login: a systemd user unit on Linux, a launchd
// agent on macOS, or a Windows logon task. `service print` shows the file without touching anything.

import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { posix } from "node:path";
import { windowsTask, manageTask } from "./windows-service.mjs";
import { fileURLToPath } from "node:url";
import { run } from "./proc.mjs";

const { join, dirname } = posix;
const BIN = fileURLToPath(new URL("../bin/bee-router.mjs", import.meta.url));

/**
 * The Node to start with. A version manager's shim is preferred to the versioned path behind it,
 * so upgrading Node doesn't break the service.
 */
export function nodePath(execPath = process.execPath, home = homedir(), exists = existsSync) {
  const shims = [
    [/[\\/]mise[\\/]installs[\\/]node[\\/]/, () => join(home, ".local", "share", "mise", "shims", "node")],
    [/[\\/]\.asdf[\\/]installs[\\/]nodejs[\\/]/, () => join(home, ".asdf", "shims", "node")],
    [/[\\/]\.volta[\\/]tools[\\/]image[\\/]node[\\/]/, () => join(home, ".volta", "bin", "node")],
    // Homebrew: /opt/homebrew/Cellar/node/25.9.0/bin/node is reached through /opt/homebrew/bin/node.
    [/[\\/]Cellar[\\/]node(@\d+)?[\\/]/, () => join(execPath.split(/[\\/]Cellar[\\/]/)[0], "bin", "node")],
  ];
  for (const [pattern, shim] of shims) if (pattern.test(execPath) && exists(shim())) return shim();
  return execPath;
}

// systemd: "%" starts a specifier everywhere, and "$" a variable in ExecStart. Doubling each makes it literal.
const quoted = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
const execArg = (s) => quoted(s).replace(/\$/g, "$$$$");
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/**
 * The service file for this machine: { kind, path, content, logs }.
 * configPath and dataDir are absolute. os is "linux", "darwin" or "win32".
 */
export function serviceFile({ name = "bee-router", configPath, dataDir, node = nodePath(), bin = BIN, pathEnv = process.env.PATH ?? "", os = platform(), home = homedir(), exists = existsSync, sid } = {}) {
  if (!NAME.test(name)) throw new Error(`"${name}" can't be a service's name: use letters, digits, "-", "_" and "."`);
  const dir = dirname(configPath);
  for (const v of [configPath, dataDir, node, bin]) {
    if (/[\r\n]/.test(String(v ?? ""))) throw new Error("A path with a line break in it can't go in a service file.");
  }
  if (os === "win32") return windowsTask({ name, configPath, node, bin, sid });
  // A service starts with a bare PATH, so it is given the one it was installed from (the folders
  // that exist), with Node's own folder first: `bee` and `claude` installed beside it are found.
  const path = [...new Set([dirname(node), ...pathEnv.split(":").filter((d) => d.startsWith("/") && exists(d)), "/usr/local/bin", "/usr/bin", "/bin"])].join(":");

  if (os === "linux") {
    return {
      kind: "systemd",
      name,
      path: join(home, ".config", "systemd", "user", `${name}.service`),
      logs: `journalctl --user -u ${name} -f`,
      content: [
        "[Unit]",
        "Description=bee-router: sends what Bee records where it belongs",
        "After=network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        `WorkingDirectory=${dir.replace(/%/g, "%%")}`,   // taken as it is: quotes would become part of the path
        `Environment=${quoted(`PATH=${path}`)}`,
        `ExecStart=${[node, bin, "run", "--config", configPath].map(execArg).join(" ")}`,
        "ExecReload=/bin/kill -HUP $MAINPID",
        "Restart=always",
        "RestartSec=15",
        "UMask=0077",
        "",
        "[Install]",
        "WantedBy=default.target",
        "",
      ].join("\n"),
    };
  }

  if (os === "darwin") {
    const log = join(dataDir, "router.log");
    const strings = (list) => list.map((s) => `    <string>${xml(s)}</string>`).join("\n");
    return {
      kind: "launchd",
      name,
      path: join(home, "Library", "LaunchAgents", `${name}.plist`),
      logs: `tail -f ${log}`,
      content: [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        "<dict>",
        `  <key>Label</key><string>${xml(name)}</string>`,
        "  <key>ProgramArguments</key>",
        "  <array>",
        strings([node, bin, "run", "--config", configPath]),
        "  </array>",
        `  <key>WorkingDirectory</key><string>${xml(dir)}</string>`,
        "  <key>EnvironmentVariables</key>",
        `  <dict><key>PATH</key><string>${xml(path)}</string></dict>`,
        "  <key>RunAtLoad</key><true/>",
        "  <key>KeepAlive</key><true/>",
        "  <key>ThrottleInterval</key><integer>15</integer>",
        "  <key>Umask</key><integer>63</integer>",
        `  <key>StandardOutPath</key><string>${xml(log)}</string>`,
        `  <key>StandardErrorPath</key><string>${xml(log)}</string>`,
        "</dict>",
        "</plist>",
        "",
      ].join("\n"),
    };
  }

  throw new Error(`There is no service installer for ${os}. Start it yourself with: ${[node, bin, "run", "--config", configPath].join(" ")}`);
}

const quiet = (cmd, args) => run(cmd, args, { timeoutMs: 30_000 }).then((out) => ({ ok: true, out }), (e) => ({ ok: false, out: e.message }));
const domain = () => `gui/${userInfo().uid}`;

/** Writes the service file and, unless start is false, starts it now and at every login. */
export async function installService(options, { start = true } = {}) {
  const f = serviceFile(options);
  if (f.kind === "task") {
    await manageTask(f, start ? "start" : "install");
    const steps = [`registered ${f.path} in Task Scheduler for this account at sign-in`];
    if (start) steps.push("asked Task Scheduler to start it now");
    return { ...f, steps, started: start };
  }
  mkdirSync(dirname(f.path), { recursive: true });
  if (f.kind === "launchd") mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(f.path, f.content, { mode: 0o644 });
  const steps = [`wrote ${f.path}`];
  if (!start) return { ...f, steps, started: false };

  if (f.kind === "systemd") {
    const reload = await quiet("systemctl", ["--user", "daemon-reload"]);
    if (!reload.ok) throw new Error(`The service file is written, but systemd couldn't be told: ${reload.out}`);
    const enable = await quiet("systemctl", ["--user", "enable", "--now", `${f.name}.service`]);
    if (!enable.ok) throw new Error(`The service file is written, but it didn't start: ${enable.out}`);
    // Already running from an earlier install: pick up the new file.
    await quiet("systemctl", ["--user", "restart", `${f.name}.service`]);
    steps.push("started it, and it will start at every login");
    steps.push("to keep it running while you are logged out: loginctl enable-linger");
  } else {
    await quiet("launchctl", ["bootout", `${domain()}/${f.name}`]);   // an earlier install, if any
    const boot = await quiet("launchctl", ["bootstrap", domain(), f.path]);
    if (!boot.ok) throw new Error(`The service file is written, but it didn't start: ${boot.out}`);
    steps.push("started it, and it will start at every login");
  }
  return { ...f, steps, started: true };
}

export async function uninstallService(options) {
  const f = serviceFile(options);
  if (f.kind === "task") {
    await manageTask(f, "uninstall");
    return { ...f, steps: [`removed ${f.path} from Task Scheduler`] };
  }
  const steps = [];
  if (f.kind === "systemd") {
    await quiet("systemctl", ["--user", "disable", "--now", `${f.name}.service`]);
    steps.push("stopped it");
  } else {
    await quiet("launchctl", ["bootout", `${domain()}/${f.name}`]);
    steps.push("stopped it");
  }
  if (existsSync(f.path)) { unlinkSync(f.path); steps.push(`removed ${f.path}`); }
  if (f.kind === "systemd") await quiet("systemctl", ["--user", "daemon-reload"]);
  return { ...f, steps };
}

/** { installed, running } */
export async function serviceStatus(options) {
  const f = serviceFile(options);
  if (f.kind === "task") {
    const state = await manageTask(f, "status");
    return { ...f, installed: state !== "absent", running: state === "running" };
  }
  const installed = existsSync(f.path);
  if (!installed) return { ...f, installed, running: false };
  const r = f.kind === "systemd"
    ? await quiet("systemctl", ["--user", "is-active", `${f.name}.service`])
    : await quiet("launchctl", ["print", `${domain()}/${f.name}`]);
  const running = f.kind === "systemd" ? r.ok && r.out.trim() === "active" : r.ok && /state = running/.test(r.out);
  return { ...f, installed, running };
}
