#!/usr/bin/env node
// hatchery-sim (drone side): iOS simulators on the hatchery VM, through the
// drone's devices.sock (docs/devices.mdx in the hatchery repo).
//
//   hatchery-sim open http://<drone>.levinkeller.local:5173/ --shot - > shot.png
//
// Sends argv (and stdin, unless it is a terminal) to the hatchery host, which
// runs hatchery-sim on the VM for this drone; stdout (binary-safe), stderr and
// the exit code come back. The drone holds no VM key; which drone is calling
// is known from the socket. No dependencies: node's http over a Unix socket.
//
// Wire format (both directions): 1 byte type, 4 bytes big-endian length, payload.
//   request  A = argv JSON, I = stdin bytes (end of body = EOF)
//   response O = stdout, E = stderr, X = {"code": n}
import { request } from "node:http";
import { existsSync } from "node:fs";

const SOCK = process.env.HATCHERY_DEVICES_SOCK || "/var/run/hatchery-sockets/devices.sock";
const args = process.argv.slice(2);

function frame(type, payload) {
  const p = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeUInt32BE(p.length, 1);
  return Buffer.concat([h, p]);
}

function fail(msg, code) {
  process.stderr.write(`hatchery-sim: ${msg}\n`);
  process.exit(code);
}

if (!existsSync(SOCK)) {
  fail(
    "iOS simulators are not enabled for this drone (no devices.sock). " +
      "Do not look for another way to the VM; tell the user, who can run on the host: hatchery devices enable <drone> ios",
    69,
  );
}

const req = request({
  socketPath: SOCK,
  method: "POST",
  path: "/ios/run",
  headers: { "Content-Type": "application/x-hatchery-frames", "Transfer-Encoding": "chunked" },
});

let exitCode = null;
let buf = Buffer.alloc(0);

function finish(code) {
  exitCode = code;
  // Flush stdout (a PNG/MOV may still be in the pipe), then go.
  process.stdout.write("", () => process.exit(code));
}

function onFrame(type, payload, res) {
  if (type === 0x4f) {
    if (!process.stdout.write(payload)) {
      res.pause();
      process.stdout.once("drain", () => res.resume());
    }
  } else if (type === 0x45) {
    process.stderr.write(payload);
  } else if (type === 0x58) {
    let code = 1;
    try {
      code = JSON.parse(payload.toString("utf8")).code;
    } catch {}
    finish(typeof code === "number" ? code : 1);
  }
}

let answered = false;
req.on("response", (res) => {
  answered = true;
  if (res.statusCode !== 200) {
    let text = "";
    res.on("data", (c) => (text += c));
    res.on("end", () => {
      let msg = text.trim();
      try {
        msg = JSON.parse(text).error || msg;
      } catch {}
      // 429: too many calls of this drone at once -> EX_TEMPFAIL, worth retrying later.
      fail(msg || `HTTP ${res.statusCode}`, res.statusCode === 429 ? 75 : res.statusCode === 503 ? 69 : 2);
    });
    return;
  }
  res.on("data", (c) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    while (buf.length >= 5 && exitCode === null) {
      const len = buf.readUInt32BE(1);
      if (buf.length < 5 + len) break;
      onFrame(buf[0], buf.subarray(5, 5 + len), res);
      buf = buf.subarray(5 + len);
    }
  });
  res.on("end", () => {
    if (exitCode === null) fail("the connection to the hatchery host ended before the command finished", 255);
  });
});
req.on("error", (err) => {
  // A refusal may arrive while stdin is still being sent; its write error is noise.
  if (exitCode === null && !answered) fail(`cannot reach the hatchery host through ${SOCK}: ${err.message}`, 69);
});

req.write(frame(0x41, JSON.stringify(args)));
if (process.stdin.isTTY) {
  req.end();
} else {
  process.stdin.on("data", (c) => {
    if (!req.write(frame(0x49, c))) {
      process.stdin.pause();
      req.once("drain", () => process.stdin.resume());
    }
  });
  process.stdin.on("end", () => req.end());
  process.stdin.on("error", () => req.end());
}
