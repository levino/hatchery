import { test } from "node:test";
import assert from "node:assert/strict";
import { isBusy, machineStatus, paidHour, parseSample, sampleFresh } from "./load.ts";
import { loadComputeConfig } from "./config.ts";
import type { LoadSample, MachineRecord } from "./types.ts";

const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN);

function rec(over: Partial<MachineRecord> = {}): MachineRecord {
  return {
    id: "1", name: "hc-x", provider: "hetzner", drone: "d", agent: "a", type: "cx43", cores: 8,
    eurPerHour: 0.03, reason: "x", ip: "10.0.0.1", createdAt: at(0).toISOString(), expiresAt: at(600).toISOString(),
    readyAt: at(2).toISOString(), keyPath: "/k", ...over,
  };
}

function s(min: number, load5: number, extra: Partial<LoadSample> = {}): LoadSample {
  return { at: at(min).toISOString(), load1: load5, load5, load15: load5, cores: 8, memUsedPct: 50, sshSessions: 0, oomKills: 0, ...extra };
}

test("parseSample: full output, unknown fields, garbage", () => {
  // extra fields after a work folder (older machines' sampler) are ignored
  const out = "load 1.50 2.25 3.00\ncores 8\nmem 16000 4000\nssh 3\noom 7\nwork lead\nwork tester-1 1765188000 tester-1\nnoise\n";
  assert.deepEqual(parseSample(out, at(5)), {
    sample: { at: at(5).toISOString(), load1: 1.5, load5: 2.25, load15: 3, cores: 8, memUsedPct: 75, sshSessions: 2, oomKills: 7 },
    workDirs: ["lead", "tester-1"],
  });
  const minimal = parseSample("load 0 0 0\ncores 2\n", at(0))!;
  assert.equal(minimal.sample.memUsedPct, -1);
  assert.equal(minimal.sample.sshSessions, -1);
  assert.equal(minimal.sample.oomKills, -1);
  assert.equal(parseSample("cores 8\n", at(0)), null);
  assert.equal(parseSample("load x y z\ncores 8", at(0)), null);
  assert.equal(parseSample("", at(0)), null);
});

test("isBusy: load1 >= 0.2 * cores, or a foreign SSH session", () => {
  assert.equal(isBusy(s(0, 0, { load1: 1.59 })), false);
  assert.equal(isBusy(s(0, 0, { load1: 1.6 })), true);
  assert.equal(isBusy(s(0, 0, { load1: 0, sshSessions: 1 })), true);
  assert.equal(isBusy(s(0, 0, { load1: 0, sshSessions: -1 })), false);
});

test("paidHour: started hours, boundaries", () => {
  const r = rec();
  assert.deepEqual(paidHour(r, at(0)), { paidUntil: at(60), minutesLeft: 60 });
  assert.deepEqual(paidHour(r, at(52)), { paidUntil: at(60), minutesLeft: 8 });
  assert.deepEqual(paidHour(r, at(60)), { paidUntil: at(60), minutesLeft: 0 });
  assert.equal(paidHour(r, new Date(T0 + 60 * MIN + 1)).paidUntil.getTime(), at(120).getTime());
});

test("sampleFresh: within max(15 min, 3 reap intervals)", () => {
  const r = rec({ samples: [s(0, 1)] });
  assert.equal(sampleFresh(rec(), at(0), { reapIntervalSec: 300 }), false);
  assert.equal(sampleFresh(r, at(15), { reapIntervalSec: 300 }), true);
  assert.equal(sampleFresh(r, at(15.1), { reapIntervalSec: 300 }), false);
  assert.equal(sampleFresh(r, at(29), { reapIntervalSec: 600 }), true);
});

test("machineStatus: load, memory, OOM kills of the last hour, billing and idle (information only)", () => {
  const busy = Array.from({ length: 9 }, (_, i) => s(i * 5, 9));
  let st = machineStatus(rec({ samples: busy }), at(40));
  assert.equal(st.load5, 9);
  assert.equal(st.loadAvg60m, 9);
  assert.equal(st.cores, 8);
  assert.equal(st.sampleAgeSec, 0);
  assert.equal("upgradeSuggested" in st, false);
  // OOM: counter rose by 2 within the hour; a kill before the 60-min window does not count
  st = machineStatus(rec({ samples: [s(0, 1, { oomKills: 3 }), s(30, 1, { oomKills: 4 }), s(55, 1, { oomKills: 5 })] }), at(55));
  assert.equal(st.oomKills60m, 2);
  st = machineStatus(rec({ samples: [s(0, 1, { oomKills: 0 }), s(5, 1, { oomKills: 1 }), s(70, 1, { oomKills: 1 }), s(75, 1, { oomKills: 1 })] }), at(75));
  assert.equal(st.oomKills60m, 0);
  st = machineStatus(rec({ samples: [s(0, 1, { memUsedPct: 91 })], workDirs: ["lead"] }), at(20));
  assert.equal(st.memUsedPct, 91);
  assert.deepEqual(st.workDirs, ["lead"]);
  assert.equal(st.idleMinutes, 18, "since readyAt");
  assert.equal(st.paidUntil, at(60).toISOString());
  assert.equal(st.minutesLeftInPaidHour, 40);
  st = machineStatus(rec(), at(5));
  assert.equal(st.load5, null);
  assert.equal(st.sampledAt, null);
});

test("config: new keys and defaults; an old maxHours pulls defaultHours down", () => {
  const c = loadComputeConfig({ hostId: "h" }, { HATCHERY_HETZNER_TOKEN: "t" })!;
  assert.equal(c.defaultType, "cx53");
  assert.equal(c.limits.maxCores, 48, "up to ccx63");
  assert.equal(c.idleMinutes, 20);
  assert.equal(c.hourEndMinutes, 8);
  assert.equal(c.rescueRetentionDays, 7);
  assert.equal(c.rescueMaxMbPerDrone, 2048);
  assert.equal(c.limits.defaultHours, 10);
  assert.equal(c.limits.maxHours, 12);
  assert.equal(c.limits.maxMachinesPerDrone, 8);
  assert.equal(c.limits.maxMachines, 16);
  assert.equal(c.limits.dailyBudgetEur, 50);
  // keys of the shared-machine era are ignored, not an error
  const legacy = loadComputeConfig({ hostId: "h", upgradeAfterMinutes: 45, retiringMaxMinutes: 15, runStaleSec: 900 }, {})!;
  assert.equal("upgradeAfterMinutes" in legacy, false);
  const old = loadComputeConfig({ hostId: "h", limits: { maxHours: 8 } }, {})!;
  assert.equal(old.limits.defaultHours, 8);
  assert.equal(loadComputeConfig({ hostId: "h", limits: { maxMachines: 6 } }, {})!.limits.maxMachinesPerDrone, 6);
  assert.throws(() => loadComputeConfig({ hourEndMinutes: 60 }, {}), /hourEndMinutes/);
  assert.throws(() => loadComputeConfig({ defaultType: "" }, {}), /defaultType/);
  assert.throws(() => loadComputeConfig({ limits: { defaultHours: 13 } }, {}), /defaultHours/);
});
