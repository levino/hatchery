export class HatcheryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HatcheryError";
  }
}

export const msg = {
  droneNotFound:
    "Your warriors have engaged the enemy. ...just kidding. Drone not found.",
  droneExists:
    "A drone for this repo is already running. Slay it first, or use unburrow.\n  Evolution chamber occupied — one larva per cocoon, Overmind.",
  spawnStarting: "Spawning drone...",
  spawnComplete: "Spawning drone... 🟢 Hatchery ready.",
  slayComplete: "Drone eliminated. The swarm grows weaker.",
  burrowComplete: "Drone burrowed. Awaiting further orders.",
  unburrowComplete: "Drone unburrowed. Ready for combat.",
  accountLogin: (path: string) =>
    `  ⚠ Infested: full Claude account login in this drone (${path}).\n` +
    "    Inside the drone: 'env -u CLAUDE_CODE_OAUTH_TOKEN claude', /logout, then connect-claude.",
  claudeAuthSet: (mode: string, pending: boolean) =>
    (mode === "login"
      ? "Claude auth: login. In the drone: claude, then /login (open shells: unset CLAUDE_CODE_OAUTH_TOKEN)."
      : "Claude auth: token. In the drone: /logout if logged in, then connect-claude.") +
    (pending ? "\n  Drone not running — applied on the next unburrow." : ""),
  noDrones:"The hive is empty. Spawn some drones.",
  repoNotFound: "We require more minerals.",
  tooManyDrones: "Spawn more overlords. Insufficient vespene gas.",
  highMemory: "Nuclear launch detected.",
  cloning: "Assimilating genetic material...",
  dockerError: "Creep tumor malfunction.",
  socketCreated: "Extractor online.",
  socketRemoved: "Extractor offline.",
  tokenRefreshed: "Essence absorbed.",
  recovering: "Rebuilding creep network...",
  spawnTimeout: (minutes: number) =>
    `Container did not start within ${minutes} minutes (raise with --timeout). Check Docker logs for details.\n  Drone lost in the Nydus Network — spawning sequence timed out.`,
  updating: "Absorbing latest mutations...",
  updateFailed: "Pull failed — spawning with existing genetic material. Adapt or perish.",
  noEvolutionPlan:
    "No devcontainer.json found in the repo. Add one so the drone knows how to build.\n  The spawning pool rejects unsequenced DNA — evolution requires a build plan.",
  repoUpdated: "Genetic sequence updated.",
  repoConnected: "Neural link established. Drone assimilating new DNA.",
  repoDisconnected: "Genetic strand severed. Drone genome simplified.",
  repoAlreadyConnected: "This genome is already part of the drone's DNA.",
  repoNotConnected: "Cannot sever what was never linked.",
  repoCannotRemovePrimary: "Cannot disconnect the primary genome — the drone would lose its identity.",
  proxyCreated: "Nydus worm online.",
  bridgeRevived: "Nydus link re-established.",
  proxyRemoved: "Nydus worm collapsed.",
  gcNothing: "No creep left to reclaim. The hive is clean.",
  gcComplete: "Creep reclaimed. The hive breathes again.",
  computeSocketCreated: "Spire online.",
  computeSocketRemoved: "Spire offline.",
  workerHatched: "Worker hatched.",
  workerReady: "Worker morphed. Ready for orders.",
  workerReabsorbed: "Worker reabsorbed.",
  workerBootFailed: "Worker failed to morph. Cocoon discarded.",
  workerRescued: "Genetic material preserved.",
  workerVanished: "Worker lost in the void. Ledger amended.",
  workerForeign: "Unknown organism purged.",
  workerResized: "Worker evolved into a larger strain.",
  workerRetiring: "Worker retires. It returns to the pool when its hour is spent.",
  rescuePruned: "Old genetic material dissolved.",
  reaperClean: "No stray workers. The swarm is in order.",
  reaperFailed: "Reaper stumbled. The swarm will try again.",
  computeDisabled:
    "Compute is not enabled: add a \"compute\" block to config.json and HATCHERY_HETZNER_TOKEN to .env.",
};

export function status(name: string, state: string): string {
  const icon =
    state === "running" ? "🟢" : state === "exited" ? "⚪" : "🔴";
  return `  ${icon} ${name} [${state}]`;
}
