/**
 * Newline-delimited JSON from a byte stream (Docker's /events, for one).
 *
 * A `data` chunk is NOT a message: a large event (an exec_create in a
 * devcontainer carries the whole `devcontainer.metadata` label, easily > 4 KB)
 * arrives split across chunks, and a chunk may also hold several events or end
 * inside a multibyte UTF-8 character. JSON.parse per chunk crashed the
 * creds-service ("Unterminated string in JSON at position 4090").
 *
 * This buffers across chunks, decodes UTF-8 statefully, and emits one value per
 * complete line. A malformed line is reported via onError and skipped; it never
 * throws out of push(). A line longer than maxLineBytes is dropped (reported
 * once) so a broken stream cannot grow the buffer without bound.
 */
import { StringDecoder } from "node:string_decoder";

export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export class JsonLineDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private buf = "";
  /** Skipping the rest of an over-long line until the next newline. */
  private discarding = false;
  private readonly maxLine: number;
  private readonly onValue: (v: unknown) => void;
  private readonly onError: (err: Error, line: string) => void;

  constructor(opts: {
    onValue: (v: unknown) => void;
    onError?: (err: Error, line: string) => void;
    maxLineBytes?: number;
  }) {
    this.onValue = opts.onValue;
    this.onError = opts.onError ?? (() => {});
    this.maxLine = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  push(chunk: Buffer | string): void {
    this.buf += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (this.discarding) {
        this.discarding = false;
        continue;
      }
      this.line(line);
    }
    if (this.buf.length > this.maxLine) {
      if (!this.discarding) this.report(new Error(`line longer than ${this.maxLine} bytes, dropped`), this.buf.slice(0, 200));
      this.discarding = true;
      this.buf = "";
    }
  }

  /** Stream ended: a last line without trailing newline still counts. */
  end(): void {
    this.buf += this.decoder.end();
    const rest = this.buf;
    this.buf = "";
    if (!this.discarding) this.line(rest);
    this.discarding = false;
  }

  private line(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let v: unknown;
    try {
      v = JSON.parse(line);
    } catch (err) {
      this.report(err instanceof Error ? err : new Error(String(err)), line.slice(0, 200));
      return;
    }
    try {
      this.onValue(v);
    } catch (err) {
      this.report(err instanceof Error ? err : new Error(String(err)), line.slice(0, 200));
    }
  }

  private report(err: Error, line: string): void {
    try {
      this.onError(err, line);
    } catch {}
  }
}
