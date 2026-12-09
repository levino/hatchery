import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { LABEL, LimitError, RequestError } from "./types.ts";
import { join } from "node:path";
import { HETZNER_TOKEN, captureConsole, makeKit, type Kit } from "./testkit.ts";
import { ComputeService } from "./service.ts";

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
    assert.deepEqual(offers.map((o) => o.type), ["cx22", "ccx23", "cx43", "cx53", "cpx51", "ccx33"]);
  } finally {
    k.cleanup();
  }
});

test("create: maxMachinesPerDrone and maxMachines", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 100, maxMachines: 3, maxMachinesPerDrone: 2, maxCores: 16, maxHours: 8, defaultHours: 1 } } });
  try {
    const m1 = (await k.svc.create(A, "r", { type: "cx22", reason: "1" })).machine;
    const m2 = (await k.svc.resize(A, "r", m1.name, { type: "cx22", reason: "2", override: true })).machine;
    await rejectsStatus(k.svc.resize(A, "r", m2.name, { type: "cx22", reason: "3", override: true }), 403, /maxMachinesPerDrone/);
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

function capacityError(status = 412, code = "resource_unavailable") {
  return Object.assign(new Error(`Hetzner POST /servers -> HTTP ${status} (${code}: error during placement)`), { status, code });
}

test("create: no capacity in the location -> next fallback location (same zone), recorded and noted", async () => {
  const k = makeKit();
  try {
    const orig = k.provider.create.bind(k.provider);
    k.provider.create = async (spec) => {
      if (spec.location === "nbg1") throw capacityError(503, "resource_unavailable");
      return orig(spec);
    };
    const r = await k.svc.create(A, "r", { type: "ccx23", reason: "x" });
    assert.equal(r.machine.ready, true);
    assert.equal(r.machine.location, "fsn1");
    assert.equal(r.machine.type, "ccx23");
    assert.match(r.note!, /ccx23 in nbg1: no capacity \(resource_unavailable\)\. Created in fsn1 instead/);
    assert.equal(k.ledger.machine(r.machine.name)!.location, "fsn1");
    assert.equal((await k.svc.listAll())[0].location, "fsn1");
  } finally {
    k.cleanup();
  }
});

test("create: default type sold out everywhere -> next type of the chain (each in every location first); a pinned type never falls back", async () => {
  const k = makeKit({ cfg: { defaultType: "cx53", fallbackTypes: ["cx22", "cpx51", "ccx33"] } });
  try {
    const orig = k.provider.create.bind(k.provider);
    const asked: string[] = [];
    k.provider.create = async (spec) => {
      asked.push(`${spec.type}@${spec.location}`);
      if (spec.type === "cx53" || spec.type === "cpx51") throw capacityError(412, "placement_error");
      return orig(spec);
    };
    await rejectsStatus(k.svc.create(A, "r", { type: "cx53", reason: "pinned" }), 503, /no capacity for cx53 right now \(tried: cx53 in nbg1: no capacity \(placement_error\); cx53 in fsn1.*hel1/);
    assert.equal(k.ledger.state().machines.length, 0);
    assert.equal(k.svc.budget().budgetLeftEur, 20);
    asked.length = 0;
    const r = await k.svc.create(A, "r", { reason: "default" });
    assert.equal(r.machine.type, "ccx33");
    assert.equal(r.machine.ramGb, 32);
    assert.deepEqual(asked, ["cx53@nbg1", "cx53@fsn1", "cx53@hel1", "cpx51@nbg1", "cpx51@fsn1", "cpx51@hel1", "ccx33@nbg1"], "cx22 (4 GB) is never tried");
    assert.match(r.note!, /^asked cx53, got ccx33 \(8 dedicated vCPU \/ 32 GB\) because cx53: no capacity in nbg1, fsn1, hel1/);
    assert.equal(r.machine.placementNote, r.note);
    // the ledger carries the fallback type's price/cores, not the default's
    assert.equal(k.ledger.machine(r.machine.name)!.eurPerHour, 0.12);
    assert.equal(k.ledger.machine(r.machine.name)!.cores, 8);
    // every refusal is logged with drone, agent, type, location and code
    assert.ok(k.logs.some((l) => l === `[compute] Hetzner refused cpx51 in hel1 [${A}] agent=agent: placement_error (capacity)`), k.logs.join("\n"));
  } finally {
    k.cleanup();
  }
});

test("create: default type over the project core limit -> next type of the chain; noted; a pinned type gets the 403", async () => {
  const k = makeKit({ cfg: { defaultType: "cx53", fallbackTypes: ["cpx51", "ccx33"] } });
  try {
    const orig = k.provider.create.bind(k.provider);
    let shared = 0;
    k.provider.create = async (spec) => {
      if (spec.type === "cx53" || spec.type === "cpx51") {
        shared++;
        throw Object.assign(new Error("Hetzner POST /servers -> HTTP 403 (resource_limit_exceeded: shared core limit exceeded)"), {
          status: 403,
          code: "resource_limit_exceeded",
        });
      }
      return orig(spec);
    };
    const r = await k.svc.create(A, "r", { reason: "default", agent: "lead" });
    assert.equal(r.machine.type, "ccx33");
    assert.equal(shared, 2, "one try per type: another location of the same project changes nothing");
    assert.match(r.note!, /^asked cx53, got ccx33 .* because cx53: project core limit \(resource_limit_exceeded\)/);
    assert.ok(k.logs.some((l) => l === `[compute] Hetzner refused cx53 in nbg1 [${A}] agent=lead: resource_limit_exceeded (limit): Hetzner POST /servers -> HTTP 403 (resource_limit_exceeded: shared core limit exceeded)`), k.logs.join("\n"));
    // both refused shared types are flagged from now on
    const o = await k.svc.offers();
    assert.deepEqual(o.providerLimits!.map((p) => [p.cpuType, p.refusedTypes]), [["shared", ["cx53", "cpx51"]]]);
    assert.ok(o.offers.find((x) => x.type === "cx53")!.overCoreLimit);
    assert.ok(o.offers.find((x) => x.type === "cpx51")!.overCoreLimit);
    assert.equal(o.offers.find((x) => x.type === "ccx33")!.overCoreLimit, undefined);
    // a caller-named type: 403 at once, no fallback
    await rejectsStatus(k.svc.create(B, "r", { type: "cx53", reason: "pinned" }), 403, /shared core limit reached for cx53 \(resource_limit_exceeded\).*overCoreLimit; don't retry it/s);
  } finally {
    k.cleanup();
  }
});

test("create: every type of the chain fails -> 403 naming each, never a smaller machine", async () => {
  const k = makeKit({ cfg: { defaultType: "cx53", fallbackTypes: ["cx43", "cpx51", "ccx33"] } });
  try {
    k.provider.create = async (spec) => {
      if (spec.type === "ccx33") throw Object.assign(new Error("dedicated core limit exceeded"), { status: 403, code: "resource_limit_exceeded" });
      throw capacityError(503, "resource_unavailable");
    };
    await rejectsStatus(
      k.svc.create(A, "r", { reason: "default" }),
      403,
      /No work machine could be created: cx53: no capacity in nbg1, fsn1, hel1; cpx51: no capacity in nbg1, fsn1, hel1; ccx33: project core limit \(resource_limit_exceeded\); cx43 skipped \(16 GB < 32 GB of cx53\)\. Nothing smaller than 32 GB/,
    );
    assert.equal(k.ledger.state().machines.length, 0);
    assert.equal(k.provider.created.length, 0);
    assert.equal(k.svc.budget().budgetLeftEur, 20, "no reservation left behind");
    assert.ok(k.logs.some((l) => l.startsWith(`[compute] no machine for [${A}] agent=agent: cx53: no capacity`)));
  } finally {
    k.cleanup();
  }
});

test("create: a location the type is not offered in is skipped; 'unsupported location' moves on too", async () => {
  const k = makeKit();
  try {
    const orig = k.provider.offers.bind(k.provider);
    k.provider.offers = async () => (await orig()).map((o) => ({ ...o, locations: ["nbg1", "hel1"] }));
    const create = k.provider.create.bind(k.provider);
    k.provider.create = async (spec) => {
      if (spec.location === "nbg1") throw Object.assign(new Error("unsupported location for server type"), { status: 422, code: "invalid_input" });
      return create(spec);
    };
    const r = await k.svc.create(A, "r", { type: "ccx23", reason: "x" });
    assert.equal(r.machine.location, "hel1");
    assert.deepEqual(k.provider.locations, ["hel1"], "fsn1 not tried (nbg1 threw before create() recorded it)");
  } finally {
    k.cleanup();
  }
});

test("create: project core limit -> 403 at once (no other location), limit learned, offers flag bigger types", async () => {
  const k = makeKit();
  try {
    // two foreign servers in the project use 6 shared cores
    for (const [id, cores] of [["900", 4], ["901", 2]] as const) {
      k.provider.machines.set(id, { id, name: `other-${id}`, ip: "1.1.1.1", status: "running", type: "cx33", createdAt: new Date(), labels: {}, cores, cpuType: "shared" });
    }
    let calls = 0;
    k.provider.create = async () => {
      calls++;
      throw Object.assign(new Error("Hetzner POST /servers -> HTTP 403 (resource_limit_exceeded: shared core limit exceeded)"), {
        status: 403,
        code: "resource_limit_exceeded",
      });
    };
    await rejectsStatus(
      k.svc.create(A, "r", { reason: "x" }),
      403,
      /Hetzner project shared core limit reached for cx43 \(resource_limit_exceeded\).*ask Levin to raise it in the Hetzner console.*In use now: 6 shared cores; this cx43 needs 8/s,
    );
    assert.equal(calls, 1, "no retry in other locations or types");
    assert.equal(k.ledger.state().machines.length, 0);
    const pl = k.ledger.providerLimit()!;
    assert.equal(pl.coresInUse, 6);
    assert.equal(pl.maxCores, 13);
    const o = await k.svc.offers();
    const flagged = o.offers.filter((x) => x.overCoreLimit).map((x) => x.type);
    assert.deepEqual(flagged, ["cx43", "cx53", "cpx51"], "shared types with more than 7 cores; dedicated ones unaffected");
    assert.equal(o.providerLimit!.headroomCores, 7);
    // server_limit_exceeded is a limit too
    k.provider.create = async () => {
      throw Object.assign(new Error("server limit exceeded"), { status: 403, code: "server_limit_exceeded" });
    };
    await rejectsStatus(k.svc.create(A, "r", { type: "cx22", reason: "x" }), 403, /project server limit reached for cx22 \(server_limit_exceeded\)/);
  } finally {
    k.cleanup();
  }
});

test("create: other provider errors are a 502 without retries", async () => {
  const k = makeKit();
  try {
    let calls = 0;
    k.provider.create = async () => {
      calls++;
      throw Object.assign(new Error("Hetzner POST /servers -> HTTP 503 (service_error: oops)"), { status: 503, code: "service_error" });
    };
    await rejectsStatus(k.svc.create(A, "r", { reason: "x" }), 502, /provider refused/);
    assert.equal(calls, 1);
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

test("create: force_new/override/from are gone (400 points to resize); create only ever hands out the one machine", async () => {
  const k = makeKit();
  try {
    const old = (await k.svc.create(A, "r1", { reason: "a" })).machine;
    for (const extra of [{ force_new: true }, { override: true }, { from: old.name }]) {
      await rejectsStatus(k.svc.create(A, "r1", { reason: "b", ...extra } as never), 400, /force_new\/override\/from are gone.*call resize/);
    }
    assert.equal((await k.svc.create(A, "r2", { reason: "c", type: "cx53" })).machine.name, old.name);
    assert.equal(k.provider.machines.size, 1);
  } finally {
    k.cleanup();
  }
});

test("resize: bigger machine becomes the work machine, the old one retires (not deleted)", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 20, maxMachines: 6, maxMachinesPerDrone: 2, maxCores: 16, maxHours: 12, defaultHours: 10 } } });
  try {
    const old = (await k.svc.create(A, "r", { reason: "small", agent: "a1" })).machine;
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
    assert.match(cmd, /\ncd '\/work\/tester-1' \|\| exit 1\nif \[ -f \.hatchery-env \]; then \. \.\/\.hatchery-env; fi\nprintf '%s\\n' 'tester-1' > \.hatchery-used 2>\/dev\/null \|\| true\nif \[ -x \/usr\/local\/bin\/hatchery-node \]; then __hn=\$\(\/usr\/local\/bin\/hatchery-node env\) && eval "\$__hn"; unset __hn; fi\nnpm test$/);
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

test("exec background: detached via setsid nohup, log under the folder, returns pid + log at once", async () => {
  const k = makeKit({ ssh: { exec: (c) => (/hatchery-bg-pid/.test(c.command) ? { stdout: "hatchery-bg-pid 4242\n" } : {}) } });
  try {
    const m = (await k.svc.create(A, "run-1", { reason: "x" })).machine;
    const r = await k.svc.exec(A, m.name, "pnpm dev --port $PORT_BASE", undefined, "lead", "run-1", { background: true, log_name: "dev" });
    assert.equal(r.exitCode, 0);
    assert.equal(r.pid, 4242);
    assert.equal(r.log, "/work/lead/.hatchery-logs/dev.log");
    assert.equal(r.stdout, "");
    assert.match(r.hint!, /kill -- -4242/);
    const cmd = k.ssh.calls.at(-1)!.command;
    assert.match(cmd, /hatchery-node env/, "the folder's node is on PATH for the background command too");
    assert.match(cmd, /setsid nohup sh -c 'pnpm dev --port \$PORT_BASE' >> '\/work\/lead\/\.hatchery-logs\/dev\.log' 2>&1 < \/dev\/null &/);
    // default log name, no folder
    const r2 = await k.svc.exec(A, m.name, "sleep 100", undefined, undefined, null, { background: true });
    assert.match(r2.log!, /^\/var\/log\/hatchery\/bg-2026-12-08T10-00-00-000Z\.log$/);
    await rejectsStatus(k.svc.exec(A, m.name, "x", undefined, undefined, null, { background: "yes" }), 400, /background must be a boolean/);
    await rejectsStatus(k.svc.exec(A, m.name, "x", undefined, undefined, null, { background: true, log_name: "../x" }), 400, /log_name/);
    await rejectsStatus(k.svc.exec(A, m.name, "x", undefined, undefined, null, { log_name: "dev" }), 400, /only with background/);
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

test("replace: resize needs a reason, and upgradeSuggested or override (403 explains); same type = replacement of a broken machine", async () => {
  const k = makeKit();
  try {
    const m = (await k.svc.create(A, "run-a", { reason: "build", agent: "s-aaaaaa" })).machine;
    assert.equal(k.svc.list(A).machines[0].createdBecause, "first work machine of the drone");
    k.clock.t += 30 * 60_000;
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx53", reason: " " }), 400, /resize needs a reason/);
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { reason: "" }), 400, /resize needs a reason/);
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx53", reason: "slow" }), 403, /does not show upgradeSuggested.*One machine per drone is the rule/);
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx22", reason: "smaller" }), 403, /upgradeSuggested.*resize to its own type cx43/s);
    await rejectsStatus(k.svc.resize(A, "run-a", m.name, { type: "cx53", reason: "x", override: "yes" as unknown as boolean }), 400, /override/);
    assert.equal(k.provider.created.length, 1);

    // override with a reason: created, the reason is logged and shown
    const o = await k.svc.resize(A, "run-b", m.name, { type: "cx22", reason: "isolated perf benchmark", override: true });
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
    assert.match(r.machine.createdBecause!, new RegExp(`^upgradeSuggested on ${o.machine.name}: cpu: load5 >= 8 cores for 50 min`));

    // a broken machine (disk full): resize without type = a fresh one of the same type, the reason is enough
    k.clock.t += 30 * 60_000;
    await k.svc.destroy(A, o.machine.name);
    const same = await k.svc.resize(A, "run-b", r.machine.name, { reason: "disk full, docker cannot start" });
    assert.equal(same.reused, false);
    assert.equal(same.machine.type, "cx53");
    assert.equal(same.machine.createdBecause, `replacement of ${r.machine.name} (same type cx53): disk full, docker cannot start`);
    assert.deepEqual(same.retiring, [r.machine.name]);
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
    const f = await k.svc.resize(A, "run-d", old.name, { reason: "same size please", override: true });
    assert.equal(f.reused, true);
    assert.equal(f.machine.name, a.machine.name);
    assert.equal(k.provider.created.length, 2);
    // all of them are recorded as users of the new machine
    assert.deepEqual(k.svc.list(A).machines[0].agents.sort(), ["s-aaaaaa", "s-bbbbbb"], "resize keeps the agent of the machine it came from");
  } finally {
    k.cleanup();
  }
});

test("parallel creates while the first machine is still booting -> one machine", async () => {
  const k = makeKit();
  k.provider.createDelayMs = 30;
  try {
    const rs = await Promise.all([
      k.svc.create(A, "run-a", { reason: "a" }),
      k.svc.create(A, "run-b", { reason: "b" }),
      k.svc.create(A, "run-c", { reason: "c", type: "cx53" }),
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

// --- booting machines (a create whose request / service died mid-boot) -------

/** A machine whose create went through but whose readiness probe never finished (service crashed). */
async function bootingRecord(k: Kit, name: string, drone = A, minutesAgo = 1) {
  const labels = { [LABEL.managed]: "true", [LABEL.host]: "testhost", [LABEL.drone]: drone };
  const created = await k.provider.create({ name, type: "cx43", image: "docker-ce", userData: "", labels });
  await k.deps.ssh.generateKeyPair(k.ledger.keysDir(), name);
  const at = k.clock.t - minutesAgo * 60_000;
  k.ledger.addMachine({
    id: created.id,
    name,
    provider: "hetzner",
    drone,
    agent: "lead",
    run: "run-0",
    type: "cx43",
    cores: 8,
    ramGb: 16,
    eurPerHour: 0.03,
    location: "nbg1",
    reason: "interrupted create",
    ip: created.ip,
    createdAt: new Date(at).toISOString(),
    expiresAt: new Date(at + 2 * 3_600_000).toISOString(),
    keyPath: join(k.ledger.keysDir(), name),
    createdBecause: "first work machine of the drone",
  });
  return created.id;
}

async function until(fn: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  return fn();
}

test("booting: list shows it; create after a restart waits for it and returns it (reused), no second machine", async () => {
  const k = makeKit({ deps: { resumeMinSec: 1 } });
  try {
    await bootingRecord(k, "hc-alpha-boot1");
    const svc = new ComputeService(k.deps); // the restarted service
    const l = svc.list(A).machines[0];
    assert.equal(l.state, "booting");
    assert.equal(l.ready, false);
    assert.equal(l.active, false);
    assert.equal(l.bootingSec, 60);
    const r = await svc.create(A, "run-1", { reason: "again" });
    assert.equal(r.reused, true);
    assert.equal(r.machine.name, "hc-alpha-boot1");
    assert.equal(r.machine.state, "ready");
    assert.equal(r.machine.active, true);
    assert.match(r.note!, /still booting; waited until it was ready/);
    assert.equal(k.provider.created.length, 1, "no new machine");
    assert.equal(svc.list(A).machines.filter((m) => m.retiring).length, 0);
  } finally {
    k.cleanup();
  }
});

test("booting: resumeBooting finishes the probe in the background; resize waits for a booting machine too", async () => {
  const k = makeKit({ deps: { resumeMinSec: 1 } });
  try {
    const id = await bootingRecord(k, "hc-alpha-boot2");
    const svc = new ComputeService(k.deps);
    assert.equal(svc.resumeBooting(), 1);
    assert.ok(await until(() => !!k.ledger.machine(id)!.readyAt), "marked ready without any request");
    assert.equal(svc.resumeBooting(), 0);

    await bootingRecord(k, "hc-alpha-boot3", B);
    const svc2 = new ComputeService(k.deps);
    const r = await svc2.resize(B, "run-b", "hc-alpha-boot3", { type: "cx53", reason: "bigger", override: true });
    assert.equal(r.reused, true);
    assert.equal(r.machine.name, "hc-alpha-boot3");
  } finally {
    k.cleanup();
  }
});

test("booting: an older machine that turns out ready after a newer one exists retires itself", async () => {
  const k = makeKit({ deps: { resumeMinSec: 1 } });
  try {
    const newer = (await k.svc.create(A, "run-1", { reason: "second create" })).machine;
    const oldId = await bootingRecord(k, "hc-alpha-old", A, 5);
    const svc = new ComputeService(k.deps);
    svc.resumeBooting();
    assert.ok(await until(() => !!k.ledger.machine(oldId)!.readyAt));
    assert.equal(k.ledger.machine(oldId)!.retiring, true);
    const l = svc.list(A).machines;
    assert.equal(l.find((m) => m.active)!.name, newer.name);
    assert.equal(l.find((m) => m.name === "hc-alpha-old")!.state, "retiring");
  } finally {
    k.cleanup();
  }
});

test("booting: the probe outlives the request; a failed resumed probe leaves the machine to the reaper", async () => {
  let up = false;
  const k = makeKit({ ssh: { ready: () => up }, deps: { resumeMinSec: 0.01 } });
  try {
    const id = await bootingRecord(k, "hc-alpha-slow");
    const svc = new ComputeService(k.deps);
    svc.resumeBooting();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(k.ledger.machine(id)!.destroyedAt, undefined, "not deleted by a resumed probe");
    up = true;
    const r = await svc.create(A, "run-1", { reason: "x" });
    assert.equal(r.machine.name, "hc-alpha-slow");
    assert.equal(r.reused, true);
  } finally {
    k.cleanup();
  }
});
