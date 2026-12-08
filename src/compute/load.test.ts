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
  const out = "load 1.50 2.25 3.00\ncores 8\nmem 16000 4000\nssh 3\noom 7\nwork lead\nwork tester 1\nnoise\n";
  assert.deepEqual(parseSample(out, at(5)), {
    sample: { at: at(5).toISOString(), load1: 1.5, load5: 2.25, load15: 3, cores: 8, memUsedPct: 75, sshSessions: 2, oomKills: 7 },
    workDirs: ["lead", "tester 1"],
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
  assert.match(st.upgradeReason!, /2 processes OOM-killed/);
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
  assert.equal(c.defaultType, "cx43");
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
