/**
 * devices.ios key management: config, per-drone keys, and the VM side
 * (devices/ios/hatchery-sim-keys) run locally in place of `ssh sim@vm` — the
 * same script with the same SSH_ORIGINAL_COMMAND it gets on the VM. The real
 * ssh path is covered by tests/devices/run-ios-live.sh.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { IosDevices, droneSshConfig, loadDevicesConfig, type IosDeviceConfig, type Remote } from "./ios.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const KEYS = join(ROOT, "devices/ios/hatchery-sim-keys");
const SETUP = join(ROOT, "features/hatchery/hatchery-devices-setup");

describe("loadDevicesConfig", () => {
  test("absent / null → off; defaults; manageKey under <socketDir>/_devices", () => {
    assert.deepEqual(loadDevicesConfig(undefined, "/s"), { ios: null });
    assert.deepEqual(loadDevicesConfig({}, "/s"), { ios: null });
    const c = loadDevicesConfig({ ios: { enabled: true, host: "100.64.0.15" } }, "/s").ios!;
    assert.deepEqual(c, {
      enabled: true,
      host: "100.64.0.15",
      port: 22,
      user: "sim",
      hostAlias: "ios-dev",
      manageKey: "/s/_devices/ios_manage_ed25519",
      syncIntervalSec: 600,
    });
    assert.equal(loadDevicesConfig({ ios: { host: "x" } }, "/s").ios!.enabled, false, "enabled must be true explicitly");
    assert.equal(loadDevicesConfig({ ios: { enabled: true, host: "h", manageKey: "k/m" } }, "/s").ios!.manageKey, "/s/k/m");
  });

  test("invalid values are refused", () => {
    assert.throws(() => loadDevicesConfig([], "/s"), /devices: must be an object/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true } }, "/s"), /ios.host is required/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "-oProxyCommand=x" } }, "/s"), /ios.host is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", user: "Root;x" } }, "/s"), /ios.user is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", hostAlias: "a b" } }, "/s"), /ios.hostAlias is invalid/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", port: 0 } }, "/s"), /ios.port must be/);
    assert.throws(() => loadDevicesConfig({ ios: { enabled: true, host: "h", syncIntervalSec: 5 } }, "/s"), /syncIntervalSec/);
  });
});

/** hatchery-sim-keys, locally: what the management key's forced command does on the VM. */
function localRemote(ak: string, calls: string[]): Remote {
  return async (command, stdin) => {
    calls.push(command);
    const r = spawnSync("sh", [KEYS], {
      input: stdin,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: "/nonexistent", SSH_ORIGINAL_COMMAND: command, HATCHERY_SIM_AUTHORIZED_KEYS: ak, HATCHERY_SIM_BIN: "true" },
    });
    return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr };
  };
}

describe("IosDevices", () => {
  let dir: string;
  let ak: string;
  let calls: string[];
  let drones: string[];
  let cfg: IosDeviceConfig;
  let logs: string[];
  const make = (remote?: Remote, list?: () => Promise<string[]>) =>
    new IosDevices({
      cfg,
      socketDir: join(dir, "sockets"),
      listDrones: list ?? (async () => drones),
      remote: remote ?? localRemote(ak, calls),
      log: (m) => logs.push(m),
    });
  const managed = () =>
    readFileSync(ak, "utf8")
      .split("\n")
      .filter((l) => l.includes("hatchery-drone:"));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hios-"));
    ak = join(dir, "vm-home/.ssh/authorized_keys");
    mkdirSync(join(dir, "vm-home/.ssh"), { recursive: true });
    writeFileSync(
      ak,
      'restrict,command="/usr/local/bin/hatchery-sim-keys" ssh-ed25519 AAAAMANAGE hatchery-manage\n' +
        "restrict ssh-ed25519 AAAAHANDMADE levin@contro-code\n",
    );
    mkdirSync(join(dir, "sockets/_devices"), { recursive: true });
    writeFileSync(join(dir, "sockets/_devices/ios_manage_ed25519"), "fake private key\n", { mode: 0o600 });
    cfg = loadDevicesConfig({ ios: { enabled: true, host: "100.64.0.15" } }, join(dir, "sockets")).ios!;
    calls = [];
    drones = [];
    logs = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("ensureKey: keypair 0600, ssh_config for the drone, idempotent", async () => {
    const d = make();
    mkdirSync(join(dir, "sockets/hatchery-org-app"), { recursive: true });
    const pub = await d.ensureKey("hatchery-org-app");
    assert.match(pub, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
    const kdir = join(dir, "sockets/hatchery-org-app/devices");
    assert.equal(statSync(join(kdir, "ios_ed25519")).mode & 0o777, 0o600);
    assert.equal(statSync(kdir).mode & 0o777, 0o755);
    assert.equal(readFileSync(join(kdir, "ssh_config"), "utf8"), droneSshConfig(cfg));
    assert.match(readFileSync(join(kdir, "ios_ed25519.pub"), "utf8"), / hatchery-drone:hatchery-org-app\n$/);
    assert.equal(await d.ensureKey("hatchery-org-app"), pub, "same key on the next start");
    // two concurrent calls (start event + sync) make one key
    rmSync(kdir, { recursive: true });
    const [a, b] = await Promise.all([d.ensureKey("hatchery-org-app"), d.ensureKey("hatchery-org-app")]);
    assert.equal(a, b);
    await assert.rejects(d.ensureKey("../etc"), /invalid drone name/);
  });

  test("ensureKey: the private key belongs to the owner of the drone's socket dir (1000 if root)", { skip: process.getuid?.() !== 0 && "needs root" }, async () => {
    const d = make();
    mkdirSync(join(dir, "sockets/hatchery-a-b"), { recursive: true });
    chownSync(join(dir, "sockets/hatchery-a-b"), 4242, 4343);
    await d.ensureKey("hatchery-a-b");
    const st = statSync(join(dir, "sockets/hatchery-a-b/devices/ios_ed25519"));
    assert.deepEqual([st.uid, st.gid], [4242, 4343]);
    assert.equal(statSync(join(dir, "sockets/hatchery-a-b/devices/ssh_config")).uid, 0, "ssh_config stays root's (ssh accepts root-owned includes)");
    mkdirSync(join(dir, "sockets/hatchery-c-d"), { recursive: true }); // root-owned
    await d.ensureKey("hatchery-c-d");
    assert.equal(statSync(join(dir, "sockets/hatchery-c-d/devices/ios_ed25519")).uid, 1000);
  });

  test("sync: one forced-command line per drone; other lines kept; idempotent; removal on destroy", async () => {
    const d = make();
    drones = ["hatchery-org-app", "hatchery-env-contro"];
    const r = await d.sync();
    assert.equal(r.ok, true, r.message);
    assert.equal(r.message, "added 2 removed 0 kept 0");
    const lines = managed();
    assert.equal(lines.length, 2);
    for (const name of drones) {
      const pub = readFileSync(join(dir, `sockets/${name}/devices/ios_ed25519.pub`), "utf8").split(" ").slice(0, 2).join(" ");
      assert.ok(lines.includes(`restrict,command="/usr/local/bin/hatchery-sim-shell ${name}" ${pub} hatchery-drone:${name}`), lines.join("\n"));
    }
    const text = readFileSync(ak, "utf8");
    assert.match(text, /^restrict,command="\/usr\/local\/bin\/hatchery-sim-keys" ssh-ed25519 AAAAMANAGE hatchery-manage\nrestrict ssh-ed25519 AAAAHANDMADE levin@contro-code\n/);
    assert.equal(statSync(ak).mode & 0o777, 0o600);

    const mtime = statSync(ak).mtimeMs;
    const again = await d.sync();
    assert.equal(again.message, "added 0 removed 0 kept 2");
    assert.equal(statSync(ak).mtimeMs, mtime, "unchanged file is not rewritten");

    drones = ["hatchery-org-app"];
    d.onDestroy("hatchery-env-contro");
    assert.equal(existsSync(join(dir, "sockets/hatchery-env-contro/devices")), false, "key deleted");
    const after = await d.sync();
    assert.equal(after.message, "added 0 removed 1 kept 1");
    assert.deepEqual(managed().map((l) => l.split(" ").at(-1)), ["hatchery-drone:hatchery-org-app"]);
    assert.match(readFileSync(ak, "utf8"), /AAAAHANDMADE/);
    d.stop();
  });

  test("a respawned drone gets a new key and its line is replaced", async () => {
    const d = make();
    drones = ["hatchery-org-app"];
    await d.sync();
    const before = managed()[0];
    d.removeKey("hatchery-org-app");
    const r = await d.sync();
    assert.equal(r.message, "added 1 removed 1 kept 0");
    assert.notEqual(managed()[0], before);
    assert.equal(managed().length, 1);
  });

  test("VM offline: nothing lost, logged once, the next sync catches up", async () => {
    let up = false;
    const local = localRemote(ak, calls);
    const d = make(async (c, s) => (up ? local(c, s) : { code: 255, stdout: "", stderr: "ssh: connect to host 100.64.0.15 port 22: Connection timed out" }));
    drones = ["hatchery-org-app"];
    const r1 = await d.sync();
    assert.equal(r1.ok, false);
    assert.match(r1.message, /not reached or refused \(exit 255\): ssh: connect to host/);
    assert.ok(existsSync(join(dir, "sockets/hatchery-org-app/devices/ssh_config")), "drone side is ready regardless");
    await d.sync();
    assert.equal(logs.filter((l) => l.includes("sync failed")).length, 1, "same error logged once");
    up = true;
    const r2 = await d.sync();
    assert.equal(r2.ok, true);
    assert.equal(managed().length, 1);
    assert.ok(logs.some((l) => /synced 1 drone key/.test(l)));
  });

  test("no sync from an incomplete view: drone list failure or missing management key changes nothing on the VM", async () => {
    drones = ["hatchery-org-app"];
    await make().sync();
    const d = make(undefined, async () => {
      throw new Error("docker down");
    });
    const r = await d.sync();
    assert.equal(r.ok, false);
    assert.match(r.message, /drone list unavailable \(docker down\)/);
    assert.equal(managed().length, 1);
    rmSync(cfg.manageKey);
    const n = calls.length;
    const m = await make().sync();
    assert.match(m.message, /management key .* is missing/);
    assert.equal(calls.length, n, "no ssh without the key");
  });

  test("known_hosts learned by the management connection is handed to every drone", async () => {
    const kh = "100.64.0.15 ssh-ed25519 AAAAHOSTKEY\n";
    const local = localRemote(ak, calls);
    const d = make(async (c, s) => {
      writeFileSync(d.knownHostsPath(), kh); // what accept-new does on first contact
      return local(c, s);
    });
    drones = ["hatchery-org-app", "hatchery-org-two"];
    await d.sync();
    for (const n of drones) assert.equal(readFileSync(join(dir, `sockets/${n}/devices/known_hosts`), "utf8"), kh);
  });

  test("concurrent syncs are serialized and folded", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const local = localRemote(ak, calls);
    const d = make(async (c, s) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 50));
      try {
        return await local(c, s);
      } finally {
        inFlight--;
      }
    });
    drones = ["hatchery-a-b"];
    const p = Promise.all([d.sync(), d.sync(), d.sync(), d.sync()]);
    drones = ["hatchery-a-b", "hatchery-c-d"];
    await p;
    assert.equal(maxInFlight, 1);
    assert.ok(calls.length <= 2, `calls: ${calls.length}`);
    assert.equal(managed().length, 2, "the last state wins");
  });

  test("onStart: key and ssh_config right away, then a debounced sync", async () => {
    const d = make();
    drones = ["hatchery-org-app"];
    await d.onStart("hatchery-org-app");
    assert.ok(existsSync(join(dir, "sockets/hatchery-org-app/devices/ios_ed25519")));
    assert.equal(calls.length, 0);
    await new Promise((r) => setTimeout(r, 1300));
    assert.equal(calls.length, 1);
    assert.equal(managed().length, 1);
  });
});

describe("hatchery-sim-keys (management forced command)", () => {
  let dir: string;
  let ak: string;
  const keys = (cmd: string, input = "") => {
    const r = spawnSync("sh", [KEYS], {
      input,
      encoding: "utf8",
      env: { PATH: process.env.PATH, SSH_ORIGINAL_COMMAND: cmd, HATCHERY_SIM_AUTHORIZED_KEYS: ak, HATCHERY_SIM_BIN: "echo" },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hkeys-"));
    ak = join(dir, ".ssh/authorized_keys");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("only sync, list, reap; anything else refused", () => {
    for (const c of ["", "sh", "sync; id", "cat ~/.ssh/authorized_keys", "list x"]) {
      const r = keys(c);
      assert.equal(r.code, 1, c);
      assert.match(r.err, /allowed: sync \| list \| reap/);
    }
    assert.equal(keys("reap").out, "reap\n");
  });

  test("sync validates every line and changes nothing on a bad one", () => {
    assert.equal(keys("sync", "hatchery-a ssh-ed25519 AAAA\n").out, "added 1 removed 0 kept 0\n");
    const before = readFileSync(ak, "utf8");
    for (const bad of [
      "hatchery-b ssh-ed25519 AAAA extra",
      "Hatchery-B ssh-ed25519 AAAA",
      "-o ssh-ed25519 AAAA",
      'hatchery-b ssh-ed25519 AAAA"',
      "hatchery-b ssh-dss AAAA",
      "hatchery-b ssh-ed25519 AA,command=x",
      "hatchery-* ssh-ed25519 AAAA",
      "hatchery-a ssh-ed25519 AAAA\nhatchery-a ssh-ed25519 BBBB",
    ]) {
      const r = keys("sync", bad + "\n");
      assert.equal(r.code, 1, bad);
      assert.equal(readFileSync(ak, "utf8"), before, bad);
    }
    assert.equal(keys("list").out, "hatchery-a\n");
    assert.equal(keys("sync", "").out, "added 0 removed 1 kept 0\n");
    assert.equal(readFileSync(ak, "utf8"), "");
  });
});

describe("hatchery-devices-setup (drone side)", () => {
  let dir: string;
  const run = (env: Record<string, string> = {}) =>
    execFileSync("sh", [SETUP], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HATCHERY_DEVICES_DIR: join(dir, "mount/devices"), HATCHERY_DEVICES_HOME: join(dir, "home"), ...env },
    });
  const cfgPath = () => join(dir, "home/.ssh/config");
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hdev-"));
    mkdirSync(join(dir, "mount/devices"), { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("Include at the top of ~/.ssh/config, before existing Host blocks; idempotent; ssh resolves ios-dev", async () => {
    mkdirSync(join(dir, "home/.ssh"), { recursive: true });
    writeFileSync(cfgPath(), "Include ~/.ssh/hatchery-compute/config\n\nHost ios-dev\n  IdentityFile ~/.ssh/hatchery-ios\n");
    run();
    const inc = `Include ${join(dir, "mount/devices")}/ssh_config`;
    const text = readFileSync(cfgPath(), "utf8");
    assert.equal(text.split("\n")[0], inc);
    assert.match(text, /Host ios-dev\n {2}IdentityFile ~\/.ssh\/hatchery-ios\n$/);
    assert.equal(statSync(cfgPath()).mode & 0o777, 0o600);
    run();
    assert.equal(readFileSync(cfgPath(), "utf8"), text, "idempotent");
    // Missing ssh_config (feature off on the host): ssh still parses the config.
    const g0 = execFileSync("ssh", ["-F", cfgPath(), "-G", "somehost"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.match(g0, /^hostname somehost$/m);
    // With the host's ssh_config (paths rewritten to the test mount):
    const sc = droneSshConfig({ host: "100.64.0.15", port: 22, user: "sim", hostAlias: "ios-dev" }).replaceAll("/var/run/hatchery-sockets/devices", join(dir, "mount/devices"));
    writeFileSync(join(dir, "mount/devices/ssh_config"), sc);
    const g = execFileSync("ssh", ["-F", cfgPath(), "-G", "ios-dev"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, HOME: join(dir, "home") } });
    assert.match(g, /^hostname 100\.64\.0\.15$/m);
    assert.match(g, /^user sim$/m);
    assert.match(g, /^batchmode yes$/m);
    assert.match(g, new RegExp(`^identityfile ${join(dir, "mount/devices/ios_ed25519").replace(/[.]/g, "\\.")}$`, "m"));
    assert.match(g, /^identityfile ~\/.ssh\/hatchery-ios$/m, "a hand-made block still adds its key");
  });

  test("a mounted key the user does not own is copied to ~/.ssh/hatchery-devices (0600); removed again when it fits", { skip: process.getuid?.() !== 0 && "needs root" }, () => {
    const key = join(dir, "mount/devices/ios_ed25519");
    writeFileSync(key, "PRIVATE\n", { mode: 0o600 });
    chownSync(key, 4242, 4242);
    run();
    const copy = join(dir, "home/.ssh/hatchery-devices/ios_ed25519");
    assert.equal(readFileSync(copy, "utf8"), "PRIVATE\n");
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    chownSync(key, 0, 0);
    run();
    assert.equal(existsSync(copy), false);
  });

  test("root with a user name re-runs itself as that user", { skip: process.getuid?.() !== 0 && "needs root" }, () => {
    const out = spawnSync("sh", [SETUP, "nobody"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HATCHERY_DEVICES_DIR: join(dir, "mount/devices"), HATCHERY_DEVICES_HOME: join(dir, "nobody-home") },
    });
    assert.equal(out.status, 0, out.stderr);
    // nobody cannot write under a root-owned 0700 tmp dir: the script gives up quietly
    assert.equal(existsSync(join(dir, "nobody-home/.ssh/config")), false);
  });
});
