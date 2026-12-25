// The service files: text only. Nothing here installs or starts anything.

import test from "node:test";
import assert from "node:assert/strict";
import { serviceFile, nodePath } from "../src/service.mjs";

const base = {
  configPath: "/home/sam/.config/bee-router/config.json",
  dataDir: "/home/sam/.config/bee-router/data",
  node: "/usr/bin/node",
  bin: "/opt/bee-router/bin/bee-router.mjs",
  pathEnv: "/home/sam/.local/bin:/usr/bin:relative/dir:/gone",
  home: "/home/sam",
  exists: (d) => d !== "/gone",
};

test("Linux gets a systemd user unit that starts the router with its config", () => {
  const f = serviceFile({ ...base, os: "linux" });
  assert.equal(f.kind, "systemd");
  assert.equal(f.path, "/home/sam/.config/systemd/user/bee-router.service");
  assert.equal(f.logs, "journalctl --user -u bee-router -f");
  const line = (name) => f.content.split("\n").find((l) => l.startsWith(`${name}=`));
  assert.equal(line("ExecStart"), 'ExecStart="/usr/bin/node" "/opt/bee-router/bin/bee-router.mjs" "run" "--config" "/home/sam/.config/bee-router/config.json"');
  assert.equal(line("WorkingDirectory"), "WorkingDirectory=/home/sam/.config/bee-router");
  // Node's folder first; folders that aren't there, and ones that aren't absolute, are left out.
  assert.equal(line("Environment"), 'Environment="PATH=/usr/bin:/home/sam/.local/bin:/usr/local/bin:/bin"');
  assert.equal(line("Restart"), "Restart=always");
  assert.equal(line("UMask"), "UMask=0077");
  assert.equal(line("ExecReload"), "ExecReload=/bin/kill -HUP $MAINPID");
  assert.match(f.content, /\[Install\]\nWantedBy=default\.target\n$/);
});

test("characters systemd reads specially are written so they stay literal", () => {
  const f = serviceFile({ ...base, os: "linux", configPath: '/home/sam/My Files/100%/co$t/say "hi"/config.json' });
  const line = (name) => f.content.split("\n").find((l) => l.startsWith(`${name}=`));
  assert.ok(line("ExecStart").endsWith('"--config" "/home/sam/My Files/100%%/co$$t/say \\"hi\\"/config.json"'), line("ExecStart"));
  assert.equal(line("WorkingDirectory"), 'WorkingDirectory=/home/sam/My Files/100%%/co$t/say "hi"');
  assert.throws(() => serviceFile({ ...base, os: "linux", configPath: "/home/sam/a\nExecStartPre=/bin/evil/config.json" }), /line break/);
});

test("macOS gets a launchd agent that keeps it running and logs to the data folder", () => {
  const f = serviceFile({ ...base, os: "darwin", home: "/Users/sam", configPath: "/Users/sam/bee & co/bee-router.json", dataDir: "/Users/sam/bee & co/data" });
  assert.equal(f.kind, "launchd");
  assert.equal(f.path, "/Users/sam/Library/LaunchAgents/bee-router.plist");
  assert.equal(f.logs, "tail -f /Users/sam/bee & co/data/router.log");
  assert.match(f.content, /<key>Label<\/key><string>bee-router<\/string>/);
  assert.match(f.content, /<string>\/Users\/sam\/bee &amp; co\/bee-router\.json<\/string>/);
  assert.ok(!f.content.includes("bee & co"), "an ampersand is escaped everywhere");
  assert.match(f.content, /<key>KeepAlive<\/key><true\/>/);
  assert.match(f.content, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(f.content, /<key>Umask<\/key><integer>63<\/integer>/);   // 077: files for the owner only
  assert.match(f.content, /<key>StandardOutPath<\/key><string>\/Users\/sam\/bee &amp; co\/data\/router\.log<\/string>/);
  const args = [...f.content.matchAll(/^ {4}<string>(.*)<\/string>$/gm)].map((m) => m[1]);
  assert.deepEqual(args.slice(0, 4), ["/usr/bin/node", "/opt/bee-router/bin/bee-router.mjs", "run", "--config"]);
});

test("a service can have another name, and other systems are told how to start it themselves", () => {
  assert.equal(serviceFile({ ...base, os: "linux", name: "bee-router-work" }).path, "/home/sam/.config/systemd/user/bee-router-work.service");
  assert.throws(() => serviceFile({ ...base, os: "linux", name: "../evil" }), /can't be a service's name/);
  assert.throws(() => serviceFile({ ...base, os: "linux", name: "a b" }), /can't be a service's name/);
  assert.throws(() => serviceFile({ ...base, os: "freebsd" }), /no service installer for freebsd.*\/usr\/bin\/node \/opt\/bee-router\/bin\/bee-router\.mjs run --config/);
});

test("a version manager's stable path is preferred to the versioned one behind it", () => {
  const all = () => true, none = () => false;
  assert.equal(nodePath("/home/sam/.local/share/mise/installs/node/26.14.0/bin/node", "/home/sam", all), "/home/sam/.local/share/mise/shims/node");
  assert.equal(nodePath("/home/sam/.asdf/installs/nodejs/22.1.0/bin/node", "/home/sam", all), "/home/sam/.asdf/shims/node");
  assert.equal(nodePath("/home/sam/.volta/tools/image/node/22.1.0/bin/node", "/home/sam", all), "/home/sam/.volta/bin/node");
  assert.equal(nodePath("/opt/homebrew/Cellar/node/25.9.0_1/bin/node", "/Users/sam", all), "/opt/homebrew/bin/node");
  assert.equal(nodePath("/usr/local/Cellar/node@22/22.1.0/bin/node", "/Users/sam", all), "/usr/local/bin/node");
  // The stable path isn't there: keep what is running now.
  assert.equal(nodePath("/home/sam/.local/share/mise/installs/node/26.14.0/bin/node", "/home/sam", none), "/home/sam/.local/share/mise/installs/node/26.14.0/bin/node");
  assert.equal(nodePath("/usr/bin/node", "/home/sam", all), "/usr/bin/node");
});

test("a Windows task runs only for this account with literal paths and no time limit", () => {
  const task = serviceFile({
    os: "win32", sid: "S-1-5-21-1234", name: "notes",
    configPath: "C:\\Sam's notes & files\\bee-router.json", node: "C:\\Program Files\\node.exe",
    bin: "C:\\tools\\bee-router.mjs",
  });
  assert.equal(task.path, "Worker Bee - notes - S-1-5-21-1234");
  assert.equal(task.content.match(/<UserId>S-1-5-21-1234<\/UserId>/g).length, 2);
  assert.ok(task.content.includes("<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel>"));
  assert.ok(task.content.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
  assert.ok(task.content.includes("run --config 'C:\\Sam''s notes &amp; files\\bee-router.json'"));
  assert.ok(task.content.includes("<WorkingDirectory>C:\\Sam's notes &amp; files</WorkingDirectory>"));
});
