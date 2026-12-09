/**
 * devices.ios host side: config, the per-drone opt-in, cleanup of the old
 * per-drone key dirs, the management routes and the CA (real ssh-keygen). The
 * socket end to end is in socket.test.ts; real ssh and sshd (install.sh) in
 * tests/devices/run-ios-live.sh.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BadRequest,
  IosCa,
  isDeviceEnabled,
  listDroneDevices,
  loadDevicesConfig,
  parsePublicKey,
  readDroneDevices,
  removeLegacyDeviceDirs,
  setDroneDevice,
} from "./ios.ts";
import { handleDevicesManagement, type DevicesAdmin } from "./management.ts";


let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hios-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("loadDevicesConfig", () => {
  test("absent / null → off; defaults; CA under <socketDir>/_devices; keys of earlier designs ignored", () => {
    assert.deepEqual(loadDevicesConfig(undefined, "/s"), { ios: null });
    assert.deepEqual(loadDevicesConfig({}, "/s"), { ios: null });
    const c = loadDevicesConfig(
      { ios: { enabled: true, host: "100.64.0.15", hostAlias: "ios-dev", syncIntervalSec: 600, manageKey: "/k", maxConcurrent: 4, callTimeoutSec: 9 } },
      "/s",
    ).ios!;
    assert.deepEqual(c, { enabled: true, host: "100.64.0.15", port: 22, user: "sim", caKey: "/s/_devices/ios_ca", certValidityMin: 60, maxConnections: 8 });
    assert.equal(loadDevicesConfig({ ios: { host: "x" } }, "/s").ios!.enabled, false, "enabled must be true explicitly");
    assert.equal(loadDevicesConfig({ ios: { enabled: true, host: "h", caKey: "k/ca" } }, "/s").ios!.caKey, "/s/k/ca");
  });

  test("invalid values are refused", () => {
    assert.throws(() => loadDevicesConfig([], "/s"), /devices: must be an object/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true } }, "/s"), /ios.host is required/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "-oProxyCommand=x" } }, "/s"), /ios.host is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", user: "Root;x" } }, "/s"), /ios.user is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", port: 0 } }, "/s"), /ios.port must be/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", certValidityMin: 2 } }, "/s"), /certValidityMin/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", maxConnections: 0 } }, "/s"), /maxConnections/);
  });
});

describe("per-drone opt-in (<drone>.devices.json)", () => {
  test("enable / disable / list; file outside the drone's dir; empty set removes it", () => {
    assert.deepEqual(readDroneDevices(dir, "hatchery-org-app"), []);
    assert.deepEqual(setDroneDevice(dir, "hatchery-org-app", "ios", true), ["ios"]);
    assert.equal(readFileSync(join(dir, "hatchery-org-app.devices.json"), "utf8"), '{"ios":true}\n');
    assert.equal(isDeviceEnabled(dir, "hatchery-org-app", "ios"), true);
    assert.deepEqual(setDroneDevice(dir, "hatchery-org-app", "ios", true), ["ios"], "idempotent");
    setDroneDevice(dir, "hatchery-env-contro", "ios", true);
    assert.deepEqual(listDroneDevices(dir), [
      { drone: "hatchery-env-contro", devices: ["ios"] },
      { drone: "hatchery-org-app", devices: ["ios"] },
    ]);
    assert.deepEqual(setDroneDevice(dir, "hatchery-org-app", "ios", false), []);
    assert.equal(existsSync(join(dir, "hatchery-org-app.devices.json")), false);
    assert.equal(isDeviceEnabled(dir, "hatchery-org-app", "ios"), false);
  });

  test("broken files and bad names count as disabled; bad names cannot be written", () => {
    writeFileSync(join(dir, "hatchery-a-b.devices.json"), "{nope");
    assert.deepEqual(readDroneDevices(dir, "hatchery-a-b"), []);
    writeFileSync(join(dir, "hatchery-c-d.devices.json"), '{"ios":"yes"}');
    assert.equal(isDeviceEnabled(dir, "hatchery-c-d", "ios"), false);
    assert.equal(isDeviceEnabled(dir, "../x", "ios"), false);
    assert.throws(() => setDroneDevice(dir, "../x", "ios", true), /invalid drone name/);
    assert.throws(() => setDroneDevice(dir, "A", "ios", true), /invalid drone name/);
  });
});

describe("removeLegacyDeviceDirs", () => {
  test("removes <drone>/devices/ (also a symlink), nothing else", () => {
    for (const d of ["hatchery-a-b", "hatchery-c-d", "hatchery-e-f"]) mkdirSync(join(dir, d), { recursive: true });
    mkdirSync(join(dir, "hatchery-a-b/devices"));
    writeFileSync(join(dir, "hatchery-a-b/devices/ios_ed25519"), "old key");
    writeFileSync(join(dir, "hatchery-a-b/creds.sock"), "");
    symlinkSync("/etc", join(dir, "hatchery-c-d/devices"));
    mkdirSync(join(dir, "_devices"));
    writeFileSync(join(dir, "_devices/ios_manage_ed25519"), "host key");
    mkdirSync(join(dir, "_devices/devices"));
    writeFileSync(join(dir, "hatchery-e-f.devices.json"), '{"ios":true}');
    assert.deepEqual(removeLegacyDeviceDirs(dir).sort(), ["hatchery-a-b", "hatchery-c-d"]);
    assert.deepEqual(readdirSync(join(dir, "hatchery-a-b")), ["creds.sock"]);
    assert.equal(existsSync(join(dir, "hatchery-c-d/devices")), false);
    assert.ok(existsSync("/etc/hostname") || existsSync("/etc/passwd"), "symlink target untouched");
    assert.ok(existsSync(join(dir, "_devices/ios_manage_ed25519")));
    assert.ok(existsSync(join(dir, "_devices/devices")), "only drone dirs");
    assert.deepEqual(removeLegacyDeviceDirs(dir), [], "idempotent");
    assert.deepEqual(removeLegacyDeviceDirs(join(dir, "missing")), []);
  });
});

describe("management routes", () => {
  let server: Server;
  let sock: string;
  let sockets: Set<string>;
  let drones: Record<string, "running" | "stopped">;
  let configured: boolean;

  const call = (method: string, body?: unknown): Promise<{ status: number; body: any }> =>
    new Promise((res, rej) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const r = request({ socketPath: sock, method, path: "/devices" }, (resp) => {
        let t = "";
        resp.on("data", (c) => (t += c));
        resp.on("end", () => res({ status: resp.statusCode!, body: JSON.parse(t) }));
      });
      r.on("error", rej);
      r.end(data);
    });

  beforeEach(async () => {
    sockets = new Set();
    drones = { "hatchery-org-app": "running", "hatchery-org-off": "stopped" };
    configured = true;
    const admin: DevicesAdmin = {
      socketDir: dir,
      get sockets() {
        return configured ? { createSocket: (d: string) => void sockets.add(d), removeSocket: (d: string) => void sockets.delete(d), has: (d: string) => sockets.has(d) } : null;
      },
      droneState: async (d) => drones[d] ?? null,
    };
    sock = join(dir, "_management.sock");
    server = createServer(async (req, res) => {
      if (!(await handleDevicesManagement(admin, req, res))) {
        res.writeHead(404);
        res.end("{}");
      }
    });
    await new Promise<void>((r) => server.listen(sock, r));
  });
  afterEach(() => server.close());

  test("enable a running drone: state file + socket at once; disable removes both", async () => {
    const r = await call("POST", { drone: "hatchery-org-app", device: "ios", enabled: true });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { drone: "hatchery-org-app", devices: ["ios"], configured: true, socket: true, running: true });
    assert.ok(sockets.has("hatchery-org-app"));
    assert.deepEqual((await call("GET")).body, { configured: true, drones: [{ drone: "hatchery-org-app", devices: ["ios"] }] });
    const d = await call("POST", { drone: "hatchery-org-app", device: "ios", enabled: false });
    assert.deepEqual(d.body.devices, []);
    assert.equal(sockets.has("hatchery-org-app"), false);
    assert.equal(existsSync(join(dir, "hatchery-org-app.devices.json")), false);
  });

  test("a stopped drone is only recorded; without devices.ios in config.json too; unknown drones refused", async () => {
    const r = await call("POST", { drone: "hatchery-org-off", device: "ios", enabled: true });
    assert.equal(r.body.socket, false);
    assert.equal(r.body.running, false);
    assert.ok(isDeviceEnabled(dir, "hatchery-org-off", "ios"));
    configured = false;
    const n = await call("POST", { drone: "hatchery-org-app", device: "ios", enabled: true });
    assert.equal(n.status, 200);
    assert.equal(n.body.configured, false);
    assert.equal(sockets.size, 0);
    assert.equal((await call("POST", { drone: "hatchery-nope", device: "ios", enabled: true })).status, 404);
    // Disabling works for a drone that is gone (cleans up its state).
    setDroneDevice(dir, "hatchery-gone", "ios", true);
    assert.equal((await call("POST", { drone: "hatchery-gone", device: "ios", enabled: false })).status, 200);
    assert.equal(isDeviceEnabled(dir, "hatchery-gone", "ios"), false);
  });

  test("bad requests", async () => {
    assert.equal((await call("POST", { drone: "../x", device: "ios", enabled: true })).status, 400);
    assert.match((await call("POST", { drone: "hatchery-org-app", device: "android", enabled: true })).body.error, /unknown device/);
    assert.equal((await call("POST", { drone: "hatchery-org-app", device: "ios", enabled: "yes" })).status, 400);
    assert.equal((await call("DELETE")).status, 405);
  });
});

describe("the CA (real ssh-keygen)", () => {
  const keygen = (path: string) => {
    const r = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "drone-key", "-f", path]);
    assert.equal(r.status, 0, r.stderr?.toString());
    return readFileSync(`${path}.pub`, "utf8");
  };

  test("ensure creates the CA once (0600 key, public key); half a CA is reported, not overwritten", async () => {
    const logs: string[] = [];
    const cfg = loadDevicesConfig({ ios: { enabled: true, host: "h" } }, dir).ios!;
    const ca = new IosCa({ cfg, socketDir: dir, log: (m) => logs.push(m) });
    assert.equal(ca.publicKey(), null);
    assert.match(ca.unavailable()!, /missing/);
    assert.equal(await ca.ensure(), null);
    assert.match(ca.publicKey()!, /^ssh-ed25519 \S+ hatchery-ios-ca$/);
    assert.equal(statSync(cfg.caKey).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, "_devices")).mode & 0o777, 0o700);
    const pub = ca.publicKey();
    assert.equal(await ca.ensure(), null);
    assert.equal(ca.publicKey(), pub, "not regenerated");
    assert.equal(logs.filter((l) => l.startsWith("created the CA")).length, 1);
    rmSync(`${cfg.caKey}.pub`);
    assert.match((await ca.ensure())!, /half a CA/);
    assert.ok(existsSync(cfg.caKey));
  });

  test("sign: principal sim, key id = the drone, ~1 h, only pty + port forwarding; logged", async () => {
    const logs: string[] = [];
    const cfg = loadDevicesConfig({ ios: { enabled: true, host: "h" } }, dir).ios!;
    const ca = new IosCa({ cfg, socketDir: dir, log: (m) => logs.push(m) });
    await ca.ensure();
    const pub = keygen(join(dir, "k"));
    const c = await ca.sign("hatchery-org-app", pub);
    assert.equal(c.drone, "hatchery-org-app");
    assert.equal(c.keyId, "hatchery-org-app");
    assert.equal(c.user, "sim");
    assert.equal(c.workDir, "/Users/sim/work/hatchery-org-app");
    assert.equal(c.fingerprint, parsePublicKey(pub).fingerprint);
    assert.ok(Math.abs(Date.parse(c.validBefore) - Date.now() - 60 * 60_000) < 5_000);
    writeFileSync(join(dir, "k-cert.pub"), c.certificate + "\n");
    const info = spawnSync("ssh-keygen", ["-L", "-f", join(dir, "k-cert.pub")]).stdout.toString();
    assert.match(info, /Type: ssh-ed25519-cert-v01@openssh.com user certificate/);
    assert.match(info, /Key ID: "hatchery-org-app"/);
    assert.match(info, new RegExp(`Serial: ${c.serial}`));
    assert.match(info, /Principals: \n\s+sim\n/);
    assert.match(info, /Extensions: \n\s+permit-port-forwarding\n\s+permit-pty\n/);
    assert.doesNotMatch(info, /agent-forwarding|X11|user-rc/);
    const caFpr = parsePublicKey(ca.publicKey()!).fingerprint;
    assert.ok(info.includes(`Signing CA: ED25519 ${caFpr}`), info);
    assert.ok(logs.some((l) => l.startsWith(`certificate for hatchery-org-app: serial ${c.serial}, key ${c.fingerprint}, principal sim, valid until`)));
    const c2 = await ca.sign("hatchery-org-app", pub);
    assert.notEqual(c2.serial, c.serial, "serials are unique");
    assert.deepEqual(readdirSync(join(dir, "_devices", "tmp")), [], "no temp files left");
  });

  test("only ed25519 public keys; bad drone names refused", async () => {
    const cfg = loadDevicesConfig({ ios: { enabled: true, host: "h" } }, dir).ios!;
    const ca = new IosCa({ cfg, socketDir: dir });
    await ca.ensure();
    const pub = keygen(join(dir, "k"));
    for (const bad of [undefined, 42, "", "ssh-rsa AAAAB3NzaC1yc2E", "ssh-ed25519 AAAA", pub + "\nssh-ed25519 x", ca.publicKey()!.replace(/AAAA/, "AAAB"), "x".repeat(500)]) {
      await assert.rejects(ca.sign("hatchery-org-app", bad), BadRequest, String(bad));
    }
    await assert.rejects(ca.sign("../etc", pub), BadRequest);
    assert.equal(parsePublicKey(pub.trim()).key, pub.trim().split(" ").slice(0, 2).join(" "));
  });
});
