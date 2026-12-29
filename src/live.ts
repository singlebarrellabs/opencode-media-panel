/**
 * Live streaming path: a long-lived async ffmpeg child writes PNG frames to a
 * pipe, and the newest frames are held in a bounded ring.
 *
 * Nothing here touches the frame cache. A live source is open-ended, so there
 * is no complete set to publish and no stamp to reuse. Closing the stream
 * terminates ffmpeg (and the feeder that follows a growing file); the panel
 * closing is the signal that stops everything.
 *
 * Sources:
 *
 * - Remote URLs ffmpeg can read live (MJPEG over HTTP, RTSP, ...). These
 *   reconnect with backoff when the connection drops.
 * - A FIFO or device path, read directly by ffmpeg.
 * - A growing regular file. ffmpeg exits at the current end of a regular
 *   file, so a small in-process feeder follows appended bytes and writes
 *   them to ffmpeg's stdin instead. When that file is deleted mid-stream the
 *   feeder simply waits; when panel close kills ffmpeg the feeder stops.
 *   The feeder suits elementary streams (raw H264 in particular) and other
 *   formats ffmpeg can probe from a pipe; a growing MP4 whose moov atom is
 *   at the end is not one of them.
 *
 * ffmpeg arguments are fixed literals in this file. An RPC caller supplies a
 * source and an optional `live` flag, never arguments or a shell command.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import {
  FRAME_BUDGET_BYTES,
  FrameError,
  isRemoteSource,
  pngSizeOf,
  redact,
  resolveLocalPath,
  toPngDataUri,
} from "./frames";
import { pixelsWide } from "./options";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "ended" | "error" | "closed";

export interface LiveFrame {
  /** `data:image/png;base64,...` URI for the TUI. */
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

export interface LiveHandlers {
  onFrame(frame: LiveFrame): void;
  onStatus(status: LiveStatus, detail?: string): void;
}

export interface LiveStreamOptions {
  /** ffmpeg binary name or absolute path. */
  readonly ffmpeg: string;
  /** Output frames per second, passed to the `fps` filter. */
  readonly fps: number;
  /** Panel width in terminal cells. Pixel width is four times this. */
  readonly width: number;
  /** Ring cap on frame count, in addition to the byte budget. */
  readonly maxFrames: number;
  /** Ring cap on stored data-URI bytes. Defaults to FRAME_BUDGET_BYTES. */
  readonly budgetBytes?: number;
  /** How often the growing-file feeder polls for appended bytes. */
  readonly pollMs?: number;
  /** Remote reconnect attempts before giving up. Defaults to 5. */
  readonly maxReconnects?: number;
  /** Grace between SIGTERM and SIGKILL on close. */
  readonly killGraceMs?: number;
}

/**
 * Newest frames inside a byte budget. Pushing past the budget (or the frame
 * cap) drops the oldest frames. The newest frame always stays, even when it
 * alone exceeds the budget, so a single oversized frame still renders: the
 * same rule the cached path applies to its first frame.
 */
export class FrameRing {
  readonly #budget: number;
  readonly #maxFrames: number;
  #frames: string[] = [];
  #bytes = 0;
  #dropped = 0;

  constructor(budgetBytes: number, maxFrames: number) {
    this.#budget = Math.max(1, Math.round(budgetBytes));
    this.#maxFrames = Math.max(1, Math.round(maxFrames));
  }

  /** Adds a frame, returning how many oldest frames were dropped to keep the bound. */
  push(uri: string): number {
    this.#frames.push(uri);
    this.#bytes += uri.length;
    let dropped = 0;
    while (
      this.#frames.length > 1 &&
      (this.#bytes > this.#budget || this.#frames.length > this.#maxFrames)
    ) {
      const oldest = this.#frames.shift();
      if (oldest === undefined) break;
      this.#bytes -= oldest.length;
      dropped += 1;
    }
    this.#dropped += dropped;
    return dropped;
  }

  frames(): readonly string[] {
    return this.#frames;
  }

  latest(): string | undefined {
    return this.#frames[this.#frames.length - 1];
  }

  get count(): number {
    return this.#frames.length;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get dropped(): number {
    return this.#dropped;
  }
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** A PNG larger than this without an IEND is a desync, not a frame. */
const MAX_BUFFERED_PNG = 32 * 1024 * 1024;

/**
 * Splits a byte stream of concatenated PNGs (ffmpeg `image2pipe` output) into
 * whole PNG buffers. Frames may arrive split across chunks or several to a
 * chunk; bytes before a signature and a trailing partial frame are handled.
 */
export class PngStreamParser {
  #buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Buffer[] {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const frames: Buffer[] = [];

    for (;;) {
      const start = this.#buffer.indexOf(PNG_SIGNATURE);
      if (start < 0) {
        // Keep only a possible signature prefix at the tail.
        const tail = Math.min(this.#buffer.length, PNG_SIGNATURE.length - 1);
        this.#buffer = this.#buffer.subarray(this.#buffer.length - tail);
        break;
      }
      if (start > 0) this.#buffer = this.#buffer.subarray(start);

      // Walk chunks (length, type, data, CRC) until IEND completes the frame.
      let offset = PNG_SIGNATURE.length;
      let end = -1;
      let desync = false;
      while (offset + 12 <= this.#buffer.length) {
        const length = this.#buffer.readUInt32BE(offset);
        const type = this.#buffer.toString("ascii", offset + 4, offset + 8);
        const chunkEnd = offset + 12 + length;
        if (chunkEnd > this.#buffer.length) break;
        if (type === "IEND") {
          end = chunkEnd;
          break;
        }
        offset = chunkEnd;
        if (length > MAX_BUFFERED_PNG) {
          desync = true;
          break;
        }
      }
      if (end >= 0) {
        frames.push(Buffer.from(this.#buffer.subarray(0, end)));
        this.#buffer = this.#buffer.subarray(end);
        continue;
      }
      if (desync || this.#buffer.length > MAX_BUFFERED_PNG) {
        // Drop past the bad signature and resync on the next frame.
        this.#buffer = this.#buffer.subarray(1);
        continue;
      }
      break; // Partial frame: wait for more bytes.
    }
    return frames;
  }
}

/** Schemes that are live by construction, so no explicit flag is needed. */
const LIVE_SCHEMES = new Set(["rtsp", "rtspu", "rtmp", "rtmps", "udp"]);
const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//i;

/**
 * Live detection. An explicit flag wins in both directions, so a caller can
 * force a growing local file live or keep an RTSP URL on the one-shot path.
 * Without a flag, live-only schemes count as live, as do HTTP(S) URLs whose
 * path names an MJPEG stream (`.mjpg`/`.mjpeg`). Everything else, including
 * a finished local file and a plain HTTP video URL, stays on the cached path.
 */
export function isLiveSource(source: string, live?: boolean): boolean {
  if (typeof live === "boolean") return live;
  const scheme = SCHEME.exec(source)?.[1]?.toLowerCase();
  if (scheme === undefined) return false;
  if (LIVE_SCHEMES.has(scheme)) return true;
  if (scheme === "http" || scheme === "https") {
    try {
      const path = new URL(source).pathname.toLowerCase();
      return path.endsWith(".mjpg") || path.endsWith(".mjpeg");
    } catch {
      return false;
    }
  }
  return false;
}

/** Protocols ffmpeg may use for a live remote source. Fixed, never caller-set. */
const LIVE_PROTOCOLS = "http,https,tcp,tls,crypto,rtsp,rtspu,rtmp,rtmps,udp,rtp,file,pipe";

/** Remote reads stop after 30 s of silence instead of hanging a dead stream. */
const LIVE_TIMEOUT_MICROS = String(30 * 1_000_000);

const DEFAULT_POLL_MS = 100;
const MAX_RECONNECTS = 5;
const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 5_000;
const KILL_GRACE_MS = 1_500;

/** Raw elementary-stream formats the feeder names explicitly; the rest is probed. */
function feederFormat(path: string): string | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".h264") || lower.endsWith(".264")) return "h264";
  if (lower.endsWith(".h265") || lower.endsWith(".265") || lower.endsWith(".hevc")) return "hevc";
  if (lower.endsWith(".mjpg") || lower.endsWith(".mjpeg")) return "mpjpeg";
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".m2ts")) return "mpegts";
  return undefined;
}

type InputMode = "remote" | "direct" | "feeder";

export class LiveStream {
  readonly ring: FrameRing;
  readonly #source: string;
  readonly #options: LiveStreamOptions;
  readonly #handlers: LiveHandlers;
  readonly #mode: InputMode;
  readonly #path: string | undefined;

  #child: ChildProcess | undefined;
  #exitPromise: Promise<void> | undefined;
  #resolveExit: (() => void) | undefined;
  #closePromise: Promise<void> | undefined;
  #closing = false;
  #started = false;
  #status: LiveStatus = "connecting";
  #detail: string | undefined;
  #attempts = 0;
  #stderrTail = "";
  #parser = new PngStreamParser();
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #killTimer: ReturnType<typeof setTimeout> | undefined;

  // Growing-file feeder state.
  #feederTimer: ReturnType<typeof setInterval> | undefined;
  #fd: number | undefined;
  #ino: number | undefined;
  #offset = 0;
  #waitingDrain = false;

  constructor(source: string, options: LiveStreamOptions, handlers: LiveHandlers) {
    this.#source = source;
    this.#options = options;
    this.#handlers = handlers;
    this.ring = new FrameRing(options.budgetBytes ?? FRAME_BUDGET_BYTES, options.maxFrames);

    if (isRemoteSource(source)) {
      this.#mode = "remote";
      this.#path = undefined;
      return;
    }
    const path = resolveLocalPath(source);
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(path);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new FrameError(`Cannot read ${path}: ${reason}`);
    }
    if (info.isDirectory()) throw new FrameError(`${path} is a directory, not a media file`);
    this.#path = path;
    // A regular file needs the feeder (ffmpeg stops at its current EOF); a
    // FIFO or device blocks ffmpeg's read, so it can open the path directly.
    this.#mode = info.isFile() ? "feeder" : "direct";
  }

  get status(): LiveStatus {
    return this.#status;
  }

  /** PID of the running ffmpeg child, when one is running. */
  get processId(): number | undefined {
    return this.#child?.pid;
  }

  start(): void {
    if (this.#started || this.#closing) return;
    this.#started = true;
    this.#setStatus("connecting");
    this.#spawnOnce();
  }

  /**
   * Stops the feeder and ffmpeg: stdin is closed, SIGTERM is sent, and
   * SIGKILL follows after the grace period. Resolves once the child has
   * exited (or immediately when none is running, e.g. mid-reconnect).
   * Idempotent.
   */
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#stopFeeder();

    const child = this.#child;
    const exited = this.#exitPromise;
    if (child) {
      child.stdin?.destroy();
      try {
        child.kill("SIGTERM");
      } catch {
        // Spawn already failed; the error path settles the exit promise.
      }
      this.#killTimer = setTimeout(() => {
        if (this.#child === child) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Gone already.
          }
        }
      }, this.#options.killGraceMs ?? KILL_GRACE_MS);
      this.#killTimer.unref?.();
    }
    this.#closePromise = (async () => {
      if (child && exited) await exited;
      if (this.#killTimer) clearTimeout(this.#killTimer);
      this.#killTimer = undefined;
      this.#setStatus("closed");
    })();
    return this.#closePromise;
  }

  #setStatus(status: LiveStatus, detail?: string): void {
    if (status === this.#status && detail === this.#detail) return;
    this.#status = status;
    this.#detail = detail;
    this.#handlers.onStatus(status, detail);
  }

  #spawnOnce(): void {
    if (this.#closing) return;
    const options = this.#options;
    const feeder = this.#mode === "feeder";
    const args: string[] = ["-hide_banner"];
    // Feeder mode reads the source from stdin, so ffmpeg must not be told to
    // ignore it. Every other mode keeps stdin away from the terminal.
    if (!feeder) args.push("-nostdin");
    args.push("-loglevel", "error");

    if (this.#mode === "remote") {
      args.push("-rw_timeout", LIVE_TIMEOUT_MICROS, "-protocol_whitelist", LIVE_PROTOCOLS);
      if (/^rtsp(s|u)?:\/\//i.test(this.#source)) args.push("-rtsp_transport", "tcp");
    }
    // No `-fflags +nobuffer`: against a raw H264 pipe it zeroes packet
    // timestamps and ffmpeg filters away every frame. `flush_packets` is
    // the safe latency flag instead: without it ffmpeg holds pipe output
    // until its mux buffer fills or the input ends, so a live producer
    // would show a burst at close instead of frames as they arrive.
    args.push("-fflags", "+flush_packets");
    // Bound the stream-analysis phase. Defaults (5 MB / 5 s of media) make
    // ffmpeg read packets silently before the first frame; on a pipe that
    // phase otherwise ends only at EOF. ~1 s of media is ample to find the
    // video stream of an MJPEG, RTSP, or raw H264 source.
    args.push("-probesize", "131072", "-analyzeduration", "1000000");
    if (feeder && this.#path) {
      const format = feederFormat(this.#path);
      if (format) args.push("-f", format, "-i", "pipe:0");
      else args.push("-i", "pipe:0");
    } else {
      args.push("-i", this.#mode === "remote" ? this.#source : (this.#path ?? this.#source));
    }
    args.push(
      "-an",
      "-vf",
      `fps=${options.fps},scale=${pixelsWide(options.width)}:-2:flags=lanczos`,
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "-flush_packets",
      "1",
      "pipe:1",
    );

    this.#stderrTail = "";
    this.#parser = new PngStreamParser();
    let spawnError: Error | undefined;
    const child = spawn(options.ffmpeg, args, {
      stdio: [feeder ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;
    this.#exitPromise = new Promise<void>((resolve) => {
      this.#resolveExit = resolve;
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.#child !== child) return;
      for (const png of this.#parser.push(chunk)) {
        const size = pngSizeOf(png);
        if (!size) continue;
        const uri = toPngDataUri(png);
        this.ring.push(uri);
        this.#attempts = 0;
        if (this.#status !== "live") this.#setStatus("live");
        this.#handlers.onFrame({ uri, width: size.width, height: size.height });
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (text: string) => {
      this.#stderrTail = (this.#stderrTail + text).slice(-4096);
    });
    child.stdin?.on("error", () => {
      // EPIPE: ffmpeg went away. Its exit handler reports the outcome, and
      // close() destroys stdin deliberately. Nothing to do here.
    });
    // A failed spawn (ENOENT) emits "error" and may never emit "exit", so
    // both funnel into one finish path, guarded against firing twice.
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      if (this.#killTimer) clearTimeout(this.#killTimer);
      this.#killTimer = undefined;
      if (this.#child === child) this.#child = undefined;
      this.#stopFeeder();
      this.#resolveExit?.();
      this.#resolveExit = undefined;
      if (this.#closing) return;

      const detail = this.#errorDetail(code, spawnError);
      if (this.#status === "error") return; // Already reported (e.g. feeder open failed).
      if (spawnError) {
        this.#setStatus("error", detail);
        return;
      }
      if (this.#mode === "remote") {
        const max = this.#options.maxReconnects ?? MAX_RECONNECTS;
        if (this.#attempts < max) {
          this.#attempts += 1;
          this.#setStatus("reconnecting", detail);
          const delay = Math.min(RECONNECT_BASE_MS * 2 ** (this.#attempts - 1), RECONNECT_MAX_MS);
          this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = undefined;
            this.#spawnOnce();
          }, delay);
          this.#reconnectTimer.unref?.();
        } else {
          this.#setStatus("error", detail);
        }
        return;
      }
      // Local source ended (pipe closed, producer finished). The last frame
      // stays on screen; there is nothing to reconnect to.
      this.#setStatus(code === 0 ? "ended" : "error", detail);
    };
    child.once("error", (error) => {
      spawnError = error;
      finish(child.exitCode);
    });
    child.once("exit", (code) => finish(code));

    if (feeder) this.#startFeeder(child);
  }

  #errorDetail(code: number | null, spawnError?: Error): string {
    if (spawnError) {
      return `Could not run ${this.#options.ffmpeg}: ${spawnError.message}`;
    }
    const lines = this.#stderrTail
      .trim()
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .slice(-3)
      .join(" ");
    const detail = lines || `ffmpeg exited with code ${code ?? "unknown"}`;
    return this.#mode === "remote" ? detail.split(this.#source).join(redact(this.#source)) : detail;
  }

  #startFeeder(child: ChildProcess): void {
    const path = this.#path;
    if (!path) return;
    try {
      this.#fd = openSync(path, "r");
      this.#ino = statSync(path).ino;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#setStatus("error", `Cannot read ${path}: ${reason}`);
      child.kill("SIGTERM");
      return;
    }
    this.#offset = 0;
    this.#waitingDrain = false;
    const poll = () => {
      if (this.#closing || this.#child !== child || this.#waitingDrain) return;
      this.#pollFeeder(child);
    };
    poll();
    this.#feederTimer = setInterval(poll, this.#options.pollMs ?? DEFAULT_POLL_MS);
    this.#feederTimer.unref?.();
  }

  #pollFeeder(child: ChildProcess): void {
    const path = this.#path;
    const stdin = child.stdin;
    if (!path || !stdin || this.#fd === undefined) return;
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(path);
    } catch {
      return; // Producer has not created (or has removed) the file. Keep waiting.
    }
    if (info.ino !== this.#ino) {
      // Rotation: follow the replacement from its start.
      try {
        closeSync(this.#fd);
        this.#fd = openSync(path, "r");
        this.#ino = info.ino;
        this.#offset = 0;
      } catch {
        return;
      }
    }
    if (info.size < this.#offset) this.#offset = 0; // Truncated in place.
    let remaining = info.size - this.#offset;
    while (remaining > 0) {
      const toRead = Math.min(remaining, 1024 * 1024);
      const buffer = Buffer.alloc(toRead);
      let read: number;
      try {
        read = readSync(this.#fd, buffer, 0, toRead, this.#offset);
      } catch {
        return;
      }
      if (read <= 0) break;
      this.#offset += read;
      remaining -= read;
      if (!stdin.write(buffer.subarray(0, read))) {
        this.#waitingDrain = true;
        stdin.once("drain", () => {
          this.#waitingDrain = false;
        });
        break;
      }
    }
  }

  #stopFeeder(): void {
    if (this.#feederTimer) clearInterval(this.#feederTimer);
    this.#feederTimer = undefined;
    if (this.#fd !== undefined) {
      try {
        closeSync(this.#fd);
      } catch {
        // Already closed by a rotation.
      }
      this.#fd = undefined;
    }
  }
}
