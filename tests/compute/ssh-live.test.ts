/**
 * sshExec / waitReady / cloud-init runcmd / rescue against a real sshd.
 * Skipped unless HATCHERY_LIVE_SSH=1. Needs:
 *   HATCHERY_LIVE_SSH_HOST  hostname/IP of a Debian container running sshd as root,
 *                           git installed, the key's .pub in /root/.ssh/authorized_keys
 *   HATCHERY_LIVE_SSH_KEY   path to the private key
 * See tests/compute/run-ssh-live.sh for a throwaway setup (python3 there serves
 * the port-forward test).
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, get as httpGet } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { dockerHostUrl, gitSshCommand, sshDownload, sshExec, waitReady } from "../../src/compute/ssh.ts";
import { rescueScript, SAMPLE_SCRIPT, WORKDIR_HELPER, workdirHelperScript, workerUserData } from "../../src/compute/cloudinit.ts";
import { parseSample } from "../../src/compute/load.ts";
import { forwardFiles } from "../../src/compute/forward.ts";
import { NODE_ENV_SNIPPET, NODE_HELPER, nodeHelperScript } from "../../src/compute/toolchain.ts";
import { backgroundScript } from "../../src/compute/cloudinit.ts";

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
    const nh = await sshExec({ ...base, command: `cat > ${NODE_HELPER} && chmod 755 ${NODE_HELPER}`, stdin: nodeHelperScript() });
    assert.equal(nh.exitCode, 0, nh.stderr);
    // ... and the credential-forwarding files (part of the ready check since v2)
    for (const f of forwardFiles()) {
      const r = await sshExec({ ...base, command: `mkdir -p "$(dirname '${f.path}')" && cat > '${f.path}' && chmod ${f.permissions} '${f.path}'`, stdin: f.content });
      assert.equal(r.exitCode, 0, `${f.path}: ${r.stderr}`);
    }
    const ud = workerUserData({ publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq7s0p4 x", hostId: "live" });
    const runcmd = ud
      .split("\n")
      .slice(ud.split("\n").indexOf("runcmd:") + 1)
      .filter((l) => l.startsWith("  - "))
      .map((l) => JSON.parse(l.slice(4)) as string);
    for (const c of runcmd) {
      const r = await sshExec({ ...base, command: c, timeoutSec: 600 });
      assert.equal(r.exitCode, 0, `${c}\n${r.stderr}`);
    }
    assert.equal(await waitReady({ ...base, timeoutSec: 10, intervalSec: 0.5 }), true);
    const cfg = await sshExec({ ...base, command: "git config --system --get safe.directory; test -d /work && ! test -e /work/.git && echo plain" });
    assert.equal(cfg.stdout, "*\nplain\n");
  });

  test("exec does not hang on background processes (nohup ... &, a child holding stdout); background script detaches", async () => {
    const t0 = Date.now();
    const a = await sshExec({ ...base, command: "mkdir -p /tmp/bgt && cd /tmp/bgt && nohup sh -c 'sleep 60' > bg.log 2>&1 & echo started", timeoutSec: 30 });
    assert.deepEqual([a.exitCode, a.stdout], [0, "started\n"], a.stderr);
    const b = await sshExec({ ...base, command: "(sleep 60; echo late) & echo fg", timeoutSec: 30 });
    assert.deepEqual([b.exitCode, b.stdout], [0, "fg\n"], b.stderr);
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
    const bg = await sshExec({ ...base, command: `mkdir -p /work/bgt && cd /work/bgt && git init -q 2>/dev/null; ${backgroundScript("echo up; exec sleep 60", "/work/bgt/.hatchery-logs", "/work/bgt/.hatchery-logs/dev.log")}`, timeoutSec: 30 });
    assert.equal(bg.exitCode, 0, bg.stderr);
    const pid = Number(/hatchery-bg-pid (\d+)/.exec(bg.stdout)![1]);
    const st = await sshExec({ ...base, command: `sleep 0.5; cat /work/bgt/.hatchery-logs/dev.log; ps -o pgid= -p ${pid} | tr -d ' '; cat /work/bgt/.git/info/exclude; kill -- -${pid}; sleep 0.3; kill -0 ${pid} 2>/dev/null && echo alive || echo gone` });
    assert.match(st.stdout, new RegExp(`started\\nup\\n${pid}\\n(.|\\n)*/\\.hatchery-logs/\\ngone\\n$`), st.stdout + st.stderr);
    await sshExec({ ...base, command: "pkill -f 'sleep 60' || true; rm -rf /work/bgt /tmp/bgt" });
  });

  test("toolchain: git-lfs on, no global node; hatchery-node gives each folder its own Node + pnpm via corepack", async () => {
    const lfs = await sshExec({ ...base, command: "git lfs version && git config --system --get filter.lfs.process; command -v node || echo no-global-node; command -v fnm" });
    assert.equal(lfs.exitCode, 0, lfs.stderr);
    assert.match(lfs.stdout, /^git-lfs\/.*\ngit-lfs filter-process\nno-global-node\n\/usr\/local\/bin\/fnm\n$/);
    const setup = await sshExec({
      ...base,
      command: [
        "mkdir -p /work/n20 /work/n22/sub",
        "echo 20 > /work/n20/.nvmrc",
        `printf '%s' '{"name":"x","engines":{"node":"^22.0.0"},"packageManager":"pnpm@9.15.0"}' > /work/n22/package.json`,
      ].join(" && "),
    });
    assert.equal(setup.exitCode, 0, setup.stderr);
    const which = await sshExec({ ...base, command: "hatchery-node which /work/n20; cd /work/n22/sub && hatchery-node which; hatchery-node env /tmp; echo rc=$?" });
    assert.equal(which.stdout, "20 (/work/n20/.nvmrc)\n22 (/work/n22/package.json engines.node)\nrc=0\n", which.stderr);
    const n20 = await sshExec({ ...base, command: `cd /work/n20 && ${NODE_ENV_SNIPPET} && node -v && echo "$HATCHERY_NODE_VERSION"`, timeoutSec: 600 });
    assert.equal(n20.exitCode, 0, n20.stderr);
    assert.match(n20.stdout, /^v20\.\d+\.\d+\nv20\./);
    const n22 = await sshExec({ ...base, command: `cd /work/n22 && ${NODE_ENV_SNIPPET} && node -v && pnpm --version`, timeoutSec: 600 });
    assert.equal(n22.exitCode, 0, n22.stderr);
    assert.match(n22.stdout, /^v22\.\d+\.\d+\n9\.15\.0\n$/);
    // the two folders do not see each other's node; a second call needs no install
    const again = await sshExec({ ...base, command: `cd /work/n20 && ${NODE_ENV_SNIPPET} && node -v && command -v pnpm`, timeoutSec: 60 });
    assert.match(again.stdout, /^v20\..*\n\/opt\/fnm\/node-versions\/v20\.[^/]+\/installation\/bin\/pnpm\n$/);
  });

  test("LFS: a push of an LFS repo into a folder works (pointers), tar of the real files leaves it clean", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hc-lfs-"));
    try {
      const g = (...a: string[]) =>
        execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], {
          encoding: "utf8",
          env: { ...process.env, GIT_SSH_COMMAND: gitSshCommand(keyPath) },
        });
      g("init", "-q", "-b", "main");
      g("lfs", "install", "--local");
      g("lfs", "track", "*.bin");
      writeFileSync(join(dir, "big.bin"), randomBytes(4096));
      g("add", "-A");
      g("commit", "-q", "-m", "lfs");
      assert.equal((await sshExec({ ...base, command: "hatchery-workdir lfs" })).exitCode, 0);
      // no LFS server on the machine: skip the object upload, like `git push` to the work machine does in practice
      execFileSync("git", ["-C", dir, "push", "-q", `${dockerHostUrl(host)}/work/lfs`, "HEAD:main"], {
        encoding: "utf8",
        env: { ...process.env, GIT_SSH_COMMAND: gitSshCommand(keyPath), GIT_LFS_SKIP_PUSH: "1" },
      });
      const p = await sshExec({ ...base, command: "head -c 40 /work/lfs/big.bin" });
      assert.equal(p.stdout, "version https://git-lfs.github.com/spec/");
      const tar = execFileSync("sh", ["-c", `cd ${dir} && git lfs ls-files -n | tar -cf - -T - | base64 -w0`], { encoding: "utf8" });
      // what the skill tells agents: extract and `git add` exactly those files (stores them in the folder's LFS store)
      const c = await sshExec({ ...base, command: "cd /work/lfs && base64 -d | tar -xvf - | xargs -r -d '\\n' git add -- && git status --porcelain", stdin: tar });
      assert.equal(c.exitCode, 0, c.stderr);
      assert.equal(c.stdout, "", c.stderr);
      const s = await sshExec({ ...base, command: "cd /work/lfs && wc -c < big.bin && git status --porcelain" });
      assert.equal(s.stdout, "4096\n", "real content, and git sees no change");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hatchery-workdir: per-agent folder, idempotent, bad names refused", async () => {
    const r = await sshExec({ ...base, command: "hatchery-workdir tester-1 && hatchery-workdir tester-1 && git -C /work/tester-1 config receive.denyCurrentBranch" });
    assert.equal(r.stdout, "/work/tester-1\n/work/tester-1\nupdateInstead\n", r.stderr);
    for (const bad of ["../x", ".git", "a/b"]) {
      assert.equal((await sshExec({ ...base, command: `hatchery-workdir '${bad}'` })).exitCode, 2, bad);
    }
  });

  test("hatchery-workdir: each folder its own port range and compose project, safe when called concurrently", async () => {
    const env = async (n: string) => {
      const r = await sshExec({ ...base, command: `cd /work/${n} && . ./.hatchery-env && echo "$PORT_BASE $PORT_MAX $COMPOSE_PROJECT_NAME"` });
      assert.equal(r.exitCode, 0, r.stderr);
      const [b, m, p] = r.stdout.trim().split(" ");
      return { base: Number(b), max: Number(m), project: p };
    };
    assert.equal((await sshExec({ ...base, command: "hatchery-workdir orch-a && hatchery-workdir Orch.B" })).exitCode, 0);
    const a = await env("orch-a");
    const b = await env("Orch.B");
    assert.notEqual(a.base, b.base);
    for (const x of [a, b]) {
      assert.equal(x.max, x.base + 99);
      assert.ok(x.base >= 20000 && (x.base - 20000) % 100 === 0, String(x.base));
    }
    assert.equal(a.project, "orch-a");
    assert.equal(b.project, "orch-b");
    assert.deepEqual(await env("orch-a"), a, "stable on a second call");
    // 10 folders, each requested twice at the same time
    const c = await sshExec({
      ...base,
      command: "for i in 1 2 3 4 5 6 7 8 9 10; do hatchery-workdir c$i >/dev/null & hatchery-workdir c$i >/dev/null & done; wait; cat /work/.hatchery-ports",
    });
    assert.equal(c.exitCode, 0, c.stderr);
    const rows = c.stdout.trim().split("\n").map((l) => l.split(" "));
    assert.equal(new Set(rows.map((r) => r[0])).size, rows.length, c.stdout);
    assert.equal(new Set(rows.map((r) => r[1])).size, rows.length, c.stdout);
    assert.equal(rows.filter((r) => /^c\d+$/.test(r[0])).length, 10, c.stdout);
    const g = await sshExec({ ...base, command: "git -C /work/orch-a status --porcelain" });
    assert.equal(g.stdout, "", ".hatchery-env is git-excluded");
  });

  test("forward: a service on the machine is reachable at 0.0.0.0:<port> in the drone; restarts; stop", async () => {
    const shim = join(process.cwd(), "features/hatchery/hatchery-compute-mcp.mjs");
    const dir = mkdtempSync(join(tmpdir(), "hc-fwd-"));
    const sock = join(dir, "compute.sock");
    const name = "hc-live-fwd";
    const machine = { name, type: "cx43", ip: host, sshUser: "root", privateKey: readFileSync(keyPath, "utf8"), active: true, retiring: false };
    const api = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(req.url === "/machines" ? { machines: [machine] } : { ok: true }));
      });
    });
    await new Promise<void>((r) => api.listen(sock, r));
    const env = { ...process.env, HOME: dir, HATCHERY_COMPUTE_SOCKET: sock, HATCHERY_FORWARD_CHECK_MS: "500" };
    const call = (args: Record<string, unknown>) =>
      new Promise<{ isError?: boolean; text: string }>((resolve) => {
        const c = spawn(process.execPath, [shim], { env, stdio: ["pipe", "pipe", "inherit"] });
        let out = "";
        c.stdout.on("data", (d) => {
          out += d;
          if (out.includes("\n")) {
            const r = JSON.parse(out.split("\n")[0]).result;
            c.stdin.end();
            resolve({ isError: r.isError, text: r.content[0].text });
          }
        });
        c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "forward", arguments: args } }) + "\n");
      });
    const fetch = (h: string, port: number) =>
      new Promise<string | null>((resolve) => {
        const r = httpGet({ host: h, port, path: "/hello.txt", timeout: 3000 }, (res) => {
          let t = "";
          res.on("data", (d) => (t += d));
          res.on("end", () => resolve(t));
        });
        r.on("error", () => resolve(null));
        r.on("timeout", () => r.destroy());
      });
    const until = async (fn: () => Promise<boolean>, ms = 20_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await fn()) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return fn();
    };
    const state = () => JSON.parse(readFileSync(join(dir, ".ssh/hatchery-compute/forwards.json"), "utf8")).forwards as { port: number; pid: number; sshPid: number; restarts: number }[];
    try {
      const svc = await sshExec({
        ...base,
        command: "mkdir -p /srv/fwd && echo hello-from-machine > /srv/fwd/hello.txt && cd /srv/fwd && (setsid python3 -m http.server 8765 --bind 127.0.0.1 >/dev/null 2>&1 &) && sleep 1",
      });
      assert.equal(svc.exitCode, 0, svc.stderr);
      // the shim stores the key + ssh config from list; then forward
      const port = 28765;
      const st = await call({ action: "start", port, machine: name, remote_port: 8765 });
      assert.ok(!st.isError, st.text);
      assert.equal(JSON.parse(st.text).state, "up", st.text);
      assert.equal(await fetch("127.0.0.1", port), "hello-from-machine\n");
      const ext = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal);
      assert.ok(ext, "container has an external IPv4");
      assert.equal(await fetch(ext!.address, port), "hello-from-machine\n", "bound to 0.0.0.0, not just localhost");

      // A forward (ssh -N) is no activity for the load sampler; a session running something is.
      const idle = parseSample((await sshExec({ ...base, command: SAMPLE_SCRIPT })).stdout, new Date());
      assert.equal(idle?.sample.sshSessions, 0, "the forward does not count as an ssh session");
      const holder = sshExec({ ...base, command: "sleep 4", timeoutSec: 30 });
      await new Promise((r) => setTimeout(r, 1500));
      const busyS = parseSample((await sshExec({ ...base, command: SAMPLE_SCRIPT })).stdout, new Date());
      assert.equal(busyS?.sample.sshSessions, 1, "a running command counts");
      await holder;

      const busy = await call({ action: "start", port, machine: name, remote_port: 8765 });
      assert.match(busy.text, /already forwarded/);

      const before = state()[0];
      process.kill(before.sshPid, "SIGKILL");
      assert.ok(
        await until(async () => {
          const f = state()[0];
          return !!f && f.restarts >= 1 && f.sshPid > 0 && f.sshPid !== before.sshPid && (await fetch("127.0.0.1", port)) === "hello-from-machine\n";
        }),
        "the supervisor restarts ssh",
      );

      const stop = await call({ action: "stop", port });
      assert.ok(!stop.isError, stop.text);
      assert.ok(await until(async () => (await fetch("127.0.0.1", port)) === null, 5000), "stopped");
      assert.deepEqual(state(), []);
    } finally {
      try {
        for (const f of state()) for (const pid of [f.pid, f.sshPid]) if (pid) try { process.kill(pid, "SIGKILL"); } catch {}
      } catch {}
      await sshExec({ ...base, command: "pkill -f 'http.server 8765' || true" });
      api.close();
      rmSync(dir, { recursive: true, force: true });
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
