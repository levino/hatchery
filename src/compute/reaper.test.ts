import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reap } from "./reaper.ts";
import { pruneRescue } from "./rescue.ts";
import { stamp } from "./service.ts";
import { rescueScript, SAMPLE_SCRIPT, workdirHelperScript } from "./cloudinit.ts";
import { LABEL } from "./types.ts";
import { HETZNER_TOKEN, captureConsole, makeKit, type ExecCall } from "./testkit.ts";

const A = "hatchery-org-alpha";
const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.parse("2026-12-08T10:00:00.000Z");

interface Load {
  load1: number;
  load5: number;
  cores?: number;
  ssh?: number;
  oom?: number;
  work?: string[];
}

function sampleOut(l: Load): string {
  return [
    `load ${l.load1} ${l.load5} ${l.load5}`,
    `cores ${l.cores ?? 8}`,
    "mem 16000 4000",
    `ssh ${(l.ssh ?? 0) + 1}`,
    `oom ${l.oom ?? 0}`,
    ...(l.work ?? []).map((w) => `work ${w}`),
  ].join("\n");
}

const IDLE: Load = { load1: 0.05, load5: 0.1 };

/** Kit whose machines answer the load sample with `load.current` (null = unreachable). */
function loadKit(extra: { exec?: (c: ExecCall) => { stdout?: string; exitCode?: number; stderr?: string } | undefined } = {}) {
  const load: { current: Load | null } = { current: IDLE };
  const k = makeKit({
    ssh: {
      exec: (c) => {
        if (c.command === SAMPLE_SCRIPT) return load.current ? { stdout: sampleOut(load.current) } : { exitCode: 255, stderr: "no route" };
        return extra.exec?.(c) ?? {};
      },
    },
  });
  return { k, load };
}

async function machine(k: ReturnType<typeof makeKit>, drone = A, run = "run-1") {
  k.svc.heartbeat(run, drone);
  return (await k.svc.create(drone, run, { type: "cx22", reason: "x" })).machine;
}

/** Advance to T0 + `min` minutes, keep run-1 alive, reap. */
async function reapAt(k: ReturnType<typeof makeKit>, min: number, opts: { heartbeat?: boolean; dryRun?: boolean } = {}) {
  k.clock.t = T0 + min * MIN;
  if (opts.heartbeat !== false) k.svc.heartbeat("run-1", A);
  return reap(k.deps, { dryRun: opts.dryRun });
}

test("reaper: healthy machines are left alone; dry-run changes nothing and samples nothing", async () => {
  const { k, load } = loadKit();
  try {
    load.current = { load1: 6, load5: 6 };
    const m = await machine(k);
    let r = await reapAt(k, 10);
    assert.deepEqual(r.actions, []);
    assert.equal(r.sampled, 1);
    r = await reapAt(k, 3 * 60, { dryRun: true }); // expired
    assert.equal(r.sampled, 0);
    assert.deepEqual(r.actions.map((a) => [a.rule, a.done]), [["expired", false]]);
    assert.equal(k.provider.machines.size, 1);
    assert.equal(k.ledger.machine(m.name)!.destroyedAt, undefined);
    assert.equal(k.ledger.machine(m.name)!.samples!.length, 1);
  } finally {
    k.cleanup();
  }
});

test("reaper: expiry is a hard stop, applied hourEndMinutes early so no new hour starts", async () => {
  const { k, load } = loadKit();
  try {
    load.current = { load1: 7, load5: 7 }; // busy: only expiry can apply
    const m = await machine(k); // expires 12:00 (defaultHours 2)
    assert.deepEqual((await reapAt(k, 111.9)).actions, []);
    const r = await reapAt(k, 112);
    assert.deepEqual(r.actions.map((a) => [a.rule, a.done]), [["expired", true]]);
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "expired");
    assert.ok(k.logs.some((l) => l.startsWith("Worker reabsorbed.") && l.includes(m.name)));
  } finally {
    k.cleanup();
  }
});

test("reaper idle-hour-end: idle machine goes in the last 8 min of its paid hour, not earlier", async () => {
  const { k } = loadKit();
  try {
    const m = await machine(k);
    for (const min of [5, 25, 45]) assert.deepEqual((await reapAt(k, min)).actions, [], `minute ${min}`);
    assert.deepEqual((await reapAt(k, 51.99)).actions, [], "8.01 min left");
    const r = await reapAt(k, 52);
    assert.deepEqual(r.actions.map((a) => [a.rule, a.detail, a.done]), [["idle-hour-end", "idle for 52 min; 8 min left in the paid hour", true]]);
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "idle-hour-end");
  } finally {
    k.cleanup();
  }
});

test("reaper idle-hour-end: idleMinutes boundary; exec and busy samples count as use", async () => {
  const { k } = loadKit();
  try {
    const m = await machine(k);
    k.clock.t = T0 + 33 * MIN;
    await k.svc.exec(A, m.name, "make", undefined, "lead", "run-1"); // lastBusyAt 10:33
    assert.deepEqual((await reapAt(k, 52)).actions, [], "idle 19 min");
    assert.deepEqual((await reapAt(k, 53)).actions.map((a) => a.rule), ["idle-hour-end"], "idle 20 min");
  } finally {
    k.cleanup();
  }

  const { k: k2, load: load2 } = loadKit();
  try {
    await machine(k2);
    load2.current = { load1: 1.6, load5: 0.5 }; // 0.2 * 8 cores = busy
    assert.deepEqual((await reapAt(k2, 52)).actions, []);
    load2.current = { load1: 0, load5: 0, ssh: 1 }; // an agent's ssh session
    assert.deepEqual((await reapAt(k2, 55)).actions, []);
    load2.current = IDLE;
    assert.deepEqual((await reapAt(k2, 74)).actions, [], "idle 19 min, mid-hour");
    assert.deepEqual((await reapAt(k2, 105)).actions, [], "idle 50 min, but 15 min left in the paid hour");
  } finally {
    k2.cleanup();
  }
});

test("reaper idle-hour-end: never without a fresh sample (unreachable machine waits for expiry)", async () => {
  const { k, load } = loadKit();
  try {
    await machine(k);
    load.current = null;
    const r = await reapAt(k, 52);
    assert.equal(r.sampled, 0);
    assert.deepEqual(r.actions, []);
  } finally {
    k.cleanup();
  }
});

test("reaper orphaned: only at the end of the paid hour; any live run that used the machine keeps it", async () => {
  const { k, load } = loadKit();
  try {
    load.current = { load1: 7, load5: 7 }; // busy, so idle never applies
    const m = await machine(k, A, "run-1");
    k.svc.heartbeat("run-2", A);
    await k.svc.exec(A, m.name, "true", undefined, "tester", "run-2");
    // run-1 (the creator) is stale from 10:15 on; run-2 used the machine and is alive
    k.clock.t = T0 + 52 * MIN;
    k.svc.heartbeat("run-2", A);
    assert.deepEqual((await reap(k.deps)).actions, []);
  } finally {
    k.cleanup();
  }

  const { k: k1, load: l1 } = loadKit();
  try {
    l1.current = { load1: 7, load5: 7 };
    await machine(k1, A, "run-1");
    assert.deepEqual((await reapAt(k1, 30, { heartbeat: false })).actions, [], "stale run, but early in the hour");
    const r = await reapAt(k1, 52, { heartbeat: false });
    assert.equal(r.actions[0].rule, "orphaned");
    assert.match(r.actions[0].detail, /heartbeat/);
  } finally {
    k1.cleanup();
  }

  const { k: k2, load: l2 } = loadKit();
  try {
    l2.current = { load1: 7, load5: 7 };
    await machine(k2, "hatchery-org-beta", "run-1");
    k2.running.splice(k2.running.indexOf("hatchery-org-beta"), 1);
    assert.deepEqual((await reapAt(k2, 30, { heartbeat: false })).actions, []);
    const r = await reapAt(k2, 55, { heartbeat: false });
    assert.equal(r.actions[0].rule, "orphaned");
    assert.match(r.actions[0].detail, /drone no longer runs/);
  } finally {
    k2.cleanup();
  }
});

test("reaper: a retiring machine goes as soon as it is idle (after a short grace), not at its hour end; rescued first", async () => {
  const { k, load } = loadKit();
  try {
    const old = await machine(k);
    k.clock.t = T0 + 10 * MIN;
    const fresh = (await k.svc.resize(A, "run-1", old.name, { type: "cx22", reason: "y", override: true })).machine;
    load.current = { ...IDLE, ssh: 1 };
    assert.deepEqual((await reapAt(k, 11)).actions, [], "an SSH session is still open");
    load.current = IDLE;
    assert.deepEqual((await reapAt(k, 12)).actions, [], "idle, but within the grace");
    const r = await reapAt(k, 14);
    assert.deepEqual(r.actions.map((a) => [a.name, a.rule, a.done]), [[old.name, "retired", true]]);
    assert.match(r.actions[0].detail, /retiring for 4 min, no SSH session in the last sample/);
    assert.ok(k.ssh.calls.some((c) => c.host === old.ip && c.command.includes("/var/lib/hatchery/rescue")), "rescue ran before the delete");
    assert.equal(k.ledger.machine(fresh.name)!.destroyedAt, undefined, "the active machine waits for its hour end");
  } finally {
    k.cleanup();
  }
});

test("reaper: a busy retiring machine is deleted after retiringMaxMinutes anyway; the active one is not", async () => {
  const { k, load } = loadKit();
  try {
    const old = await machine(k);
    k.clock.t = T0 + 10 * MIN;
    const fresh = (await k.svc.resize(A, "run-1", old.name, { type: "cx22", reason: "y", override: true })).machine;
    load.current = { load1: 9, load5: 9, ssh: 2 };
    assert.deepEqual((await reapAt(k, 24)).actions, []);
    const r = await reapAt(k, 25);
    assert.deepEqual(r.actions.map((a) => [a.name, a.rule]), [[old.name, "retired"]]);
    assert.match(r.actions[0].detail, /retiring for 15 min \(max 15\)/);
    assert.equal(k.ledger.machine(fresh.name)!.destroyedAt, undefined);
  } finally {
    k.cleanup();
  }
});

test("reaper sampling: history capped at 24, load at limit -> atLimitMinutes and upgradeSuggested", async () => {
  const { k, load } = loadKit();
  try {
    const m = await machine(k);
    load.current = { load1: 9, load5: 9, cores: 8, work: ["lead", "tester-1"] };
    for (let i = 1; i <= 9; i++) await reapAt(k, i * 5);
    let v = k.svc.list(A).machines[0];
    assert.equal(v.atLimitMinutes, 45);
    assert.equal(v.upgradeSuggested, true);
    assert.match(v.upgradeReason!, /load5 >= 8 cores for 45 min/);
    assert.equal(v.load1, 9);
    assert.equal(v.memUsedPct, 75);
    assert.equal(v.loadAvg60m, 9);
    assert.deepEqual(v.workDirs, ["lead", "tester-1"]);
    assert.equal(v.idleMinutes, 0);
    // one sample below the limit ends the streak
    load.current = { load1: 2, load5: 7 };
    await reapAt(k, 50);
    v = k.svc.list(A).machines[0];
    assert.equal(v.atLimitMinutes, 0);
    assert.equal(v.upgradeSuggested, false);
    for (let t = 54; t <= 110; t += 4) await reapAt(k, t);
    assert.equal(k.ledger.machine(m.name)!.samples!.length, 24);
  } finally {
    k.cleanup();
  }
});

test("reaper: never-ready machine is boot-timeout", async () => {
  const { k } = loadKit();
  try {
    const m = await machine(k);
    k.ledger.updateMachine(k.ledger.machine(m.name)!.id, { readyAt: undefined });
    k.clock.t = T0 + (2 + 61) * 1000;
    k.svc.heartbeat("run-1", A);
    const probes: number[] = [];
    const r = await reap({ ...k.deps, ssh: { ...k.deps.ssh, waitReady: async (o) => (probes.push(o.timeoutSec), false) } });
    assert.equal(r.actions[0].rule, "boot-timeout");
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "boot-timeout");
    assert.deepEqual(probes, [15], "one last probe before the delete");
  } finally {
    k.cleanup();
  }
});

test("reaper: a never-ready machine that is ready after all (probe cut short) is adopted, not deleted", async () => {
  const { k } = loadKit();
  try {
    const m = await machine(k);
    const id = k.ledger.machine(m.name)!.id;
    k.ledger.updateMachine(id, { readyAt: undefined });
    k.clock.t = T0 + (2 + 61) * 1000;
    k.svc.heartbeat("run-1", A);
    const r = await reap(k.deps);
    assert.deepEqual(r.actions, []);
    const rec = k.ledger.machine(id)!;
    assert.equal(rec.destroyedAt, undefined);
    assert.ok(rec.readyAt);
    assert.equal(k.svc.list(A).machines[0].active, true);
    assert.ok(k.logs.some((l) => /ready after all; adopted/.test(l)));
  } finally {
    k.cleanup();
  }
});

test("reaper: docker failure skips the drone rule instead of killing everything", async () => {
  const { k, load } = loadKit();
  k.deps.docker = { runningDrones: async () => { throw new Error("docker down"); } };
  try {
    load.current = { load1: 7, load5: 7 };
    await machine(k);
    const r = await reapAt(k, 55);
    assert.deepEqual(r.actions, []);
    assert.equal(k.provider.machines.size, 1);
  } finally {
    k.cleanup();
  }
});

test("reaper: foreign machines (provider, not ledger) older than bootTimeout are deleted; other hosts untouched", async () => {
  const k = makeKit();
  try {
    const base = { status: "running", type: "cx22", ip: "10.9.9.9" };
    const old = new Date(k.clock.t - HOUR);
    k.provider.machines.set("901", { ...base, id: "901", name: "hc-lost-1", createdAt: old, labels: { [LABEL.managed]: "true", [LABEL.host]: "testhost" } });
    k.provider.machines.set("902", { ...base, id: "902", name: "hc-young", createdAt: new Date(k.clock.t), labels: { [LABEL.managed]: "true", [LABEL.host]: "testhost" } });
    k.provider.machines.set("903", { ...base, id: "903", name: "hc-other-host", createdAt: old, labels: { [LABEL.managed]: "true", [LABEL.host]: "elsewhere" } });
    const r = await reap(k.deps);
    assert.deepEqual(r.actions.map((a) => [a.name, a.rule, a.done]), [["hc-lost-1", "foreign", true]]);
    assert.deepEqual([...k.provider.machines.keys()].sort(), ["902", "903"]);
  } finally {
    k.cleanup();
  }
});

test("reaper: never touches unlabelled or other-host servers, even if the provider ignores the selector", async () => {
  const k = makeKit();
  try {
    const old = new Date(k.clock.t - 48 * HOUR);
    const base = { status: "running", type: "cx22", ip: "10.9.9.9", createdAt: old };
    k.provider.machines.set("1", { ...base, id: "1", name: "prod-db", labels: {} });
    k.provider.machines.set("2", { ...base, id: "2", name: "hc-lookalike", labels: { [LABEL.managed]: "true" } });
    k.provider.machines.set("3", { ...base, id: "3", name: "hc-other", labels: { [LABEL.managed]: "true", [LABEL.host]: "elsewhere" } });
    k.provider.list = async () => [...k.provider.machines.values()];
    const m = await machine(k);
    k.clock.t += 30 * HOUR;
    const r = await reap(k.deps);
    assert.deepEqual(r.actions.map((a) => [a.name, a.rule, a.done]), [[m.name, "expired", true]]);
    assert.deepEqual([...k.provider.machines.keys()].sort(), ["1", "2", "3"]);
    assert.deepEqual(k.provider.destroyed.length, 1);
  } finally {
    k.cleanup();
  }
});

test("reaper: a server still at the provider after its ledger record was closed is deleted", async () => {
  const k = makeKit();
  try {
    const m = await machine(k);
    const id = k.ledger.machine(m.name)!.id;
    k.ledger.updateMachine(id, { destroyedAt: new Date(k.clock.t).toISOString(), destroyReason: "agent" });
    k.clock.t += HOUR;
    const r = await reap(k.deps);
    assert.deepEqual(r.actions.map((a) => [a.name, a.rule, a.detail, a.done]), [[m.name, "foreign", "closed in the ledger but still at the provider", true]]);
    assert.equal(k.provider.machines.has(id), false);
  } finally {
    k.cleanup();
  }
});

test("reaper: ledger record missing at the provider is marked vanished", async () => {
  const k = makeKit();
  try {
    const m = await machine(k);
    const rec = k.ledger.machine(m.name)!;
    k.provider.machines.delete(rec.id);
    let r = await reap(k.deps);
    assert.deepEqual(r.actions, [], "young records get a grace period");
    k.clock.t += 5 * MIN;
    k.svc.heartbeat("run-1", A);
    r = await reap(k.deps);
    assert.equal(r.actions[0].rule, "vanished");
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "vanished");
    assert.equal(existsSync(rec.keyPath), false);
    assert.deepEqual(k.provider.destroyed, []);
  } finally {
    k.cleanup();
  }
});

// --- rescue (real git: the machine's scripts run locally on a fake /work) -------

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();

test("reaper: rescues only new work into per-folder bundles owned like the drone dir", async () => {
  const paths = { work: "", out: "" };
  const { k } = loadKit({
    exec: (c) => {
      const m = c.command.match(/hatchery rescue ([A-Za-z0-9_-]+)/);
      if (!m) return undefined;
      const stdout = execFileSync("sh", ["-c", rescueScript(m[1], paths.work, paths.out)], { encoding: "utf8" });
      return { stdout };
    },
  });
  try {
    paths.work = join(k.dir, "machine", "work");
    paths.out = join(k.dir, "machine", "out");
    mkdirSync(paths.work, { recursive: true });
    const helper = join(k.dir, "machine", "hatchery-workdir");
    writeFileSync(helper, workdirHelperScript(paths.work), { mode: 0o755 });
    execFileSync(helper, ["lead"]);
    execFileSync(helper, ["idle-agent"]);

    // the drone: a repo with some history, pushed to /work/lead
    const drone = join(k.dir, "drone");
    execFileSync("git", ["init", "-q", "-b", "main", drone]);
    writeFileSync(join(drone, "big.bin"), Buffer.alloc(300_000, 7).map((_, i) => (i * 7919) % 251));
    git(drone, "add", "-A");
    git(drone, "commit", "-q", "-m", "history");
    git(drone, "push", "-q", join(paths.work, "lead"), "HEAD:main");
    writeFileSync(join(paths.work, "lead", "result.txt"), "precious");

    // the drone's socket dir belongs to the drone user, not to root
    const droneDir = join(k.socketDir, A);
    mkdirSync(droneDir, { recursive: true });
    const asRoot = process.getuid?.() === 0;
    if (asRoot) chownSync(droneDir, 1234, 1234);

    const m = await machine(k);
    k.clock.t = T0 + 112 * MIN; // expired
    k.svc.heartbeat("run-1", A);
    const ts = stamp(new Date(k.clock.t));
    const { result: r, output } = await captureConsole(() => reap(k.deps));
    const a = r!.actions[0];
    assert.equal(a.rule, "expired");
    const bundle = join(droneDir, "rescue", `${m.name}-lead-${ts}.bundle`);
    assert.deepEqual(a.rescued, [bundle], "only the folder with new work");
    assert.ok(statSync(bundle).size < 10_000, `bundle is ${statSync(bundle).size} bytes`);
    assert.deepEqual(k.ledger.machine(m.name)!.rescued, [bundle]);
    git(drone, "fetch", "-q", bundle, "refs/heads/*:refs/remotes/rescue/*");
    assert.equal(git(drone, "show", `rescue/hatchery/rescue-${ts}:result.txt`), "precious");
    if (asRoot) {
      for (const p of [bundle, join(droneDir, "rescue")]) {
        assert.equal(statSync(p).uid, 1234, p);
        assert.equal(statSync(p).gid, 1234, p);
      }
    }
    const all = output + k.logs.join("\n");
    assert.ok(!all.includes(HETZNER_TOKEN));
  } finally {
    k.cleanup();
  }
});

test("reaper: unreachable machine is deleted without rescue", async () => {
  const k = makeKit({ ssh: { exec: () => ({ exitCode: 255, stderr: "no route" }) } });
  try {
    const m = await machine(k);
    k.clock.t += 3 * HOUR;
    const r = await reap(k.deps);
    assert.equal(r.actions[0].done, true);
    assert.deepEqual(r.actions[0].rescued, []);
    assert.equal(k.ssh.calls.at(-1)!.connectTimeoutSec, 5);
    assert.deepEqual(k.ssh.downloads, []);
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "expired");
  } finally {
    k.cleanup();
  }
});

test("rescue retention: older than rescueRetentionDays, then oldest first down to the per-drone cap", async () => {
  const k = makeKit();
  try {
    const now = new Date(T0);
    const dir = join(k.socketDir, A, "rescue");
    const other = join(k.socketDir, "hatchery-org-beta", "rescue");
    mkdirSync(dir, { recursive: true });
    mkdirSync(other, { recursive: true });
    const put = (d: string, name: string, ageDays: number, bytes = 400) => {
      const p = join(d, name);
      writeFileSync(p, Buffer.alloc(bytes));
      const t = (T0 - ageDays * 24 * HOUR) / 1000;
      utimesSync(p, t, t);
      return p;
    };
    put(dir, "a-old.bundle", 8);
    put(dir, "b.bundle", 3);
    put(dir, "c.bundle", 2);
    put(dir, "d.bundle", 1);
    put(dir, "notes.txt", 30);
    put(other, "x.bundle", 6);
    // cap 1000 bytes: of b, c, d (1200 bytes) the oldest (b) goes too
    const removed = pruneRescue(k.socketDir, { rescueRetentionDays: 7, rescueMaxMbPerDrone: 1000 / (1024 * 1024) }, now);
    assert.deepEqual(removed.map((p) => p.split("/").pop()).sort(), ["a-old.bundle", "b.bundle"]);
    assert.deepEqual(readdirSync(dir).sort(), ["c.bundle", "d.bundle", "notes.txt"]);
    assert.deepEqual(readdirSync(other), ["x.bundle"]);
    // the reaper runs it each cycle
    put(dir, "e.bundle", 9);
    const r = await reap(k.deps);
    assert.equal(r.pruned.length, 1);
    assert.ok(!existsSync(join(dir, "e.bundle")));
  } finally {
    k.cleanup();
  }
});

test("host_status: samples a machine whose last sample is older than 60 s; sampleAgeSec; close samples replace each other", async () => {
  const { k, load } = loadKit();
  try {
    const m = await machine(k);
    const samples = () => k.ssh.calls.filter((c) => c.command === SAMPLE_SCRIPT).length;
    load.current = { load1: 3, load5: 3 };
    let hs = await k.svc.hostStatus(A);
    assert.equal(samples(), 1);
    assert.equal(hs.machines[0].sampleAgeSec, 0);
    assert.equal(hs.machines[0].load5, 3);
    k.clock.t += 30_000;
    hs = await k.svc.hostStatus(A);
    assert.equal(samples(), 1, "30 s old: no new sample");
    assert.equal(hs.machines[0].sampleAgeSec, 30);
    k.clock.t += 31_000;
    load.current = { load1: 5, load5: 5 };
    hs = await k.svc.hostStatus(A);
    assert.equal(samples(), 2);
    assert.equal(hs.machines[0].load5, 5);
    assert.equal(k.ledger.machine(m.name)!.samples!.length, 1, "replaced, not appended (spacing < 4 min)");
    k.clock.t += 5 * MIN;
    await k.svc.hostStatus(A);
    assert.equal(k.ledger.machine(m.name)!.samples!.length, 2);
    // unreachable: the call still answers, with the old sample's age
    load.current = null;
    k.clock.t += 2 * MIN;
    hs = await k.svc.hostStatus(A);
    assert.equal(hs.machines[0].sampleAgeSec, 120);
  } finally {
    k.cleanup();
  }
});

test("hatchery-workdir registers its agent: the sample's last use per folder shows up in list (agents, workDirUse)", async () => {
  const { k, load } = loadKit();
  try {
    await machine(k);
    const used = Math.floor((T0 + 3 * MIN) / 1000);
    load.current = { ...IDLE, work: [`lead ${used} lead`, `s-1a2b3c ${used + 60} s-1a2b3c`, "old"] };
    await reapAt(k, 5);
    const v = k.svc.list(A).machines[0];
    assert.deepEqual(v.workDirs, ["lead", "s-1a2b3c", "old"]);
    assert.deepEqual(v.workDirUse, [
      { name: "s-1a2b3c", lastUsedAt: new Date((used + 60) * 1000).toISOString(), lastUsedBy: "s-1a2b3c" },
      { name: "lead", lastUsedAt: new Date(used * 1000).toISOString(), lastUsedBy: "lead" },
    ]);
    assert.ok(v.agents.includes("s-1a2b3c") && v.agents.includes("lead"), v.agents.join(","));
    // 20 min later without new use: no longer among the active agents, still in workDirUse
    await reapAt(k, 25);
    const w = k.svc.list(A).machines[0];
    assert.ok(!w.agents.includes("s-1a2b3c"));
    assert.equal(w.workDirUse.length, 2);
  } finally {
    k.cleanup();
  }
});
