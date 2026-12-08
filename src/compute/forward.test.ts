import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_SESSION_MESSAGE, forwardCommands, forwardFiles, machineCredentialHelperScript, machineGhWrapperScript, machineTokenScript } from "./forward.ts";

test("the machine's credential helper is the drone's helper", () => {
  const feature = readFileSync(new URL("../../features/hatchery/git-credential-hatchery", import.meta.url), "utf8");
  assert.equal(machineCredentialHelperScript(), feature);
});

test("scripts and commands are valid sh", () => {
  for (const s of [machineTokenScript(), machineCredentialHelperScript(), machineGhWrapperScript()]) execFileSync("sh", ["-n", "-c", s]);
  for (const c of forwardCommands()) execFileSync("sh", ["-n", "-c", c]);
  assert.ok(forwardFiles().every((f) => f.path.startsWith("/")));
});

const hasCurl = spawnSync("sh", ["-c", "command -v curl"]).status === 0;

test("hatchery-token against forwarded sockets: newest live one, stale ones dropped, clear error without", { skip: !hasCurl && "needs curl (tests/env/run-e2e.sh covers it too)" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "fwd-"));
  const servers: Server[] = [];
  const seen: string[] = [];
  const serve = (name: string, status: number, body: string) =>
    new Promise<void>((r) => {
      const s = createServer((req, res) => {
        seen.push(`${name} ${req.url}`);
        res.writeHead(status);
        res.end(body);
      });
      servers.push(s);
      s.listen(join(dir, name), () => r());
    });
  const script = join(dir, "hatchery-token");
  writeFileSync(script, machineTokenScript());
  chmodSync(script, 0o755);
  const run = (arg?: string) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(script, arg ? [arg] : [], { env: { ...process.env, HATCHERY_FORWARD_DIR: dir } }, (e, out, err) =>
        resolve({ code: e ? Number(e.code) : 0, out, err }),
      );
    });
  try {
    let r = await run("repo=o/r");
    assert.equal(r.code, 1);
    assert.equal(r.err.trim(), NO_SESSION_MESSAGE);

    await serve("creds-old.sock", 200, "tok-old");
    await serve("creds-new.sock", 200, "tok-new");
    // a dead socket file (session over): newest of all, must be skipped and removed
    // (a process that exits without close() leaves its socket file behind, like sshd does)
    execFileSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(join(dir, "creds-dead.sock"))}, () => process.exit(0))`]);
    assert.ok(existsSync(join(dir, "creds-dead.sock")));
    const t = Date.now() / 1000;
    utimesSync(join(dir, "creds-old.sock"), t - 20, t - 20);
    utimesSync(join(dir, "creds-new.sock"), t - 10, t - 10);

    r = await run("repo=o/r");
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "tok-new");
    assert.ok(seen.includes("creds-new.sock /token?session=new&repo=o/r"), seen.join(","));
    assert.equal(existsSync(join(dir, "creds-dead.sock")), false, "stale socket removed");

    await serve("creds-deny.sock", 403, "This drone is not connected to x/y.");
    r = await run("repo=x/y");
    assert.equal(r.code, 1);
    assert.match(r.err, /HTTP 403\): This drone is not connected to x\/y/);
  } finally {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

