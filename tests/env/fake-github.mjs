// Fake GitHub API for tests/env/run-e2e.sh: installation tokens and their
// revocation, plus GET /_log with what happened. Never talks to GitHub.
import { createServer } from "node:http";

let seq = 0;
const live = new Set();
const log = { minted: [], revoked: [] };
createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const m = req.url.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (req.method === "POST" && m) {
      const token = `ghs_e2e${++seq}`;
      live.add(token);
      log.minted.push({ token, installation: m[1], repos: JSON.parse(raw || "{}").repositories ?? [] });
      res.writeHead(201, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    }
    if (req.method === "DELETE" && req.url === "/installation/token") {
      const t = String(req.headers.authorization || "").replace(/^Bearer /, "");
      if (!live.delete(t)) {
        res.writeHead(401);
        return res.end();
      }
      log.revoked.push(t);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "GET" && req.url === "/_log") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(log));
    }
    res.writeHead(404);
    res.end();
  });
}).listen(8080, () => console.log("fake github on :8080"));
