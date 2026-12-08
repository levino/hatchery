import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LABEL, LimitError, RequestError } from "./types.ts";
import { stamp } from "./service.ts";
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();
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
    assert.deepEqual(offers.map((o) => o.type), ["cx22", "ccx23"]);
  } finally {
    k.cleanup();
  }
});

test("create: maxMachinesPerDrone and maxMachines", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 100, maxMachines: 3, maxMachinesPerDrone: 2, maxCores: 16, maxHours: 8, defaultHours: 1 } } });
  try {
    await k.svc.create(A, "r", { type: "cx22", reason: "1" });
    await k.svc.create(A, "r", { type: "cx22", reason: "2" });
    await rejectsStatus(k.svc.create(A, "r", { type: "cx22", reason: "3" }), 403, /maxMachinesPerDrone/);
    await k.svc.create(B, "rb", { type: "cx22", reason: "4" });
    await rejectsStatus(k.svc.create(B, "rb", { type: "cx22", reason: "5" }), 403, /maxMachines reached/);
  } finally {
    k.cleanup();
  }
});

test("create: parallel creates cannot jointly overshoot budget or maxMachines", async () => {
  const k = makeKit({ cfg: { limits: { dailyBudgetEur: 4, maxMachines: 6, maxMachinesPerDrone: 6, maxCores: 16, maxHours: 8, defaultHours: 2 } } });
  k.provider.createDelayMs = 30;
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => k.svc.create(i % 2 ? A : B, "r", { type: "ccx23", reason: `p${i}` })),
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
      Array.from({ length: 6 }, (_, i) => k2.svc.create(i % 2 ? A : B, "r", { type: "cx22", reason: `p${i}` })),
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
      k.svc.resize(B, "rb", machine.name, { type: "ccx23" }),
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

// --- resize (real git on the host side; workRemote maps machine IPs to local repos) ---

function resizeKit(opts: { failNew?: boolean } = {}) {
  let k!: ReturnType<typeof makeKit>;
  const remotes = new Map<string, string>();
  k = makeKit({
    ssh: {
      ready: (host) => !(opts.failNew && host !== "10.0.0.1"),
      exec: (c) => {
        if (c.command.includes("hatchery/rescue-")) return { stdout: `hatchery/rescue-${stamp(new Date(k.clock.t))}\n` };
        const m = c.command.match(/checkout -q '([^']+)'/);
        if (m) {
          git(remotes.get(c.host)!, "checkout", "-q", m[1]);
          return {};
        }
        return {};
      },
    },
    deps: { workRemote: (ip: string) => remotes.get(ip)! },
  });
  const oldRepo = join(k.dir, "old-work");
  const newRepo = join(k.dir, "new-work");
  for (const d of [oldRepo, newRepo]) {
    mkdirSync(d);
    git(d, "init", "-q", "-b", "main");
    git(d, "config", "receive.denyCurrentBranch", "updateInstead");
  }
  remotes.set("10.0.0.1", oldRepo);
  remotes.set("10.0.0.2", newRepo);
  return { k, oldRepo, newRepo };
}

test("resize: new machine first, work carried over via git, old one deleted", async () => {
  const { k, oldRepo, newRepo } = resizeKit();
  try {
    const { machine: old } = await k.svc.create(A, "r", { type: "cx22", reason: "small", agent: "a1" });
    const ts = stamp(new Date(k.clock.t));
    execFileSync("sh", ["-c", "echo hi > f.txt"], { cwd: oldRepo });
    git(oldRepo, "checkout", "-q", "-b", `hatchery/rescue-${ts}`);
    git(oldRepo, "add", "-A");
    git(oldRepo, "commit", "-q", "-m", "wip");
    const sha = git(oldRepo, "rev-parse", "HEAD");

    const r = await k.svc.resize(A, "r", old.name, { type: "ccx23" });
    assert.equal(r.machine.type, "ccx23");
    assert.equal(r.machine.agent, "a1");
    assert.equal(r.carriedBranch, `hatchery/resize-${ts}`);
    assert.equal(git(newRepo, "rev-parse", "HEAD"), sha);
    assert.equal(git(newRepo, "rev-parse", "--abbrev-ref", "HEAD"), `hatchery/resize-${ts}`);
    assert.equal(k.ledger.machine(old.name)!.destroyReason, "resize");
    assert.deepEqual(k.svc.list(A).machines.map((m) => m.name), [r.machine.name]);
  } finally {
    k.cleanup();
  }
});

test("resize: if the new machine fails, the old one is kept", async () => {
  const { k } = resizeKit({ failNew: true });
  try {
    const { machine: old } = await k.svc.create(A, "r", { type: "cx22", reason: "small" });
    await rejectsStatus(k.svc.resize(A, "r", old.name, { type: "ccx23" }), 504);
    assert.deepEqual(k.svc.list(A).machines.map((m) => m.name), [old.name]);
    assert.ok(k.provider.machines.has(k.ledger.machine(old.name)!.id));
  } finally {
    k.cleanup();
  }
});

test("resize: if the transfer fails, the new machine is deleted and the old one kept", async () => {
  const { k } = resizeKit(); // rescue branch does not exist in old-work -> fetch fails
  try {
    const { machine: old } = await k.svc.create(A, "r", { type: "cx22", reason: "small" });
    await rejectsStatus(k.svc.resize(A, "r", old.name, { type: "ccx23" }), 502, /is kept/);
    assert.deepEqual(k.svc.list(A).machines.map((m) => m.name), [old.name]);
    assert.equal(k.provider.machines.size, 1);
    assert.equal(k.ledger.state().machines.find((m) => m.name !== old.name)!.destroyReason, "resize-failed");
  } finally {
    k.cleanup();
  }
});
