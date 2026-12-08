/**
 * compute.sock: HTTP/JSON over a per-drone Unix socket at
 * `<socketDir>/<drone>/compute.sock` (in the drone: /var/run/hatchery-sockets/compute.sock).
 * Routes and status codes: docs/compute.mdx. The drone is identified by which
 * socket the request arrived on, never by anything in the request.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { LimitError, RequestError } from "./types.ts";
import { RUN_RE, type ComputeService } from "./service.ts";
import { msg } from "../zerg.ts";

export const BODY_LIMIT = 64 * 1024;
const RUN_HEADER = "x-hatchery-run";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        tooBig = true;
        return;
      }
      if (!tooBig) chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) return reject(new HttpError(413, `request body exceeds ${BODY_LIMIT} bytes`));
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (!text) return resolve({});
      try {
        const v = JSON.parse(text);
        if (!v || typeof v !== "object" || Array.isArray(v)) return reject(new HttpError(400, "body must be a JSON object"));
        resolve(v);
      } catch {
        reject(new HttpError(400, "body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

type Handler = (ctx: { drone: string; run: string | null; body: () => Promise<any>; params: string[] }) => Promise<unknown> | unknown;

interface Route {
  method: string;
  pattern: RegExp;
  needsRun?: boolean;
  handler: Handler;
}

export class ComputeSocketManager {
  private readonly socketDir: string;
  private readonly service: ComputeService;
  private readonly servers = new Map<string, Server>();
  private readonly routes: Route[];
  /** Long enough for create (boot) and exec (max 3600 s). */
  private readonly requestTimeoutMs: number;

  constructor(socketDir: string, service: ComputeService) {
    this.socketDir = socketDir;
    this.service = service;
    this.requestTimeoutMs = (Math.max(service.cfg.bootTimeoutSec + 600, 3600) + 120) * 1000;
    const s = service;
    const name = (p: string) => decodeURIComponent(p);
    this.routes = [
      { method: "POST", pattern: /^\/heartbeat$/, needsRun: true, handler: () => ({ ok: true }) },
      { method: "GET", pattern: /^\/host_status$/, handler: ({ drone }) => s.hostStatus(drone) },
      { method: "GET", pattern: /^\/offers$/, handler: () => s.offers() },
      {
        method: "POST",
        pattern: /^\/machines$/,
        needsRun: true,
        handler: async ({ drone, run, body }) => s.create(drone, run!, await body()),
      },
      { method: "GET", pattern: /^\/machines$/, handler: ({ drone }) => s.list(drone) },
      { method: "DELETE", pattern: /^\/machines\/([^/]+)$/, handler: ({ drone, params }) => s.destroy(drone, name(params[0]), "agent") },
      {
        method: "POST",
        pattern: /^\/machines\/([^/]+)\/exec$/,
        handler: async ({ drone, run, params, body }) => {
          const b = await body();
          return s.exec(drone, name(params[0]), b.command, b.timeout_sec, b.workdir, run, { background: b.background, log_name: b.log_name });
        },
      },
      {
        method: "POST",
        pattern: /^\/machines\/([^/]+)\/resize$/,
        handler: async ({ drone, run, params, body }) => {
          const n = name(params[0]);
          const r = run ?? s.deps.ledger.live().find((m) => m.drone === drone && m.name === n)?.run ?? "";
          if (!r) throw new RequestError(`machine ${n} not found`, 404);
          return s.resize(drone, r, n, await body());
        },
      },
    ];
  }

  socketPath(drone: string): string {
    return join(this.socketDir, drone, "compute.sock");
  }

  private async handle(drone: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const method = req.method ?? "GET";
    try {
      const matches = this.routes.filter((r) => r.pattern.test(path));
      if (matches.length === 0) throw new HttpError(404, `no such endpoint: ${method} ${path}`);
      const route = matches.find((r) => r.method === method);
      if (!route) {
        res.setHeader("Allow", matches.map((r) => r.method).join(", "));
        throw new HttpError(405, `method ${method} not allowed on ${path}`);
      }
      const rawRun = req.headers[RUN_HEADER];
      const run = typeof rawRun === "string" && rawRun.trim() ? rawRun.trim() : null;
      if (route.needsRun && !run) throw new HttpError(400, "X-Hatchery-Run header is required");
      if (run) {
        if (!RUN_RE.test(run)) throw new HttpError(400, "X-Hatchery-Run must be 1-128 chars [A-Za-z0-9._-]");
        this.service.heartbeat(run, drone);
      }
      const params = path.match(route.pattern)!.slice(1);
      let bodyP: Promise<unknown> | null = null;
      const body = () => (bodyP ??= readBody(req));
      const result = await route.handler({ drone, run, body, params });
      if (!bodyP) req.resume();
      send(res, 200, result);
    } catch (err) {
      if (err instanceof HttpError) send(res, err.status, { error: err.message });
      else if (err instanceof LimitError) send(res, 403, { error: err.message });
      else if (err instanceof RequestError) send(res, err.status, { error: err.message });
      else {
        console.error(`[compute] ${method} ${path} [${drone}] failed:`, err);
        send(res, 500, { error: "internal error in the compute service; the host log has details" });
      }
    }
  }

  createSocket(drone: string): void {
    if (this.servers.has(drone)) return;
    const dir = join(this.socketDir, drone);
    mkdirSync(dir, { recursive: true });
    const path = this.socketPath(drone);
    try {
      unlinkSync(path);
    } catch {}
    const server = createServer((req, res) => {
      void this.handle(drone, req, res);
    });
    server.on("error", (err) => console.error(`[compute] compute.sock failed [${drone}]:`, err.message));
    server.requestTimeout = this.requestTimeoutMs;
    server.headersTimeout = 60_000;
    server.timeout = 0;
    server.keepAliveTimeout = 5_000;
    server.listen(path, () => {
      chmodSync(path, 0o666);
      console.log(`${msg.computeSocketCreated} [${drone}]`);
    });
    this.servers.set(drone, server);
  }

  removeSocket(drone: string): void {
    const server = this.servers.get(drone);
    if (!server) return;
    server.close();
    server.closeAllConnections?.();
    this.servers.delete(drone);
    try {
      unlinkSync(this.socketPath(drone));
    } catch {}
    console.log(`${msg.computeSocketRemoved} [${drone}]`);
  }

  has(drone: string): boolean {
    return this.servers.has(drone);
  }

  shutdown(): void {
    for (const d of [...this.servers.keys()]) this.removeSocket(d);
  }
}
