/**
 * Hetzner Cloud implementation of ComputeProvider.
 *
 * Plain REST over global fetch, no SDK. The API token never leaves this module:
 * it is only put into the Authorization header and never into error messages.
 */
import { createHash } from "node:crypto";
import type { ComputeProvider, CreateSpec, Offer, ProviderMachine } from "./types.ts";

export interface HetznerOptions {
  token: string;
  location: string;
  /** Default https://api.hetzner.cloud/v1 */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Base delay for retries (429/5xx; POST /servers only on 429), doubled per attempt. Default 500 ms. */
  retryDelayMs?: number;
  /** Types with a smaller disk are not offered (the docker-ce image needs 40 GB). Default 40. */
  minDiskGb?: number;
  /**
   * Cloud firewall for every worker: inbound tcp/22 and icmp from sourceIps only, applied by
   * label selector hatchery.managed=true and passed in every create (no unprotected window).
   */
  firewall?: { name: string; sourceIps?: string[]; detectSourceIps?: () => Promise<string[]> } | null;
}

/** Inbound rules of the worker firewall: ssh and ping from the hatchery host only. */
export function firewallRules(sourceIps: string[]) {
  return [
    { direction: "in", protocol: "tcp", port: "22", source_ips: [...sourceIps], destination_ips: [], description: "ssh from the hatchery host" },
    { direction: "in", protocol: "icmp", source_ips: [...sourceIps], destination_ips: [], description: "ping from the hatchery host" },
  ];
}

const FIREWALL_SELECTOR = "hatchery.managed==true";

interface HetznerFirewall {
  id: number;
  name: string;
  rules: { direction: string; protocol: string; port?: string | null; source_ips?: string[] }[];
  applied_to: { type: string; label_selector?: { selector: string } }[];
}

function ruleKey(r: { direction: string; protocol: string; port?: string | null; source_ips?: string[] }): string {
  return [r.direction, r.protocol, r.port ?? "", [...(r.source_ips ?? [])].sort().join(",")].join("|");
}

const DEFAULT_BASE_URL = "https://api.hetzner.cloud/v1";
const MAX_RETRIES = 3;
const PER_PAGE = 50;

const LABEL_MAX = 63;

/**
 * Sanitise an arbitrary string into a valid Hetzner label value:
 * <=63 chars, only [A-Za-z0-9._-], starting and ending alphanumeric (or empty).
 * Values that had to be shortened get a stable hash suffix so distinct inputs
 * stay distinct.
 */
export function labelValue(s: string): string {
  let v = s.replace(/[^A-Za-z0-9._-]/g, "-");
  v = v.replace(/^[^A-Za-z0-9]+/, "").replace(/[^A-Za-z0-9]+$/, "");
  if (v.length <= LABEL_MAX) return v;
  const hash = createHash("sha256").update(s).digest("hex").slice(0, 8);
  const prefix = v.slice(0, LABEL_MAX - hash.length - 1).replace(/[^A-Za-z0-9]+$/, "");
  return `${prefix}-${hash}`;
}

/** Hetzner label_selector for "all of these labels", e.g. "a==1,b==2" (not URL-encoded). */
export function labelSelector(labels: Record<string, string>): string {
  return Object.entries(labels)
    .map(([k, v]) => `${k}==${v}`)
    .join(",");
}

interface HetznerPrice {
  location: string;
  price_hourly: { net: string; gross: string };
}

interface HetznerServerType {
  name: string;
  cores: number;
  memory: number;
  disk: number;
  cpu_type: string;
  architecture: string;
  deprecated?: boolean | null;
  deprecation?: unknown;
  prices: HetznerPrice[];
  /**
   * Per-location availability. A type can be listed (and priced) for a
   * location and still be refused there with 422 "unsupported location for
   * server type" — then its entry carries a non-null deprecation.
   */
  locations?: { name: string; deprecation: unknown | null }[];
}

interface HetznerServer {
  id: number;
  name: string;
  status: string;
  created: string;
  labels: Record<string, string>;
  server_type: { name: string; cores?: number; cpu_type?: string };
  public_net: {
    ipv4: { ip: string } | null;
    ipv6: { ip: string } | null;
  };
}

interface Paginated {
  meta?: { pagination?: { next_page: number | null } };
}

export class HetznerProvider implements ComputeProvider {
  readonly name = "hetzner";
  private readonly token: string;
  private readonly location: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly retryDelayMs: number;
  private readonly minDiskGb: number;
  private readonly firewall: { name: string; sourceIps?: string[]; detectSourceIps?: () => Promise<string[]> } | null;
  private sourceIps: string[] | null = null;
  private firewallId: number | null = null;

  constructor(opts: HetznerOptions) {
    this.token = opts.token;
    this.location = opts.location;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? fetch;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.minDiskGb = opts.minDiskGb ?? 40;
    this.firewall = opts.firewall ?? null;
  }

  async prepare(): Promise<string> {
    if (!this.firewall) return "no cloud firewall for workers (compute.firewall.enabled is false)";
    const { id, changed, sourceIps } = await this.ensureFirewall();
    return (
      `firewall ${this.firewall.name} (id ${id}) ${changed.length ? changed.join(", ") : "up to date"}: ` +
      `inbound ssh + icmp from ${sourceIps.join(", ")} only` +
      `${this.firewall.sourceIps ? "" : " (detected; set compute.firewall.sourceIps to pin them)"}, applied to ${FIREWALL_SELECTOR}`
    );
  }

  /**
   * Creates the worker firewall, or brings an existing one (by name) to the configured
   * rules and label selector. Rules are replaced as a whole: the firewall is hatchery's.
   */
  async ensureFirewall(): Promise<{ id: number; changed: string[]; sourceIps: string[] }> {
    const fw = this.firewall;
    if (!fw) throw new Error("no firewall configured");
    let sourceIps = fw.sourceIps ?? this.sourceIps;
    if (!sourceIps) {
      sourceIps = fw.detectSourceIps ? await fw.detectSourceIps().catch(() => []) : [];
      if (sourceIps.length) this.sourceIps = sourceIps;
    }
    if (!sourceIps.length) {
      throw new Error(`firewall ${fw.name}: no source addresses found for the hatchery host (set compute.firewall.sourceIps)`);
    }
    const rules = firewallRules(sourceIps);
    const applyTo = [{ type: "label_selector", label_selector: { selector: FIREWALL_SELECTOR } }];
    const found = await this.getAll<HetznerFirewall>("/firewalls", "firewalls", `name=${encodeURIComponent(fw.name)}`);
    const existing = found.find((f) => f.name === fw.name);
    const changed: string[] = [];
    let id: number;
    if (!existing) {
      const res = (await this.request("POST", "/firewalls", { name: fw.name, rules, apply_to: applyTo })) as { firewall: HetznerFirewall };
      id = res.firewall.id;
      changed.push("created");
    } else {
      id = existing.id;
      const want = rules.map(ruleKey).sort().join(";");
      const have = (existing.rules ?? []).map(ruleKey).sort().join(";");
      if (want !== have) {
        await this.request("POST", `/firewalls/${id}/actions/set_rules`, { rules });
        changed.push("rules updated");
      }
      const norm = (s: string) => s.replace(/\s/g, "").replace(/(^|,)([^=!,]+)=(?!=)/g, "$1$2==");
      const applied = (existing.applied_to ?? []).some(
        (a) => a.type === "label_selector" && a.label_selector && norm(a.label_selector.selector) === FIREWALL_SELECTOR,
      );
      if (!applied) {
        await this.request("POST", `/firewalls/${id}/actions/apply_to_resources`, { apply_to: applyTo });
        changed.push("applied to the label selector");
      }
    }
    this.firewallId = id;
    return { id, changed, sourceIps };
  }

  async offers(): Promise<Offer[]> {
    const types = await this.getAll<HetznerServerType>("/server_types", "server_types");
    const offers: Offer[] = [];
    for (const t of types) {
      if (t.deprecated === true || (t.deprecation !== undefined && t.deprecation !== null)) continue;
      if (Array.isArray(t.locations)) {
        const loc = t.locations.find((l) => l?.name === this.location);
        if (!loc || (loc.deprecation !== undefined && loc.deprecation !== null)) continue;
      }
      if (!(t.disk >= this.minDiskGb)) continue;
      const price = t.prices?.find((p) => p.location === this.location);
      if (!price) continue;
      const eurPerHour = Number(price.price_hourly.gross);
      if (!Number.isFinite(eurPerHour)) continue;
      // Where else it can be created (capacity fallback, see service.ts).
      const locations = (t.prices ?? [])
        .map((p) => p.location)
        .filter((name) => {
          if (!Array.isArray(t.locations)) return true;
          const l = t.locations.find((x) => x?.name === name);
          return !!l && (l.deprecation === undefined || l.deprecation === null);
        });
      offers.push({
        type: t.name,
        cores: t.cores,
        ramGb: t.memory,
        diskGb: t.disk,
        eurPerHour,
        arch: t.architecture,
        cpuType: t.cpu_type,
        locations,
      });
    }
    offers.sort((a, b) => a.eurPerHour - b.eurPerHour || a.type.localeCompare(b.type));
    return offers;
  }

  async create(spec: CreateSpec): Promise<{ id: string; ip: string }> {
    // The firewall goes into the create call itself: the label selector alone would leave the
    // new server open until Hetzner applies it. No firewall, no machine.
    if (this.firewall && this.firewallId === null) {
      try {
        await this.ensureFirewall();
      } catch (err) {
        throw new Error(`cannot set up the worker firewall ${this.firewall.name}, no machine created: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const body = {
      name: spec.name,
      server_type: spec.type,
      image: spec.image,
      location: spec.location ?? this.location,
      user_data: spec.userData,
      labels: spec.labels,
      start_after_create: true,
      public_net: { enable_ipv4: true, enable_ipv6: true },
      ...(this.firewallId !== null ? { firewalls: [{ firewall: this.firewallId }] } : {}),
    };
    const res = (await this.request("POST", "/servers", body)) as { server: HetznerServer };
    return { id: String(res.server.id), ip: serverIp(res.server) };
  }

  async destroy(id: string): Promise<void> {
    try {
      await this.request("DELETE", `/servers/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err instanceof HetznerApiError && err.status === 404) return;
      throw err;
    }
  }

  async list(labels: Record<string, string>): Promise<ProviderMachine[]> {
    const selector = labelSelector(labels);
    const query = selector ? `label_selector=${encodeURIComponent(selector)}` : "";
    const servers = await this.getAll<HetznerServer>("/servers", "servers", query);
    return servers.map((s) => ({
      id: String(s.id),
      name: s.name,
      ip: serverIp(s),
      status: s.status,
      type: s.server_type?.name ?? "",
      createdAt: new Date(s.created),
      labels: s.labels ?? {},
      ...(typeof s.server_type?.cores === "number" ? { cores: s.server_type.cores } : {}),
      ...(s.server_type?.cpu_type ? { cpuType: s.server_type.cpu_type } : {}),
    }));
  }

  // -------------------------------------------------------------------------

  private async getAll<T>(path: string, key: string, query = ""): Promise<T[]> {
    const out: T[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const qs = [query, `page=${page}`, `per_page=${PER_PAGE}`].filter(Boolean).join("&");
      const res = (await this.request("GET", `${path}?${qs}`)) as Paginated & Record<string, unknown>;
      const items = res[key];
      if (Array.isArray(items)) out.push(...(items as T[]));
      const next: number | null | undefined = res.meta?.pagination?.next_page;
      page = typeof next === "number" && next > page ? next : null;
    }
    return out;
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const shortPath = path.split("?")[0];
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(this.baseUrl + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.token}`,
            ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Hetzner ${method} ${shortPath} failed: ${this.redact(msg)}`);
      }

      // POST /servers is not idempotent: a 5xx may come back after the server
      // was already created, and a retry would create (and bill) a second one.
      // 429 is safe — the request was rejected before doing anything.
      const retryable = res.status === 429 || (res.status >= 500 && !(method === "POST" && shortPath === "/servers"));
      if (retryable && attempt < MAX_RETRIES) {
        await res.body?.cancel().catch(() => {});
        await sleep(this.retryDelayMs * 2 ** attempt);
        continue;
      }

      const text = await res.text();
      if (!res.ok) {
        let code = "";
        let message = "";
        try {
          const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
          code = parsed.error?.code ?? "";
          message = parsed.error?.message ?? "";
        } catch {
          message = text.slice(0, 200);
        }
        const detail = [code, message].filter(Boolean).join(": ");
        throw new HetznerApiError(
          `Hetzner ${method} ${shortPath} -> HTTP ${res.status}${detail ? ` (${this.redact(detail)})` : ""}`,
          res.status,
          code,
        );
      }
      if (!text) return {};
      return JSON.parse(text) as unknown;
    }
  }

  private redact(s: string): string {
    return this.token ? s.split(this.token).join("***") : s;
  }
}

export class HetznerApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "HetznerApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * What a failed create means for the caller (Hetzner error codes,
 * https://docs.hetzner.cloud/#errors):
 *
 *   capacity  resource_unavailable, placement_error, HTTP 412, or HTTP 503 with
 *             no code / "capacity" in the message: this type is sold out in this
 *             location right now -> try another location / type.
 *   location  "unsupported location for server type" (invalid_input /
 *             unsupported_error): the type does not exist there -> next location.
 *   limit     resource_limit_exceeded, server_limit_exceeded, any other
 *             *_limit_exceeded except rate_limit_exceeded: the PROJECT is at a
 *             limit (cores, servers, IPs). Another location changes nothing.
 *   other     anything else (auth, invalid input, 5xx): not retried here.
 */
export type CreateFailure = "capacity" | "location" | "limit" | "other";

export function classifyCreateError(err: unknown): CreateFailure {
  const e = (err && typeof err === "object" ? err : {}) as { status?: unknown; code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const status = typeof e.status === "number" ? e.status : 0;
  const message = typeof e.message === "string" ? e.message : "";
  if (code === "rate_limit_exceeded") return "other";
  if (code === "resource_limit_exceeded" || code === "server_limit_exceeded" || /_limit_exceeded$/.test(code)) return "limit";
  if (code === "resource_unavailable" || code === "placement_error") return "capacity";
  if (/unsupported location/i.test(message)) return "location";
  if (status === 412) return "capacity";
  // A bare 503 (no error code) or one that says so is "no capacity"; a 503
  // service_error is a provider fault and might even have created the server.
  if (status === 503 && (!code || /capacity/i.test(message))) return "capacity";
  return "other";
}

/** Public IPv4, else the first address ("::1") of the IPv6 /64, else "". */
function serverIp(s: HetznerServer): string {
  const v4 = s.public_net?.ipv4?.ip;
  if (v4) return v4;
  const v6 = s.public_net?.ipv6?.ip;
  if (v6) {
    const net = v6.split("/")[0];
    return net.endsWith("::") ? `${net}1` : net;
  }
  return "";
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}
