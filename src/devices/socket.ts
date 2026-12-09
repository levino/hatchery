/**
 * devices.sock: the drone's only way to the iOS simulator VM (docs/devices.mdx).
 *
 * HTTP over a per-drone Unix socket at <socketDir>/<drone>/devices.sock (in the
 * drone /var/run/hatchery-sockets/devices.sock), created only for drones with
 * iOS enabled. One route:
 *
 *   POST /ios/run    request body and response body are frame streams
 *
 * Frame = 1 byte type, 4 bytes length (big endian), payload.
 *   request:  'A' argv as a JSON array of strings (first frame, required)
 *             'I' stdin bytes; the end of the request body is EOF on stdin
 *   response: 'O' stdout bytes, 'E' stderr bytes, 'X' {"code": n} (last frame)
 * Refusals before anything runs are plain JSON {error} with 400/403/404/405/
 * 429/503. Both directions stream, so binary output (`shot -`, `record stop -`)
 * and calls that take minutes (boot waiting for a free slot) work.
 *
 * The drone is identified by which socket the request arrived on, never by
 * anything in the request.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { BadCall, isDeviceEnabled, validateArgs, type IosSim } from "./ios.ts";

export const FRAMES_TYPE = "application/x-hatchery-frames";
export const T_ARGS = 0x41; // A
export const T_STDIN = 0x49; // I
export const T_STDOUT = 0x4f; // O
export const T_STDERR = 0x45; // E
export const T_EXIT = 0x58; // X
/** Exit codes the host itself produces. */
export const EXIT_TIMEOUT = 124;
export const EXIT_UNREACHABLE = 255;
const MAX_FRAME = 1024 * 1024;
const ARGS_WAIT_MS = 30_000;

export function frame(type: number, payload: Buffer | string): Buffer {
  const p = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeUInt32BE(p.length, 1);
  return Buffer.concat([h, p]);
}

export interface Frame {
  type: number;
  payload: Buffer;
}

/** Splits a byte stream into frames, across chunk boundaries. */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Frame[] = [];
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32BE(1);
      if (len > MAX_FRAME) throw new Error(`frame of ${len} bytes is too large`);
      if (this.buf.length < 5 + len) break;
      out.push({ type: this.buf[0], payload: this.buf.subarray(5, 5 + len) });
      this.buf = this.buf.subarray(5 + len);
    }
    return out;
  }
  get pending(): number {
    return this.buf.length;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const data = JSON.stringify(body);
  // No "Connection: close": the client may still be sending stdin; closing now
  // would turn this answer into EPIPE on its side. The rest of the body is drained.
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

export interface DevicesSocketOptions {
  socketDir: string;
  ios: IosSim;
}

export class DevicesSocketManager {
  private readonly socketDir: string;
  private readonly ios: IosSim;
  private readonly servers = new Map<string, Server>();
  private readonly active = new Map<string, number>();

  constructor(o: DevicesSocketOptions) {
    this.socketDir = o.socketDir;
    this.ios = o.ios;
  }

  socketPath(drone: string): string {
    return join(this.socketDir, drone, "devices.sock");
  }

  running(drone: string): number {
    return this.active.get(drone) ?? 0;
  }

  private async handle(drone: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path !== "/ios/run") {
      req.resume();
      return sendJson(res, 404, { error: `no such endpoint: ${req.method} ${path}` });
    }
    if (req.method !== "POST") {
      req.resume();
      res.setHeader("Allow", "POST");
      return sendJson(res, 405, { error: `method ${req.method} not allowed on ${path}` });
    }
    // The socket only exists while enabled; checked again in case it was just disabled.
    if (!isDeviceEnabled(this.socketDir, drone, "ios")) {
      req.resume();
      return sendJson(res, 403, { error: `iOS is not enabled for this drone (on the host: hatchery devices enable ${drone} ios)` });
    }
    const problem = this.ios.unavailable();
    if (problem) {
      req.resume();
      this.ios.log(`${drone} refused: ${problem}`);
      return sendJson(res, 503, { error: `the iOS VM is not set up on the host: ${problem}` });
    }

    // Read until the args frame; everything after it is stdin.
    const decoder = new FrameDecoder();
    const early: Buffer[] = [];
    let args: string[];
    try {
      args = await new Promise<string[]>((resolve, reject) => {
        const t = setTimeout(() => done(new BadCall("no arguments received")), ARGS_WAIT_MS);
        const done = (err: Error | null, v?: string[]) => {
          clearTimeout(t);
          // Paused until the stdin listeners below are attached, so nothing is lost.
          req.pause();
          req.off("data", onData);
          req.off("end", onEnd);
          if (err) reject(err);
          else resolve(v!);
        };
        const onData = (c: Buffer) => {
          let frames: Frame[];
          try {
            frames = decoder.push(c);
          } catch (err) {
            return done(new BadCall(err instanceof Error ? err.message : String(err)));
          }
          if (!frames.length) return;
          const [first, ...rest] = frames;
          if (first.type !== T_ARGS) return done(new BadCall("the first frame must carry the arguments"));
          let v: unknown;
          try {
            v = JSON.parse(first.payload.toString("utf8"));
          } catch {
            return done(new BadCall("arguments are not valid JSON"));
          }
          for (const f of rest) if (f.type === T_STDIN) early.push(f.payload);
          try {
            done(null, validateArgs(v));
          } catch (err) {
            done(err as Error);
          }
        };
        const onEnd = () => done(new BadCall("request ended before the arguments"));
        req.on("data", onData);
        req.on("end", onEnd);
      });
    } catch (err) {
      req.resume();
      return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }

    const sub = args[0];
    if (this.running(drone) >= this.ios.cfg.maxConcurrent) {
      req.resume();
      this.ios.log(`${drone} ${sub} refused: ${this.ios.cfg.maxConcurrent} calls already running`);
      return sendJson(res, 429, { error: `this drone already has ${this.ios.cfg.maxConcurrent} simulator calls running; wait for one to finish` });
    }
    this.active.set(drone, this.running(drone) + 1);
    const t0 = Date.now();
    let outBytes = 0;
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let spawnError = "";

    res.writeHead(200, { "Content-Type": FRAMES_TYPE, "Cache-Control": "no-store" });
    res.flushHeaders(); // the client knows at once that the call runs (boot may print nothing for a minute)
    const write = (type: number, data: Buffer, src: NodeJS.ReadableStream | null) => {
      if (res.destroyed) return;
      if (!res.write(frame(type, data)) && src) {
        src.pause();
        res.once("drain", () => src.resume());
      }
    };

    const child = this.ios.start(drone, args);
    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, this.ios.cfg.callTimeoutSec * 1000);

    child.stdin?.on("error", () => {}); // EPIPE when the remote side does not read stdin
    for (const b of early) child.stdin?.write(b);
    req.on("data", (c: Buffer) => {
      let frames: Frame[] = [];
      try {
        frames = decoder.push(c);
      } catch {
        child.stdin?.end();
        return;
      }
      for (const f of frames) if (f.type === T_STDIN && child.stdin?.writable) child.stdin.write(f.payload);
    });
    req.on("end", () => child.stdin?.end());
    if (req.readableEnded) child.stdin?.end();
    req.resume();

    child.stdout?.on("data", (d: Buffer) => {
      outBytes += d.length;
      write(T_STDOUT, d, child.stdout);
    });
    child.stderr?.on("data", (d: Buffer) => write(T_STDERR, d, child.stderr));
    res.on("close", () => {
      if (finished) return;
      aborted = true;
      child.kill("SIGTERM");
    });
    child.on("error", (err) => {
      spawnError = err.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(killTimer);
      finished = true;
      this.active.set(drone, Math.max(0, this.running(drone) - 1));
      if (this.running(drone) === 0) this.active.delete(drone);
      let exit = typeof code === "number" ? code : EXIT_UNREACHABLE;
      let note = "";
      if (timedOut) {
        exit = EXIT_TIMEOUT;
        note = `hatchery: the call ran longer than ${this.ios.cfg.callTimeoutSec} s and was stopped\n`;
      } else if (spawnError) {
        exit = EXIT_UNREACHABLE;
        note = `hatchery: could not start ssh on the host: ${spawnError}\n`;
      } else if (exit === EXIT_UNREACHABLE) {
        note = `hatchery: the iOS VM (${this.ios.cfg.host}) was not reached or refused the call (ssh exit 255); try again later or tell the user\n`;
      }
      if (note) write(T_STDERR, Buffer.from(note), null);
      write(T_EXIT, Buffer.from(JSON.stringify({ code: exit })), null);
      if (!res.destroyed) res.end();
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const how = timedOut ? " (timeout)" : aborted ? " (client went away)" : signal ? ` (${signal})` : "";
      this.ios.log(`${drone} ${sub} exit ${exit} ${secs}s out ${outBytes}B${how}`);
    });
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
    server.on("error", (err) => console.error(`[devices.ios] devices.sock failed [${drone}]:`, err.message));
    // Calls stream for as long as callTimeoutSec; the per-call timer enforces it.
    server.requestTimeout = 0;
    server.headersTimeout = 60_000;
    server.timeout = 0;
    server.keepAliveTimeout = 5_000;
    server.listen(path, () => {
      chmodSync(path, 0o666);
      this.ios.log(`devices.sock ready [${drone}]`);
    });
    this.servers.set(drone, server);
  }

  removeSocket(drone: string): void {
    const server = this.servers.get(drone);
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
    this.ios.log(`devices.sock removed [${drone}]`);
  }

  has(drone: string): boolean {
    return this.servers.has(drone);
  }

  shutdown(): void {
    for (const d of [...this.servers.keys()]) this.removeSocket(d);
  }
}
