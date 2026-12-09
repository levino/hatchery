/**
 * devices.sock end to end, without a VM: the drone's helper
 * (features/hatchery/hatchery-ios.mjs: cert + proxy) → devices.sock → the CA
 * (real ssh-keygen) and a TCP pipe to a local echo server standing in for the
 * VM's sshd. Real ssh/sshd: tests/devices/run-ios-live.sh.
 */
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { IosCa, loadDevicesConfig, setDroneDevice } from "./ios.ts";
import { DevicesSocketManager } from "./socket.ts";

const ROOT = resolve(import.meta.dirname, "../..");
const HELPER = join(ROOT, "features/hatchery/hatchery-ios.mjs");
const DRONE = "hatchery-org-app";

let dir: string;
let sockets: string;
let logs: string[];
let dm: DevicesSocketManager;
let ca: IosCa;
let vm: Server;
let vmPort: number;
let vmConns: Socket[];

async function start(over: Record<string, unknown> = {}, o: { noCa?: boolean; vmPort?: number } = {}) {
  const cfg = loadDevicesConfig({ ios: { enabled: true, host: "127.0.0.1", port: o.vmPort ?? vmPort, ...over } }, sockets).ios!;
  ca = new IosCa({ cfg, socketDir: sockets, log: (m) => logs.push(m) });
  if (!o.noCa) assert.equal(await ca.ensure(), null);
  dm = new DevicesSocketManager({ socketDir: sockets, ca });
}

async function enable(drone = DRONE) {
  setDroneDevice(sockets, drone, "ios", true);
  dm.createSocket(drone);
  for (let i = 0; i < 100 && !existsSync(dm.socketPath(drone)); i++) await new Promise((r) => setTimeout(r, 10));
}

const keyDir = (drone = DRONE) => join(dir, `keys-${drone}`);

/** The helper, as ssh runs it. */
function helper(args: string[], o: { drone?: string; input?: Buffer | string; keepOpen?: boolean; env?: Record<string, string> } = {}) {
  const drone = o.drone ?? DRONE;
  const c = spawn(process.execPath, [HELPER, ...args], {
    env: {
      PATH: process.env.PATH,
      HOME: join(dir, `home-${drone}`),
      HATCHERY_DEVICES_SOCK: dm.socketPath(drone),
      HATCHERY_IOS_DIR: keyDir(drone),
      ...o.env,
    },
  });
  const done = new Promise<{ code: number | null; out: Buffer; err: string }>((res) => {
    const out: Buffer[] = [];
    let err = "";
    c.stdout.on("data", (d) => out.push(d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => res({ code, out: Buffer.concat(out), err }));
  });
  if (!o.keepOpen) c.stdin.end(o.input ?? "");
  else if (o.input) c.stdin.write(o.input);
  return Object.assign(done, { child: c });
}

function raw(drone: string, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((res, rej) => {
    const r = request({ socketPath: dm.socketPath(drone), method, path, headers }, (resp) => {
      let t = "";
      resp.on("data", (c) => (t += c));
      resp.on("end", () => res({ status: resp.statusCode!, body: t ? JSON.parse(t) : null }));
    });
    r.on("error", rej);
    r.end(body);
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hdev-"));
  sockets = join(dir, "sockets");
  mkdirSync(sockets, { recursive: true });
  logs = [];
  vmConns = [];
  vm = createServer((s) => {
    vmConns.push(s);
    s.on("error", () => {});
    s.write("SSH-2.0-fake\r\n");
    s.pipe(s);
  });
  await new Promise<void>((r) => vm.listen(0, "127.0.0.1", r));
  vmPort = (vm.address() as { port: number }).port;
});
afterEach(async () => {
  dm?.shutdown();
  for (const s of vmConns) s.destroy();
  await new Promise((r) => vm.close(r));
  rmSync(dir, { recursive: true, force: true });
});

describe("devices.sock", () => {
  test("cert: ephemeral key in the drone's dir, certificate for principal sim with key id = drone, SetEnv include", async () => {
    await start();
    await enable();
    const r = await helper(["cert"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out.toString(), /^certificate for hatchery-org-app \(serial \d+\) valid until .*; work in \/Users\/sim\/work\/hatchery-org-app\n$/);
    assert.equal(statSync(keyDir()).mode & 0o777, 0o700);
    assert.equal(statSync(join(keyDir(), "id_ed25519")).mode & 0o777, 0o600);
    const info = spawnSync("ssh-keygen", ["-L", "-f", join(keyDir(), "id_ed25519-cert.pub")]).stdout.toString();
    assert.match(info, /Key ID: "hatchery-org-app"/);
    assert.match(info, /Principals: \n\s+sim\n/);
    const ssh = join(dir, "home-hatchery-org-app/.ssh");
    assert.equal(
      readFileSync(join(ssh, "hatchery-ios.conf"), "utf8"),
      "# Written by hatchery-ios (docs/devices.mdx); included from ~/.ssh/config.\nMatch host ios-dev\n  SetEnv HATCHERY_DRONE=hatchery-org-app\n",
    );
    // the include goes on top of an existing ~/.ssh/config, once
    writeFileSync(join(ssh, "config"), "Host other\n  User x\n");
    await helper(["cert", "--force"]);
    await helper(["cert", "--force"]);
    assert.equal(readFileSync(join(ssh, "config"), "utf8"), `Include ${join(ssh, "hatchery-ios.conf")}\nHost other\n  User x\n`);
    // one issued certificate per request, each logged (the first plus two forced)
    assert.equal(logs.filter((l) => l.startsWith("certificate for hatchery-org-app: serial")).length, 3);
  });

  test("cert is renewed only when needed: still valid → no request; near expiry, --force or a new key → new one", async () => {
    await start();
    await enable();
    const issued = () => logs.filter((l) => l.startsWith("certificate for")).length;
    assert.equal((await helper(["cert", "--quiet"])).code, 0);
    assert.equal(issued(), 1);
    const q = await helper(["cert", "--quiet"]);
    assert.equal(q.code, 0);
    assert.equal(q.out.length + q.err.length, 0, "quiet");
    assert.equal(issued(), 1, "valid for ~60 min: no new certificate");
    assert.equal((await helper(["cert"], { env: { HATCHERY_IOS_RENEW_MIN: "61" } })).code, 0);
    assert.equal(issued(), 2, "less than the margin left: renewed");
    assert.equal((await helper(["cert", "--force"])).code, 0);
    assert.equal(issued(), 3);
    rmSync(join(keyDir(), "id_ed25519"));
    assert.equal((await helper(["cert"])).code, 0);
    assert.equal(issued(), 4, "new key → new certificate");
    const st = await helper(["status"]);
    assert.match(st.out.toString(), /certificate for hatchery-org-app \(serial \d+\) valid for (59|60) more min/);
  });

  test("the drone name comes from the socket, never from the request", async () => {
    await start();
    await enable();
    await enable("hatchery-org-other");
    assert.equal((await helper(["cert"], { drone: "hatchery-org-other" })).code, 0);
    const info = spawnSync("ssh-keygen", ["-L", "-f", join(keyDir("hatchery-org-other"), "id_ed25519-cert.pub")]).stdout.toString();
    assert.match(info, /Key ID: "hatchery-org-other"/);
    const pub = readFileSync(join(keyDir("hatchery-org-other"), "id_ed25519.pub"), "utf8");
    const r = await raw(DRONE, "POST", "/ios/cert", JSON.stringify({ publicKey: pub, drone: "hatchery-org-other", keyId: "x", principal: "root" }));
    assert.equal(r.status, 200);
    assert.equal(r.body.keyId, DRONE);
    assert.equal(r.body.user, "sim");
  });

  test("proxy: a pipe to the VM's sshd, both ways; opening and closing logged with bytes", async () => {
    await start();
    await enable();
    const p = helper(["proxy"], { input: "hello vm\n" });
    const r = await p;
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.toString(), "SSH-2.0-fake\r\nhello vm\n");
    for (let i = 0; i < 50 && !logs.some((l) => / closed after/.test(l)); i++) await new Promise((res) => setTimeout(res, 20));
    assert.ok(logs.some((l) => /^ssh #\d+ for hatchery-org-app open \(1\/8\)$/.test(l)), logs.join("\n"));
    assert.ok(logs.some((l) => /^ssh #\d+ for hatchery-org-app closed after \d+s \(to VM 9B, from VM 23B\)/.test(l)), logs.join("\n"));
    assert.equal(dm.open(DRONE), 0);
  });

  test("binary data passes the pipe unchanged", async () => {
    await start();
    await enable();
    const data = Buffer.alloc(300_000);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
    const r = await helper(["proxy"], { input: data });
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.subarray("SSH-2.0-fake\r\n".length).equals(data));
  });

  test("refusals: no socket, not enabled (403), CA missing (503), VM down (502) → exit 69 with a message", async () => {
    await start();
    const none = await helper(["proxy"]);
    assert.equal(none.code, 69);
    assert.match(none.err, /not enabled for this drone \(no devices.sock\).*hatchery devices enable <drone> ios/);
    assert.equal((await helper(["status"])).code, 69);

    await enable();
    setDroneDevice(sockets, DRONE, "ios", false); // state says off, socket still there (race)
    const off = await helper(["cert"]);
    assert.equal(off.code, 69);
    assert.match(off.err, /iOS is not enabled for this drone \(on the host: hatchery devices enable hatchery-org-app ios\)/);
    dm.shutdown();

    rmSync(join(sockets, "_devices"), { recursive: true, force: true });
    await start({}, { noCa: true });
    await enable();
    const noCa = await helper(["cert"]);
    assert.equal(noCa.code, 69);
    assert.match(noCa.err, /cannot issue certificates: the CA .*ios_ca is missing/);
    dm.shutdown();

    await start({}, { vmPort: 1 });
    await enable();
    const down = await helper(["proxy"]);
    assert.equal(down.code, 69);
    assert.match(down.err, /the macOS VM \(127\.0\.0\.1:1\) is not reachable/);
    assert.ok(logs.some((l) => l.startsWith("ssh to the VM for hatchery-org-app failed:")));
    assert.equal(dm.open(DRONE), 0);
  });

  test("per-drone connection limit (429 → exit 75); other drones unaffected", async () => {
    await start({ maxConnections: 2 });
    await enable();
    await enable("hatchery-org-other");
    const a = helper(["proxy"], { keepOpen: true });
    const b = helper(["proxy"], { keepOpen: true });
    for (let i = 0; i < 100 && dm.open(DRONE) < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(dm.open(DRONE), 2);
    const c = await helper(["proxy"]);
    assert.equal(c.code, 75);
    assert.match(c.err, /already has 2 ssh connections to the VM open/);
    const other = await helper(["proxy"], { drone: "hatchery-org-other", input: "x" });
    assert.equal(other.code, 0, other.err);
    a.child.stdin.end();
    b.child.stdin.end();
    await a;
    await b;
    for (let i = 0; i < 50 && dm.open(DRONE) > 0; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(dm.open(DRONE), 0, "slots come back");
  });

  test("disable cuts open connections; the socket is gone", async () => {
    await start();
    await enable();
    const p = helper(["proxy"], { keepOpen: true });
    for (let i = 0; i < 100 && dm.open(DRONE) < 1; i++) await new Promise((r) => setTimeout(r, 20));
    dm.removeSocket(DRONE);
    const r = await p;
    assert.ok(r.code === 0 || r.code === 255, String(r.code));
    assert.equal(existsSync(dm.socketPath(DRONE)), false);
    assert.ok(logs.some((l) => l === "devices.sock removed [hatchery-org-app], 1 open ssh connection(s) cut"), logs.join("\n"));
  });

  test("protocol: bad keys 400, wrong path 404, GET /ios/cert 405, /ios/connect without upgrade 400, big body 413", async () => {
    await start();
    await enable();
    const bad = await raw(DRONE, "POST", "/ios/cert", JSON.stringify({ publicKey: "ssh-rsa AAAAB3" }));
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /ssh-ed25519/);
    assert.equal((await raw(DRONE, "POST", "/ios/cert", "nope")).status, 400);
    assert.equal((await raw(DRONE, "POST", "/ios/run", "{}")).status, 404);
    assert.equal((await raw(DRONE, "GET", "/ios/cert")).status, 405);
    assert.equal((await raw(DRONE, "GET", "/ios/connect")).status, 400);
    assert.equal((await raw(DRONE, "POST", "/ios/cert", "x".repeat(10_000))).status, 413);
    const sock = connect(dm.socketPath(DRONE));
    const answer = await new Promise<string>((res) => {
      let t = "";
      sock.on("data", (d) => (t += d));
      sock.on("close", () => res(t));
      sock.write("GET /ios/connect HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
    assert.match(answer, /^HTTP\/1.1 400 Bad Request/);
  });
});
