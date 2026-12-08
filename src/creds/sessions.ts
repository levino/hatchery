/**
 * Tokens handed out to work machines through forwarded SSH sessions
 * (docs/hatchery-v2.mdx, "Credentials"). Per drone/env and session id:
 *
 * - token(): a token for the requested repo set, minted fresh for this session
 *   (never from the shared cache) and reused within the session while it has
 *   more than 5 minutes left;
 * - end(): revokes every token of that session at GitHub. The env's ssh
 *   wrapper calls it (POST /session/end on creds.sock) when ssh exits.
 *
 * Sessions nobody ends (wrapper killed, service restart) are not a leak: their
 * tokens expire at GitHub after one hour, and prune() forgets them afterwards.
 */
import type { TokenSource } from "./token.ts";

export const SESSION_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REUSE_MARGIN_MS = 5 * 60_000;

interface SessionToken {
  token: string;
  expiresAt: Date;
}

interface Session {
  tokens: Map<string, SessionToken>;
  lastUsed: number;
}

export class ForwardSessions {
  private readonly source: TokenSource;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  /** key: `${drone}\0${session}` */
  private readonly sessions = new Map<string, Session>();

  constructor(source: TokenSource, opts: { log?: (line: string) => void; now?: () => number } = {}) {
    this.source = source;
    this.log = opts.log ?? ((l) => console.log(l));
    this.now = opts.now ?? Date.now;
  }

  private key(drone: string, session: string): string {
    return `${drone}\0${session}`;
  }

  async token(drone: string, session: string, repos: string[]): Promise<string> {
    if (!SESSION_RE.test(session)) throw new Error("invalid session id");
    this.prune();
    const k = this.key(drone, session);
    let s = this.sessions.get(k);
    if (!s) {
      s = { tokens: new Map(), lastUsed: this.now() };
      this.sessions.set(k, s);
    }
    s.lastUsed = this.now();
    const scope = [...repos].sort().join(",");
    const cached = s.tokens.get(scope);
    if (cached && cached.expiresAt.getTime() - this.now() > REUSE_MARGIN_MS) return cached.token;
    const minted = await this.source.mintToken(repos);
    // The session may have ended while we waited for GitHub.
    if (this.sessions.get(k) !== s) {
      await this.revoke(drone, session, [minted.token]);
      throw new Error("the SSH session ended while its token was being created");
    }
    s.tokens.set(scope, minted);
    return minted.token;
  }

  /** Revokes the session's tokens; returns how many. Unknown sessions are fine (0). */
  async end(drone: string, session: string): Promise<number> {
    const k = this.key(drone, session);
    const s = this.sessions.get(k);
    this.sessions.delete(k);
    if (!s || s.tokens.size === 0) return 0;
    const tokens = [...s.tokens.values()].filter((t) => t.expiresAt.getTime() > this.now()).map((t) => t.token);
    return this.revoke(drone, session, tokens);
  }

  async endAll(drone: string): Promise<number> {
    let n = 0;
    for (const k of [...this.sessions.keys()]) {
      if (k.startsWith(`${drone}\0`)) n += await this.end(drone, k.slice(drone.length + 1));
    }
    return n;
  }

  /** Number of tracked sessions (tests, logs). */
  size(drone?: string): number {
    if (drone === undefined) return this.sessions.size;
    return [...this.sessions.keys()].filter((k) => k.startsWith(`${drone}\0`)).length;
  }

  private async revoke(drone: string, session: string, tokens: string[]): Promise<number> {
    let n = 0;
    for (const t of tokens) {
      try {
        await this.source.revokeToken(t);
        n++;
      } catch (err) {
        this.log(`Token revocation failed [${drone}] session ${session}: ${err instanceof Error ? err.message : err} (it expires within the hour)`);
      }
    }
    if (n) this.log(`Session ended [${drone}] ${session}: ${n} token(s) revoked`);
    return n;
  }

  /** Forget sessions whose tokens have all expired. */
  prune(): void {
    const t = this.now();
    for (const [k, s] of this.sessions) {
      const alive = [...s.tokens.values()].some((x) => x.expiresAt.getTime() > t);
      if (!alive && t - s.lastUsed > 2 * 3_600_000) this.sessions.delete(k);
    }
  }
}
