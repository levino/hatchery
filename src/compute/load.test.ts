import { test } from "node:test";
import assert from "node:assert/strict";
import { atLimitMinutes, isBusy, machineStatus, paidHour, parseSample, sampleFresh } from "./load.ts";
import { loadComputeConfig } from "./config.ts";
import type { LoadSample, MachineRecord } from "./types.ts";

const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const MIN = 60_000;
const at = (min: number) => new Date(T0 + min * MIN);

function rec(over: Partial<MachineRecord> = {}): MachineRecord {
  return {
    id: "1", name: "hc-x", provider: "hetzner", drone: "d", agent: "a", run: "r", type: "cx43", cores: 8,
    eurPerHour: 0.03, reason: "x", ip: "10.0.0.1", createdAt: at(0).toISOString(), expiresAt: at(600).toISOString(),
    readyAt: at(2).toISOString(), keyPath: "/k", ...over,
  };
}

function s(min: number, load5: number, extra: Partial<LoadSample> = {}): LoadSample {
  return { at: at(min).toISOString(), load1: load5, load5, load15: load5, cores: 8, memUsedPct: 50, sshSessions: 0, oomKills: 0, ...extra };
}

test("parseSample: full output, unknown fields, garbage", () => {
  const out = "load 1.50 2.25 3.00\ncores 8\nmem 16000 4000\nssh 3\noom 7\nwork lead\nwork tester-1 1765188000 tester-1\nwork odd 1765188060\nnoise\n";
  assert.deepEqual(parseSample(out, at(5)), {
    sample: { at: at(5).toISOString(), load1: 1.5, load5: 2.25, load15: 3, cores: 8, memUsedPct: 75, sshSessions: 2, oomKills: 7 },
    workDirs: ["lead", "tester-1", "odd"],
    workUse: [
      { name: "tester-1", lastUsedAt: "2025-12-08T10:00:00.000Z", lastUsedBy: "tester-1" },
      { name: "odd", lastUsedAt: "2025-12-08T10:01:00.000Z", lastUsedBy: "odd" },
    ],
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

test("atLimitMinutes: consecutive load5 >= cores, +5 for the load5 window; gaps and stale data break it", () => {
  assert.equal(atLimitMinutes([], at(0)), 0);
  assert.equal(atLimitMinutes([s(0, 8)], at(0)), 5);
  assert.equal(atLimitMinutes([s(0, 9), s(5, 9), s(10, 9)], at(10)), 15);
  assert.equal(atLimitMinutes([s(0, 9), s(5, 7.9), s(10, 9), s(15, 9)], at(15)), 10);
  assert.equal(atLimitMinutes([s(0, 9), s(5, 9), s(10, 3)], at(10)), 0);
  assert.equal(atLimitMinutes([s(0, 9), s(20, 9)], at(20)), 5, "a 20 min gap breaks the streak");
  assert.equal(atLimitMinutes([s(0, 9)], at(16)), 0, "stale");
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

test("machineStatus: upgrade on long load or repeated OOM, next type from the ladder", () => {
  const cfg = { upgradeAfterMinutes: 45 };
  const busy = Array.from({ length: 9 }, (_, i) => s(i * 5, 9));
  let st = machineStatus(rec({ samples: busy }), cfg, at(40));
  assert.equal(st.atLimitMinutes, 45);
  assert.equal(st.upgradeSuggested, true);
  assert.equal(st.suggestedType, "cx53");
  st = machineStatus(rec({ samples: busy.slice(1) }), cfg, at(40));
  assert.equal(st.upgradeSuggested, false);
  assert.equal(st.suggestedType, undefined);
  // cx53 -> ccx33 unless it is not offered
  st = machineStatus(rec({ type: "cx53", samples: busy }), cfg, at(40), new Set(["cx43", "cx53", "ccx43"]));
  assert.equal(st.suggestedType, "ccx43");
  // OOM: counter rose by 2 within the hour
  st = machineStatus(rec({ samples: [s(0, 1, { oomKills: 3 }), s(30, 1, { oomKills: 4 }), s(55, 1, { oomKills: 5 })] }), cfg, at(55));
  assert.equal(st.oomKills60m, 2);
  assert.equal(st.upgradeSuggested, true);
  assert.match(st.upgradeReason!, /^memory: 2 processes OOM-killed/);
  // agents: users of the last 15 min
  st = machineStatus(
    rec({ users: [{ run: "a", agent: "lead", at: at(10).toISOString() }, { run: "b", agent: "old", at: at(0).toISOString() }] }),
    cfg,
    at(20),
  );
  assert.deepEqual(st.agents, ["lead"]);
  assert.equal(st.idleMinutes, 18, "since readyAt");
});

test("config: new keys and defaults; an old maxHours pulls defaultHours down", () => {
  const c = loadComputeConfig({ hostId: "h" }, { HATCHERY_HETZNER_TOKEN: "t" })!;
  assert.equal(c.defaultType, "cx53");
  assert.equal(c.limits.maxCores, 32, "room for cx53 and a resize to ccx53");
  assert.equal(c.idleMinutes, 20);
  assert.equal(c.hourEndMinutes, 8);
  assert.equal(c.upgradeAfterMinutes, 45);
  assert.equal(c.rescueRetentionDays, 7);
  assert.equal(c.rescueMaxMbPerDrone, 2048);
  assert.equal(c.limits.defaultHours, 10);
  assert.equal(c.limits.maxHours, 12);
  assert.equal(c.limits.maxMachinesPerDrone, 2);
  const old = loadComputeConfig({ hostId: "h", limits: { maxHours: 8 } }, {})!;
  assert.equal(old.limits.defaultHours, 8);
  assert.throws(() => loadComputeConfig({ hourEndMinutes: 60 }, {}), /hourEndMinutes/);
  assert.throws(() => loadComputeConfig({ defaultType: "" }, {}), /defaultType/);
  assert.throws(() => loadComputeConfig({ limits: { defaultHours: 13 } }, {}), /defaultHours/);
});

test("machineStatus: memory pressure suggests an upgrade at once (no 45-min wait); CPU still waits", () => {
  const cfg = { upgradeAfterMinutes: 45 };
  // a single new OOM kill between two samples, 5 minutes after the machine started
  let st = machineStatus(rec({ samples: [s(0, 1, { oomKills: 0 }), s(5, 1, { oomKills: 1 })] }), cfg, at(5));
  assert.equal(st.upgradeSuggested, true);
  assert.equal(st.upgradeReason, "memory: 1 process OOM-killed in the last 60 min");
  // the kill before the 60-min window (counter already 1 at the first sample of the hour) does not count any more
  st = machineStatus(rec({ samples: [s(0, 1, { oomKills: 0 }), s(5, 1, { oomKills: 1 }), s(70, 1, { oomKills: 1 }), s(75, 1, { oomKills: 1 })] }), cfg, at(75));
  assert.equal(st.oomKills60m, 0);
  assert.equal(st.upgradeSuggested, false);
  // memUsedPct >= 90 in two samples in a row (~10 min)
  st = machineStatus(rec({ samples: [s(0, 1, { memUsedPct: 50 }), s(5, 1, { memUsedPct: 91 }), s(10, 1, { memUsedPct: 95 })] }), cfg, at(10));
  assert.equal(st.upgradeSuggested, true);
  assert.equal(st.upgradeReason, "memory: memUsedPct >= 90 for ~10 min (91%, 95%)");
  // one high sample is not enough; a gap breaks the streak; a stale streak does not count
  assert.equal(machineStatus(rec({ samples: [s(0, 1, { memUsedPct: 50 }), s(5, 1, { memUsedPct: 99 })] }), cfg, at(5)).upgradeSuggested, false);
  assert.equal(machineStatus(rec({ samples: [s(0, 1, { memUsedPct: 95 }), s(30, 1, { memUsedPct: 95 })] }), cfg, at(30)).upgradeSuggested, false);
  assert.equal(machineStatus(rec({ samples: [s(0, 1, { memUsedPct: 95 }), s(5, 1, { memUsedPct: 95 })] }), cfg, at(40)).upgradeSuggested, false);
  // CPU alone: only after upgradeAfterMinutes
  const busy = (n: number) => Array.from({ length: n }, (_, i) => s(i * 5, 9));
  assert.equal(machineStatus(rec({ samples: busy(3) }), cfg, at(10)).upgradeSuggested, false);
  assert.match(machineStatus(rec({ samples: busy(9) }), cfg, at(40)).upgradeReason!, /^cpu: load5 >= 8 cores for 45 min$/);
});

test("machineStatus: suggestedType has more RAM on memory pressure, more cores on CPU; fallback types move up the ladder", () => {
  const cfg = { upgradeAfterMinutes: 45 };
  const offers = [
    { type: "cx43", cores: 8, ramGb: 16, diskGb: 160, eurPerHour: 0.03, arch: "x86", cpuType: "shared" },
    { type: "cx53", cores: 16, ramGb: 32, diskGb: 320, eurPerHour: 0.056, arch: "x86", cpuType: "shared" },
    { type: "cpx51", cores: 16, ramGb: 32, diskGb: 360, eurPerHour: 0.07, arch: "x86", cpuType: "shared" },
    { type: "ccx33", cores: 8, ramGb: 32, diskGb: 240, eurPerHour: 0.12, arch: "x86", cpuType: "dedicated" },
    { type: "ccx43", cores: 16, ramGb: 64, diskGb: 360, eurPerHour: 0.24, arch: "x86", cpuType: "dedicated" },
  ];
  const oom = [s(0, 1, { oomKills: 0 }), s(5, 1, { oomKills: 1 })];
  const big = (type: string, cores: number, samples: ReturnType<typeof s>[]) => rec({ type, cores, ramGb: 32, samples });
  assert.equal(machineStatus(big("cx53", 16, oom), cfg, at(5), offers).suggestedType, "ccx43");
  assert.equal(machineStatus(big("cpx51", 16, oom), cfg, at(5), offers).suggestedType, "ccx43");
  assert.equal(machineStatus(big("ccx33", 8, oom), cfg, at(5), offers).suggestedType, "ccx43");
  const busy16 = Array.from({ length: 10 }, (_, i) => s(i * 5, 17, { cores: 16 }));
  assert.equal(machineStatus(big("cx53", 16, busy16), cfg, at(45), offers).suggestedType, "ccx43");
  // nothing bigger offered: no suggestion, but still upgradeSuggested
  const st = machineStatus(big("cx53", 16, oom), cfg, at(5), offers.slice(0, 4));
  assert.equal(st.upgradeSuggested, true);
  assert.equal(st.suggestedType, undefined);
});
