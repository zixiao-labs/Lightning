import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { RunRequest, WatchView } from "./protocol.ts";

interface UIOptions {
  view(): WatchView;
  revision(): number;
  request(action: RunRequest): boolean;
  open: boolean;
}

const contentTypes: Record<string, string> = {
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  md: "text/plain; charset=utf-8",
};

function openBrowser(url: string) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]]
    : process.platform === "win32" ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];
  execFile(command, args, (error) => {
    if (error) console.error("[lightning] Could not open the browser; use the Test UI URL printed above.");
  }).unref();
}

export async function startTestUI(options: UIOptions) {
  const assetsDir = new URL("./test-ui/", import.meta.url);
  const files = await readdir(assetsDir, { withFileTypes: true });
  const assets = new Map(await Promise.all(files.filter((file) => file.isFile()).map(async ({ name }) =>
    [name, await readFile(new URL(name, assetsDir))] as const)));
  if (!assets.has("index.html") || !assets.has("test-ui.js")) throw new Error("Missing Test UI assets; run pnpm build.");
  const token = randomBytes(32).toString("hex");
  let host: string;
  let stateJson: string | undefined;
  let stateRevision: number | undefined;

  const server = createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function send(status: number, type?: string, data?: string | Buffer) {
      res.statusCode = status;
      if (type) res.setHeader("Content-Type", type);
      res.end(data);
    }
    // Only the loopback origin may use this server, even through a DNS alias.
    if (req.headers.host !== host) return send(403);
    const route = req.url;
    if (req.method === "GET" && route === "/") return send(200, "text/html; charset=utf-8", assets.get("index.html"));
    if (req.method === "GET" && route?.startsWith("/assets/")) {
      const name = route.slice("/assets/".length);
      const ext = name.split(".").at(-1)!;
      const asset = assets.get(name);
      return asset && Object.hasOwn(contentTypes, ext) ? send(200, contentTypes[ext], asset) : send(404);
    }
    if (route?.startsWith("/api/")) {
      if (req.headers.authorization !== `Bearer ${token}`) return send(403);
      if (req.method === "GET" && route === "/api/state") {
        const revision = options.revision();
        const etag = `"${revision}"`;
        res.setHeader("ETag", etag);
        if (req.headers["if-none-match"] === etag) return send(304);
        if (stateRevision !== revision) {
          stateJson = JSON.stringify(options.view());
          stateRevision = revision;
        }
        return send(200, "application/json", stateJson);
      }
      if (req.method === "POST" && req.headers.origin === `http://${host}`) {
        if (route === "/api/run/all") return send(options.request({ kind: "all" }) ? 202 : 409);
        if (route === "/api/run/failed") return send(options.request({ kind: "failed" }) ? 202 : 409);
        if (route === "/api/run/snapshots") return send(options.request({ kind: "snapshots" }) ? 202 : 409);
        const file = /^\/api\/run\/file\/([a-f0-9-]{36})$/.exec(route)?.[1];
        if (file) return send(options.request({ kind: "file", target: file }) ? 202 : 404);
      }
    }
    return send(404);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
  // Fragments are not sent in HTTP requests or referrers.
  const url = `http://${host!}/#${token}`;
  process.stdout.write(`Lightning Test UI: ${url}\n`);
  if (options.open) openBrowser(url);
  return {
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
