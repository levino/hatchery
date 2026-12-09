/**
 * Wires a ComputeService from config (used by creds-service only; the host CLI
 * talks to it through the management socket). Kept apart from service.ts so
 * tests of the service never load the real provider module.
 */
import os from "node:os";
import { isIP } from "node:net";
import * as ssh from "./ssh.ts";
import { computeDir } from "./config.ts";
import { HetznerProvider } from "./hetzner.ts";
import { Ledger } from "./ledger.ts";
import { ComputeService } from "./service.ts";
import type { ComputeConfig } from "./types.ts";
import { machineTailnet } from "./tailnet.ts";

export function buildComputeService(opts: {
  cfg: ComputeConfig;
  socketDir: string;
  runningDrones: () => Promise<string[]>;
  log?: (line: string) => void;
}): ComputeService {
  const { cfg } = opts;
  if (!cfg.enabled) throw new Error("compute is not enabled (HATCHERY_HETZNER_TOKEN missing)");
  return new ComputeService({
    cfg,
    provider: new HetznerProvider({
      token: cfg.hetznerToken,
      location: cfg.location,
      firewall: cfg.firewall ? { name: cfg.firewall.name, sourceIps: cfg.firewall.sourceIps, detectSourceIps: detectHostCidrs } : null,
    }),
    ledger: new Ledger(computeDir(opts.socketDir)),
    docker: { runningDrones: opts.runningDrones },
    ssh,
    socketDir: opts.socketDir,
    log: opts.log,
    tailnet: cfg.tailnet?.enabled ? machineTailnet(cfg.tailnet) : null,
  });
}

/**
 * Firewall sources when compute.firewall.sourceIps is not set: the host's public addresses from
 * its interfaces (if the creds container shares the host's network), else the addresses the
 * outside sees for it (api.ipify.org / api6.ipify.org: what a work machine sees as the source
 * of the host's ssh). Returns [] when neither works.
 */
export async function detectHostCidrs(fetchFn: typeof fetch = fetch): Promise<string[]> {
  const local = hostPublicCidrs();
  if (local.length) return local;
  const ask = async (url: string): Promise<string> => {
    try {
      const r = await fetchFn(url, { signal: AbortSignal.timeout(5000) });
      return r.ok ? (await r.text()).trim() : "";
    } catch {
      return "";
    }
  };
  const [v4, v6] = await Promise.all([ask("https://api.ipify.org"), ask("https://api6.ipify.org")]);
  const out: string[] = [];
  if (isIP(v4) === 4 && isPublicV4(v4)) out.push(`${v4}/32`);
  if (isIP(v6) === 6 && isPublicV6(v6)) out.push(v6Prefix64(v6));
  return out;
}

/**
 * The host's public addresses as firewall sources: global IPv4 as /32, global IPv6 as its /64
 * (the address may rotate inside the prefix). Private, CGNAT/tailnet, ULA and link-local
 * addresses are skipped. Empty in a container on a bridge network (the default for creds).
 */
export function hostPublicCidrs(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
  const out = new Set<string>();
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      if (a.family === "IPv4" && isPublicV4(a.address)) out.add(`${a.address}/32`);
      if (a.family === "IPv6" && isPublicV6(a.address)) out.add(v6Prefix64(a.address));
    }
  }
  return [...out].sort();
}

function isPublicV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT, tailnet
  return true;
}

function isPublicV6(ip: string): boolean {
  const first = parseInt(ip.split(":")[0] || "0", 16);
  return (first & 0xe000) === 0x2000; // 2000::/3 global unicast
}

function v6Prefix64(ip: string): string {
  const [head, tail] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  const p = groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16));
  return `${p.join(":")}::/64`;
}
