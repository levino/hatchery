import { test } from "node:test";
import assert from "node:assert/strict";
import { loadComputeConfig } from "./config.ts";

const env = { HATCHERY_HETZNER_TOKEN: "t0ken-xyz" } as NodeJS.ProcessEnv;

test("capacity fallback defaults: same-zone locations without the primary; cx53 first, then 32 GB types", () => {
  const c = loadComputeConfig({}, env, { hostname: "h" })!;
  assert.deepEqual([c.location, c.fallbackLocations, c.fallbackTypes], ["nbg1", ["fsn1", "hel1"], ["cpx51", "ccx33"]]);
  const f = loadComputeConfig({ location: "fsn1" }, env, { hostname: "h" })!;
  assert.deepEqual(f.fallbackLocations, ["hel1"], "the primary is never its own fallback");
  const none = loadComputeConfig({ fallbackLocations: [], fallbackTypes: [] }, env, { hostname: "h" })!;
  assert.deepEqual([none.fallbackLocations, none.fallbackTypes], [[], []]);
  assert.throws(() => loadComputeConfig({ fallbackLocations: "fsn1" }, env), /fallbackLocations must be an array/);
  assert.throws(() => loadComputeConfig({ fallbackTypes: ["CX 33"] }, env), /fallbackTypes must be an array/);
});
