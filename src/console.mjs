// The console: a web page served by the router itself, showing what is happening and letting you
// steer it (send a conversation again, pause, edit the rules). No dependencies.
//
// It has no sign-in, so it listens on this machine only (127.0.0.1) unless console.host says
// otherwise; reach it from elsewhere over a private network (Tailscale, an SSH tunnel).
//
//   - It takes both of this machine's own addresses, 127.0.0.1 and [::1]: the name "localhost"
//     leads to either, and what the console doesn't hold another program could answer on.
//   - The Host header must be the console's own, which stops DNS rebinding.
//   - A change needs the X-Bee-Console header and a JSON body, which a page on another site can't
//     send without the browser first asking, and the console never answers that question with yes.
//   - Full config access requires a key or the explicitly trusted Tailscale Serve identity. A key
//     comes from the command line on this machine: `bee-router open` hands the page a one-time
//     pass for one, `bee-router config-key` prints one to paste.
//   - The page's script runs under a one-time nonce, so text from a conversation can't run as code.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { catalog } from "./setup.mjs";
import { reach } from "./editor.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = JSON.stringify({
  name: "Worker Bee", short_name: "Worker Bee", start_url: "/", display: "standalone",
  background_color: "#1b1b1a", theme_color: "#1b1b1a",
  icons: [
    { src: "/icons/icon-192.png?v=2", sizes: "192x192", type: "image/png" },
    { src: "/icons/icon-512.png?v=2", sizes: "512x512", type: "image/png" },
  ],
});

const csp = (nonce) => [
  "default-src 'none'",
  `script-src 'nonce-${nonce}'`,
  `style-src 'nonce-${nonce}'`,
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

// This machine's own two addresses, with where Linux lists the connections of each and how it
// writes the address there.
const LOOPBACK = {
  "127.0.0.1": { other: "::1", table: "/proc/net/tcp", written: "0100007F" },
  "::1": { other: "127.0.0.1", table: "/proc/net/tcp6", written: "00000000000000000000000001000000" },
};
// Where else on this machine the name "localhost" can lead when the console listens on `bound`.
// A console on every IPv4 address holds 127.0.0.1 and not [::1].
export const otherLocalhost = (bound) => (bound === "0.0.0.0" ? "::1" : Object.hasOwn(LOOPBACK, bound) ? LOOPBACK[bound].other : null);

// Serve strips client-supplied identity headers. On a shared machine a local process could
// still connect directly and forge them. Check the connecting side of the loopback TCP pair
// for the root-owned proxy on Linux. If we can't verify it, keep requiring a key.
// Serve reaches the console on whichever of the two loopback addresses it was pointed at
// ("localhost" can be either), so the pair is looked for in that address's own table.
async function fromServe(req, { host, login, readTCP = (socket, table) => readFile(table, "utf8") }) {
  const { socket, headers } = req;
  const own = Object.hasOwn(LOOPBACK, socket.localAddress) ? LOOPBACK[socket.localAddress] : null;
  if (!login || !host || !/^[a-z0-9.-]+\.ts\.net(:\d+)?$/.test(host) ||
      headers.host !== host || headers["tailscale-user-login"] !== login ||
      !own || socket.remoteAddress !== socket.localAddress) return false;
  const address = port => `${own.written}:` + port.toString(16).toUpperCase().padStart(4, "0");
  const peer = address(socket.remotePort), local = address(socket.localPort);
  try {
    return (await readTCP(socket, own.table)).split("\n").some(line => {
      const fields = line.trim().split(/\s+/);
      return fields[1] === peer && fields[2] === local && fields[3] === "01" && fields[7] === "0";
    });
  } catch { return false; }
}

const OWNER_NEEDED = "Only the owner can do this. Open the console with \"bee-router open\" on the machine Worker Bee runs on, through Tailscale Serve, or paste a key from \"bee-router config-key\".";

/**
 * router: what createRouter() returns.
 * Returns the HTTP server; `server.ready` resolves with the port once it is listening.
 */
export function startConsole(router, { host = "127.0.0.1", port = 4747, allowHosts = [], pagePath = join(HERE, "console.html") } = {}, tailscale = {}) {
  // allowHosts: other names it is reached by, e.g. through `tailscale serve` ("box.tailnet.ts.net").
  const allowed = new Set(allowHosts.map((h) => String(h).toLowerCase()));
  const allow = (p) => { for (const h of ["127.0.0.1", "localhost", "[::1]", host]) allowed.add(`${h}:${p}`.toLowerCase()); };
  allow(port);

  const answer = async (req, res) => {
    const headers = (type) => ({
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
    });
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, headers(type));
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    const hostName = String(req.headers.host ?? "");
    if (!allowed.has(hostName.toLowerCase())) {
      // The page's own requests get the short answer it understands. Someone opening the console
      // in a browser under a name it wasn't told about gets told what to add. Either way, nothing
      // about the router is in the answer.
      const opening = (req.method === "GET" || req.method === "HEAD") && !String(req.url ?? "").startsWith("/api/");
      return opening ? send(403, wrongHost(hostName), "text/plain; charset=utf-8") : send(403, { error: "Wrong host" });
    }

    let url;
    try { url = new URL(req.url, "http://x"); } catch { return send(400, { error: "Bad request" }); }
    const path = url.pathname;
    const isOwner = () => host === "127.0.0.1" && fromServe(req, tailscale);
    try {
      if (req.method === "GET" || req.method === "HEAD") {
        if (path === "/") {
          const nonce = randomBytes(16).toString("base64");
          const page = readFileSync(pagePath, "utf8").replaceAll("__NONCE__", nonce)
            .replace("__TAILSCALE_OWNER__", String(await isOwner()));
          res.writeHead(200, { ...headers("text/html; charset=utf-8"), "Content-Security-Policy": csp(nonce) });
          return res.end(req.method === "HEAD" ? undefined : page);
        }
        if (path === "/icons/bee.svg") return send(200, readFileSync(join(HERE, path)), "image/svg+xml");
        if (/^\/icons\/icon-(180|192|512)\.png$/.test(path)) {
          res.writeHead(200, { ...headers("image/png"), "Cache-Control": "max-age=86400" });
          return res.end(readFileSync(join(HERE, path)));
        }
        if (path === "/manifest.webmanifest") return send(200, MANIFEST, "application/manifest+json");
        if (path === "/api/status") return send(200, router.snapshot());
        if (path === "/api/config") return send(200, router.config());
        // What a destination can be, and the presets to start one from. The same for everyone: nothing of yours is in it.
        if (path === "/api/catalog") return send(200, catalog());
        if (path === "/api/bee/locations") return send(200, { clusters: await router.getBeeLocations() });
        const conv = path.match(/^\/api\/conversation\/(\d{1,20})$/);
        if (conv) return send(200, await router.getConversation(conv[1]));
        // Any item the router took in, by its key: "conversation-123", "todo-10", "journal-4".
        const item = path.match(/^\/api\/item\/([a-z]{1,20}-[A-Za-z0-9_-]{1,64})$/);
        if (item) return send(200, await router.getItem(item[1]));
        return send(404, { error: "Not found" });
      }

      if (req.method !== "POST" && req.method !== "PUT") return send(405, { error: "Not allowed" });
      if (req.headers["x-bee-console"] !== "1" || !/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
        return send(403, { error: "Not from the console" });
      }
      const origin = req.headers.origin;
      if (origin && !allowed.has(String(origin).replace(/^https?:\/\//i, "").toLowerCase())) return send(403, { error: "Wrong origin" });
      const ownerRole = async () => {
        const key = req.headers["x-worker-bee-key"];
        if (key === undefined && origin === "https://" + hostName && await isOwner()) return "owner";
        return router.editor.authorize(key);
      };
      if (path === "/api/editor" && req.method === "POST") {
        const input = await readBody(req);
        // Never upgrade a supplied grant, including a review-only MCP token.
        const role = await ownerRole();
        // With no key at all there is none to have ended: say who may, and how to become them.
        if (!role) return send(401, { error: req.headers["x-worker-bee-key"] === undefined ? OWNER_NEEDED : "That key has ended or isn't one of this router's. Run \"bee-router open\" on the machine it runs on, or paste a new key from \"bee-router config-key\"." });
        return send(200, await router.editor.request(role, input));
      }
      const body = await readBody(req);

      // What a command or an agent's bridge asks first. The answer shows them that they have reached
      // the router whose lock they read, before they send it a key or a private value.
      if (req.method === "POST" && path === "/api/hello") {
        const proof = router.editor.prove(body.nonce);
        return proof ? send(200, { proof }) : send(400, { error: "Bad request" });
      }
      if (req.method === "PUT" && path === "/api/config") return send(200, router.updateConfig(body));
      if (req.method !== "POST") return send(404, { error: "Not found" });
      // A pass from `bee-router open`, traded once for an owner's key.
      if (path === "/api/unlock") {
        const granted = router.editor.redeem(body.ticket);
        return granted ? send(200, granted) : send(401, { error: "That pass has ended or was already used. Run \"bee-router open\" again." });
      }
      // Where something would go, from the rules alone. Nothing is sent and no model is asked.
      if (path === "/api/try") return send(200, await router.tryRoute(body));
      if (path === "/api/delete/preview") {
        if ((await ownerRole()) !== "owner") return send(401, { error: OWNER_NEEDED });
        return send(200, router.planDelete(String(body.key ?? "")));
      }
      if (path === "/api/delete") {
        if ((await ownerRole()) !== "owner") return send(401, { error: OWNER_NEEDED });
        return send(200, await router.deleteItem(String(body.key ?? ""), {
          fromBee: Boolean(body.fromBee),
          only: body.only ? String(body.only) : null,
          purge: Boolean(body.purge),
        }));
      }
      if (path === "/api/sweep") { router.sweep(); return send(200, { ok: true }); }
      if (path === "/api/retry") { router.retry(String(body.destination ?? ""), String(body.key ?? "")); return send(200, { ok: true }); }
      if (path === "/api/dismiss") { router.dismiss(String(body.key ?? "")); return send(200, { ok: true }); }
      if (path === "/api/resend") {
        await router.resend(String(body.id ?? ""), String(body.route ?? ""), body.kind ?? null);
        return send(200, { ok: true });
      }
      if (path === "/api/override") return send(200, { ok: true, override: router.setOverride(body) });
      if (path === "/api/check") return send(200, await router.checkDestinations({ ping: true }));
      if (path === "/api/alert-test") return send(200, await router.alertTest());
      return send(404, { error: "Not found" });
    } catch (e) {
      if (e?.tooLarge) {
        res.writeHead(413, { ...headers("application/json"), Connection: "close" });
        return res.end(JSON.stringify({ error: "Too large" }), () => req.destroy());
      }
      // A change made to settings that have changed since: nothing was saved. With them as they
      // are now, when making the change to those is all it takes.
      if (e?.conflict) {
        return send(409, { error: String(e.message).slice(0, 600), ...(e.config ? { config: e.config } : {}), ...(e.fileChanged ? { fileChanged: true } : {}) });
      }
      return send(400, { error: String(e?.message ?? e).slice(0, 600) });
    }
  };

  const server = createServer(answer);
  // The same console on this machine's other own address, once it is known which port that is.
  // Closed with the console, also when the console is closed before the second one is up.
  let twin = null, closed = false;
  const close = server.close.bind(server), closeAll = server.closeAllConnections.bind(server);
  server.close = (...args) => { closed = true; twin?.close(); return close(...args); };
  server.closeAllConnections = () => { twin?.closeAllConnections(); closeAll(); };

  server.ready = new Promise((resolve) => {
    server.on("error", (e) => {
      router.log(e.code === "EADDRINUSE"
        ? `the console couldn't start: port ${port} is in use. Set "console": { "port": … } to another, or stop what is using it`
        : `the console couldn't start on ${host}:${port}: ${e.message}`);
      resolve(null);
    });
    server.listen(port, host, () => {
      const actual = server.address()?.port ?? port;
      allow(actual);
      // The lock says where the console really listens, by number: the commands and the page that
      // `bee-router open` writes go there, and never by a name that could lead somewhere else.
      const bound = server.address()?.address ?? host;
      allowed.add(`${reach(bound)}:${actual}`.toLowerCase());
      const other = otherLocalhost(bound);
      // taken: the other loopback address, when another program has it.
      const ready = (taken = null) => {
        router.consoleReady(bound, actual, { taken });
        router.log(`console at http://${!Object.hasOwn(LOOPBACK, bound) ? host : taken ? reach(bound) : "localhost"}:${actual}`);
        resolve(actual);
      };
      if (!other) return ready();
      // "localhost" leads to either of the two, and a browser may try the other one first. Held
      // by the console, nothing else on this machine can answer there under the console's name.
      const second = createServer(answer);
      second.once("error", (e) => {
        // In use: another program has it, and the owner is told. Anything else: this machine has
        // no such address, so the name leads only here.
        if (e.code !== "EADDRINUSE") return ready();
        const there = `${reach(other)}:${actual}`;
        router.log(`another program is listening on ${there}, where the name "localhost" can also lead. Open the console as http://${reach(bound)}:${actual}`);
        ready(there);
      });
      second.listen(actual, other, () => {
        // Listening: whatever goes wrong with it later is for the log, and the console stays as it is.
        second.removeAllListeners("error");
        second.on("error", (e) => router.log(`the console on ${reach(other)}:${actual}: ${e.message}`));
        twin = second;
        if (closed) second.close();
        ready();
      });
    });
  });
  return server;
}

/** What someone reads who opens the console under a name it doesn't answer to. Plain text. */
function wrongHost(host) {
  // Only something that looks like a host name is repeated back.
  const name = /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host) ? host : null;
  return [
    `Worker Bee's console doesn't answer to ${name ? `"${name}"` : "that name"}.`,
    "",
    "If this is how you reach it, add the name to the router's config file and restart the router:",
    "",
    `  "console": { "allowHosts": ["${name ?? "the name in your address bar"}"] }`,
    "",
    "The console answers only to names it has been told about, so that a page on another site",
    "can't reach it through your browser.",
    "",
  ].join("\n");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0, data = "", over = false;
    req.setEncoding("utf8");
    req.on("data", (d) => {
      if (over) return;
      size += Buffer.byteLength(d);
      if (size > 256 * 1024) { over = true; data = ""; reject(Object.assign(new Error("Too large"), { tooLarge: true })); return; }
      data += d;
    });
    req.on("end", () => {
      if (over) return;
      try {
        const v = data ? JSON.parse(data) : {};
        if (v == null || typeof v !== "object" || Array.isArray(v)) throw new Error("Not an object");
        resolve(v);
      } catch { reject(new Error("Not JSON")); }
    });
    req.on("error", reject);
  });
}
