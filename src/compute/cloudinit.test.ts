import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rescueScript, workerUserData } from "./cloudinit.ts";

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
    ]);
    const runcmd = d.runcmd as string[];
    assert.ok(Array.isArray(runcmd));
    const all = runcmd.join("\n");
    assert.match(all, /command -v git/);
    assert.match(all, /apt-get install -y -qq \$missing/);
    assert.ok(runcmd.includes("git config --system safe.directory '*'"));
    assert.ok(runcmd.includes("git config --system user.name hatchery-worker"));
    assert.ok(runcmd.includes("git config --system user.email worker@hatchery.invalid"));
    assert.ok(all.includes("git init -q -b main /work"));
    assert.ok(all.includes("receive.denyCurrentBranch updateInstead"));
    assert.ok(all.includes("systemctl enable --now docker || true"));
    assert.match(runcmd.at(-1)!, /touch \/var\/lib\/hatchery\/ready/);
    // nothing installed through cloud-init's packages module (would force apt on snapshots)
    assert.equal(d.packages, undefined);
  });

  test("extra packages land in the install loop", () => {
    const d = parseUserData(workerUserData({ publicKey: KEY, hostId: "h", extraPackages: ["rsync", "git", "build-essential"] }));
    assert.ok((d.runcmd as string[]).some((c) => c.includes("for p in git rsync build-essential;")));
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

describe("rescueScript", () => {
  let root: string;
  before(() => {
    root = mkdtempSync(join(tmpdir(), "hc-rescue-"));
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  const fresh = (): string => {
    const w = join(root, `w${n++}`);
    execFileSync("git", ["init", "-q", "-b", "main", w]);
    return w;
  };

  test("validates ts", () => {
    for (const ts of ["", "a b", "../x", "a..b", "-x", "a;b"]) assert.throws(() => rescueScript(ts), /timestamp/, ts);
  });

  test("no /work repo: nothing, exit 0", () => {
    const r = runSh(rescueScript("t1", join(root, "missing")));
    assert.deepEqual(r, { stdout: "", status: 0 });
  });

  test("empty repo without changes: nothing", () => {
    assert.deepEqual(runSh(rescueScript("t1", fresh())), { stdout: "", status: 0 });
  });

  test("empty repo with files: first commit on rescue branch", () => {
    const w = fresh();
    writeFileSync(join(w, "a.txt"), "hello");
    const r = runSh(rescueScript("20261208T1200Z", w));
    assert.deepEqual(r, { stdout: "hatchery/rescue-20261208T1200Z\n", status: 0 });
    assert.equal(git(w, "log", "-1", "--format=%s", "hatchery/rescue-20261208T1200Z").trim(), "hatchery rescue 20261208T1200Z");
    assert.equal(git(w, "show", "hatchery/rescue-20261208T1200Z:a.txt"), "hello");
  });

  test("dirty repo with history: branch from HEAD, includes untracked and deletions", () => {
    const w = fresh();
    writeFileSync(join(w, "keep.txt"), "1");
    writeFileSync(join(w, "gone.txt"), "x");
    git(w, "add", "-A");
    git(w, "commit", "-q", "-m", "base");
    const base = git(w, "rev-parse", "HEAD").trim();
    writeFileSync(join(w, "keep.txt"), "2");
    writeFileSync(join(w, "new.txt"), "n");
    rmSync(join(w, "gone.txt"));
    const r = runSh(rescueScript("t2", w));
    assert.deepEqual(r, { stdout: "hatchery/rescue-t2\n", status: 0 });
    assert.equal(git(w, "rev-parse", "hatchery/rescue-t2~1").trim(), base);
    assert.equal(git(w, "ls-tree", "--name-only", "hatchery/rescue-t2").split("\n").filter(Boolean).sort().join(","), "keep.txt,new.txt");
    assert.equal(git(w, "status", "--porcelain"), "");
  });

  test("clean, HEAD already on a remote-tracking ref: nothing", () => {
    const w = fresh();
    writeFileSync(join(w, "a"), "a");
    git(w, "add", "-A");
    git(w, "commit", "-q", "-m", "c");
    git(w, "update-ref", "refs/remotes/origin/main", "HEAD");
    assert.deepEqual(runSh(rescueScript("t3", w)), { stdout: "", status: 0 });
  });

  test("clean but with local-only commits: branch at HEAD", () => {
    const w = fresh();
    writeFileSync(join(w, "a"), "a");
    git(w, "add", "-A");
    git(w, "commit", "-q", "-m", "local");
    const head = git(w, "rev-parse", "HEAD").trim();
    assert.deepEqual(runSh(rescueScript("t4", w)), { stdout: "hatchery/rescue-t4\n", status: 0 });
    assert.equal(git(w, "rev-parse", "hatchery/rescue-t4").trim(), head);
  });

  test("script is valid sh", () => {
    execFileSync("sh", ["-n", "-c", rescueScript("x")]);
  });
});
