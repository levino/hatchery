/**
 * devices.sock: a drone's way to the macOS VM (docs/devices.mdx).
 *
 * HTTP over a per-drone Unix socket at <socketDir>/<drone>/devices.sock (in the
 * drone /var/run/hatchery-sockets/devices.sock), created only for drones with
 * iOS enabled. Two routes, used by the drone's helper (hatchery-ios):
 *
 *   POST /ios/cert     {"publicKey": "ssh-ed25519 …"} → IssuedCert (ios.ts):
 *                      a short-lived certificate for principal `sim`, key id =
 *                      this drone
 *   GET  /ios/connect  with "Connection: Upgrade", "Upgrade: hatchery-tcp":
 *                      101, then the connection is a raw pipe to the VM's sshd
 *                      (the drone's ProxyCommand). Opening and closing is logged.
 *
 * The drone is identified by which socket the request arrived on, never by
 * anything in the request. Refusals are JSON {error} with 400/403/404/405/413/
 * 429/502/503.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { BadRequest, isDeviceEnabled, type IosCa } from "./ios.ts";

export const UPGRADE_PROTOCOL = "hatchery-tcp";
const MAX_BODY = 4096;
const CONNECT_TIMEOUT_MS = 10_000;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

/** A refusal on a raw (upgrade) socket: a complete HTTP response, then close. */
function refuseRaw(sock: Duplex, status: number, reason: string, error: string): void {
  const data = JSON.stringify({ error });
  try {
    sock.end(
      `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(data)}\r\nConnection: close\r\n\r\n${data}`,
    );
  } catch {
    sock.destroy();
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    // Too large: keep reading (and dropping) so the client gets the 413, not a reset.
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) body += c;
    });
    req.on("end", () => (size > MAX_BODY ? reject(Object.assign(new Error("body too large"), { status: 413 })) : resolve(body)));
    req.on("error", reject);
  });
}

export interface DevicesSocketOptions {
  socketDir: string;
  ca: IosCa;
  /** Opens the TCP connection to the VM; injectable for tests. */
  connectVm?: () => Socket;
}

interface Tunnel {
  client: Duplex;
  vm: Socket;
}

export class DevicesSocketManager {
  private readonly socketDir: string;
  private readonly ca: IosCa;
  private readonly connectVm: () => Socket;
  private readonly servers = new Map<string, Server>();
  private readonly tunnels = new Map<string, Set<Tunnel>>();
  private nextId = 1;

  constructor(o: DevicesSocketOptions) {
    this.socketDir = o.socketDir;
    this.ca = o.ca;
    this.connectVm = o.connectVm ?? (() => connect({ host: o.ca.cfg.host, port: o.ca.cfg.port, allowHalfOpen: true }));
  }

  socketPath(drone: string): string {
    return join(this.socketDir, drone, "devices.sock");
  }

  /** Open ssh pipes of a drone. */
  open(drone: string): number {
    return this.tunnels.get(drone)?.size ?? 0;
  }

  private refusal(drone: string): { status: number; reason: string; error: string } | null {
    if (!isDeviceEnabled(this.socketDir, drone, "ios")) {
      return { status: 403, reason: "Forbidden", error: `iOS is not enabled for this drone (on the host: hatchery devices enable ${drone} ios)` };
    }
    const problem = this.ca.unavailable();
    if (problem) return { status: 503, reason: "Service Unavailable", error: `the host cannot issue certificates: ${problem}; tell the user` };
    return null;
  }

  async handle(drone: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/ios/connect") {
      return sendJson(res, 400, { error: `GET /ios/connect needs "Connection: Upgrade" and "Upgrade: ${UPGRADE_PROTOCOL}" (use hatchery-ios proxy)` });
    }
    if (path !== "/ios/cert") return sendJson(res, 404, { error: "unknown path (POST /ios/cert, GET /ios/connect)" });
    if (req.method !== "POST") return sendJson(res, 405, { error: "use POST" });
    const refused = this.refusal(drone);
    if (refused) {
      this.ca.log(`certificate for ${drone} refused: ${refused.error}`);
      return sendJson(res, refused.status, { error: refused.error });
    }
    let body: Record<string, unknown>;
    try {
      const v = JSON.parse((await readBody(req)) || "{}");
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
      body = v as Record<string, unknown>;
    } catch (err) {
      const status = (err as { status?: number }).status === 413 ? 413 : 400;
      return sendJson(res, status, { error: status === 413 ? "body too large" : 'body must be JSON {"publicKey": "ssh-ed25519 …"}' });
    }
    try {
      sendJson(res, 200, await this.ca.sign(drone, body.publicKey));
    } catch (err) {
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      this.ca.log(`certificate for ${drone} failed: ${err instanceof Error ? err.message : String(err)}`);
      return sendJson(res, 503, { error: "the host could not sign the key; the host log has details" });
    }
  }

  handleUpgrade(drone: string, req: IncomingMessage, client: Duplex, head: Buffer): void {
    const path = (req.url ?? "/").split("?")[0];
    if (path !== "/ios/connect") return refuseRaw(client, 404, "Not Found", "unknown path (GET /ios/connect)");
    if ((req.headers.upgrade ?? "").toLowerCase() !== UPGRADE_PROTOCOL) {
      return refuseRaw(client, 400, "Bad Request", `Upgrade must be ${UPGRADE_PROTOCOL}`);
    }
    const refused = this.refusal(drone);
    if (refused) {
      this.ca.log(`ssh to the VM for ${drone} refused: ${refused.error}`);
      return refuseRaw(client, refused.status, refused.reason, refused.error);
    }
    const max = this.ca.cfg.maxConnections;
    if (this.open(drone) >= max) {
      this.ca.log(`ssh to the VM for ${drone} refused: ${max} connections already open`);
      return refuseRaw(client, 429, "Too Many Requests", `this drone already has ${max} ssh connections to the VM open; close one`);
    }

    const id = this.nextId++;
    const vm = this.connectVm();
    const t: Tunnel = { client, vm };
    let set = this.tunnels.get(drone);
    if (!set) this.tunnels.set(drone, (set = new Set()));
    set.add(t);
    const started = Date.now();
    let up = 0;
    let down = 0;
    let connected = false;
    let closed = false;
    const timer = setTimeout(() => vm.destroy(new Error(`no connection within ${CONNECT_TIMEOUT_MS / 1000} s`)), CONNECT_TIMEOUT_MS);
    const forget = () => {
      closed = true;
      clearTimeout(timer);
      set!.delete(t);
      if (set!.size === 0) this.tunnels.delete(drone);
    };
    const finish = (why: string) => {
      if (closed) return;
      forget();
      client.destroy();
      vm.destroy();
      if (connected) {
        const secs = Math.round((Date.now() - started) / 1000);
        this.ca.log(`ssh #${id} for ${drone} closed after ${secs}s (to VM ${up}B, from VM ${down}B)${why ? ` (${why})` : ""}`);
      }
    };

    vm.once("connect", () => {
      clearTimeout(timer);
      connected = true;
      this.ca.log(`ssh #${id} for ${drone} open (${this.open(drone)}/${max})`);
      client.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${UPGRADE_PROTOCOL}\r\nConnection: Upgrade\r\n\r\n`);
      if (head.length) {
        up += head.length;
        vm.write(head);
      }
      client.on("data", (d: Buffer) => (up += d.length));
      vm.on("data", (d: Buffer) => (down += d.length));
      client.pipe(vm);
      vm.pipe(client);
    });
    vm.once("error", (err) => {
      if (connected) return finish(err.message);
      if (closed) return;
      forget();
      this.ca.log(`ssh to the VM for ${drone} failed: ${err.message}`);
      refuseRaw(client, 502, "Bad Gateway", `the macOS VM (${this.ca.cfg.host}:${this.ca.cfg.port}) is not reachable: ${err.message}; try again later or tell the user`);
    });
    client.on("error", () => finish("drone side error"));
    vm.on("close", () => (connected ? finish("") : undefined));
    client.on("close", () => finish(""));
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
      this.handle(drone, req, res).catch((err) => {
        console.error(`[devices.ios] ${drone} request failed:`, err);
        sendJson(res, 500, { error: "internal error in the devices service; the host log has details" });
      });
    });
    server.on("upgrade", (req: IncomingMessage, sock: Duplex, head: Buffer) => {
      try {
        this.handleUpgrade(drone, req, sock, head);
      } catch (err) {
        console.error(`[devices.ios] ${drone} connect failed:`, err);
        sock.destroy();
      }
    });
    server.on("error", (err) => console.error(`[devices.ios] devices.sock failed [${drone}]:`, err.message));
    server.headersTimeout = 60_000;
    server.requestTimeout = 60_000;
    server.keepAliveTimeout = 5_000;
    server.listen(path, () => {
      chmodSync(path, 0o666);
      this.ca.log(`devices.sock ready [${drone}]`);
    });
    this.servers.set(drone, server);
  }

  /** Removes the socket and cuts the drone's open ssh connections. */
  removeSocket(drone: string): void {
    const server = this.servers.get(drone);
    const open = [...(this.tunnels.get(drone) ?? [])];
    for (const t of open) {
      t.client.destroy();
      t.vm.destroy();
    }
    if (!server) {
      // A socket file left by an earlier run of the service (drone disabled meanwhile).
      try {
        unlinkSync(this.socketPath(drone));
      } catch {}
      return;
    }
    server.close();
    server.closeAllConnections?.();
    this.servers.delete(drone);
    try {
      unlinkSync(this.socketPath(drone));
    } catch {}
    this.ca.log(`devices.sock removed [${drone}]${open.length ? `, ${open.length} open ssh connection(s) cut` : ""}`);
  }

  has(drone: string): boolean {
    return this.servers.has(drone);
  }

  shutdown(): void {
    for (const d of [...this.servers.keys()]) this.removeSocket(d);
  }
}
