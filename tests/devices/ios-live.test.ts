/**
 * devices.ios against a real sshd playing the VM (tests/devices/run-ios-live.sh):
 * the drone's hatchery-sim client → devices.sock → real ssh with the single
 * host key → hatchery-sim-shell (forced command) → hatchery-sim → fake xcrun.
 * Skipped unless HATCHERY_LIVE_IOS=1.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { IosSim, loadDevicesConfig, setDroneDevice } from "../../src/devices/ios.ts";
import { DevicesSocketManager } from "../../src/devices/socket.ts";

const live = process.env.HATCHERY_LIVE_IOS === "1";
const host = process.env.HATCHERY_LIVE_IOS_HOST ?? "";
const SOCKETS = "/sockets";
const DRONE = "hatchery-org-app";
const CLIENT = resolve(import.meta.dirname, "../../features/hatchery/hatchery-sim.mjs");

describe("devices.ios live", { skip: !live && "set HATCHERY_LIVE_IOS=1" }, () => {
  const cfg = loadDevicesConfig({ ios: { enabled: true, host, user: "sim" } }, SOCKETS).ios!;
  const logs: string[] = [];
  const ios = new IosSim({ cfg, socketDir: SOCKETS, log: (m) => logs.push(m) });
  const dm = new DevicesSocketManager({ socketDir: SOCKETS, ios });
  const kh = ios.knownHostsPath();

  const client = (args: string[], drone = DRONE) =>
    new Promise<{ code: number | null; out: string; bin: Buffer; err: string }>((res) => {
      const c = spawn(process.execPath, [CLIENT, ...args], { env: { PATH: process.env.PATH, HATCHERY_DEVICES_SOCK: dm.socketPath(drone) } });
      const out: Buffer[] = [];
      let err = "";
      c.stdout.on("data", (d) => out.push(d));
      c.stderr.on("data", (d) => (err += d));
      c.on("close", (code) => {
        const bin = Buffer.concat(out);
        res({ code, out: bin.toString("utf8"), bin, err });
      });
      c.stdin.end();
    });
  /** Plain ssh to the VM with some key, bypassing hatchery. */
  const ssh = (key: string, ...args: string[]) => {
    const r = spawnSync("ssh", ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${kh}`, ...args], { timeout: 60_000 });
    return { code: r.status, out: r.stdout.toString("utf8"), err: r.stderr.toString("utf8") };
  };

  before(async () => {
    for (const d of [DRONE, "hatchery-org-other"]) {
      setDroneDevice(SOCKETS, d, "ios", true);
      dm.createSocket(d);
    }
    for (let i = 0; i < 100 && !existsSync(dm.socketPath("hatchery-org-other")); i++) await new Promise((r) => setTimeout(r, 20));
  });
  after(() => dm.shutdown());

  test("a drone's calls run hatchery-sim on the VM as that drone; the host key is learned (accept-new)", async () => {
    const dev = await client(["device"]);
    assert.equal(dev.code, 0, dev.err + logs.join("\n"));
    assert.match(dev.out, /^[0-9A-F-]{36}\n$/);
    assert.match(readFileSync(kh, "utf8"), /ssh-ed25519 /);
    const shot = await client(["open", "http://hatchery-org-app.levinkeller.local:3000/?q=a b&x=$(id)", "--shot", "-", "--wait", "0"]);
    assert.equal(shot.code, 0, shot.err);
    assert.equal(shot.out, `PNG ${dev.out.trim()} http://hatchery-org-app.levinkeller.local:3000/?q=a b&x=$(id)\n`);
    const st = await client(["status"]);
    assert.match(st.out, /^VM: 1\/3 simulators running/);
    assert.match(st.out, /\norg-app [0-9A-F-]+ Booted/);
    const other = await client(["status"], "hatchery-org-other");
    assert.doesNotMatch(other.out, /org-app [0-9A-F]/, "another drone does not see this drone's device");
    const bad = await client(["record", "nope"]);
    assert.equal(bad.code, 1);
    assert.match(bad.err, /usage: hatchery-sim record/);
    assert.ok(logs.some((l) => /^hatchery-org-app open exit 0 /.test(l)), logs.join("\n"));
  });

  test("binary stdout survives ssh and the socket", async () => {
    const p = await client(["shot", "-"]);
    assert.equal(p.code, 0, p.err);
    assert.match(p.out, /^PNG [0-9A-F-]{36} /);
  });

  test("the host key can only run hatchery-sim-shell's verbs: no shell, no other commands, no forwarding", () => {
    for (const cmd of ["id", "sh -c id", "xcrun simctl list", "run hatchery-org-app id", "sync"]) {
      const r = ssh(cfg.manageKey, `sim@${host}`, cmd);
      assert.equal(r.code, 2, cmd);
      assert.equal(r.out, "", cmd);
    }
    assert.equal(ssh(cfg.manageKey, `sim@${host}`, "reap").code, 0);
    const fwd = ssh(cfg.manageKey, "-W", "localhost:22", `sim@${host}`);
    assert.notEqual(fwd.code, 0);
    assert.match(fwd.err, /administratively prohibited|open failed|forwarding failed/);
  });

  test("install.sh left exactly one line; the old per-drone key is refused", () => {
    const r = ssh("/tmp/olddrone", `sim@${host}`, "hatchery-sim status");
    assert.equal(r.code, 255);
    assert.match(r.err, /Permission denied/);
  });
});
