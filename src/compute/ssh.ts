/**
 * Per-machine SSH keypairs, remote exec and readiness probe for worker machines.
 *
 * Everything shells out to the OpenSSH client (`ssh`, `ssh-keygen`) via
 * execFile/spawn with argv arrays — never a local shell string. Secrets passed
 * in `env` travel over the SSH channel's stdin, so they never show up in the
 * local process list or in logged argv.
 *
 * Host keys are not checked (StrictHostKeyChecking=no, known_hosts=/dev/null):
 * workers are fresh machines with fresh host keys every time, and the only
 * thing we authenticate to them is a per-machine key that is worthless on any
 * other host.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/** Tail kept per output stream of sshExec. */
export const OUTPUT_LIMIT = 64 * 1024;
/** Marker file cloud-init touches once the worker is set up (see cloudinit.ts). */
export const READY_MARKER = "/var/lib/hatchery/ready";

const DEFAULT_USER = "root";
const DEFAULT_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_EXEC_TIMEOUT_SEC = 600;

const KEY_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---------------------------------------------------------------------------
// Quoting / validation
// ---------------------------------------------------------------------------

/** POSIX single-quote a string for sh: `it's` -> `'it'\''s'`. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Strip brackets, validate as hostname / IPv4 / IPv6 literal. Never starts with "-". */
function normalizeHost(host: string): string {
  const h = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!h || h.length > 253 || !/^[A-Za-z0-9.:-]+$/.test(h) || h.startsWith("-")) {
    throw new Error(`ssh: invalid host ${JSON.stringify(host)}`);
  }
  return h;
}

function validateUser(user: string): string {
  if (!USER_RE.test(user)) throw new Error(`ssh: invalid user ${JSON.stringify(user)}`);
  return user;
}

function validateKeyName(name: string): string {
  if (!KEY_NAME_RE.test(name)) {
    throw new Error(`ssh: invalid key name ${JSON.stringify(name)} (allowed: [a-z0-9-], max 63)`);
  }
  return name;
}

/** Host as it must appear inside a URL / user@host: IPv6 literals bracketed. */
function urlHost(host: string): string {
  const h = normalizeHost(host);
  return h.includes(":") ? `[${h}]` : h;
}

// ---------------------------------------------------------------------------
// Keypairs
// ---------------------------------------------------------------------------

function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} failed: ${(stderr || err.message).trim()}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate an ed25519 keypair `<dir>/<name>` (+ `.pub`), no passphrase.
 * The directory is created 0700, the private key is 0600. Refuses to overwrite
 * an existing key (that key may still belong to a live machine).
 */
export async function generateKeyPair(
  dir: string,
  name: string,
): Promise<{ privateKeyPath: string; privateKey: string; publicKey: string }> {
  validateKeyName(name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const privateKeyPath = join(dir, name);
  if ((await exists(privateKeyPath)) || (await exists(`${privateKeyPath}.pub`))) {
    throw new Error(`ssh: key ${name} already exists in ${dir}`);
  }
  await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `hatchery-compute-${name}`, "-f", privateKeyPath]);
  await chmod(privateKeyPath, 0o600);
  const [privateKey, publicKey] = await Promise.all([
    readFile(privateKeyPath, "utf8"),
    readFile(`${privateKeyPath}.pub`, "utf8"),
  ]);
  return { privateKeyPath, privateKey, publicKey: publicKey.trim() };
}

/** Delete `<dir>/<name>` and `<dir>/<name>.pub`. Missing files are fine. */
export async function removeKeyPair(dir: string, name: string): Promise<void> {
  validateKeyName(name);
  const p = join(dir, name);
  await Promise.all([rm(p, { force: true }), rm(`${p}.pub`, { force: true })]);
}

// ---------------------------------------------------------------------------
// Argument building
// ---------------------------------------------------------------------------

function commonOptions(connectTimeoutSec: number): string[] {
  return [
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    "-o", "LogLevel=ERROR",
    "-o", `ConnectTimeout=${connectTimeoutSec}`,
    "-o", "ServerAliveInterval=15",
  ];
}

/**
 * Arguments for `ssh` up to and including the destination; append the remote
 * command as ONE further element. `--` ends option parsing so neither host nor
 * command can be taken for an option.
 */
export function sshArgs(opts: {
  host: string;
  keyPath: string;
  user?: string;
  connectTimeoutSec?: number;
}): string[] {
  const host = normalizeHost(opts.host);
  const user = validateUser(opts.user ?? DEFAULT_USER);
  const timeout = Math.max(1, Math.round(opts.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC));
  return ["-i", opts.keyPath, ...commonOptions(timeout), "-l", user, "--", host];
}

/** Value for GIT_SSH_COMMAND: same options as sshArgs, key path shell-quoted. */
export function gitSshCommand(keyPath: string): string {
  return ["ssh", "-i", shellQuote(keyPath), ...commonOptions(DEFAULT_CONNECT_TIMEOUT_SEC)].join(" ");
}

/** Copy-paste command for a human/agent to log into the machine. */
export function sshCommandLine(ip: string, keyFile: string, user = DEFAULT_USER): string {
  const host = normalizeHost(ip);
  validateUser(user);
  return [
    "ssh",
    "-i", shellQuote(keyFile),
    "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=no",
    "-o", "UserKnownHostsFile=/dev/null",
    `${user}@${host}`,
  ].join(" ");
}

/** DOCKER_HOST value for the machine, e.g. `ssh://root@1.2.3.4` or `ssh://root@[2a01::1]`. */
export function dockerHostUrl(ip: string, user = DEFAULT_USER): string {
  return `ssh://${validateUser(user)}@${urlHost(ip)}`;
}

// ---------------------------------------------------------------------------
// Exec
// ---------------------------------------------------------------------------

/** Keeps the last `limit` bytes written to it. */
class TailBuffer {
  #chunks: Buffer[] = [];
  #size = 0;
  #dropped = 0;
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  push(chunk: Buffer): void {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    // Compact only once we hold well over the limit, so this stays O(n).
    if (this.#size > this.limit * 2) this.#compact();
  }
  #compact(): void {
    const all = Buffer.concat(this.#chunks);
    const excess = all.length - this.limit;
    if (excess > 0) {
      this.#dropped += excess;
      this.#chunks = [all.subarray(excess)];
      this.#size = this.limit;
    } else {
      this.#chunks = [all];
    }
  }
  toString(): string {
    return this.text(this.limit);
  }
  /**
   * The tail as text, cut before the last occurrence of `cutAt` (if given and
   * present), then limited to `limit` bytes. Construct with some slack above
   * `limit` when cutting, so the cut part never costs real output.
   */
  text(limit: number, cutAt?: string): string {
    this.#compact();
    let buf = Buffer.concat(this.#chunks);
    if (cutAt) {
      const i = buf.lastIndexOf(cutAt);
      if (i >= 0) buf = buf.subarray(0, i);
    }
    let dropped = this.#dropped;
    if (buf.length > limit) {
      dropped += buf.length - limit;
      buf = buf.subarray(buf.length - limit);
    }
    const body = buf.toString("utf8");
    if (dropped === 0) return body;
    return `[hatchery: output truncated, first ${dropped} bytes dropped, last ${limit} kept]\n${body}`;
  }
}

/** Keep only the tail of a string (exported for tests and callers that capture elsewhere). */
export function truncateOutput(s: string | Buffer, limit = OUTPUT_LIMIT): string {
  const t = new TailBuffer(limit);
  t.push(Buffer.isBuffer(s) ? s : Buffer.from(s, "utf8"));
  return t.toString();
}

/**
 * One line of shell that exports the given variables. Values are base64-encoded
 * so the line has no newlines and no quoting issues; it is sent as the first
 * stdin line, never as argv. (Trailing newlines of a value are lost to `$(...)`.)
 */
export function envPreamble(env: Record<string, string>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(k)) throw new Error(`ssh: invalid env name ${JSON.stringify(k)}`);
    const b64 = Buffer.from(v, "utf8").toString("base64");
    parts.push(`${k}="$(printf %s '${b64}' | base64 -d)"; export ${k};`);
  }
  return parts.join(" ");
}

/**
 * The remote command line actually sent. With env, the remote shell first reads
 * one line from stdin (the preamble) and evals it; the rest of stdin belongs
 * to the command. `read` reads byte by byte from a pipe, so it never consumes
 * more than that first line.
 *
 * With `marker`, the command runs in a subshell and the remote shell then
 * prints `\n<marker>:<exit code>\n` on stdout AND stderr. sshExec returns as
 * soon as it has seen both, instead of waiting for the channel to close: a
 * background process the command started (`nohup x &`, a dev server, docker
 * compose up without -d...) inherits the channel's stdout/stderr and would
 * otherwise keep the exec hanging until its timeout. With `stdinNull` the
 * command's stdin is /dev/null, so nothing it starts waits on the channel's
 * stdin either.
 */
export function remoteCommand(command: string, hasEnv: boolean, opts: { marker?: string; stdinNull?: boolean } = {}): string {
  const pre = hasEnv ? "IFS= read -r __hatchery_env && eval \"$__hatchery_env\" && unset __hatchery_env || exit 125\n" : "";
  if (!opts.marker) return pre + command;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(opts.marker)) throw new Error("ssh: invalid marker");
  return (
    pre +
    `(\n${command}\n)${opts.stdinNull ? " </dev/null" : ""}\n` +
    `__hatchery_rc=$?; printf '\\n%s:%s\\n' '${opts.marker}' "$__hatchery_rc"; printf '\\n%s:%s\\n' '${opts.marker}' "$__hatchery_rc" >&2; exit "$__hatchery_rc"`
  );
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Watches one output stream for `\n<marker>:<rc>\n` (which may arrive split across chunks). */
class MarkerScan {
  #tail = "";
  #re: RegExp;
  rc: number | null = null;
  constructor(marker: string) {
    this.#re = new RegExp(`\n${marker}:(\\d+)\n`);
  }
  push(chunk: Buffer): void {
    if (this.rc !== null) return;
    const text = this.#tail + chunk.toString("latin1");
    const m = this.#re.exec(text);
    if (m) this.rc = Number(m[1]);
    else this.#tail = text.slice(-96);
  }
}

/** Room for the marker line (and a little output a background process wrote after it) above OUTPUT_LIMIT. */
const MARKER_SLACK = 4096;

/**
 * Run `command` on the machine via the remote user's login shell.
 * exitCode is the remote exit code, 255 for ssh/connection errors, 124 on
 * timeout (the local ssh is killed; the remote process may keep running until
 * sshd notices the closed channel).
 *
 * Returns when the command itself has finished, even if processes it started
 * in the background still hold the channel open (see remoteCommand); their
 * later output is dropped. Without `stdin`, the command's stdin is /dev/null.
 */
export function sshExec(opts: {
  host: string;
  keyPath: string;
  command: string;
  timeoutSec?: number;
  user?: string;
  stdin?: string;
  env?: Record<string, string>;
  /** Default 10. */
  connectTimeoutSec?: number;
}): Promise<ExecResult> {
  const hasEnv = !!opts.env && Object.keys(opts.env).length > 0;
  const preamble = hasEnv ? envPreamble(opts.env!) + "\n" : "";
  const marker = `__hatchery_done_${randomBytes(9).toString("hex")}`;
  const args = [
    ...sshArgs({ host: opts.host, keyPath: opts.keyPath, user: opts.user, connectTimeoutSec: opts.connectTimeoutSec }),
    remoteCommand(opts.command, hasEnv, { marker, stdinNull: opts.stdin === undefined }),
  ];
  const timeoutMs = Math.max(1, opts.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC) * 1000;

  return new Promise((resolve, reject) => {
    const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"] });
    // Slack for the marker line, cut off again in finish().
    const out = new TailBuffer(OUTPUT_LIMIT + MARKER_SLACK);
    const err = new TailBuffer(OUTPUT_LIMIT + MARKER_SLACK);
    const outScan = new MarkerScan(marker);
    const errScan = new MarkerScan(marker);
    let settled = false;

    const finish = (exitCode: number, timedOut: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Don't wait for 'close': a process that inherited the pipes (locally or
      // through the channel) could hold them open.
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      let stderr = err.text(OUTPUT_LIMIT, `\n${marker}:`);
      if (timedOut) {
        stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}[hatchery: timed out after ${timeoutMs / 1000}s, killed]\n`;
      }
      resolve({ exitCode, stdout: out.text(OUTPUT_LIMIT, `\n${marker}:`), stderr, timedOut });
    };

    const timer = setTimeout(() => finish(124, true), timeoutMs);

    const done = () => {
      if (outScan.rc !== null && errScan.rc !== null) finish(outScan.rc, false);
    };
    child.stdout.on("data", (c: Buffer) => {
      out.push(c);
      outScan.push(c);
      done();
    });
    child.stderr.on("data", (c: Buffer) => {
      err.push(c);
      errScan.push(c);
      done();
    });
    // The remote side may exit without reading stdin; that's not an error.
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`ssh: could not start: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      finish(outScan.rc ?? errScan.rc ?? code ?? (signal ? 255 : 0), false);
    });

    child.stdin.end(preamble + (opts.stdin ?? ""));
  });
}

/**
 * Copy one file from the machine to `localPath` (binary-safe, streamed; the
 * local file is created 0600 and removed again on failure). Throws with the
 * ssh/remote error on a non-zero exit or timeout. Returns the bytes written.
 */
export function sshDownload(opts: {
  host: string;
  keyPath: string;
  remotePath: string;
  localPath: string;
  timeoutSec?: number;
  connectTimeoutSec?: number;
  user?: string;
}): Promise<number> {
  const args = [
    ...sshArgs({ host: opts.host, keyPath: opts.keyPath, user: opts.user, connectTimeoutSec: opts.connectTimeoutSec }),
    `cat -- ${shellQuote(opts.remotePath)}`,
  ];
  const timeoutMs = Math.max(1, opts.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC) * 1000;
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"] });
    const file = createWriteStream(opts.localPath, { mode: 0o600 });
    const err = new TailBuffer(4096);
    let bytes = 0;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const fail = (msg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      file.destroy();
      rm(opts.localPath, { force: true }).finally(() => reject(new Error(msg)));
    };
    child.stdout.on("data", (c: Buffer) => (bytes += c.length));
    child.stdout.pipe(file);
    child.stderr.on("data", (c: Buffer) => err.push(c));
    file.on("error", (e) => fail(`writing ${opts.localPath}: ${e.message}`));
    child.on("error", (e) => fail(`ssh: could not start: ${e.message}`));
    child.on("close", (code) => {
      if (settled) return;
      if (timedOut) return fail(`download timed out after ${timeoutMs / 1000}s`);
      if (code !== 0) return fail(`download of ${opts.remotePath} failed (exit ${code}): ${err.toString().trim()}`);
      // pipe() ends the file once stdout ends; wait until it is flushed and closed.
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(bytes);
      };
      if (file.closed) done();
      else file.once("close", done);
    });
  });
}

/**
 * Poll until READY_MARKER exists on the machine (cloud-init finished) or the
 * timeout passes. Connection failures while the machine boots are expected.
 */
export async function waitReady(opts: {
  host: string;
  keyPath: string;
  timeoutSec: number;
  intervalSec?: number;
  user?: string;
}): Promise<boolean> {
  const deadline = Date.now() + opts.timeoutSec * 1000;
  const intervalMs = Math.max(0.1, opts.intervalSec ?? 5) * 1000;
  for (;;) {
    const remainingSec = (deadline - Date.now()) / 1000;
    if (remainingSec <= 0) return false;
    const r = await sshExec({
      host: opts.host,
      keyPath: opts.keyPath,
      user: opts.user,
      command: `test -f ${READY_MARKER}`,
      connectTimeoutSec: Math.max(1, Math.min(DEFAULT_CONNECT_TIMEOUT_SEC, Math.floor(remainingSec))),
      timeoutSec: Math.max(1, Math.min(30, Math.ceil(remainingSec))),
    });
    if (r.exitCode === 0) return true;
    const wait = Math.min(intervalMs, deadline - Date.now());
    if (wait <= 0) return false;
    await new Promise((res) => setTimeout(res, wait));
  }
}
