import { test } from "node:test";
import assert from "node:assert/strict";
import { JsonLineDecoder } from "./json-lines.ts";

function collect(opts: { maxLineBytes?: number } = {}) {
  const values: unknown[] = [];
  const errors: string[] = [];
  const d = new JsonLineDecoder({ onValue: (v) => values.push(v), onError: (e) => errors.push(e.message), ...opts });
  return { d, values, errors };
}

/** A Docker exec_create event with a huge devcontainer.metadata label (multibyte chars included). */
function bigEvent(size: number, i = 0) {
  const meta = JSON.stringify(Array.from({ length: Math.ceil(size / 60) }, (_, k) => ({ id: `feature-${k}`, note: "Grüße ✓ 🐝 ü" })));
  return {
    status: "exec_create: sh -c true",
    Type: "container",
    Action: "exec_create: sh -c true",
    Actor: { ID: `c${i}`, Attributes: { "hatchery.drone": `hatchery-org-${i}`, "devcontainer.metadata": meta } },
  };
}

test("an event split at every byte position (incl. inside multibyte UTF-8) parses once", () => {
  const ev = bigEvent(5000);
  const bytes = Buffer.from(JSON.stringify(ev) + "\n" + JSON.stringify({ Action: "start" }) + "\n", "utf8");
  // positions inside multibyte sequences exist (ü = 2 bytes, ✓ = 3, 🐝 = 4)
  assert.ok(bytes.length > (JSON.stringify(ev) + JSON.stringify({ Action: "start" })).length + 2, "has multibyte chars");
  for (let cut = 1; cut < bytes.length; cut += 1) {
    const { d, values, errors } = collect();
    d.push(bytes.subarray(0, cut));
    d.push(bytes.subarray(cut));
    assert.deepEqual(errors, [], `cut ${cut}`);
    assert.equal(values.length, 2, `cut ${cut}`);
    assert.deepEqual(values[0], ev);
  }
  // byte by byte
  const { d, values } = collect();
  for (let i = 0; i < bytes.length; i++) d.push(bytes.subarray(i, i + 1));
  assert.deepEqual(values[0], ev);
  assert.equal(values.length, 2);
});

test("a >64 KB event in random chunks, several events per chunk", () => {
  const evs = [bigEvent(70_000, 1), { Action: "die", Actor: { Attributes: { "hatchery.drone": "x" } } }, bigEvent(100_000, 2)];
  const bytes = Buffer.from(evs.map((e) => JSON.stringify(e) + "\n").join(""), "utf8");
  assert.ok(bytes.length > 64 * 1024 * 2);
  const { d, values, errors } = collect();
  let pos = 0;
  let seed = 7;
  while (pos < bytes.length) {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    const n = 1 + (seed % 4096);
    d.push(bytes.subarray(pos, pos + n));
    pos += n;
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(values, evs);
});

test("malformed lines are reported and skipped, the stream continues; throwing handlers don't escape", () => {
  const values: unknown[] = [];
  const errors: string[] = [];
  const d = new JsonLineDecoder({
    onValue: (v) => {
      if ((v as { boom?: boolean }).boom) throw new Error("handler blew up");
      values.push(v);
    },
    onError: (e) => {
      errors.push(e.message);
      throw new Error("even the error handler throws");
    },
  });
  assert.doesNotThrow(() => d.push('{"a":1}\n{"unterminated\n\n  \n{"boom":true}\r\n{"b":2}\n'));
  assert.deepEqual(values, [{ a: 1 }, { b: 2 }]);
  assert.equal(errors.length, 2);
  assert.match(errors[1], /handler blew up/);
});

test("last line without newline counts at end(); over-long lines are dropped once", () => {
  const { d, values } = collect();
  d.push('{"x":1}');
  assert.deepEqual(values, []);
  d.end();
  assert.deepEqual(values, [{ x: 1 }]);

  const c = collect({ maxLineBytes: 100 });
  c.d.push('{"long":"' + "a".repeat(150));
  c.d.push("a".repeat(500));
  c.d.push('"}\n{"ok":true}\n');
  assert.deepEqual(c.values, [{ ok: true }]);
  assert.equal(c.errors.length, 1);
  assert.match(c.errors[0], /longer than 100/);
});
