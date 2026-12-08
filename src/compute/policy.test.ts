import { test } from "node:test";
import assert from "node:assert/strict";
import {
  budgetLeft,
  checkCreate,
  clampHours,
  costSoFar,
  dayKey,
  filterOffers,
  hoursBilled,
  reservedCost,
  spentToday,
} from "./policy.ts";
import { LimitError } from "./types.ts";
import type { Limits, MachineRecord, Offer } from "./types.ts";

const H = 3_600_000;
const limits: Limits = {
  dailyBudgetEur: 20,
  maxMachines: 6,
  maxMachinesPerDrone: 3,
  maxCores: 16,
  maxHours: 8,
  defaultHours: 2,
};

const offer = (o: Partial<Offer> = {}): Offer => ({
  type: "ccx23",
  cores: 4,
  ramGb: 16,
  diskGb: 160,
  eurPerHour: 0.5,
  arch: "x86",
  cpuType: "dedicated",
  ...o,
});

let seq = 0;
function machine(o: Partial<MachineRecord> & { createdAt: string; expiresAt: string }): MachineRecord {
  seq++;
  return {
    id: String(seq),
    name: `hc-test-${seq}`,
    provider: "hetzner",
    drone: "hatchery-levino-hatchery",
    agent: "a",
    run: "r",
    type: "ccx23",
    cores: 4,
    eurPerHour: 1,
    reason: "test",
    ip: "1.2.3.4",
    keyPath: "/k",
    ...o,
  };
}

const at = (iso: string) => new Date(iso);
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

// --- hoursBilled -----------------------------------------------------------

test("hoursBilled: minimum one hour, started hours rounded up", () => {
  const t0 = at("2026-12-08T10:00:00Z");
  assert.equal(hoursBilled(t0, t0), 1);
  assert.equal(hoursBilled(t0, new Date(t0.getTime() + 1)), 1);
  assert.equal(hoursBilled(t0, new Date(t0.getTime() + H)), 1);
  assert.equal(hoursBilled(t0, new Date(t0.getTime() + H + 1)), 2);
  assert.equal(hoursBilled(t0, new Date(t0.getTime() + 2.5 * H)), 3);
  assert.equal(hoursBilled(t0, new Date(t0.getTime() - H)), 1);
});

// --- costSoFar / reservedCost ---------------------------------------------

test("costSoFar uses now for live and destroyedAt for destroyed machines", () => {
  const m = machine({ createdAt: "2026-12-08T10:00:00Z", expiresAt: "2026-12-08T14:00:00Z", eurPerHour: 0.5 });
  close(costSoFar(m, at("2026-12-08T10:05:00Z")), 0.5);
  close(costSoFar(m, at("2026-12-08T11:30:00Z")), 1.0);
  const d = { ...m, destroyedAt: "2026-12-08T10:30:00Z" };
  close(costSoFar(d, at("2026-12-08T20:00:00Z")), 0.5);
});

test("reservedCost = cost until expiresAt minus cost so far, 0 when destroyed", () => {
  const m = machine({ createdAt: "2026-12-08T10:00:00Z", expiresAt: "2026-12-08T14:00:00Z", eurPerHour: 0.5 });
  close(reservedCost(m, at("2026-12-08T10:05:00Z")), 1.5); // 4h total - 1h so far
  close(reservedCost(m, at("2026-12-08T13:59:00Z")), 0);
  close(reservedCost(m, at("2026-12-08T16:00:00Z")), 0); // overran expiry: never negative
  close(reservedCost({ ...m, destroyedAt: "2026-12-08T10:30:00Z" }, at("2026-12-08T10:31:00Z")), 0);
});

// --- spentToday ------------------------------------------------------------

test("dayKey uses the Berlin calendar day", () => {
  assert.equal(dayKey(at("2026-12-08T22:59:00Z"), "Europe/Berlin"), "2026-12-08");
  assert.equal(dayKey(at("2026-12-08T23:00:00Z"), "Europe/Berlin"), "2026-12-09");
  assert.equal(dayKey(at("2026-07-08T22:00:00Z"), "Europe/Berlin"), "2026-07-09"); // CEST
});

test("spentToday: machine started 23:30 Berlin running past midnight splits by hour start", () => {
  // 23:30 Berlin (CET) = 22:30Z. Hours start 23:30 (day 1), 00:30, 01:30 (day 2).
  const m = machine({
    createdAt: "2026-12-08T22:30:00Z",
    expiresAt: "2026-12-09T06:30:00Z",
    destroyedAt: "2026-12-09T01:00:00Z", // 2.5 h -> 3 billed hours
    eurPerHour: 1,
  });
  close(spentToday([m], at("2026-12-08T22:50:00Z")), 1); // still day 1
  close(spentToday([m], at("2026-12-09T08:00:00Z")), 2); // day 2: hours starting 00:30, 01:30
  close(spentToday([m], at("2026-12-10T08:00:00Z")), 0); // day 3: nothing
});

test("spentToday: live machine counts started hours up to now", () => {
  const m = machine({ createdAt: "2026-12-08T22:30:00Z", expiresAt: "2026-12-09T06:30:00Z", eurPerHour: 1 });
  // now = 00:10 Berlin: hours 23:30 (yesterday), 00:30 not yet started -> 0 today
  close(spentToday([m], at("2026-12-08T23:10:00Z")), 0);
  // now = 00:31 Berlin: hour 00:30 started -> 1 today
  close(spentToday([m], at("2026-12-08T23:31:00Z")), 1);
});

test("spentToday sums machines and respects a custom tz", () => {
  const a = machine({ createdAt: "2026-12-08T08:00:00Z", expiresAt: "2026-12-08T12:00:00Z", destroyedAt: "2026-12-08T09:30:00Z", eurPerHour: 0.25 });
  const b = machine({ createdAt: "2026-12-08T10:00:00Z", expiresAt: "2026-12-08T12:00:00Z", destroyedAt: "2026-12-08T10:10:00Z", eurPerHour: 2 });
  close(spentToday([a, b], at("2026-12-08T15:00:00Z")), 0.5 + 2);
  // In UTC-10 the 08:00Z hour belongs to the previous day (22:00), 09:00Z to 23:00, 10:00Z to 00:00.
  close(spentToday([a, b], at("2026-12-08T15:00:00Z"), "Pacific/Honolulu"), 2);
});

test("spentToday ignores long-destroyed machines", () => {
  const old = machine({ createdAt: "2026-11-01T08:00:00Z", expiresAt: "2026-11-01T12:00:00Z", destroyedAt: "2026-11-01T10:00:00Z" });
  close(spentToday([old], at("2026-12-08T12:00:00Z")), 0);
});

// --- clampHours / filterOffers --------------------------------------------

test("clampHours: default, valid, and rejections", () => {
  assert.equal(clampHours(limits), 2);
  assert.equal(clampHours(limits, 8), 8);
  assert.equal(clampHours(limits, 0.5), 0.5);
  for (const bad of [0, -1, NaN, Infinity]) {
    assert.throws(() => clampHours(limits, bad), LimitError);
  }
  assert.throws(
    () => clampHours(limits, 9),
    (e: unknown) => e instanceof LimitError && /maxHours/.test(e.message) && /9/.test(e.message) && /8/.test(e.message) && /config\.json/.test(e.message),
  );
});

test("filterOffers drops offers above maxCores", () => {
  const offers = [offer({ type: "s", cores: 2 }), offer({ type: "m", cores: 16 }), offer({ type: "l", cores: 32 })];
  assert.deepEqual(filterOffers(offers, limits).map((o) => o.type), ["s", "m"]);
});

// --- checkCreate -----------------------------------------------------------

const NOW = at("2026-12-08T12:00:00Z");
const base = { limits, offer: offer(), hours: 2, drone: "d1", live: [] as MachineRecord[], all: [] as MachineRecord[], now: NOW };

test("checkCreate passes within all limits", () => {
  assert.doesNotThrow(() => checkCreate(base));
});

test("checkCreate refuses too many cores", () => {
  assert.throws(
    () => checkCreate({ ...base, offer: offer({ type: "ccx63", cores: 48 }) }),
    (e: unknown) => e instanceof LimitError && /maxCores/.test(e.message) && /48/.test(e.message) && /16/.test(e.message),
  );
});

function liveMachines(n: number, drone: (i: number) => string): MachineRecord[] {
  return Array.from({ length: n }, (_, i) =>
    machine({ drone: drone(i), createdAt: "2026-12-08T11:30:00Z", expiresAt: "2026-12-08T12:30:00Z", eurPerHour: 0.01 }),
  );
}

test("checkCreate refuses at maxMachines", () => {
  const live = liveMachines(6, (i) => `d${i + 10}`);
  assert.throws(
    () => checkCreate({ ...base, live, all: live }),
    (e: unknown) => e instanceof LimitError && /maxMachines /.test(e.message) && /6/.test(e.message),
  );
});

test("checkCreate refuses at maxMachinesPerDrone but allows another drone", () => {
  const live = liveMachines(3, () => "d1");
  assert.throws(
    () => checkCreate({ ...base, live, all: live }),
    (e: unknown) =>
      e instanceof LimitError && /maxMachinesPerDrone/.test(e.message) && /d1/.test(e.message) && /3/.test(e.message) && /compute\.limits/.test(e.message),
  );
  assert.doesNotThrow(() => checkCreate({ ...base, drone: "d2", live, all: live }));
});

test("checkCreate budget: counts spent today plus reserved cost of live machines", () => {
  // Live machine: created 10:00Z, expires 18:00Z, 1 EUR/h -> 3 h billed so far (10,11,12 start <= now), 8 total.
  const live = [machine({ drone: "d9", createdAt: "2026-12-08T10:00:00Z", expiresAt: "2026-12-08T18:00:00Z", eurPerHour: 1 })];
  const done = machine({ createdAt: "2026-12-08T06:00:00Z", expiresAt: "2026-12-08T09:00:00Z", destroyedAt: "2026-12-08T08:30:00Z", eurPerHour: 2 }); // 3h * 2 = 6
  const all = [...live, done];
  const now = at("2026-12-08T12:00:01Z");
  // spent = 3 + 6 = 9, reserved = 8 - 3 = 5 -> 14 used, 6 left
  close(spentToday(all, now), 9);
  close(budgetLeft(limits, all, live, now), 6);
  // exactly 6 fits (3 h at 2 EUR)
  assert.doesNotThrow(() => checkCreate({ ...base, now, live, all, offer: offer({ eurPerHour: 2 }), hours: 3 }));
  // fractional hours are rounded up: 2.1 h at 2 EUR = 3 h = 6 EUR fits, 3.1 h = 8 EUR does not
  assert.doesNotThrow(() => checkCreate({ ...base, now, live, all, offer: offer({ eurPerHour: 2 }), hours: 2.1 }));
  assert.throws(
    () => checkCreate({ ...base, now, live, all, offer: offer({ eurPerHour: 2 }), hours: 3.1 }),
    (e: unknown) =>
      e instanceof LimitError &&
      /dailyBudgetEur/.test(e.message) &&
      /9\.00 EUR/.test(e.message) && // spent
      /5\.00 EUR/.test(e.message) && // reserved
      /8\.00 EUR/.test(e.message) && // this request
      /20\.00 EUR/.test(e.message) && // budget
      /config\.json \(compute\.limits\)/.test(e.message),
  );
});

test("checkCreate budget: reserved cost alone can block a request", () => {
  const live = [machine({ drone: "d9", createdAt: "2026-12-08T11:59:00Z", expiresAt: "2026-12-08T19:59:00Z", eurPerHour: 2.4 })];
  // spent 2.4, reserved 7 * 2.4 = 16.8 -> 19.2 used
  assert.throws(() => checkCreate({ ...base, live, all: live, offer: offer({ eurPerHour: 1 }) }), LimitError);
  close(budgetLeft(limits, live, live, NOW), 0.8);
});

test("checkCreate budget: float sums at the exact cap are allowed", () => {
  const l = { ...limits, dailyBudgetEur: 0.3 };
  assert.doesNotThrow(() => checkCreate({ ...base, limits: l, offer: offer({ eurPerHour: 0.1 }), hours: 3 }));
});

test("budgetLeft never goes negative", () => {
  const live = [machine({ createdAt: "2026-12-08T04:00:00Z", expiresAt: "2026-12-08T20:00:00Z", eurPerHour: 5 })];
  assert.equal(budgetLeft(limits, live, live, NOW), 0);
});
