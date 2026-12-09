import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { statSync } from "node:fs";
import { ComputeSocketManager } from "./socket.ts";
import { HETZNER_TOKEN, captureConsole, makeKit } from "./testkit.ts";

const A = "hatchery-org-alpha";
const B = "hatchery-org-beta";

function call(
  socketPath: string,
  method: string,
  path: string,
  opts: { run?: string; body?: unknown; raw?: string } = {},
): Promise<{ status: number; body: any; text: string }> {
  return new Promise((resolve, reject) => {
    const data = opts.raw ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined);
    const headers: Record<string, string> = {};
    if (opts.run) headers["X-Hatchery-Run"] = opts.run;
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const req = request({ socketPath, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode ?? 0, body, text });
      });
    });
    req.on("error", reject);
    req.end(data);
  });
}

async function withSockets(fn: (k: ReturnType<typeof makeKit>, sa: string, sb: string) => Promise<void>, over: Parameters<typeof makeKit>[0] = {}) {
  const k = makeKit(over);
  const cm = new ComputeSocketManager(k.socketDir, k.svc);
  const { output } = await captureConsole(async () => {
    cm.createSocket(A);
    cm.createSocket(B);
    await new Promise((r) => setTimeout(r, 50));
  });
  assert.match(output, /Spire online/);
  try {
    await fn(k, cm.socketPath(A), cm.socketPath(B));
  } finally {
    await captureConsole(async () => cm.shutdown());
    k.cleanup();
  }
}

test("socket: mode 0666 at <socketDir>/<drone>/compute.sock", async () => {
  await withSockets(async (k, sa) => {
    assert.equal(sa, `${k.socketDir}/${A}/compute.sock`);
    assert.equal(statSync(sa).mode & 0o777, 0o666);
  });
});

test("socket: run header required for POST /machines and /heartbeat; any run header is a heartbeat", async () => {
  await withSockets(async (k, sa) => {
    let r = await call(sa, "POST", "/heartbeat");
    assert.equal(r.status, 400);
    assert.match(r.body.error, /X-Hatchery-Run/);
    r = await call(sa, "POST", "/machines", { body: { type: "cx22", reason: "x" } });
    assert.equal(r.status, 400);
    assert.equal(k.provider.created.length, 0);
    r = await call(sa, "POST", "/heartbeat", { run: "bad run!" });
    assert.equal(r.status, 400);

    r = await call(sa, "POST", "/heartbeat", { run: "run-1" });
    assert.deepEqual([r.status, r.body], [200, { ok: true }]);
    r = await call(sa, "GET", "/offers", { run: "run-2" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.offers.map((o: { type: string }) => o.type), ["cx22", "ccx23", "cx43", "cx53", "cpx51", "ccx33"]);
    assert.equal(r.body.limits.maxCores, 16);
    assert.deepEqual(k.ledger.state().runs.map((x) => x.id).sort(), ["run-1", "run-2"]);
  });
});

test("socket: machine lifecycle, status codes and drone isolation", async () => {
  await withSockets(async (k, sa, sb) => {
    let r = await call(sa, "POST", "/machines", { run: "run-1", body: { type: "cx22", reason: "build" } });
    assert.equal(r.status, 200, r.text);
    const name = r.body.machine.name;
    assert.equal(r.body.machine.ready, true);
    assert.match(r.body.machine.privateKey, /PRIVATE KEY/);

    r = await call(sa, "GET", "/machines");
    assert.deepEqual(r.body.machines.map((m: { name: string }) => m.name), [name]);
    r = await call(sb, "GET", "/machines");
    assert.deepEqual(r.body, { machines: [] });

    r = await call(sb, "DELETE", `/machines/${name}`);
    assert.equal(r.status, 404);
    assert.ok(!r.text.includes(A));
    r = await call(sb, "POST", `/machines/${name}/exec`, { body: { command: "id" } });
    assert.equal(r.status, 404);

    r = await call(sa, "POST", `/machines/${name}/exec`, { body: { command: "id", timeout_sec: 5 } });
    assert.deepEqual(r.body, { exitCode: 0, stdout: "", stderr: "" });
    assert.equal(k.ssh.calls.at(-1)!.timeoutSec, 5);

    // a second agent gets the same machine; a different one only through resize (checked against limits)
    r = await call(sa, "POST", "/machines", { run: "run-2", body: { reason: "tests", agent: "tester" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.reused, true);
    assert.equal(r.body.machine.name, name);
    r = await call(sa, "POST", `/machines/${name}/exec`, { run: "run-2", body: { command: "npm test", workdir: "tester" } });
    assert.equal(r.status, 200, r.text);
    assert.match(k.ssh.calls.at(-1)!.command, /cd '\/work\/tester' \|\| exit 1\n.*\.hatchery-env.*\nprintf '%s\\n' 'tester' > \.hatchery-used.*\n.*hatchery-node env.*\nnpm test$/);
    r = await call(sa, "POST", `/machines/${name}/exec`, { body: { command: "x", workdir: "../etc" } });
    assert.equal(r.status, 400);
    r = await call(sa, "POST", `/machines/${name}/resize`, { run: "run-1", body: { type: "ccx63", reason: "huge", override: true } });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /maxCores/);
    r = await call(sa, "POST", `/machines/${name}/resize`, { run: "run-1", body: { type: "zzz", reason: "x", override: true } });
    assert.equal(r.status, 400);
    r = await call(sa, "POST", "/machines", { run: "run-1", body: { reason: "x", force_new: true } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /call resize/);

    r = await call(sa, "GET", "/host_status");
    assert.equal(r.status, 200);
    assert.equal(r.body.liveMachines, 1);
    assert.deepEqual(r.body.machines.map((m: { name: string }) => m.name), [name]);
    assert.ok(r.body.machines[0].agents.includes("tester"));

    r = await call(sa, "DELETE", `/machines/${name}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(typeof r.body.costEur, "number");
  });
});

test("socket: routing errors, bad JSON, body cap", async () => {
  await withSockets(async (_k, sa) => {
    let r = await call(sa, "GET", "/nope");
    assert.equal(r.status, 404);
    r = await call(sa, "PUT", "/machines");
    assert.equal(r.status, 405);
    r = await call(sa, "POST", "/machines", { run: "run-1", raw: "{not json" });
    assert.equal(r.status, 400);
    r = await call(sa, "POST", "/machines", { run: "run-1", raw: JSON.stringify({ type: "cx22", reason: "x".repeat(70 * 1024) }) });
    assert.equal(r.status, 413);
    // The intermediate-repo endpoints are gone.
    r = await call(sa, "POST", "/repos", { body: { name: "work" } });
    assert.equal(r.status, 404);
  });
});

test("socket: unexpected errors are 500 with a generic message; no token anywhere", async () => {
  await withSockets(async (k, sa) => {
    // An unexpected (non-Request/Limit) error from deep inside the service.
    const orig = k.ledger.liveForDrone.bind(k.ledger);
    k.ledger.liveForDrone = () => {
      throw new Error(`ledger broke ${HETZNER_TOKEN}`);
    };
    const { result: r, output } = await captureConsole(() => call(sa, "GET", "/machines"));
    assert.equal(r!.status, 500);
    assert.ok(!r!.text.includes(HETZNER_TOKEN));
    assert.match(r!.body.error, /internal error/);
    assert.match(output, /GET \/machines/);
    k.ledger.liveForDrone = orig;

    // Provider error during create: 502, token redacted in response and log.
    k.provider.failCreate = new Error(`HTTP 500 token=${HETZNER_TOKEN}`);
    const c = await captureConsole(() => call(sa, "POST", "/machines", { run: "run-1", body: { type: "cx22", reason: "x" } }));
    assert.equal(c.result!.status, 502);
    assert.ok(!c.result!.text.includes(HETZNER_TOKEN));
    assert.ok(!c.output.includes(HETZNER_TOKEN));
  });
});
