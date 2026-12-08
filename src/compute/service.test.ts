import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { LABEL, LimitError, RequestError } from "./types.ts";
import { HETZNER_TOKEN, captureConsole, makeKit } from "./testkit.ts";

const A = "hatchery-org-alpha";
const B = "hatchery-org-beta";

async function rejectsStatus(p: Promise<unknown>, status: number, re?: RegExp) {
  await assert.rejects(p, (err: unknown) => {
    if (status === 403) assert.ok(err instanceof LimitError, `expected LimitError, got ${String(err)}`);
    else {
      assert.ok(err instanceof RequestError, `expected RequestError, got ${String(err)}`);
      assert.equal(err.status, status, err.message);
    }
    if (re) assert.match((err as Error).message, re);
    return true;
  });
}

test("create: ready machine with key, ssh command, labels and ledger record", async () => {
  const k = makeKit();
  try {
    const { machine } = await k.svc.create(A, "run-1", { type: "ccx23", reason: "tests", agent: "sub-1" });
    assert.match(machine.name, /^hc-orgalp-[a-z0-9]{8}$/);
    assert.equal(machine.ip, "10.0.0.1");
    assert.equal(machine.ready, true);
    assert.equal(machine.cores, 4);
    assert.equal(machine.ramGb, 16);
    assert.equal(machine.sshUser, "root");
    assert.match(machine.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.match(machine.sshCommand, /root@10\.0\.0\.1$/);
    assert.equal(machine.dockerHost, "ssh://root@10.0.0.1");
    assert.equal(machine.costEur, 1);
    assert.equal(machine.expiresAt, "2026-12-08T12:00:00.000Z");

    const spec = k.provider.created[0];
    assert.equal(spec.labels[LABEL.managed], "true");
    assert.equal(spec.labels[LABEL.drone], A);
    assert.equal(spec.labels[LABEL.agent], "sub-1");
    assert.equal(spec.labels[LABEL.run], "run-1");
    assert.equal(spec.labels[LABEL.host], "testhost");
    assert.equal(spec.labels[LABEL.expires], String(Date.parse("2026-12-08T12:00:00Z") / 1000));
    assert.match(spec.userData, /ssh-ed25519 AAAA/);

    const rec = k.ledger.machine(machine.name)!;
    assert.ok(rec.readyAt);
    assert.equal(rec.drone, A);
    assert.ok(existsSync(rec.keyPath));
  } finally {
    k.cleanup();
  }
});

test("create: validates type and reason, enforces maxCores and maxHours", async () => {
  const k = makeKit();
  try {
    await rejectsStatus(k.svc.create(A, "r", { type: "nope", reason: "x" }), 400, /unknown machine type/);
    await rejectsStatus(k.svc.create(A, "r", { type: "ccx23", reason: " " }), 400, /reason/);
    await rejectsStatus(k.svc.create(A, "r", { type: "ccx63", reason: "x" }), 403, /maxCores/);
    await rejectsStatus(k.svc.create(A, "r", { type: "ccx23", reason: "x", max_hours: 9 }), 403, /maxHours/);
    assert.equal(k.provider.created.length, 0);
    const { offers } = await k.svc.offers();
    assert.deepEqual(offers.map((o) => o.type), ["cx22", "ccx23", "cx43", "cx53"]);
  } finally {
    k.cleanup();
  }
});

test("create: maxMachinesPerDrone and maxMachines", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 100, maxMachines: 3, maxMachinesPerDrone: 2, maxCores: 16, maxHours: 8, defaultHours: 1 } } });
  try {
    const m1 = (await k.svc.create(A, "r", { type: "cx22", reason: "1" })).machine;
    const m2 = (await k.svc.create(A, "r", { type: "cx22", reason: "2", force_new: true, override: true, from: m1.name })).machine;
    await rejectsStatus(k.svc.create(A, "r", { type: "cx22", reason: "3", force_new: true, override: true, from: m2.name }), 403, /maxMachinesPerDrone/);
    await k.svc.create(B, "rb", { type: "cx22", reason: "4" });
    await rejectsStatus(k.svc.create("hatchery-org-gamma", "rc", { type: "cx22", reason: "5" }), 403, /maxMachines reached/);
  } finally {
    k.cleanup();
  }
});

test("create: parallel creates cannot jointly overshoot budget or maxMachines", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 4, maxMachines: 6, maxMachinesPerDrone: 6, maxCores: 16, maxHours: 8, defaultHours: 2 } } });
  k.provider.createDelayMs = 30;
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => k.svc.create(`hatchery-org-d${i}`, `r${i}`, { type: "ccx23", reason: `p${i}` })),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    assert.equal(ok.length, 2);
    assert.equal(refused.length, 3);
    for (const r of refused) assert.ok((r as PromiseRejectedResult).reason instanceof LimitError);
    assert.equal(k.provider.created.length, 2);
  } finally {
    k.cleanup();
  }

  const k2 = makeKit({ cfg: { limits: { dailyBudgetEur: 100, maxMachines: 3, maxMachinesPerDrone: 3, maxCores: 16, maxHours: 8, defaultHours: 1 } } });
  k2.provider.createDelayMs = 30;
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => k2.svc.create(`hatchery-org-d${i}`, `r${i}`, { type: "cx22", reason: `p${i}` })),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
    assert.equal(k2.provider.machines.size, 3);
  } finally {
    k2.cleanup();
  }
});

test("create: a failed provider create frees the reservation", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 2, maxMachines: 6, maxMachinesPerDrone: 6, maxCores: 16, maxHours: 8, defaultHours: 2 } } });
  try {
    k.provider.failCreate = new Error(`HTTP 500 boom Bearer ${HETZNER_TOKEN}`);
    const { error, output } = await captureConsole(() => k.svc.create(A, "r", { type: "ccx23", reason: "x" }));
    assert.ok(error instanceof RequestError && error.status === 502);
    assert.ok(!error.message.includes(HETZNER_TOKEN), error.message);
    assert.ok(!output.includes(HETZNER_TOKEN));
    assert.equal(k.ledger.state().machines.length, 0);
    k.provider.failCreate = null;
    await k.svc.create(A, "r", { type: "ccx23", reason: "x" });
  } finally {
    k.cleanup();
  }
});

function capacityError() {
  return Object.assign(new Error("Hetzner POST /servers -> HTTP 412 (resource_unavailable: error during placement)"), {
    status: 412,
    code: "resource_unavailable",
  });
}

test("create: provider without capacity (412) is retried once", async () => {
  const k = makeKit({ deps: { capacityRetryMs: 5 } });
  try {
    const orig = k.provider.create.bind(k.provider);
    let n = 0;
    k.provider.create = async (spec) => {
      if (++n === 1) throw capacityError();
      return orig(spec);
    };
    const { machine } = await k.svc.create(A, "r", { type: "ccx23", reason: "x" });
    assert.equal(n, 2);
    assert.equal(machine.ready, true);
  } finally {
    k.cleanup();
  }
});

test("create: persistent 412 fails with 503 naming type and location; nothing left behind", async () => {
  const k = makeKit({ deps: { capacityRetryMs: 5 } });
  try {
    let n = 0;
    k.provider.create = async () => {
      n++;
      throw capacityError();
    };
    await rejectsStatus(
      k.svc.create(A, "r", { type: "ccx23", reason: "x" }),
      503,
      /Hetzner has no capacity for ccx23 in nbg1 right now — pick another type from offers/,
    );
    assert.equal(n, 2);
    assert.equal(k.ledger.state().machines.length, 0);
    assert.deepEqual(existsSync(k.ledger.keysDir()) ? readdirSync(k.ledger.keysDir()) : [], []);
    // the reservation was released: the full budget is available again
    assert.equal(k.svc.budget().budgetLeftEur, 20);
  } finally {
    k.cleanup();
  }
});

test("safety: unrelated servers in the provider project are never listed or destroyed", async () => {
  const k = makeKit();
  try {
    const old = new Date(k.clock.t - 48 * 3_600_000);
    const base = { status: "running", type: "cx22", ip: "10.9.9.9", createdAt: old };
    k.provider.machines.set("1", { ...base, id: "1", name: "prod-db", labels: {} });
    k.provider.machines.set("2", { ...base, id: "2", name: "hc-lookalike", labels: { [LABEL.managed]: "true" } });
    k.provider.machines.set("3", { ...base, id: "3", name: "hc-other-host", labels: { [LABEL.managed]: "true", [LABEL.host]: "elsewhere" } });
    // A provider that ignores the label selector must not change anything.
    const all = () => [...k.provider.machines.values()];
    k.provider.list = async () => all();

    const mine = (await k.svc.create(A, "r", { type: "cx22", reason: "x" })).machine;
    assert.deepEqual((await k.svc.listAll({ all: true })).map((r) => r.name), [mine.name]);
    for (const n of ["prod-db", "1", "hc-lookalike", "2", "hc-other-host", "3"]) {
      await rejectsStatus(k.svc.destroyAny(n), 404);
    }
    // A ledger record pointing at a foreign id (corrupt ledger) closes, but never deletes it.
    k.ledger.addMachine({ ...k.ledger.machine(mine.name)!, id: "1", name: "hc-bogus" });
    await k.svc.destroyAny("hc-bogus");
    assert.equal(k.ledger.machine("hc-bogus")!.destroyReason, "manual");
    assert.deepEqual(k.provider.destroyed, []);
    await k.svc.destroy(A, mine.name);
    assert.deepEqual(k.provider.destroyed, [k.ledger.machine(mine.name)!.id]);
    assert.ok(k.provider.machines.has("1") && k.provider.machines.has("2") && k.provider.machines.has("3"));
  } finally {
    k.cleanup();
  }
});

test("create: waits for a late IP", async () => {
  const k = makeKit();
  k.provider.ipAfterLists = 3;
  try {
    const { machine } = await k.svc.create(A, "r", { type: "cx22", reason: "x" });
    assert.equal(machine.ip, "10.0.0.1");
    assert.equal(k.ledger.machine(machine.name)!.ip, "10.0.0.1");
  } finally {
    k.cleanup();
  }
});

test("create: boot timeout deletes the machine and its key", async () => {
  const k = makeKit({ ssh: { ready: () => false } });
  try {
    await rejectsStatus(k.svc.create(A, "r", { type: "cx22", reason: "x" }), 504, /did not become ready/);
    assert.equal(k.provider.machines.size, 0);
    const [rec] = k.ledger.state().machines;
    assert.equal(rec.destroyReason, "boot-timeout");
    assert.ok(rec.destroyedAt);
    assert.equal(existsSync(rec.keyPath), false);
    assert.equal(k.ledger.live().length, 0);
  } finally {
    k.cleanup();
  }
});

test("drone isolation: other drones' machines are invisible and untouchable", async () => {
  const k = makeKit();
  try {
    const { machine } = await k.svc.create(A, "r", { type: "cx22", reason: "x" });
    assert.equal(k.svc.list(B).machines.length, 0);
    assert.equal(k.svc.list(A).machines.length, 1);
    for (const p of [
      k.svc.destroy(B, machine.name),
      k.svc.exec(B, machine.name, "id"),
      k.svc.resize(B, "rb", machine.name, { type: "ccx23", reason: "x" }),
    ]) {
      await assert.rejects(p, (err: unknown) => {
        assert.ok(err instanceof RequestError && err.status === 404);
        assert.ok(!err.message.includes(A));
        return true;
      });
    }
    assert.equal(k.provider.machines.size, 1);
  } finally {
    k.cleanup();
  }
});

test("destroy: provider delete, ledger reason, keys removed, cost returned", async () => {
  const k = makeKit();
  try {
    const { machine } = await k.svc.create(A, "r", { type: "ccx23", reason: "x" });
    const rec = k.ledger.machine(machine.name)!;
    k.clock.t += 90 * 60_000;
    const r = await k.svc.destroy(A, machine.name);
    assert.deepEqual(r, { ok: true, costEur: 2 });
    assert.equal(k.provider.machines.size, 0);
    const after = k.ledger.machine(machine.name)!;
    assert.equal(after.destroyReason, "agent");
    assert.equal(existsSync(rec.keyPath), false);
    await rejectsStatus(k.svc.destroy(A, machine.name), 404);
  } finally {
    k.cleanup();
  }
});

test("exec: default and max timeout", async () => {
  const k = makeKit({ ssh: { exec: () => ({ exitCode: 3, stdout: "out", stderr: "err" }) } });
  try {
    const { machine } = await k.svc.create(A, "r", { type: "cx22", reason: "x" });
    assert.deepEqual(await k.svc.exec(A, machine.name, "make test"), { exitCode: 3, stdout: "out", stderr: "err" });
    const call = k.ssh.calls.at(-1)!;
    assert.equal(call.command, "make test");
    assert.equal(call.timeoutSec, 600);
    await k.svc.exec(A, machine.name, "x", 3600);
    assert.equal(k.ssh.calls.at(-1)!.timeoutSec, 3600);
    await rejectsStatus(k.svc.exec(A, machine.name, "x", 3601), 400);
    await rejectsStatus(k.svc.exec(A, machine.name, ""), 400);
  } finally {
    k.cleanup();
  }
});

test("heartbeat: a run id belongs to one drone", () => {
  const k = makeKit();
  try {
    assert.deepEqual(k.svc.heartbeat("run-1", A), { ok: true });
    assert.throws(() => k.svc.heartbeat("run-1", B), (e: unknown) => e instanceof RequestError && e.status === 409);
    assert.throws(() => k.svc.heartbeat("bad run", A), (e: unknown) => e instanceof RequestError && e.status === 400);
    assert.ok(k.ledger.runAlive("run-1", 900, new Date(k.clock.t)));
  } finally {
    k.cleanup();
  }
});

test("hostStatus and status report budget without secrets", async () => {
  const k = makeKit();
  try {
    await k.svc.create(A, "r", { type: "ccx23", reason: "x" });
    const s = await k.svc.hostStatus(A);
    assert.equal(s.liveMachines, 1);
    assert.equal(s.runningDrones, 2);
    assert.equal(s.spentTodayEur, 1);
    assert.equal(s.budgetLeftEur, 18);
    assert.ok(s.cores > 0 && s.freeCores >= 0 && s.diskTotalGb > 0);
    const st = JSON.stringify(k.svc.status());
    assert.ok(!st.includes(HETZNER_TOKEN));
  } finally {
    k.cleanup();
  }
});

// --- one shared work machine per drone ---------------------------------------

test("create: default type, then the drone's machine is reused by other agents", async () => {
  const k = makeKit();
  try {
    const first = await k.svc.create(A, "run-lead", { reason: "build", agent: "lead" });
    assert.equal(first.reused, false);
    assert.equal(first.machine.type, "cx43");
    assert.equal(first.machine.cores, 8);
    const second = await k.svc.create(A, "run-tester", { reason: "tests", agent: "tester", type: "ccx23", max_hours: 1 });
    assert.equal(second.reused, true);
    assert.equal(second.machine.name, first.machine.name);
    assert.equal(second.machine.type, "cx43");
    assert.match(second.note!, /\/work\/<agent>/);
    assert.match(second.note!, /You asked for ccx23, it is cx43/);
    assert.equal(k.provider.created.length, 1);
    assert.deepEqual(second.machine.agents.sort(), ["lead", "tester"]);
    // Another drone gets its own machine.
    const other = await k.svc.create(B, "run-b", { reason: "x" });
    assert.equal(other.reused, false);
    assert.notEqual(other.machine.name, first.machine.name);
  } finally {
    k.cleanup();
  }
});

test("create: parallel creates of one drone share one machine", async () => {
  const k = makeKit();
  k.provider.createDelayMs = 30;
  try {
    const rs = await Promise.all([1, 2, 3].map((i) => k.svc.create(A, `run-${i}`, { reason: `r${i}`, agent: `a${i}` })));
    assert.equal(k.provider.created.length, 1);
    assert.equal(new Set(rs.map((r) => r.machine.name)).size, 1);
    assert.deepEqual(rs.map((r) => r.reused).sort(), [false, true, true]);
  } finally {
    k.cleanup();
  }
});

test("create: an unknown default type is a 400 that says so", async () => {
  const k = makeKit({ cfg: { defaultType: "cx99" } });
  try {
    await rejectsStatus(k.svc.create(A, "r", { reason: "x" }), 400, /default type cx99 \(compute\.defaultType\)/);
  } finally {
    k.cleanup();
  }
});

test("create force_new: new work machine, the old one retires and is no longer handed out", async () => {
  const k = makeKit();
  try {
    const old = (await k.svc.create(A, "r1", { reason: "a" })).machine;
    k.clock.t += 60_000;
    const fresh = await k.svc.create(A, "r1", { reason: "b", force_new: true, override: true, from: old.name });
    assert.equal(fresh.reused, false);
    assert.notEqual(fresh.machine.name, old.name);
    assert.equal(k.ledger.machine(old.name)!.retiring, true);
    assert.equal(k.ledger.machine(fresh.machine.name)!.retiring, undefined);
    assert.deepEqual(k.svc.list(A).machines.map((m) => [m.name, m.retiring]), [[fresh.machine.name, false], [old.name, true]]);
    const again = await k.svc.create(A, "r2", { reason: "c" });
    assert.equal(again.machine.name, fresh.machine.name);
    assert.equal(k.provider.machines.size, 2, "the old machine is not deleted");
    assert.ok(k.logs.some((l) => l.startsWith("Worker retires.") && l.includes(old.name)));
    await rejectsStatus(k.svc.create(A, "r1", { reason: "x", force_new: "yes" as unknown as boolean }), 400, /force_new/);
  } finally {
    k.cleanup();
  }
});

test("resize: bigger machine becomes the work machine, the old one retires (not deleted)", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 20, maxMachines: 6, maxMachinesPerDrone: 2, maxCores: 16, maxHours: 12, defaultHours: 10 } } });
  try {
    const old = (await k.svc.create(A, "r", { reason: "small", agent: "a1" })).machine;
    await rejectsStatus(k.svc.resize(A, "r", old.name, { type: "cx43", reason: "x" }), 400, /already is a cx43/);
    const r = await k.svc.resize(A, "r", old.name, { type: "cx53", reason: "load at limit", override: true });
    assert.equal(r.machine.type, "cx53");
    assert.equal(r.machine.agent, "a1");
    assert.deepEqual(r.retiring, [old.name]);
    assert.match(r.note, /push your branches/);
    assert.equal(k.provider.machines.size, 2);
    assert.equal(k.ledger.machine(old.name)!.destroyedAt, undefined);
    assert.equal(k.ledger.machine(old.name)!.retiring, true);
    assert.equal(r.machine.expiresAt, new Date(k.clock.t + 10 * 3_600_000).toISOString());
    assert.equal((await k.svc.create(A, "r9", { reason: "x" })).machine.name, r.machine.name);
    // old + new = maxMachinesPerDrone: no third machine until the old one is gone
    await rejectsStatus(k.svc.resize(A, "r", r.machine.name, { type: "ccx23", reason: "x", override: true }), 403, /maxMachinesPerDrone/);
    // exec still works on the retiring machine (agents move their work)
    await k.svc.exec(A, old.name, "git -C /work/a1 log -1");
  } finally {
    k.cleanup();
  }
});

test("resize: if the new machine fails, the old one stays the work machine", async () => {
  const k = makeKit({ ssh: { ready: (host) => host === "10.0.0.1" } });
  try {
    const old = (await k.svc.create(A, "r", { reason: "small" })).machine;
    await rejectsStatus(k.svc.resize(A, "r", old.name, { type: "cx53", reason: "x", override: true }), 504);
    assert.deepEqual(k.svc.list(A).machines.map((m) => [m.name, m.retiring]), [[old.name, false]]);
  } finally {
    k.cleanup();
  }
});

test("exec: workdir runs in /work/<workdir>, created by hatchery-workdir; counts as use", async () => {
  const k = makeKit();
  try {
    const m = (await k.svc.create(A, "run-1", { reason: "x", agent: "lead" })).machine;
    k.clock.t += 25 * 60_000;
    assert.equal(k.svc.list(A).machines[0].idleMinutes, 25);
    await k.svc.exec(A, m.name, "npm test", undefined, "tester-1", "run-2");
    const cmd = k.ssh.calls.at(-1)!.command;
    assert.match(cmd, /^if \[ ! -f '\/work\/tester-1\/\.hatchery-env' \] && .*\/usr\/local\/bin\/hatchery-workdir 'tester-1'/);
    assert.match(cmd, /\ncd '\/work\/tester-1' \|\| exit 1\nif \[ -f \.hatchery-env \]; then \. \.\/\.hatchery-env; fi\nnpm test$/);
    const v = k.svc.list(A).machines[0];
    assert.equal(v.idleMinutes, 0);
    assert.deepEqual(v.agents.sort(), ["tester-1"]); // lead's create was 25 min ago
    for (const bad of ["../x", ".git", "a/b", "-rf", "x".repeat(65), ""]) {
      await rejectsStatus(k.svc.exec(A, m.name, "true", undefined, bad), 400, /workdir/);
    }
    await k.svc.exec(A, m.name, "uptime");
    assert.equal(k.ssh.calls.at(-1)!.command, "uptime");
  } finally {
    k.cleanup();
  }
});

test("list/host_status: billing hour and idle view", async () => {
  const k = makeKit();
  try {
    const m = (await k.svc.create(A, "r", { reason: "x" })).machine;
    assert.equal(m.paidUntil, "2026-12-08T11:00:00.000Z");
    assert.equal(m.minutesLeftInPaidHour, 60);
    assert.equal(m.idleMinutes, 0);
    assert.equal(m.load1, null);
    assert.equal(m.upgradeSuggested, false);
    k.clock.t += 70 * 60_000;
    const v = k.svc.list(A).machines[0];
    assert.equal(v.paidUntil, "2026-12-08T12:00:00.000Z");
    assert.equal(v.minutesLeftInPaidHour, 50);
    assert.equal(v.idleMinutes, 70);
    const hs = await k.svc.hostStatus(A);
    assert.deepEqual(hs.machines.map((x) => [x.name, x.idleMinutes, x.retiring]), [[m.name, 70, false]]);
    assert.ok(!JSON.stringify(hs).includes("PRIVATE KEY"));
    assert.deepEqual((await k.svc.hostStatus(B)).machines, []);
  } finally {
    k.cleanup();
  }
});

// --- several orchestrators, one machine ----------------------------------------

/** Load samples that make `name` show upgradeSuggested (load5 >= cores for 50 min). */
function atLimit(k: ReturnType<typeof makeKit>, name: string) {
  const id = k.ledger.machine(name)!.id;
  k.ledger.modifyMachine(id, (m) => {
    m.samples = Array.from({ length: 10 }, (_, i) => ({
      at: new Date(k.clock.t - (45 - i * 5) * 60_000).toISOString(),
      load1: 9, load5: 9, load15: 9, cores: 8, memUsedPct: 50, sshSessions: 1, oomKills: 0,
    }));
  });
}

test("replace: force_new/resize need a reason, and upgradeSuggested or override (403 explains)", async () => {
  const k = makeKit();
  try {
    const m = (await k.svc.create(A, "run-a", { reason: "build", agent: "s-aaaaaa" })).machine;
    assert.equal(k.svc.list(A).machines[0].createdBecause, "first work machine of the drone");
    k.clock.t += 30 * 60_000;
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx53", reason: " " }), 400, /resize needs a reason/);
    await rejectsStatus(k.svc.create(A, "run-a", { reason: "", force_new: true, from: m.name }), 400, /needs a reason/);
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx53", reason: "slow" }), 403, /does not show upgradeSuggested.*One machine per drone is the rule/);
    await rejectsStatus(k.svc.create(A, "run-a", { reason: "mine", force_new: true, from: m.name }), 403, /upgradeSuggested/);
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx53", reason: "x", override: "yes" as unknown as boolean }), 400, /override/);
    assert.equal(k.provider.created.length, 1);

    // override with a reason: created, the reason is logged and shown
    const o = await k.svc.create(A, "run-b", { reason: "isolated perf benchmark", force_new: true, override: true, from: m.name });
    assert.equal(o.reused, false);
    assert.equal(o.machine.createdBecause, "override: isolated perf benchmark");
    assert.equal(k.ledger.machine(o.machine.name)!.createdBecause, "override: isolated perf benchmark");
    assert.ok(k.logs.some((l) => l.includes(o.machine.name) && l.includes("because: override: isolated perf benchmark")));
    assert.deepEqual(k.svc.list(A).machines.map((x) => [x.name, x.active, x.createdBecause]), [
      [o.machine.name, true, "override: isolated perf benchmark"],
      [m.name, false, "first work machine of the drone"],
    ]);

    // upgradeSuggested: no override needed
    k.clock.t += 60 * 60_000;
    atLimit(k, o.machine.name);
    assert.equal(k.svc.list(A).machines[0].upgradeSuggested, true);
    await k.svc.destroy(A, m.name);
    const r = await k.svc.resize(A, "run-b", o.machine.name, { type: "cx53", reason: "cargo build at limit" });
    assert.equal(r.reused, false);
    assert.match(r.machine.createdBecause!, new RegExp(`^upgradeSuggested on ${o.machine.name}: load5 >= 8 cores for 50 min`));
  } finally {
    k.cleanup();
  }
});

test("replace race: two orchestrators resize at once -> one new machine, the other gets it (reused)", async () => {
  const k = makeKit();
  k.provider.createDelayMs = 30;
  try {
    const old = (await k.svc.create(A, "run-a", { reason: "build", agent: "s-aaaaaa" })).machine;
    k.clock.t += 60 * 60_000;
    atLimit(k, old.name);
    const [a, b] = await Promise.all([
      k.svc.resize(A, "run-a", old.name, { type: "cx53", reason: "a: at limit", agent: "s-aaaaaa" }),
      k.svc.resize(A, "run-b", old.name, { type: "cx53", reason: "b: at limit", agent: "s-bbbbbb" }),
    ]);
    assert.equal(k.provider.created.length, 2, "old + exactly one new");
    assert.equal(a.machine.name, b.machine.name);
    assert.deepEqual([a.reused, b.reused].sort(), [false, true]);
    const second = a.reused ? a : b;
    assert.match(second.note, /Not created: another agent of this drone is already creating/);
    assert.deepEqual(second.retiring, [old.name]);

    // later: the second one still holds the old view (from = old) -> gets the new machine, no third
    const c = await k.svc.resize(A, "run-c", old.name, { type: "cx53", reason: "c" });
    assert.equal(c.reused, true);
    assert.equal(c.machine.name, a.machine.name);
    assert.match(c.note, new RegExp(`${old.name} was already replaced: ${a.machine.name} \\(cx53\\)`));
    const f = await k.svc.create(A, "run-c", { reason: "c", force_new: true, from: old.name, override: true });
    assert.equal(f.reused, true);
    assert.equal(f.machine.name, a.machine.name);
    // force_new without from, right after a new machine appeared: reused too
    const g = await k.svc.create(A, "run-d", { reason: "d", force_new: true, override: true });
    assert.equal(g.reused, true);
    assert.match(g.note!, /created only 0 min ago/);
    assert.equal(k.provider.created.length, 2);
    // all of them are recorded as users of the new machine
    assert.deepEqual(k.svc.list(A).machines[0].agents.sort(), ["run-run-d", "s-aaaaaa", "s-bbbbbb"]);
  } finally {
    k.cleanup();
  }
});

test("replace race: parallel force_new while the first machine is still booting -> one machine", async () => {
  const k = makeKit();
  k.provider.createDelayMs = 30;
  try {
    const rs = await Promise.all([
      k.svc.create(A, "run-a", { reason: "a" }),
      k.svc.create(A, "run-b", { reason: "b", force_new: true, override: true }),
      k.svc.create(A, "run-c", { reason: "c", force_new: true, override: true }),
    ]);
    assert.equal(k.provider.created.length, 1);
    assert.equal(new Set(rs.map((r) => r.machine.name)).size, 1);
  } finally {
    k.cleanup();
  }
});

test("handover: exec/list/host_status on a retiring machine carry a notice naming the new one", async () => {
  const k = makeKit();
  try {
    const old = (await k.svc.create(A, "run-a", { reason: "build" })).machine;
    assert.equal(old.active, true);
    assert.equal(old.notice, undefined);
    k.clock.t += 20 * 60_000;
    const r = await k.svc.resize(A, "run-a", old.name, { type: "cx53", reason: "x", override: true });
    const e = await k.svc.exec(A, old.name, "git -C /work/lead log -1", undefined, "lead", "run-b");
    assert.equal(e.exitCode, 0);
    assert.equal(e.replacedBy, r.machine.name);
    assert.match(e.notice!, new RegExp(`^This machine is retiring; the drone's machine is now ${r.machine.name} \\(cx53\\)\\. Push your branch to it`));
    assert.match(e.notice!, /hatchery-workdir <agent>/);
    assert.match(e.notice!, /start them again/);
    const fresh = await k.svc.exec(A, r.machine.name, "true");
    assert.equal(fresh.notice, undefined);
    const l = k.svc.list(A).machines;
    assert.deepEqual(l.map((m) => [m.name, m.active, m.retiring, !!m.notice]), [
      [r.machine.name, true, false, false],
      [old.name, false, true, true],
    ]);
    assert.equal(l[1].replacedBy, r.machine.name);
    const hs = await k.svc.hostStatus(A);
    assert.equal(hs.machines[1].replacedBy, r.machine.name);
    // the new machine is gone too: the notice says there is none
    await k.svc.destroy(A, r.machine.name);
    assert.match((await k.svc.exec(A, old.name, "true")).notice!, /no active work machine/);
  } finally {
    k.cleanup();
  }
});
