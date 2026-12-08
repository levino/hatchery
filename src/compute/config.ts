/**
 * The "compute" block of config.json plus env → ComputeConfig.
 *
 * Compute is enabled iff the block exists AND HATCHERY_HETZNER_TOKEN is set.
 *
 * Error messages never contain token values.
 */
import { hostname } from "node:os";
import { join } from "node:path";
import { labelValue } from "./hetzner.ts";
import type { ComputeConfig, Limits } from "./types.ts";

export const DEFAULT_LIMITS: Limits = {
  dailyBudgetEur: 20,
  maxMachines: 6,
  maxMachinesPerDrone: 3,
  maxCores: 16,
  maxHours: 8,
  defaultHours: 2,
};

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
    maxMachinesPerDrone: num(l, "maxMachinesPerDrone", "limits.", DEFAULT_LIMITS.maxMachinesPerDrone, { int: true }),
    maxCores: num(l, "maxCores", "limits.", DEFAULT_LIMITS.maxCores, { int: true }),
    maxHours: num(l, "maxHours", "limits.", DEFAULT_LIMITS.maxHours),
    defaultHours: num(l, "defaultHours", "limits.", DEFAULT_LIMITS.defaultHours),
  };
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
  const runStaleSec = num(raw, "runStaleSec", "", 900, { int: true });
  const reapIntervalSec = num(raw, "reapIntervalSec", "", 300, { int: true });
  if (reapIntervalSec < 10) fail(`reapIntervalSec must be >= 10 (got ${reapIntervalSec})`);

  return {
    enabled: !!hetznerToken,
    provider: "hetzner",
    hetznerToken,
    location: str(raw, "location", "", "nbg1"),
    image: str(raw, "image", "", "docker-ce"),
    hostId,
    limits,
    bootTimeoutSec,
    runStaleSec,
    reapIntervalSec,
  };
}
