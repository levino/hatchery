/**
 * The "compute" block of config.json plus env → ComputeConfig.
 *
 * Compute is enabled iff the block exists AND HATCHERY_HETZNER_TOKEN is set.
 * Keys of older versions (runStaleSec, upgradeAfterMinutes, retiringMaxMinutes)
 * are ignored.
 *
 * Error messages never contain token values.
 */
import { isIP } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { labelValue } from "./hetzner.ts";
import type { ComputeConfig, Limits } from "./types.ts";
import { loadTailnetConfig } from "./tailnet.ts";

export const DEFAULT_LIMITS: Limits = {
  dailyBudgetEur: 50,
  maxMachines: 16,
  // A drone runs as many servers as its work needs, up to this many at once.
  maxMachinesPerDrone: 8,
  // Per machine: up to ccx63 (48 dedicated vCPU).
  maxCores: 48,
  maxHours: 12,
  defaultHours: 10,
};

/** 16 shared vCPU / 32 GB: agents get a large machine by default. */
export const DEFAULT_TYPE = "cx53";
/** Same network zone (eu-central) as the default location nbg1. */
export const DEFAULT_FALLBACK_LOCATIONS = ["fsn1", "hel1"];
/**
 * Tried in this order when the default type has no capacity in any location or
 * hits the project limit (only for creates that did not name a type). Same RAM
 * class as cx53 (32 GB); a fallback with less RAM than the default type is never
 * used. cpx51: 16 shared vCPU (AMD) / 32 GB; ccx33: 8 dedicated vCPU / 32 GB.
 */
export const DEFAULT_FALLBACK_TYPES = ["cpx51", "ccx33"];

/** Ledger and keys live here. */
export function computeDir(socketDir: string): string {
  return join(socketDir, "_compute");
}

function fail(msg: string): never {
  throw new Error(`config.json compute: ${msg}`);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function num(o: Record<string, unknown>, key: string, path: string, def: number, opts: { int?: boolean } = {}): number {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== "number" || !Number.isFinite(v)) fail(`${path}${key} must be a number (got ${JSON.stringify(v)})`);
  if (opts.int && !Number.isInteger(v)) fail(`${path}${key} must be an integer (got ${v})`);
  if (v <= 0) fail(`${path}${key} must be > 0 (got ${v})`);
  return v;
}

function str(o: Record<string, unknown>, key: string, path: string, def: string): string {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== "string" || !v.trim()) fail(`${path}${key} must be a non-empty string`);
  return v.trim();
}

function strList(o: Record<string, unknown>, key: string, def: string[]): string[] {
  const v = o[key];
  if (v === undefined) return [...def];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(x))) {
    fail(`${key} must be an array of names like "fsn1" / "cx33"`);
  }
  return [...new Set(v as string[])];
}

/**
 * @param raw  the "compute" value of config.json (undefined = feature off)
 * @param env  usually process.env (after dotenv)
 * @returns null if there is no compute block; otherwise a validated config,
 *          `enabled: false` when HATCHERY_HETZNER_TOKEN is missing.
 */
export function loadComputeConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv,
  opts: { hostname?: string } = {},
): ComputeConfig | null {
  if (raw === undefined || raw === null) return null;
  if (!isObj(raw)) fail("must be an object");

  const provider = str(raw, "provider", "", "hetzner");
  if (provider !== "hetzner") fail(`provider "${provider}" is not supported (only "hetzner")`);

  const l = raw.limits === undefined ? {} : raw.limits;
  if (!isObj(l)) fail("limits must be an object");
  const limits: Limits = {
    dailyBudgetEur: num(l, "dailyBudgetEur", "limits.", DEFAULT_LIMITS.dailyBudgetEur),
    maxMachines: num(l, "maxMachines", "limits.", DEFAULT_LIMITS.maxMachines, { int: true }),
    maxMachinesPerDrone: 0,
    maxCores: num(l, "maxCores", "limits.", DEFAULT_LIMITS.maxCores, { int: true }),
    maxHours: num(l, "maxHours", "limits.", DEFAULT_LIMITS.maxHours),
    defaultHours: 0,
  };
  // An older config may set only maxMachines (e.g. 6): the per-drone default then follows it down.
  limits.maxMachinesPerDrone = num(l, "maxMachinesPerDrone", "limits.", Math.min(DEFAULT_LIMITS.maxMachinesPerDrone, limits.maxMachines), { int: true });
  // An older config may set only maxHours (e.g. 8): the default then follows it down.
  limits.defaultHours = num(l, "defaultHours", "limits.", Math.min(DEFAULT_LIMITS.defaultHours, limits.maxHours));
  if (limits.defaultHours > limits.maxHours) {
    fail(`limits.defaultHours (${limits.defaultHours}) must not exceed limits.maxHours (${limits.maxHours})`);
  }
  if (limits.maxMachinesPerDrone > limits.maxMachines) {
    fail(`limits.maxMachinesPerDrone (${limits.maxMachinesPerDrone}) must not exceed limits.maxMachines (${limits.maxMachines})`);
  }

  // The creds container's os.hostname() is a container id that changes on
  // rebuild, and hostId scopes the reaper — set it explicitly in config.json.
  const hostIdRaw = str(raw, "hostId", "", env.HATCHERY_HOST_ID || opts.hostname || hostname());
  const hostId = labelValue(hostIdRaw);
  if (!hostId) fail(`hostId "${hostIdRaw}" has no usable characters`);

  const hetznerToken = env.HATCHERY_HETZNER_TOKEN ?? "";
  const bootTimeoutSec = num(raw, "bootTimeoutSec", "", 600, { int: true });
  const reapIntervalSec = num(raw, "reapIntervalSec", "", 300, { int: true });
  if (reapIntervalSec < 10) fail(`reapIntervalSec must be >= 10 (got ${reapIntervalSec})`);
  const hourEndMinutes = num(raw, "hourEndMinutes", "", 8);
  if (hourEndMinutes >= 60) fail(`hourEndMinutes must be < 60 (got ${hourEndMinutes})`);
  if (hourEndMinutes * 60 < reapIntervalSec) {
    // Not fatal (creds also serves GitHub tokens), but idle machines may then run into the next paid hour.
    console.error(
      `[compute] config: hourEndMinutes (${hourEndMinutes} min) is shorter than reapIntervalSec (${reapIntervalSec} s); ` +
        "the reaper can miss the end of a paid hour",
    );
  }

  const location = str(raw, "location", "", "nbg1");
  return {
    enabled: !!hetznerToken,
    provider: "hetzner",
    hetznerToken,
    location,
    fallbackLocations: strList(raw, "fallbackLocations", DEFAULT_FALLBACK_LOCATIONS).filter((l) => l !== location),
    fallbackTypes: strList(raw, "fallbackTypes", DEFAULT_FALLBACK_TYPES),
    image: str(raw, "image", "", "docker-ce"),
    hostId,
    limits,
    bootTimeoutSec,
    reapIntervalSec,
    defaultType: str(raw, "defaultType", "", DEFAULT_TYPE),
    idleMinutes: num(raw, "idleMinutes", "", 20),
    hourEndMinutes,
    rescueRetentionDays: num(raw, "rescueRetentionDays", "", 7),
    rescueMaxMbPerDrone: num(raw, "rescueMaxMbPerDrone", "", 2048),
    firewall: loadFirewallConfig(raw.firewall),
    tailnet: loadTailnetConfig(raw.tailnet, env),
  };
}

/** compute.firewall: {enabled (true), name ("hatchery-workers"), sourceIps (detected)}. */
function loadFirewallConfig(raw: unknown): { name: string; sourceIps?: string[] } | null {
  if (raw === undefined) return { name: DEFAULT_FIREWALL };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("firewall must be an object");
  const o = raw as Record<string, unknown>;
  if (o.enabled === false) return null;
  const name = str(o, "name", "firewall.", DEFAULT_FIREWALL);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(name)) fail(`firewall.name "${name}" is not a valid name`);
  if (o.sourceIps === undefined) return { name };
  if (!Array.isArray(o.sourceIps) || !o.sourceIps.length || o.sourceIps.some((x) => typeof x !== "string" || !normalizeCidr(x))) {
    fail('firewall.sourceIps must be a non-empty array of addresses or CIDRs, e.g. ["95.216.227.226/32", "2a01:4f9:2b:2107::/64"]');
  }
  return { name, sourceIps: [...new Set((o.sourceIps as string[]).map((x) => normalizeCidr(x)!))] };
}

const DEFAULT_FIREWALL = "hatchery-workers";

/** "1.2.3.4" → "1.2.3.4/32", "2a01::1" → "2a01::1/128"; CIDRs kept; null if not an address. */
export function normalizeCidr(s: string): string | null {
  const [ip, bits, ...rest] = s.trim().split("/");
  if (rest.length) return null;
  const v = isIP(ip);
  if (!v) return null;
  const max = v === 4 ? 32 : 128;
  if (bits === undefined) return `${ip}/${max}`;
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > max) return null;
  return `${ip}/${Number(bits)}`;
}
