/**
 * devices.ios host side: config, the per-drone opt-in, cleanup of the old
 * per-drone key dirs, argument checks and encoding, the management routes, and
 * devices/ios/install.sh's authorized_keys step. The socket path end to end is
 * in socket.test.ts; real ssh in tests/devices/run-ios-live.sh.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  encodeArg,
  isDeviceEnabled,
  listDroneDevices,
  loadDevicesConfig,
  readDroneDevices,
  remoteCommand,
  removeLegacyDeviceDirs,
  setDroneDevice,
  sshArgs,
  validateArgs,
} from "./ios.ts";
import { handleDevicesManagement, type DevicesAdmin } from "./management.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const INSTALL = join(ROOT, "devices/ios/install.sh");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hios-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("loadDevicesConfig", () => {
  test("absent / null → off; defaults; manageKey under <socketDir>/_devices; old keys ignored", () => {
    assert.deepEqual(loadDevicesConfig(undefined, "/s"), { ios: null });
    assert.deepEqual(loadDevicesConfig({}, "/s"), { ios: null });
    const c = loadDevicesConfig({ ios: { enabled: true, host: "100.64.0.15", hostAlias: "ios-dev", syncIntervalSec: 600 } }, "/s").ios!;
    assert.deepEqual(c, {
      enabled: true,
      host: "100.64.0.15",
      port: 22,
      user: "sim",
      manageKey: "/s/_devices/ios_manage_ed25519",
      maxConcurrent: 4,
      callTimeoutSec: 1800,
      reapIntervalSec: 600,
    });
    assert.equal(loadDevicesConfig({ ios: { host: "x" } }, "/s").ios!.enabled, false, "enabled must be true explicitly");
    assert.equal(loadDevicesConfig({ ios: { enabled: true, host: "h", manageKey: "k/m" } }, "/s").ios!.manageKey, "/s/k/m");
  });

  test("invalid values are refused", () => {
    assert.throws(() => loadDevicesConfig([], "/s"), /devices: must be an object/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true } }, "/s"), /ios.host is required/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "-oProxyCommand=x" } }, "/s"), /ios.host is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", user: "Root;x" } }, "/s"), /ios.user is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", port: 0 } }, "/s"), /ios.port must be/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", maxConcurrent: 0 } }, "/s"), /maxConcurrent/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", callTimeoutSec: 1 } }, "/s"), /callTimeoutSec/);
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

describe("arguments", () => {
  test("validateArgs: subcommand allow-list, sizes, types", () => {
    assert.deepEqual(validateArgs(["open", "http://x/", "--shot", "-"]), ["open", "http://x/", "--shot", "-"]);
    for (const [v, re] of [
      [[], /no subcommand/],
      ["status", /no subcommand/],
      [["reap"], /unknown subcommand "reap"/],
      [["sh", "-c", "id"], /unknown subcommand/],
      [["status", 1], /must be strings/],
      [["open", "a\0b"], /NUL/],
      [["open", "x".repeat(4097)], /longer than 4096/],
      [Array(33).fill("status"), /at most 32/],
    ] as const) {
      assert.throws(() => validateArgs(v), re as RegExp, JSON.stringify(v).slice(0, 40));
    }
  });

  test("encoding: one safe word per argument, lossless; drone name checked", () => {
    for (const a of ["", "status", "http://x/?a=1&b=2 3", "$(id)`id`;'\"\n", "ü€😀"]) {
      const w = encodeArg(a);
      assert.match(w, /^x[A-Za-z0-9+/=]*$/);
      assert.equal(Buffer.from(w.slice(1), "base64").toString("utf8"), a);
    }
    assert.deepEqual(remoteCommand("hatchery-org-app", ["status"]), ["run", "hatchery-org-app", "xc3RhdHVz"]);
    assert.throws(() => remoteCommand("Evil;x", ["status"]), /invalid drone name/);
  });

  test("sshArgs: host key only, batch mode, accept-new into the host's known_hosts, -- before the host", () => {
    const cfg = loadDevicesConfig({ ios: { enabled: true, host: "100.64.0.15" } }, "/s").ios!;
    const a = sshArgs(cfg, "/s/_devices/known_hosts", ["run", "d", "x"]);
    assert.deepEqual(a.slice(0, 2), ["-i", "/s/_devices/ios_manage_ed25519"]);
    for (const o of ["IdentitiesOnly=yes", "BatchMode=yes", "StrictHostKeyChecking=accept-new", "UserKnownHostsFile=/s/_devices/known_hosts"]) assert.ok(a.includes(o), o);
    assert.deepEqual(a.slice(-5), ["--", "100.64.0.15", "run", "d", "x"]);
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

describe("install.sh --keys-only (authorized_keys on the VM)", () => {
  const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHOSTKEY0000000000000000000000000000000000";
  const LINE = `restrict,command="/usr/local/bin/hatchery-sim-shell" ${KEY} hatchery-host`;
  const run = (ak: string, ...args: string[]) => {
    const r = spawnSync("sh", [INSTALL, "--keys-only", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HATCHERY_SIM_AUTHORIZED_KEYS: ak } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  test("the old file (9 drone keys, management key, a hand-made key) becomes exactly the host key line; backup kept", () => {
    const ak = join(dir, "authorized_keys");
    const old = [
      'restrict,command="/usr/local/bin/hatchery-sim-keys" ssh-ed25519 AAAAMANAGE hatchery-manage',
      "restrict ssh-ed25519 AAAAHANDMADE levin@contro-code",
      ...Array.from({ length: 9 }, (_, i) => `restrict,command="/usr/local/bin/hatchery-sim-shell hatchery-d${i}" ssh-ed25519 AAAAD${i} hatchery-drone:hatchery-d${i}`),
    ];
    writeFileSync(ak, old.join("\n") + "\n\n");
    const r = run(ak, KEY + " comment");
    assert.equal(r.code, 0, r.err);
    assert.equal(readFileSync(ak, "utf8"), LINE + "\n");
    assert.match(r.out, /removed 11 other line\(s\)/);
    assert.match(r.out, /removed: levin@contro-code/);
    assert.match(r.out, /removed: hatchery-drone:hatchery-d8/);
    const bak = readdirSync(dir).filter((f) => f.startsWith("authorized_keys.bak-"));
    assert.equal(bak.length, 1);
    assert.equal(readFileSync(join(dir, bak[0]), "utf8"), old.join("\n") + "\n\n");
    const again = run(ak, KEY);
    assert.match(again.out, /already only the hatchery host key/);
  });

  test("no key argument: reuses the key of the old management line (or a previous install); none → error", () => {
    const ak = join(dir, "authorized_keys");
    writeFileSync(ak, `restrict,command="/usr/local/bin/hatchery-sim-keys" ${KEY} hatchery-manage\nrestrict ssh-ed25519 AAAAX x\n`);
    assert.equal(run(ak).code, 0);
    assert.equal(readFileSync(ak, "utf8"), LINE + "\n");
    assert.equal(run(ak).code, 0);
    const empty = join(dir, "empty");
    writeFileSync(empty, "");
    const r = run(empty);
    assert.equal(r.code, 1);
    assert.match(r.err, /no hatchery host key given/);
    for (const bad of ["ssh-rsa AAAA", "ssh-ed25519", 'ssh-ed25519 AAAA"x']) {
      assert.equal(run(empty, bad).code, 1, bad);
    }
    assert.equal(readFileSync(empty, "utf8"), "");
  });
});
