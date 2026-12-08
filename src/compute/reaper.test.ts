import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { reap } from "./reaper.ts";
import { stamp } from "./service.ts";
import { LABEL } from "./types.ts";
import { HETZNER_TOKEN, captureConsole, makeKit } from "./testkit.ts";

const A = "hatchery-org-alpha";
const HOUR = 3_600_000;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
}

async function machine(k: ReturnType<typeof makeKit>, drone = A, run = "run-1") {
  k.svc.heartbeat(run, drone);
  return (await k.svc.create(drone, run, { type: "cx22", reason: "x" })).machine;
}

test("reaper: healthy machines are left alone; dry-run changes nothing", async () => {
  const k = makeKit();
  try {
    const m = await machine(k);
    let r = await reap(k.deps);
    assert.deepEqual(r.actions, []);
    k.clock.t += 3 * HOUR; // expired
    r = await reap(k.deps, { dryRun: true });
    assert.equal(r.actions.length, 1);
    assert.equal(r.actions[0].rule, "expired");
    assert.equal(r.actions[0].done, false);
    assert.equal(k.ledger.live().length, 1);
    assert.equal(k.provider.machines.size, 1);
    assert.equal(k.ledger.machine(m.name)!.destroyedAt, undefined);
  } finally {
    k.cleanup();
  }
});

test("reaper: expired machine is deleted", async () => {
  const k = makeKit();
  try {
    const m = await machine(k);
    k.clock.t += 2 * HOUR + 1000;
    k.svc.heartbeat("run-1", A);
    const r = await reap(k.deps);
    assert.equal(r.actions[0].rule, "expired");
    assert.equal(r.actions[0].done, true);
    assert.equal(k.provider.machines.size, 0);
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "expired");
    assert.ok(k.logs.some((l) => l.startsWith("Worker reabsorbed.") && l.includes(m.name)));
  } finally {
    k.cleanup();
  }
});

test("reaper: dead run and vanished drone are orphaned", async () => {
  const k = makeKit();
  try {
    const m1 = await machine(k, A, "run-1");
    const m2 = await machine(k, "hatchery-org-beta", "run-2");
    k.clock.t += 20 * 60_000; // run-1 and run-2 stale (900 s)
    k.svc.heartbeat("run-2", "hatchery-org-beta");
    k.running.splice(k.running.indexOf("hatchery-org-beta"), 1);
    const r = await reap(k.deps);
    const by = Object.fromEntries(r.actions.map((a) => [a.name, a]));
    assert.equal(by[m1.name].rule, "orphaned");
    assert.match(by[m1.name].detail, /heartbeat/);
    assert.equal(by[m2.name].rule, "orphaned");
    assert.match(by[m2.name].detail, /drone/);
    assert.equal(k.provider.machines.size, 0);
  } finally {
    k.cleanup();
  }
});

test("reaper: docker failure skips the drone rule instead of killing everything", async () => {
  const k = makeKit({ deps: { docker: { runningDrones: async () => { throw new Error("docker down"); } } } });
  try {
    await machine(k);
    const r = await reap(k.deps);
    assert.deepEqual(r.actions, []);
    assert.equal(k.provider.machines.size, 1);
  } finally {
    k.cleanup();
  }
});

test("reaper: never-ready machine is boot-timeout", async () => {
  const k = makeKit();
  try {
    const m = await machine(k);
    k.ledger.updateMachine(k.ledger.machine(m.name)!.id, { readyAt: undefined });
    k.clock.t += (2 + 61) * 1000;
    k.svc.heartbeat("run-1", A);
    const r = await reap(k.deps);
    assert.equal(r.actions[0].rule, "boot-timeout");
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "boot-timeout");
  } finally {
    k.cleanup();
  }
});

test("reaper: foreign machines (provider, not ledger) older than bootTimeout are deleted; other hosts untouched", async () => {
  const k = makeKit();
  try {
    const base = { status: "running", type: "cx22", ip: "10.9.9.9" };
    const old = new Date(k.clock.t - 3600_000);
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
    k.clock.t += 30 * HOUR; // everything of ours is long expired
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
    k.clock.t += 5 * 60_000;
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

test("reaper: rescues /work into a bundle before deleting", async () => {
  const work = { dir: "" };
  const k = makeKit({
    ssh: {
      exec: (c) =>
        c.command.includes("hatchery/rescue-") ? { stdout: `hatchery/rescue-${stamp(new Date(Date.parse("2026-12-08T12:00:01Z")))}\n` } : {},
    },
    deps: { workRemote: () => work.dir },
  });
  try {
    work.dir = join(k.dir, "work");
    mkdirSync(work.dir);
    git(work.dir, "init", "-q", "-b", "main");

    k.svc.heartbeat("run-1", A);
    const m = (await k.svc.create(A, "run-1", { type: "cx22", reason: "x" })).machine;

    k.clock.t = Date.parse("2026-12-08T12:00:01Z"); // expired
    const ts = stamp(new Date(k.clock.t));
    execFileSync("sh", ["-c", "echo precious > f.txt"], { cwd: work.dir });
    git(work.dir, "checkout", "-q", "-b", `hatchery/rescue-${ts}`);
    git(work.dir, "add", "-A");
    git(work.dir, "commit", "-q", "-m", "rescue");
    const sha = git(work.dir, "rev-parse", "HEAD");

    const { result: r, output } = await captureConsole(() => reap(k.deps));
    const a = r!.actions[0];
    assert.equal(a.rule, "expired");
    const bundle = join(k.socketDir, A, "rescue", `${m.name}-${ts}.bundle`);
    assert.deepEqual(a.rescued, [bundle]);
    assert.ok(existsSync(bundle));
    assert.match(execFileSync("git", ["bundle", "list-heads", bundle], { encoding: "utf8" }), new RegExp(sha));
    assert.deepEqual(k.ledger.machine(m.name)!.rescued, a.rescued);
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "expired");

    const all = output + k.logs.join("\n");
    for (const secret of [HETZNER_TOKEN]) assert.ok(!all.includes(secret), secret);
  } finally {
    k.cleanup();
  }
});

test("reaper: unreachable machine is deleted without rescue", async () => {
  const k = makeKit({ ssh: { exec: (c) => (c.command.includes("hatchery/rescue-") ? { exitCode: 255, stderr: "no route" } : {}) } });
  try {
    const m = await machine(k);
    k.clock.t += 3 * HOUR;
    const r = await reap(k.deps);
    assert.equal(r.actions[0].done, true);
    assert.deepEqual(r.actions[0].rescued, []);
    assert.equal(k.ssh.calls.at(-1)!.connectTimeoutSec, 5);
    assert.equal(k.ledger.machine(m.name)!.destroyReason, "expired");
  } finally {
    k.cleanup();
  }
});
