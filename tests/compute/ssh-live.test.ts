/**
 * sshExec / waitReady / cloud-init runcmd / rescue against a real sshd.
 * Skipped unless HATCHERY_LIVE_SSH=1. Needs:
 *   HATCHERY_LIVE_SSH_HOST  hostname/IP of a Debian container running sshd as root,
 *                           git installed, the key's .pub in /root/.ssh/authorized_keys
 *   HATCHERY_LIVE_SSH_KEY   path to the private key
 * See tests/compute/run-ssh-live.sh for a throwaway setup.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHostUrl, gitSshCommand, sshDownload, sshExec, waitReady } from "../../src/compute/ssh.ts";
import { rescueScript, SAMPLE_SCRIPT, WORKDIR_HELPER, workdirHelperScript, workerUserData } from "../../src/compute/cloudinit.ts";
import { parseSample } from "../../src/compute/load.ts";

const live = process.env.HATCHERY_LIVE_SSH === "1";
const host = process.env.HATCHERY_LIVE_SSH_HOST ?? "";
const keyPath = process.env.HATCHERY_LIVE_SSH_KEY ?? "";

describe("ssh live", { skip: !live && "set HATCHERY_LIVE_SSH=1" }, () => {
  const base = { host, keyPath };

  test("not ready before setup; unreachable host gives 255 and waitReady false", async () => {
    assert.equal(await waitReady({ ...base, timeoutSec: 2, intervalSec: 0.5 }), false);
    const r = await sshExec({ host: "192.0.2.1", keyPath, command: "true", connectTimeoutSec: 1, timeoutSec: 10 });
    assert.equal(r.exitCode, 255);
    assert.equal(await waitReady({ host: "192.0.2.1", keyPath, timeoutSec: 2, intervalSec: 0.5 }), false);
  });

  test("exec basics, env over stdin, stdin passthrough", async () => {
    const r = await sshExec({ ...base, command: "echo out; echo err >&2; exit 7" });
    assert.deepEqual(r, { exitCode: 7, stdout: "out\n", stderr: "err\n", timedOut: false });

    const secret = "tok-'\"$x`y`\nline2";
    const e = await sshExec({ ...base, command: 'printf "%s|" "$T"; cat; ps -eo args | grep -c "[t]ok-" || true', env: { T: secret }, stdin: "in\n" });
    assert.equal(e.exitCode, 0, e.stderr);
    assert.equal(e.stdout, `${secret}|in\n0\n`);
  });

  test("a command starting with '-' is not taken for an ssh option", async () => {
    const r = await sshExec({ ...base, command: "-V" });
    assert.notEqual(r.exitCode, 0);
    assert.ok(!/OpenSSH/.test(r.stderr + r.stdout), r.stderr);
  });

  test("truncation and timeout", async () => {
    const big = await sshExec({ ...base, command: "head -c 300000 /dev/zero | tr '\\0' b" });
    assert.equal(big.exitCode, 0);
    assert.match(big.stdout, /^\[hatchery: output truncated, first 234464 bytes dropped/);
    const t0 = Date.now();
    const slow = await sshExec({ ...base, command: "sleep 30", timeoutSec: 2 });
    assert.equal(slow.exitCode, 124);
    assert.equal(slow.timedOut, true);
    assert.ok(Date.now() - t0 < 6000);
  });

  test("cloud-init runcmd sets up /work and the ready marker; waitReady sees it", async () => {
    // write_files part of cloud-init: the workdir helper
    const w = await sshExec({ ...base, command: `cat > ${WORKDIR_HELPER} && chmod 755 ${WORKDIR_HELPER}`, stdin: workdirHelperScript() });
    assert.equal(w.exitCode, 0, w.stderr);
    const ud = workerUserData({ publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7s0p4 x", hostId: "live" });
    const runcmd = ud
      .split("\n")
      .slice(ud.split("\n").indexOf("runcmd:") + 1)
      .filter((l) => l.startsWith("  - "))
      .map((l) => JSON.parse(l.slice(4)) as string);
    for (const c of runcmd) {
      const r = await sshExec({ ...base, command: c });
      assert.equal(r.exitCode, 0, `${c}\n${r.stderr}`);
    }
    assert.equal(await waitReady({ ...base, timeoutSec: 10, intervalSec: 0.5 }), true);
    const cfg = await sshExec({ ...base, command: "git config --system --get safe.directory; test -d /work && ! test -e /work/.git && echo plain" });
    assert.equal(cfg.stdout, "*\nplain\n");
  });

  test("hatchery-workdir: per-agent folder, idempotent, bad names refused", async () => {
    const r = await sshExec({ ...base, command: "hatchery-workdir tester-1 && hatchery-workdir tester-1 && git -C /work/tester-1 config receive.denyCurrentBranch" });
    assert.equal(r.stdout, "/work/tester-1\n/work/tester-1\nupdateInstead\n", r.stderr);
    for (const bad of ["../x", ".git", "a/b"]) {
      assert.equal((await sshExec({ ...base, command: `hatchery-workdir '${bad}'` })).exitCode, 2, bad);
    }
  });

  test("load sample parses, lists the agent folders", async () => {
    const r = await sshExec({ ...base, command: SAMPLE_SCRIPT });
    assert.equal(r.exitCode, 0, r.stderr);
    const p = parseSample(r.stdout, new Date());
    assert.ok(p, r.stdout);
    assert.ok(p.sample.cores >= 1);
    assert.ok(p.sample.memUsedPct >= 0 && p.sample.memUsedPct <= 100, r.stdout);
    assert.ok(p.sample.sshSessions >= 0, r.stdout);
    assert.ok(p.workDirs.includes("tester-1"), r.stdout);
  });

  test("push to /work/<agent>, work on the machine, rescue bundle is small, downloads and fetches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-live-"));
    try {
      const g = (...a: string[]) =>
        execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], {
          encoding: "utf8",
          env: { ...process.env, GIT_SSH_COMMAND: gitSshCommand(keyPath) },
        });
      g("init", "-q", "-b", "main");
      writeFileSync(join(dir, "big.bin"), randomBytes(1024 * 1024));
      writeFileSync(join(dir, "f"), "1");
      g("add", "-A");
      g("commit", "-q", "-m", "pushed");
      assert.equal((await sshExec({ ...base, command: "hatchery-workdir lead" })).stdout, "/work/lead\n");
      g("push", "-q", `${dockerHostUrl(host)}/work/lead`, "HEAD:main");
      const f = await sshExec({ ...base, command: "cat /work/lead/f; git -C /work/lead log -1 --format=%s" });
      assert.equal(f.stdout, "1pushed\n");

      // pushed and untouched: nothing to rescue
      assert.equal((await sshExec({ ...base, command: rescueScript("live0") })).stdout, "");

      await sshExec({ ...base, command: "cd /work/lead && echo dirty > f && echo new > n" });
      const r = await sshExec({ ...base, command: rescueScript("live1") });
      assert.equal(r.exitCode, 0, r.stderr);
      const m = r.stdout.trim().match(/^bundle (\S+) lead$/);
      assert.ok(m, r.stdout);
      const local = join(dir, "..", `hc-live-${process.pid}.bundle`);
      const bytes = await sshDownload({ ...base, remotePath: m[1], localPath: local });
      try {
        assert.equal(bytes, statSync(local).size);
        assert.ok(bytes < 10_000, `bundle has ${bytes} bytes, the 1 MB history must not be in it`);
        assert.match(readFileSync(local).subarray(0, 16).toString(), /^# v[23] git bundle/);
        g("fetch", "-q", local, "refs/heads/*:refs/remotes/rescue/*");
        assert.equal(g("show", "rescue/hatchery/rescue-live1:n"), "new\n");
        assert.equal(g("show", "rescue/hatchery/rescue-live1:f"), "dirty\n");
      } finally {
        rmSync(local, { force: true });
      }
      await assert.rejects(sshDownload({ ...base, remotePath: "/nope", localPath: local }), /download of \/nope failed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
