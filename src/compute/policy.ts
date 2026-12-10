/**
 * Limit and budget checks for hatchery-compute. Pure functions: the clock is
 * always injected (`now`), nothing touches disk or network.
 *
 * Billing model (Hetzner): every started hour is billed in full, minimum one
 * hour. A machine's cost is `hoursBilled(createdAt, end) * eurPerHour`.
 */

import { LimitError } from "./types.ts";
import type { Limits, MachineRecord, Offer } from "./types.ts";

const HOUR_MS = 3_600_000;
/** Float tolerance for EUR comparisons (sums of e.g. 0.1 * 3). */
const EPS = 1e-9;

const RAISE = "ask the user to raise it in config.json (compute.limits).";
const RAISE_HINT = `A${RAISE.slice(1)}`;

/** Billed hours between two instants: started hours, at least one. */
export function hoursBilled(from: Date, to: Date): number {
  const ms = to.getTime() - from.getTime();
  return Math.max(1, Math.ceil(ms / HOUR_MS));
}

function endOf(m: MachineRecord, now: Date): Date {
  return m.destroyedAt ? new Date(m.destroyedAt) : now;
}

/** Cost billed so far: from createdAt to destroyedAt (or now if still live). */
export function costSoFar(m: MachineRecord, now: Date): number {
  return hoursBilled(new Date(m.createdAt), endOf(m, now)) * m.eurPerHour;
}

/**
 * Cost a live machine will still accrue if it runs until its expiresAt.
 * 0 for destroyed machines and never negative.
 */
export function reservedCost(m: MachineRecord, now: Date): number {
  if (m.destroyedAt) return 0;
  const total = hoursBilled(new Date(m.createdAt), new Date(m.expiresAt)) * m.eurPerHour;
  return Math.max(0, total - costSoFar(m, now));
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/** Calendar day of `d` in `tz` as "YYYY-MM-DD". */
export function dayKey(d: Date, tz: string): string {
  let f = dayFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormatters.set(tz, f);
  }
  return f.format(d);
}

/**
 * Billed cost attributable to the current calendar day in `tz`: for each
 * machine, every started billing hour (hour k starts at createdAt + k h)
 * whose start falls on today's date.
 */
export function spentToday(machines: MachineRecord[], now: Date, tz = "Europe/Berlin"): number {
  const today = dayKey(now, tz);
  // No billing hour of a machine that ended more than 2 days ago can start today.
  const horizon = now.getTime() - 2 * 24 * HOUR_MS;
  let sum = 0;
  for (const m of machines) {
    const created = new Date(m.createdAt);
    const end = endOf(m, now);
    if (end.getTime() < horizon) continue;
    const hours = hoursBilled(created, end);
    for (let k = 0; k < hours; k++) {
      const start = new Date(created.getTime() + k * HOUR_MS);
      if (dayKey(start, tz) === today) sum += m.eurPerHour;
    }
  }
  return sum;
}

/** Budget still available today: budget - spentToday(all) - reserved(live). Never negative. */
export function budgetLeft(
  limits: Limits,
  all: MachineRecord[],
  live: MachineRecord[],
  now: Date,
  tz = "Europe/Berlin",
): number {
  const reserved = live.reduce((s, m) => s + reservedCost(m, now), 0);
  return Math.max(0, limits.dailyBudgetEur - spentToday(all, now, tz) - reserved);
}

/** Validates the requested lifetime in hours; defaults to limits.defaultHours. */
export function clampHours(limits: Limits, requested?: number): number {
  if (requested === undefined) return limits.defaultHours;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    throw new LimitError(`max_hours must be a positive number (got ${String(requested)}).`);
  }
  if (requested > limits.maxHours) {
    throw new LimitError(
      `Limit maxHours exceeded: requested max_hours ${requested}, cap is ${limits.maxHours}. ${RAISE_HINT}`,
    );
  }
  return requested;
}

/** Drops offers larger than limits.maxCores. */
export function filterOffers(offers: Offer[], limits: Limits): Offer[] {
  return offers.filter((o) => o.cores <= limits.maxCores);
}

function eur(n: number): string {
  return `${n.toFixed(2)} EUR`;
}

/** Throws LimitError if creating `offer` for `hours` would exceed any limit. */
export function checkCreate(input: {
  limits: Limits;
  offer: Offer;
  hours: number;
  drone: string;
  live: MachineRecord[];
  all: MachineRecord[];
  now: Date;
  tz?: string;
}): void {
  const { limits, offer, hours, drone, live, all, now } = input;
  const tz = input.tz ?? "Europe/Berlin";

  if (offer.cores > limits.maxCores) {
    throw new LimitError(
      `Limit maxCores exceeded: ${offer.type} has ${offer.cores} cores, cap is ${limits.maxCores}. ${RAISE_HINT}`,
    );
  }
  if (live.length >= limits.maxMachines) {
    throw new LimitError(
      `Limit maxMachines reached: ${live.length} machines running across all drones, cap is ${limits.maxMachines}. ` +
        `Destroy a machine first or ${RAISE}`,
    );
  }
  const mine = live.filter((m) => m.drone === drone).length;
  if (mine >= limits.maxMachinesPerDrone) {
    throw new LimitError(
      `Limit maxMachinesPerDrone reached: ${mine} machines running for drone ${drone}, cap is ${limits.maxMachinesPerDrone}. ` +
        `Destroy a machine first or ${RAISE}`,
    );
  }
  const spent = spentToday(all, now, tz);
  const reserved = live.reduce((s, m) => s + reservedCost(m, now), 0);
  const request = offer.eurPerHour * Math.ceil(hours);
  if (spent + reserved + request > limits.dailyBudgetEur + EPS) {
    throw new LimitError(
      `Limit dailyBudgetEur exceeded: spent today ${eur(spent)} + reserved by running machines ${eur(reserved)} ` +
        `+ this request ${eur(request)} (${offer.type}, ${Math.ceil(hours)} h at ${eur(offer.eurPerHour)}/h) ` +
        `= ${eur(spent + reserved + request)}, budget is ${eur(limits.dailyBudgetEur)}. ` +
        `Destroy a machine you no longer need, use a smaller one or fewer hours (max_hours), or ${RAISE}`,
    );
  }
}
