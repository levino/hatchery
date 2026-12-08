import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { RequestError } from "./types.ts";
import type { MachineRecord } from "./types.ts";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "ledger-test-"));
}

function withLedger(fn: (l: Ledger, dir: string) => void): void {
  const root = tmp();
  const dir = join(root, "_compute");
  try {
    fn(new Ledger(dir), dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

let seq = 0;
function rec(o: Partial<MachineRecord> = {}): MachineRecord {
  seq++;
  return {
    id: String(1000 + seq),
    name: `hc-x-${seq}`,
    provider: "hetzner",
    drone: "d1",
    agent: "a",
    run: "run-1",
    type: "ccx23",
    cores: 4,
    eurPerHour: 0.5,
    reason: "test",
    ip: "",
    createdAt: "2026-12-08T10:00:00.000Z",
    expiresAt: "2026-12-08T12:00:00.000Z",
    keyPath: "/k",
    ...o,
  };
}

const mode = (p: string) => statSync(p).mode & 0o777;

test("missing file yields empty state without creating anything", () => {
  withLedger((l, dir) => {
    assert.deepEqual(l.state(), { version: 1, machines: [], runs: [] });
    assert.deepEqual(l.live(), []);
    assert.throws(() => statSync(dir));
  });
});

test("addMachine persists with dir 0700 and file 0600, no tmp files left", () => {
  withLedger((l, dir) => {
    const m = rec();
    l.addMachine(m);
    assert.equal(mode(dir), 0o700);
    assert.equal(mode(join(dir, "state.json")), 0o600);
    assert.deepEqual(readdirSync(dir), ["state.json"]);
    // a fresh instance sees the same data (state is loaded from disk each call)
    assert.deepEqual(new Ledger(dir).state().machines, [m]);
    for (let i = 0; i < 5; i++) l.heartbeat(`r${i}`, "d1", new Date());
    assert.deepEqual(readdirSync(dir), ["state.json"]);
  });
});

test("addMachine rejects a duplicate id", () => {
  withLedger((l) => {
    const m = rec();
    l.addMachine(m);
    assert.throws(() => l.addMachine({ ...m }), (e: unknown) => e instanceof RequestError && e.status === 409);
  });
});

test("updateMachine patches, keeps id, and 404s on unknown ids", () => {
  withLedger((l) => {
    const m = rec();
    l.addMachine(m);
    const u = l.updateMachine(m.id, { ip: "1.2.3.4", readyAt: "2026-12-08T10:02:00.000Z", id: "evil" });
    assert.equal(u.id, m.id);
    assert.equal(u.ip, "1.2.3.4");
    assert.equal(l.machine(m.id)?.readyAt, "2026-12-08T10:02:00.000Z");
    assert.throws(() => l.updateMachine("nope", { ip: "x" }), (e: unknown) => e instanceof RequestError && e.status === 404);
  });
});

test("machine() finds by name or id and prefers live over destroyed", () => {
  withLedger((l) => {
    const old = rec({ name: "hc-same", destroyedAt: "2026-12-08T11:00:00.000Z", createdAt: "2026-12-08T12:00:00.000Z" });
    const cur = rec({ name: "hc-same", createdAt: "2026-12-08T09:00:00.000Z" });
    l.addMachine(old);
    l.addMachine(cur);
    assert.equal(l.machine("hc-same")?.id, cur.id);
    assert.equal(l.machine(old.id)?.id, old.id);
    assert.equal(l.machine("missing"), undefined);
    l.updateMachine(cur.id, { destroyedAt: "2026-12-08T13:00:00.000Z" });
    assert.equal(l.machine("hc-same")?.id, old.id); // both destroyed: newest createdAt
  });
});

test("live() and liveForDrone() exclude destroyed machines", () => {
  withLedger((l) => {
    const a = rec({ drone: "d1" });
    const b = rec({ drone: "d2" });
    const c = rec({ drone: "d1", destroyedAt: "2026-12-08T11:00:00.000Z" });
    [a, b, c].forEach((m) => l.addMachine(m));
    assert.deepEqual(l.live().map((m) => m.id), [a.id, b.id]);
    assert.deepEqual(l.liveForDrone("d1").map((m) => m.id), [a.id]);
    assert.deepEqual(l.liveForDrone("d3"), []);
  });
});

test("heartbeat and runAlive", () => {
  withLedger((l) => {
    const t0 = new Date("2026-12-08T10:00:00Z");
    assert.equal(l.runAlive("r1", 900, t0), false);
    l.heartbeat("r1", "d1", t0);
    assert.equal(l.runAlive("r1", 900, new Date(t0.getTime() + 900_000)), true);
    assert.equal(l.runAlive("r1", 900, new Date(t0.getTime() + 900_001)), false);
    l.heartbeat("r1", "d1", new Date(t0.getTime() + 1_000_000));
    assert.equal(l.runAlive("r1", 900, new Date(t0.getTime() + 1_500_000)), true);
    assert.equal(l.state().runs.length, 1);
  });
});

test("pruneRuns drops old dead runs and old destroyed machines only", () => {
  withLedger((l) => {
    const now = new Date("2026-12-08T10:00:00Z");
    const day = 86_400_000;
    const iso = (ms: number) => new Date(now.getTime() - ms).toISOString();
    l.heartbeat("fresh", "d1", new Date(now.getTime() - 60_000));
    l.heartbeat("dead-recent", "d1", new Date(now.getTime() - 6 * day));
    l.heartbeat("dead-old", "d1", new Date(now.getTime() - 8 * day));
    l.heartbeat("dead-old-but-used", "d1", new Date(now.getTime() - 8 * day));
    const liveM = rec({ run: "dead-old-but-used" });
    const recentGone = rec({ destroyedAt: iso(29 * day) });
    const oldGone = rec({ destroyedAt: iso(31 * day) });
    [liveM, recentGone, oldGone].forEach((m) => l.addMachine(m));

    l.pruneRuns(900, now);
    assert.deepEqual(l.state().runs.map((r) => r.id).sort(), ["dead-old-but-used", "dead-recent", "fresh"]);
    assert.deepEqual(l.state().machines.map((m) => m.id).sort(), [liveM.id, recentGone.id].sort());
  });
});

test("old state files with a repos field still load; the field is dropped on the next save", () => {
  withLedger((l, dir) => {
    mkdirSync(dir, { recursive: true });
    const old = rec({ id: "1", name: "hc-old" }) as unknown as Record<string, unknown>;
    old.artifactsRepo = "x-work";
    old.branch = "main";
    writeFileSync(
      join(dir, "state.json"),
      JSON.stringify({ version: 1, machines: [old], runs: [], repos: { "x-work": { drone: "d", createdAt: "t", remote: "r" } } }),
    );
    const s = l.state();
    assert.equal(s.machines.length, 1);
    assert.equal("repos" in s, false);
    assert.ok(!readdirSync(dir).some((f) => f.includes("corrupt")));
    l.addMachine(rec({ id: "2", name: "hc-new" }));
    assert.equal("repos" in JSON.parse(readFileSync(join(dir, "state.json"), "utf8")), false);
    assert.equal(l.state().machines.length, 2);
  });
});

test("corrupt state file is moved aside and the ledger starts empty", () => {
  withLedger((l, dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), "{ not json");
    const errors: unknown[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errors.push(a);
    try {
      assert.deepEqual(l.state().machines, []);
    } finally {
      console.error = orig;
    }
    assert.equal(errors.length, 1);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^state\.json\.corrupt-/);
    assert.equal(readFileSync(join(dir, files[0]), "utf8"), "{ not json");
    // writing afterwards works
    l.addMachine(rec());
    assert.equal(l.state().machines.length, 1);
  });
});

test("valid JSON with the wrong shape counts as corrupt", () => {
  withLedger((l, dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 2, machines: [] }));
    const orig = console.error;
    console.error = () => {};
    try {
      assert.deepEqual(l.state().machines, []);
    } finally {
      console.error = orig;
    }
    assert.ok(readdirSync(dir).some((f) => f.startsWith("state.json.corrupt-")));
  });
});

test("missing runs field is filled in", () => {
  withLedger((l, dir) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 1, machines: [] }));
    assert.deepEqual(l.state(), { version: 1, machines: [], runs: [] });
  });
});

test("keysDir creates <dir>/keys with mode 0700", () => {
  withLedger((l, dir) => {
    const k = l.keysDir();
    assert.equal(k, join(dir, "keys"));
    assert.equal(mode(k), 0o700);
    assert.equal(mode(dir), 0o700);
    assert.equal(l.keysDir(), k); // idempotent
  });
});
