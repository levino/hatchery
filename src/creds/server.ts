import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { unlinkSync, chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TokenSource } from "./token.ts";
import { resolveScope, ScopeDeniedError } from "./scope.ts";
import { ForwardSessions, SESSION_RE } from "./sessions.ts";
import { msg } from "../zerg.ts";

/** Socket in `<socketDir>/<drone>/` that environments forward to work machines over SSH. */
export const FORWARD_SOCKET = "creds-forward.sock";

interface SocketEntry {
  server: Server;
  forward: Server;
  repos: string[];
}

function sendText(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "Content-Type": "text/plain" });
  res.end(body);
}

/**
 * Per drone (or environment) two sockets, both bind-mounted into the container
 * at /var/run/hatchery-sockets/:
 *
 * - `creds.sock`: tokens for the container itself (`GET /token`), cached and
 *   shared; `POST /session/end?session=<id>` revokes everything a forwarded
 *   SSH session got (called by the env's ssh wrapper when ssh exits).
 * - `creds-forward.sock`: the one environments forward to a work machine
 *   (`ssh -R /run/hatchery/creds-<session>.sock:…/creds-forward.sock`). Every
 *   request must name its session; tokens are minted per session, never come
 *   from the shared cache, and are revoked when the session ends. So a token a
 *   work machine saw is dead once the SSH session that delivered it is gone.
 *
 * Both enforce the same repo scope (src/creds/scope.ts).
 */
export class SocketManager {
  private socketDir: string;
  private tokenProvider: TokenSource;
  private sockets = new Map<string, SocketEntry>();
  readonly sessions: ForwardSessions;

  constructor(socketDir: string, tokenProvider: TokenSource, opts: { log?: (line: string) => void } = {}) {
    this.socketDir = socketDir;
    this.tokenProvider = tokenProvider;
    this.sessions = new ForwardSessions(tokenProvider, { log: opts.log });
  }

  private scope(droneName: string, url: URL): string[] {
    const allowed = this.sockets.get(droneName)?.repos ?? [];
    return resolveScope(allowed, url.searchParams.get("repo"), url.searchParams.get("org"));
  }

  private async handleLocal(droneName: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/token") {
      const token = await this.tokenProvider.getToken(this.scope(droneName, url));
      sendText(res, 200, token);
    } else if (url.pathname === "/session/end" && req.method === "POST") {
      const session = url.searchParams.get("session") ?? "";
      if (!SESSION_RE.test(session)) return sendText(res, 400, "session must be 1-64 chars [A-Za-z0-9_-]");
      const revoked = await this.sessions.end(droneName, session);
      sendText(res, 200, `revoked ${revoked}`);
    } else {
      sendText(res, 404, "Not found");
    }
  }

  private async handleForward(droneName: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/token") return sendText(res, 404, "Not found");
    const session = url.searchParams.get("session") ?? "";
    if (!SESSION_RE.test(session)) {
      return sendText(res, 400, "a forwarded request needs ?session=<id> (1-64 chars [A-Za-z0-9_-])");
    }
    const token = await this.sessions.token(droneName, session, this.scope(droneName, url));
    sendText(res, 200, token);
  }

  private listen(droneName: string, file: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Server {
    const socketPath = join(this.socketDir, droneName, file);
    try {
      unlinkSync(socketPath);
    } catch {}
    const server = createServer((req, res) => {
      handler(req, res).catch((err) => {
        if (err instanceof ScopeDeniedError) {
          console.log(`Token denied [${droneName}]: ${err.message}`);
          return sendText(res, 403, err.message);
        }
        console.error(`Token request failed [${droneName}]:`, err instanceof Error ? err.message : err);
        if (!res.headersSent) sendText(res, 500, String(err));
      });
    });
    server.on("error", (err) => console.error(`Socket ${file} failed [${droneName}]:`, err.message));
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o666);
    });
    return server;
  }

  createSocket(droneName: string, repos: string[]): void {
    if (this.sockets.has(droneName)) return;
    mkdirSync(join(this.socketDir, droneName), { recursive: true });
    const server = this.listen(droneName, "creds.sock", (req, res) => this.handleLocal(droneName, req, res));
    const forward = this.listen(droneName, FORWARD_SOCKET, (req, res) => this.handleForward(droneName, req, res));
    server.once("listening", () => console.log(`${msg.socketCreated} [${droneName}]`));
    this.sockets.set(droneName, { server, forward, repos });
  }

  /** Changes the scope in place. A narrower scope must not leave session tokens behind: they are revoked. */
  updateSocket(droneName: string, repos: string[]): void {
    const entry = this.sockets.get(droneName);
    if (!entry) {
      this.createSocket(droneName, repos);
      return;
    }
    entry.repos = repos;
    void this.sessions.endAll(droneName);
  }

  getRepos(droneName: string): string[] | null {
    const entry = this.sockets.get(droneName);
    return entry ? entry.repos : null;
  }

  removeSocket(droneName: string): void {
    const entry = this.sockets.get(droneName);
    if (!entry) return;

    entry.server.close();
    entry.forward.close();
    this.sockets.delete(droneName);
    void this.sessions.endAll(droneName);

    for (const file of ["creds.sock", FORWARD_SOCKET]) {
      try {
        unlinkSync(join(this.socketDir, droneName, file));
      } catch {}
    }

    console.log(`${msg.socketRemoved} [${droneName}]`);
  }

  shutdown(): void {
    for (const [name] of this.sockets) {
      this.removeSocket(name);
    }
  }
}
