import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { backgroundScript, rescueScript, SAMPLE_SCRIPT, workdirHelperScript, workerUserData } from "./cloudinit.ts";
import { parseSample } from "./load.ts";
import { nodeHelperScript } from "./toolchain.ts";
import { forwardFiles } from "./forward.ts";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7s0p4xQ+3D5Lbq9zH0mJ7c2mNfWcN1Zr8bTj6aE1F hatchery-compute-hc-x";

/**
 * Minimal parser for exactly the YAML subset workerUserData emits: top-level
 * `key: scalar`, `key:` + `  - "str"` lists, lists of mappings, and one-level
 * mappings (`key:` + `  sub: scalar`). Every
 * string scalar must be a JSON string. Throws on anything else, so a stray
 * unquoted value or bad indentation fails the test.
 */
function parseUserData(y: string): Record<string, unknown> {
  const lines = y.split("\n");
  assert.equal(lines[0], "#cloud-config");
  const out: Record<string, unknown> = {};
  const scalar = (s: string): unknown => {
    if (s === "true") return true;
    if (s === "false") return false;
    assert.ok(s.startsWith('"'), `unquoted scalar: ${s}`);
    return JSON.parse(s);
  };
  let key = "";
  let list: unknown[] | null = null;
  let item: Record<string, unknown> | null = null;
  let subKey = "";
  for (const line of lines.slice(1)) {
    if (line === "" || line.startsWith("#")) continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^([a-z_]+):(?: (.+))?$/))) {
      key = m[1];
      item = null;
      if (m[2] !== undefined) {
        out[key] = scalar(m[2]);
        list = null;
      } else {
        list = [];
        out[key] = list;
      }
    } else if ((m = line.match(/^  ([a-z_]+): (.+)$/))) {
      const cur = out[key];
      if (Array.isArray(cur)) {
        assert.equal(cur.length, 0, `mapping entry inside a list: ${line}`);
        out[key] = {};
      }
      (out[key] as Record<string, unknown>)[m[1]] = scalar(m[2]);
      list = null;
    } else if ((m = line.match(/^  - ([a-z_]+): (.+)$/))) {
      assert.ok(list);
      item = { [m[1]]: scalar(m[2]) };
      list.push(item);
    } else if ((m = line.match(/^  - (".*")$/))) {
      assert.ok(list);
      list.push(JSON.parse(m[1]));
      item = null;
    } else if ((m = line.match(/^    ([a-z_]+):(?: (.+))?$/))) {
      assert.ok(item, `nested key outside item: ${line}`);
      subKey = m[1];
      item[subKey] = m[2] !== undefined ? scalar(m[2]) : [];
    } else if ((m = line.match(/^      - (".*")$/))) {
      assert.ok(item && Array.isArray(item[subKey]));
      (item[subKey] as unknown[]).push(JSON.parse(m[1]));
    } else {
      assert.fail(`unexpected line: ${JSON.stringify(line)}`);
    }
  }
  return out;
}

describe("workerUserData", () => {
  test("shape", () => {
    const y = workerUserData({ publicKey: KEY, hostId: "levin-development" });
    assert.ok(y.endsWith("\n"));
    const d = parseUserData(y);
    assert.equal(d.disable_root, false);
    assert.equal(d.ssh_pwauth, false);
    // Hetzner sets an expired root password when no ssh_keys are passed at
    // create; without this every SSH command fails with "password has expired".
    assert.deepEqual(d.chpasswd, { expire: false });
    assert.equal(d.package_update, false);
    assert.deepEqual(d.users, [{ name: "root", lock_passwd: true, ssh_authorized_keys: [KEY] }]);
    assert.deepEqual(d.write_files, [
      { path: "/var/lib/hatchery/host-id", permissions: "0644", content: "levin-development\n" },
      { path: "/usr/local/bin/hatchery-workdir", permissions: "0755", content: workdirHelperScript() },
      { path: "/usr/local/bin/hatchery-node", permissions: "0755", content: nodeHelperScript() },
      ...forwardFiles(),
    ]);
    const runcmd = d.runcmd as string[];
    assert.ok(Array.isArray(runcmd));
    const all = runcmd.join("\n");
    assert.match(all, /command -v git/);
    assert.match(all, /apt-get install -y -qq \$missing/);
    assert.ok(runcmd.includes("git config --system safe.directory '*'"));
    assert.ok(runcmd.includes("git config --system user.name hatchery-worker"));
    assert.ok(runcmd.includes("git config --system user.email worker@hatchery.invalid"));
    // /work is a plain directory; agents get /work/<agent> repos from hatchery-workdir
    assert.ok(runcmd.includes("mkdir -p /work"));
    assert.ok(!all.includes("git init"));
    assert.match(runcmd.at(-1)!, /\[ -x \/usr\/local\/bin\/hatchery-workdir \]/);
    assert.ok(all.includes("systemctl enable --now docker || true"));
    assert.match(runcmd.at(-1)!, /touch \/var\/lib\/hatchery\/ready/);
    // nothing installed through cloud-init's packages module (would force apt on snapshots)
    assert.equal(d.packages, undefined);
  });

  test("extra packages land in the install loop", () => {
    const d = parseUserData(workerUserData({ publicKey: KEY, hostId: "h", extraPackages: ["rsync", "git", "build-essential"] }));
    assert.ok((d.runcmd as string[]).some((c) => c.includes("for p in git git-lfs unzip curl libatomic1 rsync build-essential;")));
  });

  test("toolchain: git-lfs system-wide, fnm pinned + sha256-checked, no global node; not part of the ready check", () => {
    const runcmd = parseUserData(workerUserData({ publicKey: KEY, hostId: "h" })).runcmd as string[];
    const all = runcmd.join("\n");
    assert.ok(runcmd.includes("if command -v git-lfs >/dev/null 2>&1; then git lfs install --system --skip-repo >/dev/null || true; fi"));
    assert.match(all, /releases\/download\/v1\.39\.0\/\$z/);
    assert.match(all, /x86_64\) z=fnm-linux\.zip; sum=[0-9a-f]{64};;/);
    assert.match(all, /sha256sum -c -/);
    assert.ok(!/fnm (install|default)/.test(all), "no node installed at boot");
    assert.ok(!/fnm|lfs/.test(runcmd.at(-1)!));
    // the toolchain comes after the package install
    assert.ok(runcmd.findIndex((c) => c.includes("git lfs install")) > runcmd.findIndex((c) => c.includes("apt-get install")));
  });

  test("credential forwarding is set up and part of the ready check (forward.ts)", () => {
    const d = parseUserData(workerUserData({ publicKey: KEY, hostId: "h" }));
    const files = d.write_files as { path: string; content: string }[];
    assert.ok(files.some((f) => f.path === "/etc/ssh/sshd_config.d/50-hatchery-forward.conf" && f.content.includes("StreamLocalBindUnlink yes")));
    const runcmd = d.runcmd as string[];
    assert.ok(runcmd.includes("git config --system credential.https://github.com.helper /usr/local/bin/git-credential-hatchery"));
    assert.ok(runcmd.includes("git config --system credential.https://github.com.useHttpPath true"));
    assert.match(runcmd.at(-1)!, /\[ -x \/usr\/local\/bin\/hatchery-token \] && \[ -d \/run\/hatchery \]/);
    assert.ok(!runcmd.join("\n").includes("tailscale"), "no tailnet join without a key");
  });

  test("tailnet: key only in a 0600 file, join before the ready check, which requires it", () => {
    const authKey = "hskey-auth-abc_DEF-123456789";
    const y = workerUserData({ publicKey: KEY, hostId: "h", tailnet: { authKey, loginServer: "https://hs.example.org", hostname: "hc-demo-ab12" } });
    const d = parseUserData(y);
    const files = d.write_files as { path: string; permissions: string; content: string }[];
    assert.deepEqual(files.find((f) => f.path === "/var/lib/hatchery/ts-authkey"), { path: "/var/lib/hatchery/ts-authkey", permissions: "0600", content: authKey });
    const runcmd = d.runcmd as string[];
    assert.ok(!runcmd.join("\n").includes(authKey), "the key never appears in a command line");
    const up = runcmd.findIndex((c) => c.startsWith("tailscale up"));
    assert.ok(up > 0 && up < runcmd.length - 1);
    assert.match(runcmd[up], /--login-server='https:\/\/hs.example.org' --authkey="\$\(cat \/var\/lib\/hatchery\/ts-authkey\)" --hostname='hc-demo-ab12'/);
    assert.match(runcmd[up], /rm -f \/var\/lib\/hatchery\/ts-authkey/);
    assert.match(runcmd.at(-1)!, /tailscale-up\.rc/);
    for (const c of runcmd) execFileSync("sh", ["-n", "-c", c]);
    assert.throws(() => workerUserData({ publicKey: KEY, hostId: "h", tailnet: { authKey: "bad key\n", loginServer: "https://x", hostname: "hc-a" } }));
    assert.throws(() => workerUserData({ publicKey: KEY, hostId: "h", tailnet: { authKey, loginServer: "https://x;rm", hostname: "hc-a" } }));
  });

  test("runcmd lines are valid sh", () => {
    const d = parseUserData(workerUserData({ publicKey: KEY, hostId: "h", extraPackages: ["jq"] }));
    for (const c of d.runcmd as string[]) execFileSync("sh", ["-n", "-c", c]);
  });

  test("validation", () => {
    const bad = [
      "ssh-rsa AAAAB3NzaC1yc2E x",
      `${KEY}\nssh-ed25519 AAAA other`,
      "ssh-ed25519 AAAA\" injected",
      "",
      "ssh-ed25519",
    ];
    for (const k of bad) assert.throws(() => workerUserData({ publicKey: k, hostId: "h" }), /publicKey/, k);
    assert.throws(() => workerUserData({ publicKey: KEY, hostId: "a b" }), /hostId/);
    assert.throws(() => workerUserData({ publicKey: KEY, hostId: "h", extraPackages: ["x; rm -rf /"] }), /package/);
    // trailing newline on the key is tolerated
    assert.doesNotThrow(() => workerUserData({ publicKey: KEY + "\n", hostId: "h" }));
  });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

const runSh = (script: string, env: Record<string, string> = {}): { stdout: string; status: number } => {
  try {
    const stdout = execFileSync("sh", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, status: 0 };
  } catch (e) {
    const err = e as { stdout: string; status: number; stderr: string };
    return { stdout: err.stdout + err.stderr, status: err.status };
  }
};

describe("hatchery-workdir", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "hc-wd-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("creates /work/<name> as a push target, idempotent, rejects bad names", () => {
    const helper = join(root, "hatchery-workdir");
    writeFileSync(helper, workdirHelperScript(join(root, "work")), { mode: 0o755 });
    const out = execFileSync(helper, ["lead"], { encoding: "utf8" });
    const d = join(root, "work", "lead");
    assert.equal(out, `${d}\n`);
    assert.equal(git(d, "config", "receive.denyCurrentBranch").trim(), "updateInstead");
    writeFileSync(join(d, "keep"), "x");
    assert.equal(execFileSync(helper, ["lead"], { encoding: "utf8" }), `${d}\n`);
    assert.equal(readFileSync(join(d, "keep"), "utf8"), "x");
    for (const bad of ["", "../x", ".git", "a/b", "a b", "x".repeat(65)]) {
      assert.throws(() => execFileSync(helper, [bad], { stdio: "pipe" }), Error, bad);
    }
    // a push from a drone clone updates the checkout
    const drone = join(root, "drone");
    execFileSync("git", ["init", "-q", "-b", "main", drone]);
    writeFileSync(join(drone, "f"), "1");
    git(drone, "add", "f");
    git(drone, "commit", "-q", "-m", "c");
    rmSync(join(d, "keep"));
    git(drone, "push", "-q", "--no-verify", d, "HEAD:refs/heads/main");
    assert.equal(readFileSync(join(d, "f"), "utf8"), "1");
    // registers the folder's agent for the sampler
    assert.equal(readFileSync(join(d, ".hatchery-used"), "utf8"), "lead\n");
    // .hatchery-env and .hatchery-used are git-excluded: the checkout stays clean
    assert.equal(git(d, "status", "--porcelain"), "");
  });

  test("per-folder port range + compose project in .hatchery-env, stable, distinct under concurrency", async () => {
    const w = join(root, "work2");
    const helper = join(root, "hatchery-workdir2");
    writeFileSync(helper, workdirHelperScript(w), { mode: 0o755 });
    const env = (n: string) =>
      Object.fromEntries(
        execFileSync("sh", ["-c", `. '${join(w, n)}/.hatchery-env' && echo "$PORT_BASE $PORT_MAX $COMPOSE_PROJECT_NAME $HATCHERY_WORKDIR"`], { encoding: "utf8" })
          .trim()
          .split(" ")
          .map((v, i) => [["base", "max", "project", "dir"][i], v]),
      );
    execFileSync(helper, ["s-aaaaaa"]);
    execFileSync(helper, ["Lead.Two"]);
    assert.deepEqual(env("s-aaaaaa"), { base: "20000", max: "20099", project: "s-aaaaaa", dir: join(w, "s-aaaaaa") });
    assert.deepEqual(env("Lead.Two"), { base: "20100", max: "20199", project: "lead-two", dir: join(w, "Lead.Two") });
    execFileSync(helper, ["s-aaaaaa"]);
    assert.equal(env("s-aaaaaa").base, "20000", "same name keeps its range");
    // 12 folders at once, each twice: every name exactly one index, no index twice
    const names = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const run = (n: string) =>
      new Promise<void>((res, rej) => {
        const c = spawn(helper, [n], { stdio: "ignore" });
        c.on("exit", (code) => (code === 0 ? res() : rej(new Error(`${n}: exit ${code}`))));
      });
    await Promise.all([...names, ...names].map(run));
    const lines = readFileSync(join(w, ".hatchery-ports"), "utf8").trim().split("\n").map((l) => l.split(" "));
    assert.equal(lines.length, 14);
    assert.equal(new Set(lines.map((l) => l[0])).size, 14);
    assert.deepEqual(lines.map((l) => Number(l[1])).sort((a, b) => a - b), Array.from({ length: 14 }, (_, i) => i));
    assert.equal(new Set(names.map((n) => env(n).base)).size, 12);
  });
});

describe("rescueScript", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "hc-rescue-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  /** A machine: /work with folders made by hatchery-workdir, plus an output dir. */
  const machine = (...folders: string[]) => {
    const base = join(root, `m${n++}`);
    const work = join(base, "work");
    const out = join(base, "out");
    mkdirSync(work, { recursive: true });
    const helper = join(base, "hatchery-workdir");
    writeFileSync(helper, workdirHelperScript(work), { mode: 0o755 });
    for (const f of folders) execFileSync(helper, [f]);
    return { work, out, dir: (f: string) => join(work, f) };
  };
  const bundles = (stdout: string) =>
    stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const m = l.match(/^bundle (\S+) (.+)$/);
        assert.ok(m, `unexpected output line ${JSON.stringify(l)}`);
        return { path: m[1], label: m[2] };
      });
  /** A drone repo with ~2 MB of incompressible history, pushed to `target`. */
  const droneRepo = (target: string) => {
    const d = join(root, `drone${n++}`);
    execFileSync("git", ["init", "-q", "-b", "main", d]);
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(d, `blob${i}.bin`), randomBytes(512 * 1024));
      git(d, "add", "-A");
      git(d, "commit", "-q", "-m", `history ${i}`);
    }
    git(d, "push", "-q", target, "HEAD:main");
    return d;
  };

  test("validates ts", () => {
    for (const ts of ["", "a b", "../x", "a..b", "-x", "a;b"]) assert.throws(() => rescueScript(ts), /timestamp/, ts);
  });

  test("no /work, or only empty/clean folders: nothing, exit 0", () => {
    assert.deepEqual(runSh(rescueScript("t1", join(root, "missing"), join(root, "o"))), { stdout: "", status: 0 });
    const m = machine("a", "b");
    mkdirSync(join(m.work, "plain-dir"));
    assert.deepEqual(runSh(rescueScript("t1", m.work, m.out)), { stdout: "", status: 0 });
  });

  test("pushed and untouched: nothing to save", () => {
    const m = machine("lead");
    droneRepo(m.dir("lead"));
    assert.deepEqual(runSh(rescueScript("t2", m.work, m.out)), { stdout: "", status: 0 });
  });

  test("only what the drone does not have: machine commits + dirty state, small, fetchable into the drone repo", () => {
    const m = machine("lead");
    const lead = m.dir("lead");
    const drone = droneRepo(lead);
    const droneHead = git(drone, "rev-parse", "HEAD").trim();
    // on the machine: a commit on main, a feature branch, then uncommitted + untracked changes
    writeFileSync(join(lead, "made-on-machine.txt"), "m1");
    git(lead, "add", "-A");
    git(lead, "commit", "-q", "-m", "commit on the machine's main");
    const machineMain = git(lead, "rev-parse", "HEAD").trim();
    git(lead, "checkout", "-q", "-b", "feat");
    writeFileSync(join(lead, "feat.txt"), "f");
    git(lead, "add", "-A");
    git(lead, "commit", "-q", "-m", "feat");
    writeFileSync(join(lead, "feat.txt"), "f-dirty");
    writeFileSync(join(lead, "untracked.txt"), "u");

    const r = runSh(rescueScript("t3", m.work, m.out));
    assert.equal(r.status, 0);
    const [b, ...rest] = bundles(r.stdout);
    assert.deepEqual(rest, []);
    assert.equal(b.label, "lead");
    assert.equal(b.path, join(m.out, "1.bundle"));
    // the 2 MB of pushed history is not in it
    assert.ok(statSync(b.path).size < 20_000, `bundle is ${statSync(b.path).size} bytes`);
    const heads = execFileSync("git", ["bundle", "list-heads", b.path], { encoding: "utf8" });
    assert.match(heads, new RegExp(`${machineMain} refs/heads/main`));
    assert.match(heads, /refs\/heads\/hatchery\/rescue-t3/);
    assert.match(heads, /refs\/heads\/feat\n/);

    git(drone, "fetch", "-q", b.path, "refs/heads/*:refs/remotes/rescue/*");
    assert.equal(git(drone, "rev-parse", "rescue/main~1").trim(), droneHead);
    assert.equal(git(drone, "show", "rescue/main:made-on-machine.txt"), "m1");
    assert.equal(git(drone, "show", "rescue/hatchery/rescue-t3:feat.txt"), "f-dirty");
    assert.equal(git(drone, "show", "rescue/hatchery/rescue-t3:untracked.txt"), "u");
    assert.equal(git(drone, "log", "-1", "--format=%s", "rescue/hatchery/rescue-t3").trim(), "hatchery rescue t3");
  });

  test("one bundle per folder; old layout with /work itself a repo; a never-pushed repo is bundled whole", () => {
    const m = machine("a", "b", "clean");
    execFileSync("git", ["init", "-q", "-b", "main", m.work]); // old machines: /work is a repo
    writeFileSync(join(m.work, "top.txt"), "t");
    writeFileSync(join(m.dir("a"), "x"), "a"); // a: files only, no commit yet
    droneRepo(m.dir("b"));
    writeFileSync(join(m.dir("b"), "y"), "b");
    const r = runSh(rescueScript("t4", m.work, m.out));
    assert.equal(r.status, 0);
    const bs = bundles(r.stdout);
    assert.deepEqual(bs.map((x) => x.label), ["work", "a", "b"]);
    assert.equal(new Set(bs.map((x) => x.path)).size, 3);
    const fetchInto = (bundle: string) => {
      const d = join(root, `restore${n++}`);
      execFileSync("git", ["init", "-q", d]);
      git(d, "fetch", "-q", bundle, "refs/heads/*:refs/remotes/rescue/*");
      return d;
    };
    assert.equal(git(fetchInto(bs[0].path), "show", "rescue/hatchery/rescue-t4:top.txt"), "t");
    assert.equal(git(fetchInto(bs[1].path), "show", "rescue/hatchery/rescue-t4:x"), "a");
    // b's bundle needs the pushed history as prerequisite: an empty repo cannot take it
    assert.throws(() => fetchInto(bs[2].path));
  });

  test("script is valid sh", () => {
    execFileSync("sh", ["-n", "-c", rescueScript("x")]);
  });
});

describe("backgroundScript (run locally with sh)", () => {
  test("returns at once with the pid of its own process group; output goes to the log; kill -- -pid stops it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-bg-"));
    try {
      const log = join(dir, "logs", "dev.log");
      const t0 = Date.now();
      const out = execFileSync("sh", ["-c", backgroundScript("echo started; echo err >&2; sleep 30", join(dir, "logs"), log)], {
        cwd: dir,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.ok(Date.now() - t0 < 3000, "did not wait for the command");
      const pid = Number(/^hatchery-bg-pid (\d+)$/m.exec(out)![1]);
      for (let i = 0; i < 50 && !/err/.test(readFileSync(log, "utf8")); i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(readFileSync(log, "utf8"), /^--- \d{4}-.*started\nstarted\nerr\n$/);
      // own session: pgid == pid
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      assert.equal(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2], String(pid), "pgid == pid");
      process.kill(-pid, "SIGTERM");
      for (let i = 0; i < 50; i++) {
        try {
          process.kill(pid, 0);
        } catch {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.throws(() => process.kill(pid, 0));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("load sample: ssh counts sessions that run something, not port forwards (ssh -N)", () => {
  const dir = mkdtempSync(join(tmpdir(), "hc-ps-"));
  try {
    // Process table: listener, a forward (sshd-session without child), the sampler's
    // own session, an agent's exec, an old-style sshd session with a shell, sftp.
    const table = [
      "1 0 systemd",
      "100 1 sshd",
      "200 100 sshd-session", // [priv] of the forward
      "201 200 sshd-session", // forward: no child
      "300 100 sshd-session",
      "301 300 sshd-session", // sampler session
      "302 301 bash", // the sampler
      "303 302 ps",
      "400 100 sshd",
      "401 400 sshd",
      "402 401 sleep", // an agent's exec (bash -c exec'd it)
      "500 100 sshd",
      "501 500 sshd",
      "502 501 sftp-server",
      "700 100 bash", // an orphan adopted by sshd as PID 1 (container): no session
      "701 700 sleep",
      "600 1 dockerd",
      "601 600 containerd-shim",
    ].join("\n");
    writeFileSync(join(dir, "ps"), `#!/bin/sh\nprintf '%s\\n' '${table.replace(/\n/g, "' '")}'\n`, { mode: 0o755 });
    const out = execFileSync("sh", ["-c", SAMPLE_SCRIPT], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.match(out, /^ssh 3$/m, out);
    assert.equal(parseSample(out, new Date())?.sample.sshSessions, 2, "minus the sampler");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
