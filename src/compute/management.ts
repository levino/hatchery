/**
 * Compute routes on the creds-service management socket
 * (`<socketDir>/_management.sock`, host-only, never mounted into a drone).
 *
 * The ledger and machine keys under `<socketDir>/_compute` belong to the creds
 * container (root, 0700); the host CLI runs as a normal user and goes through
 * these routes instead of reading them itself:
 *
 *   GET    /compute/status
 *   GET    /compute/machines[?all=1]
 *   POST   /compute/reap            {"dryRun": true|false}
 *   DELETE /compute/machines/<name>
 *
 * Responses are JSON; errors are `{"error": "..."}` with a 4xx/5xx status.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { LimitError, RequestError } from "./types.ts";
import { makeRedactor, type ComputeService } from "./service.ts";
import type { ReapReport } from "./reaper.ts";

export const COMPUTE_PREFIX = "/compute";
const BODY_LIMIT = 16 * 1024;

/** What the routes need from the service; creds-service wires reap() to its reaper lock. */
export interface ComputeAdmin {
  status: ComputeService["status"];
  listAll: ComputeService["listAll"];
  destroyAny: ComputeService["destroyAny"];
  reap(opts: { dryRun?: boolean }): Promise<ReapReport>;
}

/**
 * Admin facade over a live service. Provider failures while deleting become a
 * 502 with the (redacted) provider message instead of an opaque 500.
 */
export function computeAdmin(service: ComputeService, reap: ComputeAdmin["reap"]): ComputeAdmin {
  const redact = makeRedactor(service.cfg);
  return {
    status: () => service.status(),
    listAll: (opts) => service.listAll(opts),
    destroyAny: async (name) => {
      try {
        return await service.destroyAny(name);
      } catch (err) {
        if (err instanceof RequestError || err instanceof LimitError) throw err;
        throw new RequestError(`deleting ${name} failed: ${redact(err instanceof Error ? err.message : String(err))}`, 502);
      }
    },
    reap,
  };
}

export const COMPUTE_DISABLED_ERROR =
  "compute is not enabled in the creds-service (config.json \"compute\" block and HATCHERY_HETZNER_TOKEN; " +
  "restart creds after changing them)";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.destroyed) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
  res.end(data);
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= BODY_LIMIT) chunks.push(c);
    });
    req.on("end", () => {
      if (size > BODY_LIMIT) return reject(new HttpError(413, `request body exceeds ${BODY_LIMIT} bytes`));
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

/**
 * Handles `/compute/...` requests. Returns false (and touches nothing) for any
 * other path, so the caller can fall through to its own routes.
 * `admin` null = compute is not enabled: every compute route answers 503.
 */
export async function handleComputeManagement(
  admin: ComputeAdmin | null,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  if (path !== COMPUTE_PREFIX && !path.startsWith(`${COMPUTE_PREFIX}/`)) return false;
  const method = req.method ?? "GET";
  try {
    if (!admin) throw new HttpError(503, COMPUTE_DISABLED_ERROR);
    let result: unknown;
    let m: RegExpMatchArray | null;
    if (path === "/compute/status") {
      if (method !== "GET") throw new HttpError(405, `method ${method} not allowed on ${path}`);
      result = admin.status();
    } else if (path === "/compute/machines") {
      if (method !== "GET") throw new HttpError(405, `method ${method} not allowed on ${path}`);
      const all = url.searchParams.get("all");
      result = { machines: await admin.listAll({ all: all === "1" || all === "true" }) };
    } else if (path === "/compute/reap") {
      if (method !== "POST") throw new HttpError(405, `method ${method} not allowed on ${path}`);
      const body = await readJson(req);
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new HttpError(400, "dryRun must be a boolean");
      result = await admin.reap({ dryRun: body.dryRun === true });
    } else if ((m = path.match(/^\/compute\/machines\/([^/]+)$/))) {
      if (method !== "DELETE") throw new HttpError(405, `method ${method} not allowed on ${path}`);
      const name = decodeURIComponent(m[1]);
      if (!name.trim()) throw new HttpError(400, "machine name is required");
      result = await admin.destroyAny(name);
    } else {
      throw new HttpError(404, `no such endpoint: ${method} ${path}`);
    }
    req.resume();
    send(res, 200, result);
  } catch (err) {
    req.resume();
    if (err instanceof HttpError) send(res, err.status, { error: err.message });
    else if (err instanceof LimitError) send(res, 403, { error: err.message });
    else if (err instanceof RequestError) send(res, err.status, { error: err.message });
    else {
      console.error(`[compute] management ${method} ${path} failed:`, err);
      send(res, 500, { error: "internal error in the compute service; the creds-service log has details" });
    }
  }
  return true;
}
