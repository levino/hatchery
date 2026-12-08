/**
 * Wires a ComputeService from config (used by creds-service only; the host CLI
 * talks to it through the management socket). Kept apart from service.ts so
 * tests of the service never load the real provider module.
 */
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
    provider: new HetznerProvider({ token: cfg.hetznerToken, location: cfg.location }),
    ledger: new Ledger(computeDir(opts.socketDir)),
    docker: { runningDrones: opts.runningDrones },
    ssh,
    socketDir: opts.socketDir,
    log: opts.log,
    tailnet: cfg.tailnet?.enabled ? machineTailnet(cfg.tailnet) : null,
  });
}
