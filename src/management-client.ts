/**
 * Client for the creds-service management socket (`<socketDir>/_management.sock`).
 * The host CLI uses it for everything that needs state owned by the creds
 * container (repo scope updates, compute ledger/keys).
 */
import { request } from "node:http";
import { join } from "node:path";
import { HatcheryError } from "./zerg.ts";

export function managementSocketPath(socketDir: string): string {
  return join(socketDir, "_management.sock");
}

/**
 * Sends one request and resolves with the parsed JSON body (or the raw text
 * for non-JSON answers). Any non-2xx status rejects with a HatcheryError that
 * carries the server's `error` field; an unreachable socket rejects with a
 * hint that the creds-service is not running.
 */
export function managementCall<T = unknown>(
  socketDir: string,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  const socketPath = managementSocketPath(socketDir);
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = text;
          if (String(res.headers["content-type"] ?? "").includes("application/json")) {
            try {
              parsed = JSON.parse(text);
            } catch {}
          }
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) return resolve(parsed as T);
          const detail =
            parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string"
              ? (parsed as { error: string }).error
              : text.trim() || `HTTP ${status}`;
          if (status === 404 && detail.startsWith("Not found")) {
            reject(new HatcheryError(`The running creds-service does not know ${method} ${path}; rebuild it: docker compose up -d --build creds`));
          } else {
            reject(new HatcheryError(`Management request failed (${status}): ${detail}`));
          }
        });
        res.on("error", (err) => reject(new HatcheryError(`Management request failed: ${err.message}`)));
      },
    );
    if (opts.timeoutMs) {
      req.setTimeout(opts.timeoutMs, () => req.destroy(new Error(`no answer within ${Math.round(opts.timeoutMs! / 1000)}s`)));
    }
    req.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        reject(new HatcheryError(`Cannot reach the creds-service at ${socketPath} (${err.code}). Is it running? docker compose up -d creds`));
      } else if (err.code === "EACCES") {
        reject(new HatcheryError(`No permission to open ${socketPath}. The creds-service makes it 0666 on start; restart it.`));
      } else {
        reject(new HatcheryError(`Cannot reach the creds-service: ${err.message}`));
      }
    });
    req.end(data);
  });
}
