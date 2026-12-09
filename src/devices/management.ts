/**
 * Device routes on the creds-service management socket (host-only):
 *
 *   GET  /devices                                   every drone with devices enabled
 *   POST /devices  {"drone", "device", "enabled"}   enable/disable, effective at once
 *
 * The state file <socketDir>/<drone>.devices.json is written only here, by the
 * service; a running drone gets or loses its devices.sock right away.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { DRONE_RE, listDroneDevices, parseDeviceKind, setDroneDevice, type DeviceKind } from "./ios.ts";

export interface DevicesAdmin {
  socketDir: string;
  /** null when devices.ios is not enabled in config.json. */
  sockets: { createSocket(d: string): void; removeSocket(d: string): void; has(d: string): boolean } | null;
  /** "running" | "stopped", or null if no such drone/env exists. */
  droneState(drone: string): Promise<"running" | "stopped" | null>;
}

export interface DevicesResult {
  drone: string;
  devices: DeviceKind[];
  /** devices.ios is enabled in config.json */
  configured: boolean;
  /** the drone has devices.sock now */
  socket: boolean;
  running: boolean;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      if (body.length < 16 * 1024) body += c.toString("utf8");
    });
    req.on("end", () => {
      try {
        const v = JSON.parse(body || "{}");
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch {
        reject(new Error("body must be a JSON object"));
      }
    });
    req.on("error", reject);
  });
}

/** Handles /devices routes; false for any other path. */
export async function handleDevicesManagement(admin: DevicesAdmin, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  if (path !== "/devices") return false;
  try {
    if (req.method === "GET") {
      req.resume();
      send(res, 200, { configured: !!admin.sockets, drones: listDroneDevices(admin.socketDir) });
      return true;
    }
    if (req.method !== "POST") {
      req.resume();
      send(res, 405, { error: `method ${req.method} not allowed on /devices` });
      return true;
    }
    const b = await readJson(req);
    const drone = b.drone;
    if (typeof drone !== "string" || !DRONE_RE.test(drone)) {
      send(res, 400, { error: `invalid drone name ${JSON.stringify(drone)} (allowed: [a-z0-9][a-z0-9._-]*)` });
      return true;
    }
    let kind: DeviceKind;
    try {
      kind = parseDeviceKind(String(b.device));
    } catch (err) {
      send(res, 400, { error: (err as Error).message });
      return true;
    }
    if (typeof b.enabled !== "boolean") {
      send(res, 400, { error: "enabled must be true or false" });
      return true;
    }
    const state = await admin.droneState(drone);
    if (b.enabled && !state) {
      send(res, 404, { error: `no drone or environment named ${drone}` });
      return true;
    }
    const devices = setDroneDevice(admin.socketDir, drone, kind, b.enabled);
    const running = state === "running";
    if (admin.sockets) {
      if (b.enabled && running) admin.sockets.createSocket(drone);
      if (!b.enabled) admin.sockets.removeSocket(drone);
    }
    console.log(`[devices] ${kind} ${b.enabled ? "enabled" : "disabled"} [${drone}]`);
    const out: DevicesResult = { drone, devices, configured: !!admin.sockets, socket: !!admin.sockets?.has(drone), running };
    send(res, 200, out);
  } catch (err) {
    send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
  return true;
}
