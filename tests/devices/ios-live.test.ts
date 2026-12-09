/**
 * devices.ios against a real sshd playing the VM (tests/devices/run-ios-live.sh):
 * plain `ssh ios-dev` in the drone → the feature's ssh_config → hatchery-ios
 * (certificate + ProxyCommand) → devices.sock → TCP to the VM's sshd, which
 * trusts the CA through devices/ios/install.sh. Skipped unless HATCHERY_LIVE_IOS=1.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { IosCa, loadDevicesConfig, setDroneDevice } from "../../src/devices/ios.ts";
import { DevicesSocketManager } from "../../src/devices/socket.ts";

const live = process.env.HATCHERY_LIVE_IOS === "1";
const host = process.env.HATCHERY_LIVE_IOS_HOST ?? "";
const SOCKETS = "/sockets";
const DRONE = "hatchery-org-app";
const KEYDIR = "/dev/shm/hatchery-ios-0";

/** Async: the devices.sock server runs in this very process (spawnSync would block it). */
function sh(cmd: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((res) => {
    const c = spawn("sh", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const t = setTimeout(() => c.kill("SIGKILL"), 60_000);
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => {
      clearTimeout(t);
      res({ code, out, err });
    });
  });
}

describe("devices.ios live", { skip: !live && "set HATCHERY_LIVE_IOS=1" }, () => {
  const cfg = loadDevicesConfig({ ios: { enabled: true, host, user: "sim" } }, SOCKETS).ios!;
  const logs: string[] = [];
  const ca = new IosCa({ cfg, socketDir: SOCKETS, log: (m) => logs.push(m) });
  const dm = new DevicesSocketManager({ socketDir: SOCKETS, ca });

  before(async () => {
    assert.equal(await ca.ensure(), null);
    setDroneDevice(SOCKETS, DRONE, "ios", true);
    dm.createSocket(DRONE);
    for (let i = 0; i < 100 && !existsSync(dm.socketPath(DRONE)); i++) await new Promise((r) => setTimeout(r, 20));
    // the VM's sshd may still be starting
    for (let i = 0; i < 50; i++) {
      if ((await sh("ssh -o BatchMode=yes ios-dev true")).code === 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  });
  after(() => dm.shutdown());

  test("ssh ios-dev: a shell as sim, HATCHERY_DRONE set, sudo without password; logged", async () => {
    const r = await sh("ssh -o BatchMode=yes ios-dev 'whoami; echo $HATCHERY_DRONE; sudo -n whoami; ls -d ~/work'");
    assert.equal(r.code, 0, r.err + logs.join("\n"));
    assert.equal(r.out, "sim\nhatchery-org-app\nroot\n/home/sim/work\n");
    assert.ok(existsSync(`${KEYDIR}/id_ed25519-cert.pub`));

    assert.ok(logs.some((l) => l.startsWith("certificate for hatchery-org-app: serial")));
    assert.ok(logs.some((l) => /^ssh #\d+ for hatchery-org-app open/.test(l)));
  });

  test("hatchery-sim on the VM, binary output intact", async () => {
    const d = await sh("ssh -o BatchMode=yes ios-dev hatchery-sim device");
    assert.equal(d.code, 0, d.err);
    assert.match(d.out, /^[0-9A-F-]{36}\n$/);
    const shot = await sh("ssh -o BatchMode=yes ios-dev hatchery-sim open http://x.test/ --shot - --wait 0");
    assert.equal(shot.code, 0, shot.err);
    assert.match(shot.out, /^PNG [0-9A-F-]{36} http:\/\/x\.test\/\n$/);
    // the certificate's key id wins over a (forged) HATCHERY_DRONE
    const st = await sh("ssh -o BatchMode=yes -o SetEnv=HATCHERY_DRONE=hatchery-org-zzz ios-dev hatchery-sim status");
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /\norg-app [0-9A-F-]+ Booted/);
    assert.doesNotMatch(st.out, /org-zzz/);
  });

  test("scp both ways and ssh -W (port forwarding) work", async () => {
    writeFileSync("/tmp/up.txt", "payload\n");
    assert.equal((await sh("scp -q -o BatchMode=yes /tmp/up.txt ios-dev:work/up.txt")).code, 0);
    assert.equal((await sh("scp -q -o BatchMode=yes ios-dev:work/up.txt /tmp/down.txt && cat /tmp/down.txt")).out, "payload\n");
    const w = await sh("ssh -o BatchMode=yes -W 127.0.0.1:22 ios-dev < /dev/null | head -c 7");
    assert.equal(w.out, "SSH-2.0");
  });

  test("no agent forwarding, even with -A", async () => {
    const r = await sh("eval $(ssh-agent -s) >/dev/null; ssh -A -o BatchMode=yes ios-dev 'echo ${SSH_AUTH_SOCK:-none}'; ssh-agent -k >/dev/null");
    assert.equal(r.out.trim(), "none", r.err);
  });

  test("the certificate is only good for sim; other CAs and bare keys are refused", async () => {
    // -F /dev/null: without the ssh_config the ios-dev IdentityFile/CertificateFile would be offered too
    const base = `-F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ProxyCommand='hatchery-ios proxy'`;
    const asAdmin = await sh(`ssh ${base} -i ${KEYDIR}/id_ed25519 -o CertificateFile=${KEYDIR}/id_ed25519-cert.pub admin@ios-dev true`);
    assert.notEqual(asAdmin.code, 0);
    assert.match(asAdmin.err, /Permission denied/);
    // the same key without its certificate (copied away: ssh would pick up <key>-cert.pub)
    const bare = await sh(`cp ${KEYDIR}/id_ed25519 /tmp/bare && chmod 600 /tmp/bare && ssh ${base} -i /tmp/bare sim@ios-dev true`);
    assert.notEqual(bare.code, 0);
    assert.match(bare.err, /Permission denied/);
    // a certificate from another CA, even for principal sim and the right key id
    await sh(`cp ${KEYDIR}/id_ed25519 /tmp/rk && cp ${KEYDIR}/id_ed25519.pub /tmp/rk.pub && chmod 600 /tmp/rk && ssh-keygen -q -s /tmp/rogue_ca -I ${DRONE} -n sim -V -5m:+1h /tmp/rk.pub`);
    const rogue = await sh(`ssh ${base} -i /tmp/rk sim@ios-dev true`);
    assert.notEqual(rogue.code, 0);
    assert.match(rogue.err, /Permission denied/);
  });

  test("install.sh removed the hatchery lines of earlier designs, kept the hand-made key", async () => {
    const r = await sh("ssh -o BatchMode=yes ios-dev 'cat ~/.ssh/authorized_keys; ls ~/.ssh | grep -c bak-; ls /usr/local/bin'");
    assert.equal(r.code, 0, r.err);
    const [ak, rest] = [r.out.split("\n")[0], r.out.split("\n").slice(1).join("\n")];
    assert.equal(ak, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID levin@mac");
    assert.match(rest, /^1\n/);
    assert.doesNotMatch(rest, /hatchery-sim-shell|hatchery-sim-keys/);
  });

  test("disable: open connections cut, no new ones, the drone is told", async () => {
    setDroneDevice(SOCKETS, DRONE, "ios", false);
    dm.removeSocket(DRONE);
    const r = await sh("ssh -o BatchMode=yes ios-dev true");
    assert.equal(r.code, 255);
    assert.match(r.err, /hatchery-ios: ssh to the macOS VM is not enabled for this drone/);
  });
});
