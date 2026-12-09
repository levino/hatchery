/**
 * devices.sock end to end, without a VM: the drone's client
 * (features/hatchery/hatchery-sim.mjs) → devices.sock → IosSim → fake ssh
 * (tests/devices/fake-ssh) → the real forced command hatchery-sim-shell → the
 * real hatchery-sim → fake xcrun. Real ssh: tests/devices/run-ios-live.sh.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { IosSim, loadDevicesConfig, setDroneDevice, type IosDeviceConfig } from "./ios.ts";
import { DevicesSocketManager, FrameDecoder, frame, T_ARGS, T_STDIN } from "./socket.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const CLIENT = join(ROOT, "features/hatchery/hatchery-sim.mjs");
const SHELL = join(ROOT, "devices/ios/hatchery-sim-shell");
const SIM = join(ROOT, "devices/ios/hatchery-sim");
const FAKE_SSH = join(ROOT, "tests/devices/fake-ssh");
const FAKE_XCRUN = join(ROOT, "tests/devices/fake-xcrun");
const DRONE = "hatchery-org-app";

let dir: string;
let sockets: string;
let logs: string[];
let env: NodeJS.ProcessEnv;
let dm: DevicesSocketManager;
let cfg: IosDeviceConfig;

function start(over: Record<string, unknown> = {}, forced = SHELL) {
  cfg = { ...loadDevicesConfig({ ios: { enabled: true, host: "vm.test", ...over } }, sockets).ios! };
  env = {
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    HOME: join(dir, "vmhome"),
    FAKE_SIM_DIR: join(dir, "fake"),
    HATCHERY_SIM_STATE: join(dir, "state"),
    HATCHERY_SIM_CONF: join(dir, "none.conf"),
    HATCHERY_SIM_SHOT_WAIT_SEC: "0",
    HATCHERY_SIM_POLL_SEC: "1",
    HATCHERY_SIM_BIN: SIM,
    HATCHERY_SIM_PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    FAKE_SSH_FORCED: forced,
    FAKE_SSH_LOG: join(dir, "ssh.log"),
  };
  const ios = new IosSim({
    cfg,
    socketDir: sockets,
    sshBin: FAKE_SSH,
    runner: (cmd, args) => spawn(cmd, args, { env, stdio: ["pipe", "pipe", "pipe"] }),
    log: (m) => logs.push(m),
  });
  dm = new DevicesSocketManager({ socketDir: sockets, ios });
}

async function enable(drone = DRONE) {
  setDroneDevice(sockets, drone, "ios", true);
  dm.createSocket(drone);
  for (let i = 0; i < 100 && !existsSync(dm.socketPath(drone)); i++) await new Promise((r) => setTimeout(r, 10));
}

/** The drone's client, as an agent runs it. */
function client(args: string[], o: { drone?: string; input?: Buffer | string; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; out: Buffer; err: string }>((res) => {
    const c = spawn(process.execPath, [CLIENT, ...args], {
      env: { PATH: process.env.PATH, HATCHERY_DEVICES_SOCK: dm.socketPath(o.drone ?? DRONE), ...o.env },
    });
    const out: Buffer[] = [];
    let err = "";
    c.stdout.on("data", (d) => out.push(d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => res({ code, out: Buffer.concat(out), err }));
    c.stdin.end(o.input ?? "");
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hdev-"));
  sockets = join(dir, "sockets");
  mkdirSync(join(sockets, "_devices"), { recursive: true });
  writeFileSync(join(sockets, "_devices/ios_manage_ed25519"), "fake key\n", { mode: 0o600 });
  mkdirSync(join(dir, "bin"));
  symlinkSync(FAKE_XCRUN, join(dir, "bin/xcrun"));
  logs = [];
});
afterEach(() => {
  dm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

describe("devices.sock", () => {
  test("the drone's calls run hatchery-sim on the VM as that drone; output, exit code, log", async () => {
    start();
    await enable();
    const d = await client(["device"]);
    assert.equal(d.code, 0, d.err);
    const udid = d.out.toString().trim();
    assert.match(udid, /^[0-9A-F-]{36}$/);
    const o = await client(["open", "http://hatchery-org-app.levinkeller.local:3000/", "--shot", "-"]);
    assert.equal(o.code, 0, o.err);
    assert.equal(o.out.toString(), `PNG ${udid} http://hatchery-org-app.levinkeller.local:3000/\n`);
    const st = await client(["status"]);
    assert.match(st.out.toString(), /^VM: 1\/3 simulators running/);
    assert.match(st.out.toString(), /\norg-app [0-9A-F-]+ Booted/);
    // exit code and stderr of hatchery-sim pass through
    const bad = await client(["record", "frobnicate"]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /usage: hatchery-sim record start/);
    // the ssh call: only "run <drone> <base64 words>"
    const ssh = readFileSync(join(dir, "ssh.log"), "utf8").trim().split("\n");
    assert.equal(ssh[0], `run ${DRONE} xZGV2aWNl`);
    for (const l of ssh) assert.match(l, /^run hatchery-org-app( x[A-Za-z0-9+/=]*)+$/);
    // host log: drone, subcommand, exit, duration
    assert.ok(logs.some((l) => /^hatchery-org-app device exit 0 \d+\.\ds out 37B$/.test(l)), logs.join("\n"));
    assert.ok(logs.some((l) => /^hatchery-org-app record exit 1 /.test(l)));
    // VM side log
    assert.match(readFileSync(join(dir, "state/access.log"), "utf8"), /hatchery-org-app hatchery-sim open http/);
  });

  test("the drone name comes from the socket: each drone gets its own device", async () => {
    start();
    await enable();
    await enable("hatchery-env-contro");
    const a = await client(["device"]);
    const b = await client(["device"], { drone: "hatchery-env-contro" });
    assert.notEqual(a.out.toString(), b.out.toString());
    const names = readFileSync(join(dir, "ssh.log"), "utf8");
    assert.match(names, /^run hatchery-env-contro /m);
    // A drone cannot name another one: extra words are just arguments to hatchery-sim.
    const c = await client(["status", "hatchery-env-contro"]);
    assert.match(c.out.toString(), /^VM: /);
    assert.doesNotMatch(c.out.toString(), /env-contro/);
  });

  test("binary stdout (shot -) arrives byte for byte; large output is streamed", async () => {
    start();
    await enable();
    const s = await client(["open", "http://x/", "--shot", "-"], { env: {} });
    assert.equal(s.code, 0, s.err);
    env.FAKE_SHOT_BINARY = "1";
    const b = await client(["shot", "-"]);
    assert.equal(b.code, 0, b.err);
    assert.deepEqual([...b.out.subarray(0, 9)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    // 5 MB of random bytes through a stand-in for the VM side
    const big = join(dir, "big.sh");
    writeFileSync(big, "head -c 5242880 /dev/urandom | tee \"$BIG_COPY\"\n");
    env.FAKE_SSH_FORCED = big;
    env.BIG_COPY = join(dir, "big.bin");
    const r = await client(["status"]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.length, 5242880);
    assert.ok(r.out.equals(readFileSync(join(dir, "big.bin"))));
  });

  test("stdin is forwarded (EOF included)", async () => {
    const echo = join(dir, "echo.sh");
    writeFileSync(echo, "cat; echo \"<$SSH_ORIGINAL_COMMAND>\" >&2; exit 7\n");
    start({}, echo);
    await enable();
    const input = Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.alloc(200_000, 0x61)]);
    const r = await client(["status"], { input });
    assert.equal(r.code, 7);
    assert.ok(r.out.equals(input));
    assert.match(r.err, /^<run hatchery-org-app xc3RhdHVz>$/m);
  });

  test("refusals: unknown subcommand (400), not enabled (403), host key missing (503), no socket at all", async () => {
    start();
    await enable();
    const u = await client(["reap"]);
    assert.equal(u.code, 2);
    assert.match(u.err, /unknown subcommand "reap"/);
    const none = await client([]);
    assert.equal(none.code, 2);
    assert.equal(existsSync(join(dir, "ssh.log")), false, "nothing reached the VM");
    setDroneDevice(sockets, DRONE, "ios", false);
    const off = await client(["status"]);
    assert.equal(off.code, 2);
    assert.match(off.err, /not enabled for this drone/);
    setDroneDevice(sockets, DRONE, "ios", true);
    rmSync(join(sockets, "_devices/ios_manage_ed25519"));
    const nokey = await client(["status"]);
    assert.equal(nokey.code, 69);
    assert.match(nokey.err, /host key .* is missing/);
    dm.removeSocket(DRONE);
    assert.equal(existsSync(dm.socketPath(DRONE)), false);
    const gone = await client(["status"]);
    assert.equal(gone.code, 69);
    assert.match(gone.err, /not enabled for this drone \(no devices\.sock\)/);
  });

  test("VM unreachable: ssh's 255 with a hint", async () => {
    start();
    await enable();
    env.FAKE_SSH_EXIT = "255";
    const r = await client(["status"]);
    assert.equal(r.code, 255);
    assert.match(r.err, /Connection refused/);
    assert.match(r.err, /the iOS VM \(vm\.test\) was not reached/);
    assert.ok(logs.some((l) => /status exit 255/.test(l)));
  });

  test("per-drone concurrency limit (429 → exit 75); other drones unaffected; slots come back", async () => {
    const slow = join(dir, "slow.sh");
    writeFileSync(slow, "sleep 1.5; echo done\n");
    start({ maxConcurrent: 2 }, slow);
    await enable();
    await enable("hatchery-other");
    const running = [client(["status"]), client(["status"])];
    await new Promise((r) => setTimeout(r, 400));
    const third = await client(["status"]);
    assert.equal(third.code, 75);
    assert.match(third.err, /already has 2 simulator calls running/);
    const other = client(["status"], { drone: "hatchery-other" });
    const results = await Promise.all([...running, other]);
    for (const r of results) assert.equal(r.out.toString(), "done\n");
    assert.equal(dm.running(DRONE), 0);
    assert.equal((await client(["status"])).code, 0);
  });

  test("timeout: the call is stopped, exit 124", async () => {
    const hang = join(dir, "hang.sh");
    writeFileSync(hang, "echo started; exec sleep 30\n");
    start({ callTimeoutSec: 10 }, hang);
    cfg.callTimeoutSec = 1; // below the config minimum, for the test
    await enable();
    const t0 = Date.now();
    const r = await client(["boot"]);
    assert.equal(r.code, 124);
    assert.equal(r.out.toString(), "started\n");
    assert.match(r.err, /ran longer than 1 s/);
    assert.ok(Date.now() - t0 < 8000);
    assert.ok(logs.some((l) => /boot exit 124 .*\(timeout\)/.test(l)));
  });

  test("the client going away stops the call", async () => {
    const hang = join(dir, "hang.sh");
    writeFileSync(hang, `echo $$ > ${join(dir, "pid")}; exec sleep 30\n`);
    start({}, hang);
    await enable();
    await new Promise<void>((res) => {
      const req = request({ socketPath: dm.socketPath(DRONE), method: "POST", path: "/ios/run" });
      req.write(frame(T_ARGS, JSON.stringify(["boot"])));
      req.on("response", () => setTimeout(() => (req.destroy(), res()), 300));
      req.on("error", () => {});
    });
    for (let i = 0; i < 50 && dm.running(DRONE) > 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(dm.running(DRONE), 0);
    assert.ok(logs.some((l) => /boot exit .*client went away/.test(l)), logs.join("\n"));
  });

  test("protocol: wrong path 404, GET 405, first frame must be the arguments", async () => {
    start();
    await enable();
    const raw = (method: string, path: string, body?: Buffer) =>
      new Promise<{ status: number; text: string }>((res) => {
        const req = request({ socketPath: dm.socketPath(DRONE), method, path }, (r) => {
          let t = "";
          r.on("data", (c) => (t += c));
          r.on("end", () => res({ status: r.statusCode!, text: t }));
        });
        req.end(body);
      });
    assert.equal((await raw("POST", "/ios/other")).status, 404);
    assert.equal((await raw("GET", "/ios/run")).status, 405);
    const s = await raw("POST", "/ios/run", frame(T_STDIN, "x"));
    assert.equal(s.status, 400);
    assert.match(s.text, /first frame must carry the arguments/);
    assert.match((await raw("POST", "/ios/run", frame(T_ARGS, "{"))).text, /not valid JSON/);
    assert.match((await raw("POST", "/ios/run", Buffer.from([T_ARGS, 0xff, 0, 0, 0]))).text, /too large/);
    assert.match((await raw("POST", "/ios/run")).text, /ended before the arguments/);
  });

  test("FrameDecoder handles frames split across chunks", () => {
    const all = Buffer.concat([frame(1, "abc"), frame(2, ""), frame(3, Buffer.alloc(70_000, 7))]);
    const d = new FrameDecoder();
    const got = [];
    for (let i = 0; i < all.length; i += 1000) got.push(...d.push(all.subarray(i, i + 1000)));
    assert.deepEqual(got.map((f) => [f.type, f.payload.length]), [[1, 3], [2, 0], [3, 70_000]]);
    assert.equal(d.pending, 0);
  });
});
