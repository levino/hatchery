/**
 * Tailnet join of work machines and environments (docs/hatchery-v2.mdx, step 4).
 *
 * The creds-service mints an ephemeral, single-use, tagged pre-auth key per
 * machine through the Headscale REST API and passes it to the machine via
 * cloud-init (`tailscale up --login-server … --authkey … --hostname <machine>`).
 * One tag per project: machines `tag:hc-<project>`, the project's environment
 * `tag:hatchery-env-<project>`. `hatchery compute acl` prints the matching
 * Headscale policy snippet (it is never applied automatically).
 *
 * Tested against headscale v0.29.3 (what headscale.levinkeller.de runs): the
 * pre-auth key's `user` is a numeric id, resolved from the configured name;
 * a tags-only key (no user) is accepted as well.
 */
import { shellQuote } from "./ssh.ts";

export interface TailnetConfig {
  enabled: boolean;
  /** e.g. https://headscale.levinkeller.de */
  headscaleUrl: string;
  /** HATCHERY_HEADSCALE_API_KEY (never logged). */
  apiKey: string;
  /** Headscale user owning the keys; "" = tags-only keys. */
  user: string;
  /** Machines: `${tagPrefix}<project>`. Default "tag:hc-". */
  tagPrefix: string;
  /** Environments: `${envTagPrefix}<project>`. Default "tag:hatchery-env-". */
  envTagPrefix: string;
  /** Pre-auth key lifetime. Default 60. */
  keyExpiryMinutes: number;
  /** ACL sources that may reach every machine and env (Levin's devices), e.g. ["levin@"] or ["group:admins"]. */
  admins: string[];
  /** MagicDNS base domain, only for display (e.g. "levinkeller.local"). */
  domain: string;
}

function fail(msg: string): never {
  throw new Error(`config.json compute.tailnet: ${msg}`);
}

const TAG_PREFIX_RE = /^tag:[a-z0-9-]*$/;

/**
 * @returns null without a "tailnet" block; `enabled: false` unless the block says
 * `"enabled": true` (the default since 1.14: machines are reached through
 * `forward` from the drone and need not join), or when HATCHERY_HEADSCALE_API_KEY
 * is missing (machines then simply don't join).
 */
export function loadTailnetConfig(raw: unknown, env: NodeJS.ProcessEnv): TailnetConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("must be an object");
  const o = raw as Record<string, unknown>;
  const s = (k: string, def: string): string => {
    const v = o[k];
    if (v === undefined) return def;
    if (typeof v !== "string") fail(`${k} must be a string`);
    return v.trim();
  };
  const headscaleUrl = s("headscaleUrl", "").replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+/.test(headscaleUrl)) fail("headscaleUrl must be an http(s) URL, e.g. https://headscale.example.org");
  const tagPrefix = s("tagPrefix", "tag:hc-");
  const envTagPrefix = s("envTagPrefix", "tag:hatchery-env-");
  for (const [k, v] of [["tagPrefix", tagPrefix], ["envTagPrefix", envTagPrefix]]) {
    if (!TAG_PREFIX_RE.test(v)) fail(`${k} must look like "tag:hc-" (lowercase, digits, dashes)`);
  }
  if (tagPrefix === envTagPrefix) fail("tagPrefix and envTagPrefix must differ");
  const exp = o.keyExpiryMinutes ?? 60;
  if (typeof exp !== "number" || !(exp >= 5 && exp <= 24 * 60)) fail("keyExpiryMinutes must be a number between 5 and 1440");
  const admins = o.admins ?? [];
  if (!Array.isArray(admins) || admins.some((a) => typeof a !== "string" || !a.trim())) fail("admins must be a list of ACL sources, e.g. [\"levin@\"]");
  const enabledFlag = o.enabled === undefined ? false : o.enabled;
  if (typeof enabledFlag !== "boolean") fail("enabled must be true or false");
  const apiKey = env.HATCHERY_HEADSCALE_API_KEY ?? "";
  return {
    enabled: enabledFlag && !!apiKey,
    headscaleUrl,
    apiKey,
    user: s("user", ""),
    tagPrefix,
    envTagPrefix,
    keyExpiryMinutes: exp,
    admins: (admins as string[]).map((a) => a.trim()),
    domain: s("domain", ""),
  };
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const ENV_PREFIX = "hatchery-env-";

/** Project a drone/env belongs to: env `hatchery-env-<p>` → p, drone `hatchery-<org>-<repo>` → `<org>-<repo>`. */
export function projectOf(drone: string): string {
  const base = drone.startsWith(ENV_PREFIX) ? drone.slice(ENV_PREFIX.length) : drone.replace(/^hatchery-/, "");
  const p = base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  return p.slice(0, 50).replace(/-+$/, "") || "default";
}

export function machineTag(cfg: Pick<TailnetConfig, "tagPrefix">, drone: string): string {
  return `${cfg.tagPrefix}${projectOf(drone)}`;
}

export function envTag(cfg: Pick<TailnetConfig, "envTagPrefix">, project: string): string {
  return `${cfg.envTagPrefix}${projectOf(ENV_PREFIX + project)}`;
}

// ---------------------------------------------------------------------------
// Headscale REST API
// ---------------------------------------------------------------------------

export class HeadscaleError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HeadscaleError";
    this.status = status;
  }
}

type FetchFn = typeof fetch;

export class HeadscaleClient {
  private readonly cfg: Pick<TailnetConfig, "headscaleUrl" | "apiKey" | "user" | "keyExpiryMinutes">;
  private readonly fetchFn: FetchFn;
  private readonly now: () => Date;
  private userId: string | null = null;

  constructor(cfg: HeadscaleClient["cfg"], opts: { fetch?: FetchFn; now?: () => Date } = {}) {
    this.cfg = cfg;
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  private redact(s: string): string {
    return this.cfg.apiKey.length >= 4 ? s.split(this.cfg.apiKey).join("***") : s;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let resp: Response;
    try {
      resp = await this.fetchFn(`${this.cfg.headscaleUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.cfg.apiKey}`,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new HeadscaleError(0, `headscale unreachable: ${this.redact(err instanceof Error ? err.message : String(err))}`);
    }
    const text = await resp.text();
    if (!resp.ok) {
      let detail = text.trim();
      try {
        const j = JSON.parse(text);
        if (j && typeof j.message === "string") detail = j.message;
      } catch {}
      throw new HeadscaleError(resp.status, `headscale ${method} ${path.split("?")[0]} returned ${resp.status}: ${this.redact(detail).slice(0, 300)}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Numeric id of the configured user (headscale >= 0.26 wants the id). */
  private async resolveUser(): Promise<string | null> {
    if (!this.cfg.user) return null;
    if (/^\d+$/.test(this.cfg.user)) return this.cfg.user;
    if (this.userId) return this.userId;
    const r = await this.call<{ users?: { id: string | number; name: string }[] }>(
      "GET",
      `/api/v1/user?name=${encodeURIComponent(this.cfg.user)}`,
    );
    const u = (r.users ?? []).find((x) => x.name === this.cfg.user);
    if (!u) throw new HeadscaleError(404, `headscale user "${this.cfg.user}" not found (compute.tailnet.user)`);
    this.userId = String(u.id);
    return this.userId;
  }

  /** Single-use pre-auth key. Returns the key (a secret: never log it). */
  async createPreAuthKey(opts: { tags: string[]; ephemeral: boolean; expiryMinutes?: number }): Promise<string> {
    const user = await this.resolveUser();
    const expiration = new Date(this.now().getTime() + (opts.expiryMinutes ?? this.cfg.keyExpiryMinutes) * 60_000);
    const r = await this.call<{ preAuthKey?: { key?: string } }>("POST", "/api/v1/preauthkey", {
      ...(user ? { user } : {}),
      reusable: false,
      ephemeral: opts.ephemeral,
      expiration: expiration.toISOString(),
      aclTags: opts.tags,
    });
    const key = r.preAuthKey?.key;
    if (!key) throw new HeadscaleError(502, "headscale returned no pre-auth key");
    return key;
  }

  /** Deletes every node whose name is `hostname`. Returns how many. */
  async deleteNodesNamed(hostname: string): Promise<number> {
    const r = await this.call<{ nodes?: { id: string | number; name?: string; givenName?: string }[] }>("GET", "/api/v1/node");
    let n = 0;
    for (const node of r.nodes ?? []) {
      if (node.givenName === hostname || node.name === hostname) {
        await this.call("DELETE", `/api/v1/node/${encodeURIComponent(String(node.id))}`);
        n++;
      }
    }
    return n;
  }
}

// ---------------------------------------------------------------------------
// What compute needs (ComputeDeps.tailnet)
// ---------------------------------------------------------------------------

export interface MachineTailnet {
  /** Ephemeral single-use key tagged for the drone's project, plus the hostname to join as. */
  mintMachineKey(drone: string, machineName: string): Promise<{ authKey: string; tag: string; hostname: string }>;
  /** Best effort: remove the machine's node right away instead of waiting for the ephemeral timeout. */
  removeMachine(machineName: string): Promise<void>;
  readonly loginServer: string;
  readonly domain: string;
}

export function machineTailnet(cfg: TailnetConfig, client = new HeadscaleClient(cfg)): MachineTailnet {
  return {
    loginServer: cfg.headscaleUrl,
    domain: cfg.domain,
    async mintMachineKey(drone, machineName) {
      const tag = machineTag(cfg, drone);
      const authKey = await client.createPreAuthKey({ tags: [tag], ephemeral: true });
      return { authKey, tag, hostname: machineName };
    },
    async removeMachine(machineName) {
      await client.deleteNodesNamed(machineName);
    },
  };
}

/** Where cloud-init leaves the key for the join; deleted right after `tailscale up`. */
export const TS_KEY_FILE = "/var/lib/hatchery/ts-authkey";

/** cloud-init runcmd lines: install tailscale if missing, join, forget the key. */
export function tailnetJoinCommands(opts: { loginServer: string; hostname: string }): string[] {
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._~/-]*)?$/.test(opts.loginServer)) {
    throw new Error(`tailnet: invalid login server ${JSON.stringify(opts.loginServer)}`);
  }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(opts.hostname)) throw new Error(`tailnet: invalid hostname ${JSON.stringify(opts.hostname)}`);
  return [
    "command -v tailscale >/dev/null 2>&1 || curl -fsSL https://tailscale.com/install.sh | sh",
    "systemctl enable --now tailscaled 2>/dev/null || true",
    `tailscale up --login-server=${shellQuote(opts.loginServer)} --authkey="$(cat ${TS_KEY_FILE})" ` +
      `--hostname=${shellQuote(opts.hostname)} --accept-dns=false --timeout=120s; ` +
      `echo $? > /var/lib/hatchery/tailscale-up.rc; rm -f ${TS_KEY_FILE}`,
  ];
}

/** Part of the ready check when the machine must be in the tailnet. */
export const TAILNET_READY_CHECK = "[ \"$(cat /var/lib/hatchery/tailscale-up.rc 2>/dev/null)\" = 0 ] && tailscale ip -4 >/dev/null 2>&1";

// ---------------------------------------------------------------------------
// ACL snippet (`hatchery compute acl`)
// ---------------------------------------------------------------------------

/**
 * HuJSON for the Headscale policy: tagOwners for every project tag (Headscale
 * only lets a key carry tags that exist there), Levin's devices → every
 * machine and env, each env → only its own project's machines. Nothing
 * crosses projects. Merge into the existing policy; it is never applied here.
 */
export function aclSnippet(cfg: Pick<TailnetConfig, "tagPrefix" | "envTagPrefix" | "admins">, projects: string[]): string {
  const ps = [...new Set(projects.map((p) => projectOf(ENV_PREFIX + p)))].sort();
  const admins = cfg.admins.length ? cfg.admins : ["<your-user>@"];
  const owner = JSON.stringify(admins);
  const lines: string[] = [];
  lines.push("// hatchery v2: generated by `hatchery compute acl`. Merge into the Headscale policy;");
  lines.push("// keep your existing rules. Machines: tag per project; envs: their own tag.");
  if (!cfg.admins.length) lines.push("// Set compute.tailnet.admins in config.json (e.g. [\"levin@\"]) instead of <your-user>@.");
  lines.push("{");
  lines.push('  "tagOwners": {');
  const owners: string[] = [];
  for (const p of ps) {
    owners.push(`    ${JSON.stringify(cfg.tagPrefix + p)}: ${owner},`);
    owners.push(`    ${JSON.stringify(cfg.envTagPrefix + p)}: ${owner},`);
  }
  lines.push(...owners);
  lines.push("  },");
  lines.push('  "acls": [');
  if (ps.length) {
    const all = ps.flatMap((p) => [`${cfg.tagPrefix}${p}:*`, `${cfg.envTagPrefix}${p}:*`]);
    lines.push("    // Your devices reach every work machine and environment.");
    lines.push(`    { "action": "accept", "src": ${owner}, "dst": ${JSON.stringify(all)} },`);
    for (const p of ps) {
      lines.push(`    // ${p}: its environment reaches only its own machines.`);
      lines.push(`    { "action": "accept", "src": [${JSON.stringify(cfg.envTagPrefix + p)}], "dst": [${JSON.stringify(`${cfg.tagPrefix}${p}:*`)}] },`);
    }
  }
  lines.push("  ],");
  lines.push("}");
  return lines.join("\n") + "\n";
}
