import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeAdmin, handleComputeManagement, COMPUTE_DISABLED_ERROR, type ComputeAdmin } from "./management.ts";
import { RequestError } from "./types.ts";
import type { AdminRow } from "./service.ts";
import type { ReapReport } from "./reaper.ts";
import { managementCall, managementSocketPath } from "../management-client.ts";
import { HatcheryError } from "../zerg.ts";
import { HETZNER_TOKEN, captureConsole, makeKit } from "./testkit.ts";

const ROW: AdminRow = {
  name: "hc-alpha-r0000001",
  id: "101",
  drone: "hatchery-org-alpha",
  agent: "agent",
  type: "cx22",
  createdAt: "2026-12-08T10:00:00.000Z",
  expiresAt: "2026-12-08T12:00:00.000Z",
  costEur: 0.01,
  ready: true,
  state: "live",
};

function fakeAdmin() {
  const calls: string[] = [];
  const admin: ComputeAdmin = {
    status: () => {
      calls.push("status");
      return {
        spentTodayEur: 1,
        budgetLeftEur: 19,
        dailyBudgetEur: 20,
        limits: { dailyBudgetEur: 20, maxMachines: 6, maxMachinesPerDrone: 3, maxCores: 16, maxHours: 8, defaultHours: 2 },
        liveMachines: 1,
        hostId: "testhost",
        location: "nbg1",
        fallbackLocations: ["fsn1", "hel1"],
        fallbackTypes: ["cx33"],
        image: "docker-ce",
        defaultType: "cx43",
        idleMinutes: 20,
        hourEndMinutes: 8,
        upgradeAfterMinutes: 45,
        retiringMaxMinutes: 15,
      };
    },
    listAll: async (opts = {}) => {
      calls.push(`listAll all=${!!opts.all}`);
      return opts.all ? [ROW, { ...ROW, name: "hc-old", state: "destroyed", destroyReason: "agent" }] : [ROW];
    },
    destroyAny: async (name) => {
      calls.push(`destroy ${name}`);
      if (name !== ROW.name) throw new RequestError(`machine ${name} not found`, 404);
      return { ok: true, costEur: 0.01 };
    },
    reap: async (opts) => {
      calls.push(`reap dryRun=${!!opts.dryRun}`);
      const r: ReapReport = {
        dryRun: !!opts.dryRun,
        checked: 1,
        sampled: 0,
        pruned: [],
        actions: [{ name: ROW.name, id: ROW.id, drone: ROW.drone, rule: "expired", detail: "x", rescued: [], done: !opts.dryRun }],
      };
      return r;
    },
  };
  return { admin, calls };
}

/** Management server as creds-service runs it: compute routes first, then its own. */
async function withServer(admin: ComputeAdmin | null, fn: (socketDir: string) => Promise<void>) {
  const socketDir = mkdtempSync(join(tmpdir(), "mgmt-test-"));
  const server: Server = createServer(async (req, res) => {
    if (await handleComputeManagement(admin, req, res)) return;
    if (req.method === "POST" && req.url === "/update") {
      req.resume();
      res.writeHead(200);
      res.end("OK");
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  await new Promise<void>((r) => server.listen(managementSocketPath(socketDir), r));
  try {
    await fn(socketDir);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(socketDir, { recursive: true, force: true });
  }
}

async function rejectsWith(p: Promise<unknown>, re: RegExp) {
  await assert.rejects(p, (e: unknown) => e instanceof HatcheryError && re.test(e.message));
}

test("management: status, machines, ?all=1", async () => {
  const { admin, calls } = fakeAdmin();
  await withServer(admin, async (dir) => {
    const s = await managementCall<{ hostId: string; budgetLeftEur: number }>(dir, "GET", "/compute/status");
    assert.equal(s.hostId, "testhost");
    assert.equal(s.budgetLeftEur, 19);
    const live = await managementCall<{ machines: AdminRow[] }>(dir, "GET", "/compute/machines");
    assert.deepEqual(live.machines, [ROW]);
    const all = await managementCall<{ machines: AdminRow[] }>(dir, "GET", "/compute/machines?all=1");
    assert.equal(all.machines.length, 2);
    assert.deepEqual(calls, ["status", "listAll all=false", "listAll all=true"]);
  });
});

test("management: reap passes dryRun; bad bodies are 400", async () => {
  const { admin, calls } = fakeAdmin();
  await withServer(admin, async (dir) => {
    const dry = await managementCall<ReapReport>(dir, "POST", "/compute/reap", { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.actions[0].done, false);
    const real = await managementCall<ReapReport>(dir, "POST", "/compute/reap", {});
    assert.equal(real.dryRun, false);
    assert.deepEqual(calls, ["reap dryRun=true", "reap dryRun=false"]);
    await rejectsWith(managementCall(dir, "POST", "/compute/reap", { dryRun: "yes" }), /\(400\).*dryRun must be a boolean/);
  });
});

test("management: DELETE /compute/machines/<name>; unknown names 404", async () => {
  const { admin, calls } = fakeAdmin();
  await withServer(admin, async (dir) => {
    const r = await managementCall<{ ok: boolean; costEur: number }>(dir, "DELETE", `/compute/machines/${ROW.name}`);
    assert.deepEqual(r, { ok: true, costEur: 0.01 });
    await rejectsWith(managementCall(dir, "DELETE", "/compute/machines/hc%20nope"), /\(404\).*machine hc nope not found/);
    assert.deepEqual(calls, [`destroy ${ROW.name}`, "destroy hc nope"]);
  });
});

test("management: wrong method 405, unknown compute path 404, other paths fall through", async () => {
  const { admin } = fakeAdmin();
  await withServer(admin, async (dir) => {
    await rejectsWith(managementCall(dir, "POST", "/compute/status"), /\(405\)/);
    await rejectsWith(managementCall(dir, "GET", "/compute/machines/x"), /\(405\)/);
    await rejectsWith(managementCall(dir, "GET", "/compute/nope"), /\(404\).*no such endpoint/);
    assert.equal(await managementCall(dir, "POST", "/update", { drone: "d", repos: ["a/b"] }), "OK");
    // A creds-service without the compute routes answers plain "Not found".
    await rejectsWith(managementCall(dir, "GET", "/other"), /rebuild it/);
  });
});

test("management: compute disabled answers 503 with a clear message", async () => {
  await withServer(null, async (dir) => {
    await rejectsWith(managementCall(dir, "GET", "/compute/status"), new RegExp(`\\(503\\): ${COMPUTE_DISABLED_ERROR.slice(0, 30)}`));
    assert.equal(await managementCall(dir, "POST", "/update", {}), "OK");
  });
});

test("management: unexpected errors are a generic 500", async () => {
  const { admin } = fakeAdmin();
  admin.listAll = async () => {
    throw new Error(`boom ${HETZNER_TOKEN}`);
  };
  await withServer(admin, async (dir) => {
    const { error, output } = await captureConsole(() => managementCall(dir, "GET", "/compute/machines"));
    assert.ok(error instanceof HatcheryError && /\(500\).*internal error/.test(error.message));
    assert.ok(!error.message.includes(HETZNER_TOKEN));
    assert.match(output, /management GET \/compute\/machines failed/);
  });
});

test("management client: creds-service down gives a clear error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mgmt-down-"));
  try {
    await rejectsWith(managementCall(dir, "GET", "/compute/status"), /Cannot reach the creds-service .*Is it running/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("computeAdmin: wraps a real service; provider errors on delete become a redacted 502", async () => {
  const k = makeKit();
  try {
    const m = (await k.svc.create("hatchery-org-alpha", "run-1", { type: "cx22", reason: "x" })).machine;
    let reaped = 0;
    const admin = computeAdmin(k.svc, async (opts) => {
      reaped++;
      return { dryRun: !!opts.dryRun, checked: 0, sampled: 0, actions: [], pruned: [] };
    });
    await withServer(admin, async (dir) => {
      const rows = await managementCall<{ machines: AdminRow[] }>(dir, "GET", "/compute/machines");
      assert.deepEqual(rows.machines.map((r) => [r.name, r.state]), [[m.name, "live"]]);
      const st = await managementCall<{ liveMachines: number }>(dir, "GET", "/compute/status");
      assert.equal(st.liveMachines, 1);
      await managementCall(dir, "POST", "/compute/reap", { dryRun: true });
      assert.equal(reaped, 1);

      const orig = k.provider.destroy.bind(k.provider);
      k.provider.destroy = async () => {
        throw new Error(`HTTP 503 token=${HETZNER_TOKEN}`);
      };
      const { error } = await captureConsole(() => managementCall(dir, "DELETE", `/compute/machines/${m.name}`));
      assert.ok(error instanceof HatcheryError, String(error));
      assert.match(error.message, /\(502\): deleting .* failed: HTTP 503 token=\*\*\*/);
      k.provider.destroy = orig;

      const ok = await captureConsole(() => managementCall<{ ok: boolean }>(dir, "DELETE", `/compute/machines/${m.name}`));
      assert.equal(ok.result!.ok, true);
      assert.equal(k.ledger.machine(m.name)!.destroyReason, "manual");
    });
  } finally {
    k.cleanup();
  }
});
