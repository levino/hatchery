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
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHostUrl, gitSshCommand, sshExec, waitReady } from "../../src/compute/ssh.ts";
import { rescueScript, workerUserData } from "../../src/compute/cloudinit.ts";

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
    const cfg = await sshExec({ ...base, command: "git config --system --get safe.directory; git -C /work config receive.denyCurrentBranch" });
    assert.equal(cfg.stdout, "*\nupdateInstead\n");
  });

  test("git push to /work via GIT_SSH_COMMAND, then rescue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-live-"));
    try {
      const g = (...a: string[]) =>
        execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], {
          encoding: "utf8",
          env: { ...process.env, GIT_SSH_COMMAND: gitSshCommand(keyPath) },
        });
      g("init", "-q", "-b", "main");
      writeFileSync(join(dir, "f"), "1");
      g("add", "-A");
      g("commit", "-q", "-m", "pushed");
      g("push", "-q", `${dockerHostUrl(host)}/work`, "main");
      const f = await sshExec({ ...base, command: "cat /work/f; git -C /work log -1 --format=%s" });
      assert.equal(f.stdout, "1pushed\n");

      // pushed commits have no remote-tracking ref on the machine -> rescued even when clean
      await sshExec({ ...base, command: "echo dirty > /work/f; echo new > /work/n" });
      const r = await sshExec({ ...base, command: rescueScript("live1") });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stdout, "hatchery/rescue-live1\n");
      g("fetch", "-q", `${dockerHostUrl(host)}/work`, "hatchery/rescue-live1");
      assert.equal(g("show", "FETCH_HEAD:n"), "new\n");
      assert.equal(g("log", "-1", "--format=%s", "FETCH_HEAD").trim(), "hatchery rescue live1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
