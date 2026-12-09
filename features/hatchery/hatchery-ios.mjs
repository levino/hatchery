#!/usr/bin/env node
// hatchery-ios (drone side): ssh to the macOS VM through the drone's
// devices.sock (docs/devices.mdx in the hatchery repo).
//
//   ssh ios-dev                      a shell on the VM (user sim)
//   ssh ios-dev hatchery-sim status  the simulator helper on the VM
//   scp / rsync / ssh -L             work the same way
//
// /etc/ssh/ssh_config.d/hatchery-ios.conf wires `ios-dev` to this helper:
//   hatchery-ios cert    keeps an ephemeral ed25519 key on tmpfs
//                        (/dev/shm/hatchery-ios-<uid>/) and a short-lived
//                        certificate for it, signed by the hatchery host
//                        (renewed when less than 15 min are left); writes
//                        ~/.ssh/hatchery-ios.conf (SetEnv HATCHERY_DRONE=…)
//   hatchery-ios proxy   the ProxyCommand: a pipe to the VM's sshd, opened by
//                        the host
//   hatchery-ios status  what is there and how long it is valid
// The drone holds no long-lived VM key. Which drone is calling is known from
// the socket. No dependencies: node's http over a Unix socket.
import { request } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const SOCK = process.env.HATCHERY_DEVICES_SOCK || "/var/run/hatchery-sockets/devices.sock";
const UID = typeof process.getuid === "function" ? process.getuid() : 0;
const DIR = process.env.HATCHERY_IOS_DIR || `/dev/shm/hatchery-ios-${UID}`;
const KEY = join(DIR, "id_ed25519");
const CERT = `${KEY}-cert.pub`;
const META = join(DIR, "cert.json");
const CONF = process.env.HATCHERY_IOS_SSH_CONF || join(homedir(), ".ssh", "hatchery-ios.conf");
const RENEW_MS = Number(process.env.HATCHERY_IOS_RENEW_MIN || 15) * 60_000;
const UPGRADE = "hatchery-tcp";

const EX_UNAVAILABLE = 69;
const EX_TEMPFAIL = 75;

class Failure extends Error {
  constructor(msg, code) {
    super(msg);
    this.code = code;
  }
}

function notEnabled() {
  return new Failure(
    "ssh to the macOS VM is not enabled for this drone (no devices.sock). Do not look for another way to the VM; " +
      "tell the user, who can run on the host: hatchery devices enable <drone> ios",
    EX_UNAVAILABLE,
  );
}

function codeFor(status) {
  if (status === 403 || status === 503 || status === 502) return EX_UNAVAILABLE;
  if (status === 429) return EX_TEMPFAIL;
  return 1;
}

function fingerprint(pubLine) {
  const b64 = String(pubLine).trim().split(/\s+/)[1] || "";
  return "SHA256:" + createHash("sha256").update(Buffer.from(b64, "base64")).digest("base64").replace(/=+$/, "");
}

function writeAtomic(path, data, mode) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

/** The key directory: ours, a real directory, 0700. */
function ensureDir() {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const st = lstatSync(DIR);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Failure(`${DIR} is not a directory`, 1);
  if (st.uid !== UID) throw new Failure(`${DIR} belongs to uid ${st.uid}, not to you`, 1);
  chmodSync(DIR, 0o700);
}

/**
 * The ephemeral key. Several ssh processes may start at once: each makes a key
 * under a temporary name, the first hard link to id_ed25519 wins, the others
 * use the winner's.
 */
async function ensureKey() {
  if (existsSync(KEY) && existsSync(`${KEY}.pub`)) return;
  if (existsSync(KEY)) {
    // Another process is between its link and its rename: give it a moment.
    for (let i = 0; i < 40 && !existsSync(`${KEY}.pub`); i++) await new Promise((r) => setTimeout(r, 50));
    if (existsSync(`${KEY}.pub`)) return;
    rmSync(KEY, { force: true });
  }
  const tmp = join(DIR, `new-${process.pid}-${Date.now()}`);
  try {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "hatchery-ios", "-f", tmp], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (err) {
    throw new Failure(`ssh-keygen failed: ${String(err.stderr || err.message).trim()}`, 1);
  }
  try {
    linkSync(tmp, KEY);
    rmSync(CERT, { force: true });
    renameSync(`${tmp}.pub`, `${KEY}.pub`);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    for (let i = 0; i < 40 && !existsSync(`${KEY}.pub`); i++) await new Promise((r) => setTimeout(r, 50));
  } finally {
    rmSync(tmp, { force: true });
    rmSync(`${tmp}.pub`, { force: true });
  }
}

function readMeta() {
  try {
    return JSON.parse(readFileSync(META, "utf8"));
  } catch {
    return null;
  }
}

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      { socketPath: SOCK, method: "POST", path, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } },
      (res) => {
        let t = "";
        res.on("data", (c) => (t += c));
        res.on("end", () => {
          let v = null;
          try {
            v = JSON.parse(t);
          } catch {}
          if (res.statusCode === 200 && v) return resolve(v);
          reject(new Failure((v && v.error) || `the host answered HTTP ${res.statusCode}`, codeFor(res.statusCode)));
        });
      },
    );
    req.on("error", (err) => reject(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? notEnabled() : new Failure(err.message, 1)));
    req.end(data);
  });
}

/**
 * ~/.ssh/hatchery-ios.conf sets HATCHERY_DRONE for ios-dev (SetEnv); ~/.ssh/config
 * gets one "Include hatchery-ios.conf" line at the top. The VM also knows the
 * drone from the certificate's key id, so a missing SetEnv (first run) is harmless.
 */
function writeSshConf(drone) {
  const conf =
    "# Written by hatchery-ios (docs/devices.mdx); included from ~/.ssh/config.\n" +
    `Match host ios-dev\n  SetEnv HATCHERY_DRONE=${drone}\n`;
  let old = "";
  try {
    old = readFileSync(CONF, "utf8");
  } catch {}
  if (old !== conf) {
    mkdirSync(dirname(CONF), { recursive: true, mode: 0o700 });
    writeAtomic(CONF, conf, 0o644);
  }
  const userConf = join(dirname(CONF), "config");
  let uc = "";
  try {
    uc = readFileSync(userConf, "utf8");
  } catch {}
  const line = `Include ${CONF}`;
  if (!uc.split("\n").some((l) => l.trim() === line)) {
    writeAtomic(userConf, `${line}\n${uc}`, 0o600);
  }
}

/** Key + valid certificate; asks the host only when needed. Returns the metadata. */
async function ensureCert(force = false) {
  if (!existsSync(SOCK)) throw notEnabled();
  ensureDir();
  await ensureKey();
  const pub = readFileSync(`${KEY}.pub`, "utf8").trim();
  const fpr = fingerprint(pub);
  const meta = readMeta();
  const fresh =
    !force && meta && meta.fingerprint === fpr && existsSync(CERT) && Date.parse(meta.validBefore) - Date.now() > RENEW_MS;
  if (fresh) return meta;
  const issued = await post("/ios/cert", { publicKey: pub });
  writeAtomic(CERT, issued.certificate.trim() + "\n", 0o644);
  const next = {
    drone: issued.drone,
    user: issued.user,
    serial: issued.serial,
    fingerprint: issued.fingerprint,
    validBefore: issued.validBefore,
    workDir: issued.workDir,
  };
  writeAtomic(META, JSON.stringify(next) + "\n", 0o600);
  writeSshConf(issued.drone);
  return next;
}

function proxy() {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: SOCK, method: "GET", path: "/ios/connect", headers: { Connection: "Upgrade", Upgrade: UPGRADE } });
    req.on("upgrade", (res, sock, head) => {
      if (head.length) process.stdout.write(head);
      sock.pipe(process.stdout);
      process.stdin.pipe(sock);
      sock.on("end", () => process.stdout.write("", () => resolve(0)));
      sock.on("close", () => process.stdout.write("", () => resolve(0)));
      sock.on("error", () => resolve(255));
    });
    req.on("response", (res) => {
      let t = "";
      res.on("data", (c) => (t += c));
      res.on("end", () => {
        let msg = `the host answered HTTP ${res.statusCode}`;
        try {
          msg = JSON.parse(t).error || msg;
        } catch {}
        reject(new Failure(msg, codeFor(res.statusCode)));
      });
    });
    req.on("error", (err) => reject(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? notEnabled() : new Failure(err.message, 1)));
    req.end();
  });
}

function usage() {
  return [
    "usage: hatchery-ios cert [--force] [--quiet] | proxy | status",
    "Normally not called directly: `ssh ios-dev` does it (see /etc/ssh/ssh_config.d/hatchery-ios.conf).",
  ].join("\n");
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === "cert") {
    const quiet = rest.includes("--quiet");
    try {
      const m = await ensureCert(rest.includes("--force"));
      if (!quiet) process.stdout.write(`certificate for ${m.drone} (serial ${m.serial}) valid until ${m.validBefore}; work in ${m.workDir}\n`);
      return 0;
    } catch (err) {
      // --quiet is the ssh_config `Match exec`: the ProxyCommand reports the problem.
      if (!quiet) process.stderr.write(`hatchery-ios: ${err.message}\n`);
      return err.code && typeof err.code === "number" ? err.code : 1;
    }
  }
  if (cmd === "proxy") {
    try {
      await ensureCert(false);
      return await proxy();
    } catch (err) {
      process.stderr.write(`hatchery-ios: ${err.message}\n`);
      return typeof err.code === "number" ? err.code : 1;
    }
  }
  if (cmd === "status") {
    if (!existsSync(SOCK)) {
      process.stdout.write(`${notEnabled().message}\n`);
      return EX_UNAVAILABLE;
    }
    const m = readMeta();
    const left = m ? Math.round((Date.parse(m.validBefore) - Date.now()) / 60_000) : null;
    process.stdout.write(
      m && existsSync(CERT)
        ? `devices.sock: yes; certificate for ${m.drone} (serial ${m.serial}) ${left > 0 ? `valid for ${left} more min` : "expired"} (renewed on use); work in ${m.workDir}\n`
        : "devices.sock: yes; no certificate yet (the first `ssh ios-dev` gets one)\n",
    );
    return 0;
  }
  process.stderr.write(usage() + "\n");
  return cmd === "help" || cmd === "--help" || cmd === "-h" ? 0 : 2;
}

const code = await main(process.argv.slice(2));
process.stdout.write("", () => process.exit(code));
