import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OUTPUT_LIMIT,
  dockerHostUrl,
  envPreamble,
  generateKeyPair,
  gitSshCommand,
  removeKeyPair,
  remoteCommand,
  shellQuote,
  sshArgs,
  sshCommandLine,
  sshExec,
  truncateOutput,
  waitReady,
} from "./ssh.ts";

const sh = (script: string, env: Record<string, string> = {}): string =>
  execFileSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env } });

describe("shellQuote", () => {
  for (const s of ["", "plain", "it's", "a b", "$(rm -rf /)", "`x`", "\"q\"", "new\nline", "''", "\\"]) {
    test(`round-trips ${JSON.stringify(s)}`, () => {
      assert.equal(sh(`printf %s ${shellQuote(s)}`), s);
    });
  }
});

describe("sshArgs", () => {
  test("default user root, options, -- before host", () => {
    const a = sshArgs({ host: "1.2.3.4", keyPath: "/k/m1" });
    assert.deepEqual(a.slice(0, 2), ["-i", "/k/m1"]);
    for (const o of [
      "IdentitiesOnly=yes",
      "BatchMode=yes",
      "StrictHostKeyChecking=no",
      "UserKnownHostsFile=/dev/null",
      "LogLevel=ERROR",
      "ConnectTimeout=10",
      "ServerAliveInterval=15",
    ]) {
      const i = a.indexOf(o);
      assert.ok(i > 0 && a[i - 1] === "-o", `missing -o ${o}`);
    }
    assert.deepEqual(a.slice(-4), ["-l", "root", "--", "1.2.3.4"]);
  });

  test("custom user and timeout", () => {
    const a = sshArgs({ host: "h.example", keyPath: "k", user: "node", connectTimeoutSec: 3 });
    assert.ok(a.includes("ConnectTimeout=3"));
    assert.deepEqual(a.slice(-4), ["-l", "node", "--", "h.example"]);
  });

  test("IPv6: bare and bracketed both become bare destination", () => {
    assert.equal(sshArgs({ host: "2a01:4f8::1", keyPath: "k" }).at(-1), "2a01:4f8::1");
    assert.equal(sshArgs({ host: "[2a01:4f8::1]", keyPath: "k" }).at(-1), "2a01:4f8::1");
  });

  test("rejects option-like or odd hosts and users", () => {
    for (const host of ["-oProxyCommand=x", "", "a b", "a;b", "user@host", "[::1"]) {
      assert.throws(() => sshArgs({ host, keyPath: "k" }), /invalid host/, host);
    }
    assert.throws(() => sshArgs({ host: "h", keyPath: "k", user: "-x" }), /invalid user/);
    assert.throws(() => sshArgs({ host: "h", keyPath: "k", user: "a b" }), /invalid user/);
  });
});

describe("command helpers", () => {
  test("gitSshCommand quotes the key path and carries the options", () => {
    const c = gitSshCommand("/keys/it's here");
    assert.ok(c.startsWith(`ssh -i '/keys/it'\\''s here' `));
    assert.ok(c.includes("-o BatchMode=yes"));
    assert.ok(c.includes("-o UserKnownHostsFile=/dev/null"));
    // git runs it through sh: the path must come back as one word
    const words = sh(`set -- ${c}; printf '%s\\n' "$3"`);
    assert.equal(words, "/keys/it's here\n");
  });

  test("sshCommandLine", () => {
    assert.equal(
      sshCommandLine("1.2.3.4", "~/.ssh/m1"),
      "ssh -i '~/.ssh/m1' -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null root@1.2.3.4",
    );
    assert.ok(sshCommandLine("2a01::1", "k", "node").endsWith(" node@2a01::1"));
  });

  test("dockerHostUrl brackets IPv6", () => {
    assert.equal(dockerHostUrl("1.2.3.4"), "ssh://root@1.2.3.4");
    assert.equal(dockerHostUrl("2a01:4f8::1"), "ssh://root@[2a01:4f8::1]");
    assert.equal(dockerHostUrl("[2a01:4f8::1]", "node"), "ssh://node@[2a01:4f8::1]");
    assert.throws(() => dockerHostUrl("x/y"));
  });
});

describe("truncateOutput", () => {
  test("short output unchanged", () => {
    assert.equal(truncateOutput("hello"), "hello");
    assert.equal(truncateOutput("x".repeat(OUTPUT_LIMIT)), "x".repeat(OUTPUT_LIMIT));
  });
  test("keeps the tail and notes truncation at the top", () => {
    const s = "a".repeat(100) + "b".repeat(OUTPUT_LIMIT);
    const t = truncateOutput(s);
    const [first, ...rest] = t.split("\n");
    assert.match(first, /truncated, first 100 bytes dropped/);
    assert.equal(rest.join("\n"), "b".repeat(OUTPUT_LIMIT));
  });
  test("custom limit", () => {
    assert.ok(truncateOutput("0123456789", 3).endsWith("\n789"));
  });
});

describe("envPreamble", () => {
  test("is one line and exports values verbatim", () => {
    const env = { A: "x y", B: "it's $(nope) `nope`", C: "multi\nline", D: "" };
    const p = envPreamble(env);
    assert.ok(!p.includes("\n"));
    for (const v of Object.values(env)) if (v) assert.ok(!p.includes(v), "value must not appear in clear");
    const out = sh(`eval ${shellQuote(p)}; printf '%s|' "$A" "$B" "$C" "$D"; sh -c 'printf %s "$A"'`);
    assert.equal(out, "x y|it's $(nope) `nope`|multi\nline||x y");
  });
  test("rejects bad names", () => {
    assert.throws(() => envPreamble({ "A-B": "x" }), /invalid env name/);
    assert.throws(() => envPreamble({ "A;rm": "x" }), /invalid env name/);
  });
  test("remoteCommand without env is the command itself", () => {
    assert.equal(remoteCommand("echo hi", false), "echo hi");
    assert.match(remoteCommand("echo hi", true), /^IFS= read -r __hatchery_env .*\necho hi$/);
    const m = remoteCommand("echo hi", true, { marker: "__hatchery_done_abc123", stdinNull: true });
    assert.match(m, /^IFS= read -r __hatchery_env .*\n\(\necho hi\n\) <\/dev\/null\n__hatchery_rc=\$\?; printf '\\n%s:%s\\n' '__hatchery_done_abc123'/);
    assert.throws(() => remoteCommand("x", false, { marker: "a'b" }), /invalid marker/);
  });
});

describe("keypairs (real ssh-keygen)", () => {
  let dir: string;
  before(() => {
    dir = join(mkdtempSync(join(tmpdir(), "hc-ssh-")), "keys");
  });
  after(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

  test("generates ed25519, 0600, comment, refuses overwrite, removes", async () => {
    const k = await generateKeyPair(dir, "hc-test-1");
    assert.equal(k.privateKeyPath, join(dir, "hc-test-1"));
    assert.match(k.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----/);
    assert.match(k.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]+=* hatchery-compute-hc-test-1$/);
    assert.equal(statSync(k.privateKeyPath).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    // public key derived from the private key matches
    const derived = execFileSync("ssh-keygen", ["-y", "-f", k.privateKeyPath], { encoding: "utf8" });
    assert.equal(derived.split(" ").slice(0, 2).join(" "), k.publicKey.split(" ").slice(0, 2).join(" "));

    await assert.rejects(generateKeyPair(dir, "hc-test-1"), /already exists/);
    await removeKeyPair(dir, "hc-test-1");
    assert.ok(!existsSync(k.privateKeyPath));
    assert.ok(!existsSync(k.privateKeyPath + ".pub"));
    await removeKeyPair(dir, "hc-test-1"); // idempotent
  });

  test("validates names", async () => {
    for (const n of ["", "../x", "A", "a_b", "-a", "a/b", "x".repeat(64)]) {
      await assert.rejects(generateKeyPair(dir, n), /invalid key name/, n);
      await assert.rejects(removeKeyPair(dir, n), /invalid key name/, n);
    }
  });
});

// sshExec / waitReady against a fake `ssh` that runs the remote command locally
// with sh. Covers argv shape, env-over-stdin, stdin passthrough, exit codes,
// truncation and timeout. A real sshd is exercised in tests/compute/ssh-live.test.ts.
describe("sshExec with a fake ssh", () => {
  let dir: string;
  let oldPath: string | undefined;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "hc-fakessh-"));
    const fake = join(dir, "ssh");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        `printf '%s\\n' "$@" > ${shellQuote(join(dir, "argv"))}`,
        'for a; do last="$a"; done',
        'exec sh -c "$last"',
        "",
      ].join("\n"),
    );
    chmodSync(fake, 0o755);
    oldPath = process.env.PATH;
    process.env.PATH = `${dir}:${oldPath}`;
  });
  after(() => {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  });

  const base = { host: "10.0.0.1", keyPath: "/k" };

  test("stdout, stderr, exit code", async () => {
    const r = await sshExec({ ...base, command: "echo out; echo err >&2; exit 3" });
    assert.deepEqual(r, { exitCode: 3, stdout: "out\n", stderr: "err\n", timedOut: false });
  });

  test("env goes over stdin, not argv; stdin still reaches the command", async () => {
    const secret = "s3cr3t-'\"$x\nline2";
    const r = await sshExec({
      ...base,
      command: 'printf "%s|" "$TOK"; cat',
      env: { TOK: secret },
      stdin: "payload\nmore",
    });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, `${secret}|payload\nmore`);
    const argv = execFileSync("cat", [join(dir, "argv")], { encoding: "utf8" });
    assert.ok(!argv.includes("s3cr3t"));
    assert.ok(!argv.includes(Buffer.from(secret).toString("base64")));
  });

  test("large output is truncated to the tail", async () => {
    const r = await sshExec({ ...base, command: "head -c 200000 /dev/zero | tr '\\0' a; echo END" });
    assert.equal(r.exitCode, 0);
    assert.match(r.stdout, /^\[hatchery: output truncated, first \d+ bytes dropped/);
    assert.ok(r.stdout.endsWith("aaaaEND\n"));
    assert.ok(Buffer.byteLength(r.stdout) < OUTPUT_LIMIT + 200);
  });

  test("timeout kills and returns 124", async () => {
    const t0 = Date.now();
    const r = await sshExec({ ...base, command: "echo started; exec sleep 30", timeoutSec: 1 });
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(r.exitCode, 124);
    assert.equal(r.timedOut, true);
    assert.equal(r.stdout, "started\n");
    assert.match(r.stderr, /timed out after 1s/);
  });

  test("returns when the command is done, even if a background process holds stdout/stderr", async () => {
    const t0 = Date.now();
    const r = await sshExec({ ...base, command: "echo fg; (sleep 20; echo late) & echo bg-started >&2; exit 4", timeoutSec: 15 });
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
    assert.deepEqual(r, { exitCode: 4, stdout: "fg\n", stderr: "bg-started\n", timedOut: false });
    // nohup + redirect, the case that hung for 300 s
    const n = await sshExec({ ...base, command: `cd ${shellQuote(dir)} && nohup sh -c 'sleep 20' > bg.log 2>&1 & echo ok`, timeoutSec: 15 });
    assert.equal(n.stdout, "ok\n");
    assert.equal(n.exitCode, 0);
  });

  test("without stdin the command reads /dev/null; output without trailing newline is kept as is", async () => {
    const r = await sshExec({ ...base, command: "cat; printf 'no-newline'" });
    assert.equal(r.stdout, "no-newline");
    assert.equal(r.exitCode, 0);
  });

  test("waitReady: false on timeout, true once the marker test passes", async () => {
    // The fake runs `test -f /var/lib/hatchery/ready` locally; that file won't exist.
    const t0 = Date.now();
    assert.equal(await waitReady({ ...base, timeoutSec: 1, intervalSec: 0.2 }), false);
    assert.ok(Date.now() - t0 < 4000);
    // Swap the fake for one that always succeeds.
    writeFileSync(join(dir, "ssh"), "#!/bin/sh\nexit 0\n");
    assert.equal(await waitReady({ ...base, timeoutSec: 5, intervalSec: 0.2 }), true);
  });
});
