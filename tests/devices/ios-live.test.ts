/**
 * devices.ios against a real sshd playing the VM (tests/devices/run-ios-live.sh):
 * the creds-service code syncs drone keys with the management key; a "drone"
 * (this container, ssh through the system include the feature installs) then
 * uses `ssh ios-dev`. Skipped unless HATCHERY_LIVE_IOS=1.
 */
import { test, describe, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IosDevices, loadDevicesConfig, sshRemote } from "../../src/devices/ios.ts";

const live = process.env.HATCHERY_LIVE_IOS === "1";
const host = process.env.HATCHERY_LIVE_IOS_HOST ?? "";
const SOCKETS = "/sockets";
const DRONE = "hatchery-org-app";

describe("devices.ios live", { skip: !live && "set HATCHERY_LIVE_IOS=1" }, () => {
  const cfg = loadDevicesConfig({ ios: { enabled: true, host, user: "sim", hostAlias: "ios-dev" } }, SOCKETS).ios!;
  let drones = [DRONE, "hatchery-org-other"];
  const logs: string[] = [];
  const ios = new IosDevices({ cfg, socketDir: SOCKETS, listDrones: async () => drones, log: (m) => logs.push(m) });
  const mgmt = sshRemote(cfg, ios.knownHostsPath());
  const ssh = (args: string[], input?: string) => {
    const r = spawnSync("ssh", args, { input, timeout: 60_000 });
    return { code: r.status, out: r.stdout.toString("utf8"), bin: r.stdout, err: r.stderr.toString("utf8") };
  };

  before(() => {
    // The drone's view: its socket dir mounted at /var/run/hatchery-sockets, and the
    // system include from install-common.sh.
    mkdirSync(join(SOCKETS, DRONE), { recursive: true });
    mkdirSync("/var/run", { recursive: true });
    rmSync("/var/run/hatchery-sockets", { recursive: true, force: true });
    symlinkSync(join(SOCKETS, DRONE), "/var/run/hatchery-sockets");
    mkdirSync("/etc/ssh/ssh_config.d", { recursive: true });
    writeFileSync("/etc/ssh/ssh_config.d/hatchery-devices.conf", "Include /var/run/hatchery-sockets/devices/ssh_config\n");
  });

  test("before any sync the drone has no ios-dev host (the include is skipped quietly)", () => {
    const r = ssh(["-G", "ios-dev"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^hostname ios-dev$/m);
  });

  test("the management key syncs drone keys and can do nothing else", async () => {
    const r = await ios.sync();
    assert.equal(r.ok, true, r.message + logs.join("\n"));
    assert.equal(r.message, "added 2 removed 0 kept 0");
    const l = await mgmt("list", "");
    assert.equal(l.stdout, "hatchery-org-app\nhatchery-org-other\n");
    assert.match(readFileSync(ios.knownHostsPath(), "utf8"), /ssh-ed25519 /, "host key learned (accept-new)");
    assert.equal(readFileSync(join(SOCKETS, DRONE, "devices/known_hosts"), "utf8"), readFileSync(ios.knownHostsPath(), "utf8"));
    const arbitrary = ssh(["-i", cfg.manageKey, "-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${ios.knownHostsPath()}`, `sim@${host}`, "id"]);
    assert.equal(arbitrary.code, 1);
    assert.match(arbitrary.err, /allowed: sync \| list \| reap/);
    assert.equal((await ios.sync()).message, "added 0 removed 0 kept 2");
  });

  test("the drone: ssh ios-dev runs commands as its drone, hatchery-sim works, binary stdout intact", () => {
    const who = ssh(["ios-dev", 'echo "$(id -un) $HATCHERY_DRONE"']);
    assert.equal(who.code, 0, who.err);
    assert.equal(who.out, `sim ${DRONE}\n`);
    const dev = ssh(["ios-dev", "hatchery-sim", "device"]);
    assert.equal(dev.code, 0, dev.err);
    assert.match(dev.out, /^[0-9A-F-]{36}\n$/);
    const shot = ssh(["ios-dev", "hatchery-sim open http://hatchery-org-app.levinkeller.local:3000/ --shot - --wait 0"]);
    assert.equal(shot.code, 0, shot.err);
    assert.equal(shot.out, `PNG ${dev.out.trim()} http://hatchery-org-app.levinkeller.local:3000/\n`);
    const raw = ssh(["ios-dev", "printf '\\211PNG\\r\\n\\032\\n'"]);
    assert.deepEqual([...raw.bin], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const st = ssh(["ios-dev", "hatchery-sim", "status"]);
    assert.match(st.out, /^VM: 1\/3 simulators running/);
    assert.match(st.out, /\norg-app [0-9A-F-]+ Booted/);
    assert.match(ssh(["ios-dev", "cat .hatchery-sim/access.log"]).out, /hatchery-org-app hatchery-sim device\n/);
  });

  test("scp (sftp subsystem through the forced command) and scp -O both fetch a screenshot", () => {
    const p = ssh(["ios-dev", "hatchery-sim", "shot"]).out.trim();
    assert.match(p, /\.png$/);
    const dir = mkdtempSync(join(tmpdir(), "hios-scp-"));
    try {
      for (const extra of [[], ["-O"]]) {
        const out = join(dir, `s${extra.length}.png`);
        const r = spawnSync("scp", [...extra, `ios-dev:${p}`, out], { encoding: "utf8", timeout: 60_000 });
        assert.equal(r.status, 0, `scp ${extra.join(" ")}: ${r.stderr}`);
        assert.match(readFileSync(out, "utf8"), /^PNG /);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("restrict: no port forwarding, no pty; no command gives a hint", () => {
    // -W opens the same direct-tcpip channel a -L forward uses per connection.
    const fwd = ssh(["-W", "localhost:22", "ios-dev"], "");
    assert.notEqual(fwd.code, 0, "forwarding refused");
    assert.match(fwd.err, /administratively prohibited|open failed|forwarding failed/);
    const none = ssh(["ios-dev"]);
    assert.equal(none.code, 1);
    assert.match(none.err, /No interactive shell here/);
  });

  test("a removed drone's key stops working at the next sync", async () => {
    drones = ["hatchery-org-other"];
    ios.onDestroy(DRONE);
    assert.equal(existsSync(join(SOCKETS, DRONE, "devices")), false);
    const r = await ios.sync();
    assert.equal(r.message, "added 0 removed 1 kept 1");
    assert.equal((await mgmt("list", "")).stdout, "hatchery-org-other\n");
    ios.stop();
  });

  test("an old key copy is refused by the VM", async () => {
    drones = [DRONE];
    await ios.sync();
    const keyCopy = join(tmpdir(), "old-key");
    execFileSync("cp", [join(SOCKETS, DRONE, "devices/ios_ed25519"), keyCopy]);
    drones = [];
    ios.onDestroy(DRONE);
    await ios.sync();
    const r = ssh(["-i", keyCopy, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", `UserKnownHostsFile=${ios.knownHostsPath()}`, `sim@${host}`, "true"]);
    assert.equal(r.code, 255);
    assert.match(r.err, /Permission denied/);
    ios.stop();
  });
});
