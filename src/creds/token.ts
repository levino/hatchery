import jwt from "jsonwebtoken";
import type { Config } from "../config.ts";
import { installationId } from "../config.ts";

interface CachedToken {
  token: string;
  expiresAt: Date;
}

export interface MintedToken {
  token: string;
  expiresAt: Date;
}

/** What the credential sockets need from a token source (TokenProvider, or a fake in tests). */
export interface TokenSource {
  /** Cached per repo set; shared by everything in the drone/env. */
  getToken(repos: string[]): Promise<string>;
  /** Always a fresh token, never cached (forwarded SSH sessions, revoked at session end). */
  mintToken(repos: string[]): Promise<MintedToken>;
  /** Invalidate a token at GitHub (DELETE /installation/token). */
  revokeToken(token: string): Promise<void>;
}

/** GitHub API base; overridable for tests (a fake API on localhost). */
export function githubApiBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.HATCHERY_GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
}

export class TokenProvider implements TokenSource {
  private config: Config;
  private cache = new Map<string, CachedToken>();

  constructor(config: Config) {
    this.config = config;
  }

  async getToken(repos: string[]): Promise<string> {
    if (repos.length === 0) throw new Error("getToken needs at least one repo");
    const key = cacheKey(repos);

    const cached = this.cache.get(key);
    if (cached && cached.expiresAt.getTime() - Date.now() > 5 * 60 * 1000) {
      return cached.token;
    }

    const { token, expiresAt } = await this.createInstallationToken(
      installationId(this.config, repos[0]),
      repos,
    );

    this.cache.set(key, { token, expiresAt });
    return token;
  }

  async mintToken(repos: string[]): Promise<MintedToken> {
    if (repos.length === 0) throw new Error("mintToken needs at least one repo");
    return this.createInstallationToken(installationId(this.config, repos[0]), repos);
  }

  /** 204 = revoked; 401 = already expired/revoked, which is just as good. */
  async revokeToken(token: string): Promise<void> {
    const resp = await fetch(`${githubApiBase()}/installation/token`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
      },
    });
    if (resp.status !== 204 && resp.status !== 401) {
      throw new Error(`GitHub API returned ${resp.status} when revoking a token`);
    }
  }

  private createJWT(): string {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        iat: now - 60,
        exp: now + 10 * 60,
        iss: this.config.githubClientId,
      },
      this.config.githubAppPrivateKey,
      { algorithm: "RS256" },
    );
  }

  private async createInstallationToken(
    instId: string,
    repos: string[],
  ): Promise<{ token: string; expiresAt: Date }> {
    const jwtToken = this.createJWT();

    const resp = await fetch(
      `${githubApiBase()}/app/installations/${instId}/access_tokens`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${jwtToken}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ repositories: repos.map((r) => r.split("/")[1]) }),
      },
    );

    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`GitHub API returned ${resp.status}: ${body}`);
    }

    const data = (await resp.json()) as {
      token: string;
      expires_at: string;
    };
    return { token: data.token, expiresAt: new Date(data.expires_at) };
  }
}

function cacheKey(repos: string[]): string {
  return [...repos].sort().join(",");
}
