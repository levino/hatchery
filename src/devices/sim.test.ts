/**
 * devices/ios/hatchery-sim and hatchery-sim-shell against a fake `xcrun simctl`
 * (tests/devices/fake-xcrun). Everything macOS-specific is the fake; the
 * scripts themselves run unchanged (POSIX sh, same on macOS and Linux).
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const SIM = join(ROOT, "devices/ios/hatchery-sim");
const SHELL = join(ROOT, "devices/ios/hatchery-sim-shell");
const FAKE = join(ROOT, "tests/devices/fake-xcrun");
// macOS runs #!/bin/sh scripts with bash in POSIX mode; mirror that (dash, the
// Linux /bin/sh, cannot enable job control in a script, see `record start`).
const SH = ["bash", "--posix"];

let dir: string;
let env: NodeJS.ProcessEnv;

function setup(extra: Record<string, string> = {}) {
  dir = mkdtempSync(join(tmpdir(), "hsim-"));
  mkdirSync(join(dir, "bin"));
  symlinkSync(FAKE, join(dir, "bin/xcrun"));
  env = {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    HOME: join(dir, "home"),
    FAKE_SIM_DIR: join(dir, "fake"),
    HATCHERY_SIM_STATE: join(dir, "state"),
    HATCHERY_SIM_CONF: join(dir, "none.conf"),
    HATCHERY_SIM_POLL_SEC: "1",
    HATCHERY_SIM_SHOT_WAIT_SEC: "0",
    HATCHERY_DRONE: "hatchery-org-app",
    ...extra,
  };
}

function sim(args: string[], extra: Record<string, string> = {}) {
  const r = spawnSync(SH[0], [...SH.slice(1), SIM, ...args], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function simAsync(args: string[], extra: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res) => {
    const c = spawn(SH[0], [...SH.slice(1), SIM, ...args], { env: { ...env, ...extra } });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => res({ code, out, err }));
  });
}

function devices(): { udid: string; state: string; model: string; name: string }[] {
  const d = join(dir, "fake/devices");
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => !f.endsWith(".tmp"))
    .map((u) => {
      const [state, model, name] = readFileSync(join(d, u), "utf8").trim().split("|");
      return { udid: u, state, model, name };
    });
}

const calls = () => (existsSync(join(dir, "fake/calls")) ? readFileSync(join(dir, "fake/calls"), "utf8") : "");

describe("hatchery-sim", () => {
  beforeEach(() => setup());
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("device: one per drone, named after it, created once; --model gets its own", () => {
    const a = sim(["device"]);
    assert.equal(a.code, 0, a.err);
    const udid = a.out.trim();
    assert.match(udid, /^[0-9A-F-]{36}$/);
    assert.equal(sim(["device"]).out.trim(), udid, "idempotent");
    assert.deepEqual(devices().map((d) => [d.name, d.model]), [["org-app", "iPhone 17"]]);

    const p = sim(["device", "--model", "iPhone 17 Pro"]);
    assert.equal(p.code, 0, p.err);
    assert.notEqual(p.out.trim(), udid);
    assert.deepEqual(devices().map((d) => d.name).sort(), ["org-app", "org-app-iphone-17-pro"]);

    const other = sim(["device"], { HATCHERY_DRONE: "hatchery-env-contro" });
    assert.equal(other.code, 0);
    assert.ok(devices().some((d) => d.name === "env-contro"));

    const bad = sim(["device", "--model", "Nokia 3310"]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /could not create device .*Invalid device type/);
  });

  test("without HATCHERY_DRONE it refuses (only reachable through hatchery-sim-shell)", () => {
    const r = sim(["boot"], { HATCHERY_DRONE: "" });
    assert.equal(r.code, 1);
    assert.match(r.err, /HATCHERY_DRONE is not set/);
  });

  test("open boots, opens; --shot - writes the PNG to stdout; shot FILE prints the path", () => {
    const o = sim(["open", "http://hatchery-org-app.levinkeller.local:3000/", "--shot", "-"]);
    assert.equal(o.code, 0, o.err);
    const [d] = devices();
    assert.equal(d.state, "Booted");
    assert.equal(o.out, `PNG ${d.udid} http://hatchery-org-app.levinkeller.local:3000/\n`);

    const f = join(dir, "x.png");
    const s = sim(["shot", f]);
    assert.equal(s.code, 0, s.err);
    assert.equal(s.out, `${f}\n`);
    assert.match(readFileSync(f, "utf8"), /^PNG /);

    const auto = sim(["shot"]);
    assert.match(auto.out.trim(), /\/shots\/org-app-\d{8}-\d{6}\.png$/);
    assert.ok(existsSync(auto.out.trim()));
    // no temp files left from "-"
    assert.deepEqual(readdirSync(join(dir, "state/shots")).filter((f) => f.startsWith(".")), []);
  });

  test("parallel agents of one drone queue on the device lock", async () => {
    sim(["boot"]);
    const [a, b] = await Promise.all([
      simAsync(["open", "http://a/"], { FAKE_OPEN_SLEEP: "1.5" }),
      simAsync(["open", "http://b/"], { FAKE_OPEN_SLEEP: "1.5" }),
    ]);
    assert.equal(a.code, 0, a.err);
    assert.equal(b.code, 0, b.err);
    assert.match(a.err + b.err, /org-app is in use by another agent of this drone \(pid \d+\); waiting/);
    // openurl calls do not overlap: start, done, start, done
    const seq = calls()
      .split("\n")
      .filter((l) => / openurl/.test(l))
      .map((l) => (l.includes("openurl-done") ? "done" : "start"));
    assert.deepEqual(seq, ["start", "done", "start", "done"]);
  });

  test("a lock left by a dead process is taken over", () => {
    const u = sim(["device"]).out.trim();
    mkdirSync(join(dir, `state/locks/dev-${u}.lock`), { recursive: true });
    writeFileSync(join(dir, `state/locks/dev-${u}.lock/pid`), "999999\n");
    const r = sim(["boot"], { HATCHERY_SIM_LOCK_WAIT_SEC: "2" });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^booted org-app /);
  });

  test("cap: a boot beyond MAX_BOOTED waits, gives up after WAIT_SEC, succeeds once a slot frees", async () => {
    const cap = { HATCHERY_SIM_MAX_BOOTED: "1" };
    assert.equal(sim(["boot"], cap).code, 0);
    const full = sim(["boot"], { ...cap, HATCHERY_DRONE: "hatchery-org-other", HATCHERY_SIM_WAIT_SEC: "2" });
    assert.equal(full.code, 1);
    assert.match(full.err, /1\/1 simulators are running \(org-app\); waiting for one to shut down/);
    assert.match(full.err, /still runs 1\/1 simulators after 2 s/);
    assert.equal(devices().find((d) => d.name === "org-other")?.state, "Shutdown");

    const waiting = simAsync(["boot"], { ...cap, HATCHERY_DRONE: "hatchery-org-other", HATCHERY_SIM_WAIT_SEC: "30" });
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(sim(["shutdown"], cap).code, 0);
    const w = await waiting;
    assert.equal(w.code, 0, w.err);
    assert.equal(devices().find((d) => d.name === "org-other")?.state, "Booted");
    assert.equal(devices().find((d) => d.name === "org-app")?.state, "Shutdown");
  });

  test("cap: a full VM reaps idle devices before it waits", () => {
    const cap = { HATCHERY_SIM_MAX_BOOTED: "1" };
    assert.equal(sim(["boot"], cap).code, 0);
    const [d] = devices();
    writeFileSync(join(dir, `state/used/${d.udid}`), `${Math.floor(Date.now() / 1000) - 31 * 60}\n`);
    const r = sim(["boot"], { ...cap, HATCHERY_DRONE: "hatchery-org-other", HATCHERY_SIM_WAIT_SEC: "5" });
    assert.equal(r.code, 0, r.err);
    assert.equal(devices().find((x) => x.name === "org-app")?.state, "Shutdown");
  });

  test("reap shuts down devices idle > IDLE_MIN; skips fresh, locked and unknown-but-new ones", () => {
    sim(["boot"]);
    sim(["boot"], { HATCHERY_DRONE: "hatchery-org-busy" });
    sim(["boot"], { HATCHERY_DRONE: "hatchery-org-fresh" });
    const by = (n: string) => devices().find((d) => d.name === n)!;
    const old = `${Math.floor(Date.now() / 1000) - 45 * 60}\n`;
    writeFileSync(join(dir, `state/used/${by("org-app").udid}`), old);
    writeFileSync(join(dir, `state/used/${by("org-busy").udid}`), old);
    // org-busy is in use right now (a live pid holds its lock)
    const lock = join(dir, `state/locks/dev-${by("org-busy").udid}.lock`);
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), `${process.pid}\n`);
    // a device booted by hand (no stamp): idle time starts when reap first sees it
    const manual = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
    writeFileSync(join(dir, `fake/devices/${manual}`), "Booted|iPhone 17|by hand\n");

    const r = sim(["reap"], { HATCHERY_DRONE: "" });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^shut down org-app \([0-9A-F-]+\), idle 45 min\n$/);
    assert.equal(by("org-app").state, "Shutdown");
    assert.equal(by("org-busy").state, "Booted");
    assert.equal(by("org-fresh").state, "Booted");
    assert.equal(by("by hand").state, "Booted");
    assert.ok(existsSync(join(dir, `state/used/${manual}`)));
  });

  test("record start/stop; status lists this drone's devices only", async () => {
    const s = sim(["record", "start"]);
    assert.equal(s.code, 0, s.err);
    assert.match(s.out, /^recording org-app to .*\.mov/);
    const st = sim(["status"]);
    assert.match(st.out, /^VM: 1\/3 simulators running; idle ones shut down after 30 min\norg-app [0-9A-F-]+ Booted idle 0 min recording\n$/);
    assert.equal(sim(["status"], { HATCHERY_DRONE: "hatchery-x-y" }).out, "VM: 1/3 simulators running; idle ones shut down after 30 min\n");
    const again = sim(["record", "start"]);
    assert.match(again.err, /already recording/);
    const stop = sim(["record", "stop", "-"]);
    assert.equal(stop.code, 0, stop.err);
    assert.match(stop.out, /^MOV [0-9A-F-]+\n$/, stop.err);
    assert.match(sim(["record", "stop"]).err, /not recording/);
  });

  test("unknown command: usage, exit 2", () => {
    const r = sim(["frobnicate"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /usage: hatchery-sim/);
  });
});

describe("hatchery-sim-shell (forced command of the host key)", () => {
  beforeEach(() => setup());
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const enc = (a: string) => "x" + Buffer.from(a, "utf8").toString("base64");
  const run = (cmd: string | undefined, args: string[] = [], extra: Record<string, string> = {}) => {
    const e: NodeJS.ProcessEnv = { ...env, HATCHERY_DRONE: "", HATCHERY_SIM_BIN: SIM, HATCHERY_SIM_PATH: env.PATH!, ...extra };
    if (cmd === undefined) delete e.SSH_ORIGINAL_COMMAND;
    else e.SSH_ORIGINAL_COMMAND = cmd;
    const r = spawnSync("sh", [SHELL, ...args], { env: e });
    return { code: r.status, out: r.stdout.toString("utf8"), bin: r.stdout, err: r.stderr.toString("utf8") };
  };
  const runSim = (drone: string, ...args: string[]) => run(["run", drone, ...args.map(enc)].join(" "));

  test("run: hatchery-sim for the drone the host named; decoded arguments; logged", () => {
    const d = runSim("hatchery-org-app", "device");
    assert.equal(d.code, 0, d.err);
    assert.match(d.out, /^[0-9A-F-]{36}\n$/);
    assert.deepEqual(devices().map((x) => x.name), ["org-app"]);
    const o = runSim("hatchery-org-app", "open", "http://hatchery-org-app.levinkeller.local:3000/?a=1&b=two words", "--shot", "-");
    assert.equal(o.code, 0, o.err);
    assert.equal(o.out, `PNG ${d.out.trim()} http://hatchery-org-app.levinkeller.local:3000/?a=1&b=two words\n`);
    const log = readFileSync(join(dir, "state/access.log"), "utf8");
    assert.match(log, /^\d{4}-\d\d-\d\dT\S+Z hatchery-org-app hatchery-sim device\n/);
    assert.match(log, /hatchery-org-app hatchery-sim open http:\/\/hatchery-org-app\.levinkeller\.local:3000\/\?a=1&b=two words --shot -\n/);
  });

  test("shell metacharacters in arguments are data, never code", () => {
    const marker = join(dir, "pwned");
    for (const evil of [`$(touch ${marker})`, `\`touch ${marker}\``, `; touch ${marker}`, `' ; touch ${marker} ; '`, "*", "\nnewline\n"]) {
      const r = runSim("hatchery-org-app", "open", evil, "--wait", "0");
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, `opened ${evil} on org-app\n`);
    }
    assert.equal(existsSync(marker), false);
  });

  test("binary stdout and exit status pass through", () => {
    const s = run(["run", "hatchery-org-app", enc("open"), enc("http://x/"), enc("--shot"), enc("-"), enc("--wait"), enc("0")].join(" "), [], { FAKE_SHOT_BINARY: "1" });
    assert.equal(s.code, 0, s.err);
    assert.deepEqual([...s.bin.subarray(0, 9)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const bad = runSim("hatchery-org-app", "record", "frobnicate");
    assert.equal(bad.code, 1);
    assert.match(bad.err, /usage: hatchery-sim record/);
  });

  test("reap; anything else refused, including arbitrary commands", () => {
    assert.equal(run("reap").code, 0);
    for (const cmd of [undefined, "", "id", "sync", "list", "xcrun simctl list", "run hatchery-org-app id", "reap now"]) {
      const r = run(cmd);
      assert.equal(r.code, 2, String(cmd));
      assert.equal(r.out, "", String(cmd));
    }
  });

  test("only allowed subcommands; reap and unknown ones refused for drones", () => {
    for (const sub of ["reap", "xcrun", "sh", "--help"]) {
      const r = runSim("hatchery-org-app", sub);
      assert.equal(r.code, 2, sub);
      assert.match(r.err, /unknown subcommand/, sub);
    }
    assert.match(runSim("hatchery-org-app", "help").out, /usage: hatchery-sim/);
  });

  test("bad drone names and bad encodings refused", () => {
    for (const bad of ["", "-x", "A", "a$b", "a/b", "a;b", "x".repeat(101)]) {
      const r = run(`run ${bad} ${enc("status")}`);
      assert.equal(r.code, 2, bad);
      assert.equal(r.out, "", bad);
    }
    for (const w of ["status", "x$(id)", "xc3RhdHVz;id", "x*"]) {
      const r = run(`run hatchery-org-app ${w}`);
      assert.equal(r.code, 2, w);
      assert.match(r.err, /bad argument encoding/, w);
    }
    assert.match(run(`run hatchery-org-app`).err, /no subcommand/);
    assert.match(run(["run hatchery-org-app", ...Array(33).fill(enc("a"))].join(" ")).err, /too many arguments/);
  });

  test("a per-drone key line of the old design (drone name as argument) no longer works", () => {
    const r = run(`run hatchery-org-app ${enc("status")}`, ["hatchery-org-app"]);
    assert.equal(r.code, 2);
    assert.match(r.err, /old per-drone setup/);
    const old = run("hatchery-sim status", ["hatchery-org-app"]);
    assert.equal(old.code, 2);
    assert.equal(old.out, "");
  });
});
