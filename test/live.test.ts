import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { FrameRing, isLiveSource, type LiveStatus, LiveStream, PngStreamParser } from "../src/live";

const scratch = mkdtempSync(join(tmpdir(), "media-panel-live-test-"));
const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" }).status === 0;

const openStreams: LiveStream[] = [];
const openChildren: ChildProcess[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  await Promise.allSettled(openStreams.splice(0).map((stream) => stream.close()));
  for (const child of openChildren.splice(0)) child.kill("SIGKILL");
  await Promise.allSettled(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    ),
  );
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out waiting for condition");
}

function makePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    return Buffer.concat([length, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  return Buffer.concat([signature, chunk("IHDR", ihdrData), chunk("IEND", Buffer.alloc(0))]);
}

describe("FrameRing", () => {
  it("keeps the newest frames inside the byte budget", () => {
    const ring = new FrameRing(10, 300);
    expect(ring.push("aaaa")).toBe(0);
    expect(ring.push("bbbb")).toBe(0);
    expect(ring.push("cccc")).toBe(1);
    expect(ring.frames()).toEqual(["bbbb", "cccc"]);
    expect(ring.bytes).toBe(8);
    expect(ring.dropped).toBe(1);
    expect(ring.latest()).toBe("cccc");
  });

  it("keeps a single frame larger than the budget", () => {
    const ring = new FrameRing(2, 300);
    ring.push("aaaaaaaa");
    ring.push("bbbbbbbb");
    expect(ring.frames()).toEqual(["bbbbbbbb"]);
    expect(ring.dropped).toBe(1);
  });

  it("caps the frame count as well as the bytes", () => {
    const ring = new FrameRing(1_000_000, 2);
    ring.push("a");
    ring.push("b");
    ring.push("c");
    expect(ring.frames()).toEqual(["b", "c"]);
    expect(ring.dropped).toBe(1);
  });
});

describe("PngStreamParser", () => {
  it("reassembles frames split across chunks", () => {
    const parser = new PngStreamParser();
    const first = makePng(16, 12);
    const second = makePng(16, 12);
    const joined = Buffer.concat([first, second]);
    const frames: Buffer[] = [];
    for (let offset = 0; offset < joined.length; offset += 5) {
      frames.push(...parser.push(joined.subarray(offset, offset + 5)));
    }
    expect(frames).toHaveLength(2);
    expect(frames[0]?.equals(first)).toBe(true);
    expect(frames[1]?.equals(second)).toBe(true);
  });

  it("skips leading bytes that are not a PNG", () => {
    const parser = new PngStreamParser();
    const frame = makePng(8, 8);
    const frames = parser.push(Buffer.concat([Buffer.from("noise"), frame]));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.equals(frame)).toBe(true);
  });

  it("holds a partial frame until the rest arrives", () => {
    const parser = new PngStreamParser();
    const frame = makePng(8, 8);
    expect(parser.push(frame.subarray(0, 10))).toHaveLength(0);
    expect(parser.push(frame.subarray(10))).toHaveLength(1);
  });
});

describe("isLiveSource", () => {
  it("lets an explicit flag win in both directions", () => {
    expect(isLiveSource("/tmp/growing.h264", true)).toBe(true);
    expect(isLiveSource("rtsp://camera.local/stream", false)).toBe(false);
  });

  it("infers live-only schemes", () => {
    expect(isLiveSource("rtsp://camera.local/stream")).toBe(true);
    expect(isLiveSource("rtmp://camera.local/live")).toBe(true);
    expect(isLiveSource("udp://camera.local:5000")).toBe(true);
  });

  it("infers MJPEG streams by path, query included", () => {
    expect(isLiveSource("http://camera.local/stream.mjpg?token=x")).toBe(true);
    expect(isLiveSource("https://camera.local/feed.mjpeg")).toBe(true);
  });

  it("leaves finished files and plain HTTP videos on the cached path", () => {
    expect(isLiveSource("/tmp/clip.mp4")).toBe(false);
    expect(isLiveSource("/tmp/raw.h264")).toBe(false);
    expect(isLiveSource("https://example.com/clip.mp4")).toBe(false);
    expect(isLiveSource("file:///tmp/clip.mp4")).toBe(false);
  });
});

describe.skipIf(!hasFfmpeg)("LiveStream", () => {
  const streamOptions = (overrides: Record<string, unknown> = {}) => ({
    ffmpeg: "ffmpeg",
    fps: 8,
    width: 16,
    maxFrames: 300,
    ...overrides,
  });

  function track(stream: LiveStream): LiveStream {
    openStreams.push(stream);
    return stream;
  }

  function rawH264(path: string, duration = 6): Buffer {
    const result = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc=size=64x48:rate=8:duration=${duration}`,
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        "-g",
        "8",
        "-f",
        "h264",
        path,
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) throw new Error(`could not build raw h264: ${result.stderr}`);
    return readFileSync(path);
  }

  it("plays a growing H264 file and leaves no ffmpeg behind on close", async () => {
    const dir = mkdtempSync(join(scratch, "growing-"));
    const full = join(dir, "full.h264");
    const bytes = rawH264(full);
    const growing = join(dir, "growing.h264");
    const chunk = Math.ceil(bytes.length / 12);
    writeFileSync(growing, bytes.subarray(0, chunk));

    const seen: string[] = [];
    const stream = track(
      new LiveStream(growing, streamOptions(), {
        onFrame: (frame) => seen.push(frame.uri),
        onStatus: () => {},
      }),
    );
    stream.start();
    const pid = stream.processId;
    expect(pid).toBeGreaterThan(0);

    // The external producer: append the rest in slices, like a receiver
    // depacketizing a camera stream to disk.
    let offset = chunk;
    const producer = setInterval(() => {
      if (offset >= bytes.length) {
        clearInterval(producer);
        return;
      }
      appendFileSync(growing, bytes.subarray(offset, offset + chunk));
      offset += chunk;
    }, 120);
    openChildren.push({
      kill: () => {
        clearInterval(producer);
        return true;
      },
    } as unknown as ChildProcess);

    await waitFor(() => seen.length >= 8);
    expect(stream.status).toBe("live");
    expect(stream.ring.count).toBeGreaterThan(1);
    expect(new Set(seen).size).toBeGreaterThan(1);

    await stream.close();
    await waitFor(() => !pidAlive(pid ?? -1));
    expect(stream.status).toBe("closed");
    // Live sources write nothing to a frame cache directory.
    expect(readdirSync(dir).filter((entry) => entry.includes(".partial-"))).toHaveLength(0);
    expect(existsSync(join(dir, "growing.h264"))).toBe(true);
  }, 30_000);

  it("bounds the ring by bytes while streaming", async () => {
    const dir = mkdtempSync(join(scratch, "bounded-"));
    const full = join(dir, "full.h264");
    const bytes = rawH264(full, 6);
    const growing = join(dir, "growing.h264");
    const chunk = Math.ceil(bytes.length / 24);
    writeFileSync(growing, bytes.subarray(0, chunk));

    let frames = 0;
    const budget = 6_000;
    const stream = track(
      new LiveStream(growing, streamOptions({ budgetBytes: budget }), {
        onFrame: () => {
          frames += 1;
        },
        onStatus: () => {},
      }),
    );
    stream.start();

    let offset = chunk;
    const producer = setInterval(() => {
      if (offset >= bytes.length) {
        clearInterval(producer);
        return;
      }
      appendFileSync(growing, bytes.subarray(offset, offset + chunk));
      offset += chunk;
    }, 90);
    openChildren.push({
      kill: () => {
        clearInterval(producer);
        return true;
      },
    } as unknown as ChildProcess);

    await waitFor(() => frames >= 12);
    expect(stream.ring.bytes).toBeLessThanOrEqual(budget);
    expect(stream.ring.dropped).toBeGreaterThan(0);
    await stream.close();
  }, 30_000);

  it("reports an error when ffmpeg cannot run", async () => {
    const dir = mkdtempSync(join(scratch, "noffmpeg-"));
    const source = join(dir, "growing.h264");
    writeFileSync(source, "x");
    const statuses: LiveStatus[] = [];
    const stream = track(
      new LiveStream(source, streamOptions({ ffmpeg: join(dir, "missing-ffmpeg") }), {
        onFrame: () => {},
        onStatus: (status) => statuses.push(status),
      }),
    );
    stream.start();
    await waitFor(() => statuses.includes("error"));
    await stream.close();
    expect(stream.status).toBe("closed");
  }, 30_000);

  it("plays a FIFO producer", async () => {
    const dir = mkdtempSync(join(scratch, "fifo-"));
    const fifo = join(dir, "camera.h264");
    const made = spawnSync("mkfifo", [fifo]);
    if (made.status !== 0) throw new Error("mkfifo unavailable");

    const producer = spawn(
      "ffmpeg",
      [
        "-y",
        "-v",
        "error",
        "-re",
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=64x48:rate=8",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        "-g",
        "8",
        "-f",
        "h264",
        fifo,
      ],
      { stdio: "ignore" },
    );
    openChildren.push(producer);

    let frames = 0;
    const stream = track(
      new LiveStream(fifo, streamOptions(), {
        onFrame: () => {
          frames += 1;
        },
        onStatus: () => {},
      }),
    );
    stream.start();
    await waitFor(() => frames >= 3);
    const pid = stream.processId;
    await stream.close();
    await waitFor(() => !pidAlive(pid ?? -1));
  }, 30_000);

  async function mjpegServer(
    dropFirstConnection: boolean,
  ): Promise<{ url: string; requests: () => number }> {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests += 1;
      const first = requests === 1;
      res.writeHead(200, { "Content-Type": "multipart/x-mixed-replace; boundary=frame" });
      const producer = spawn(
        "ffmpeg",
        [
          "-v",
          "error",
          "-re",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=64x48:rate=8",
          "-pix_fmt",
          "yuvj422p",
          "-f",
          "mpjpeg",
          "pipe:1",
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      openChildren.push(producer);
      producer.stdout?.pipe(res);
      if (first && dropFirstConnection) {
        setTimeout(() => {
          producer.kill("SIGKILL");
          res.socket?.destroy();
        }, 700);
      }
      res.on("close", () => producer.kill("SIGKILL"));
    });
    openServers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("server has no port");
    return { url: `http://127.0.0.1:${address.port}/stream.mjpg`, requests: () => requests };
  }

  it("plays an MJPEG HTTP stream without blocking", async () => {
    const { url } = await mjpegServer(false);
    const seen: string[] = [];
    const stream = track(
      new LiveStream(url, streamOptions(), {
        onFrame: (frame) => seen.push(frame.uri),
        onStatus: () => {},
      }),
    );
    stream.start();
    const pid = stream.processId;
    await waitFor(() => seen.length >= 3);
    expect(stream.ring.count).toBeGreaterThan(0);
    await stream.close();
    await waitFor(() => !pidAlive(pid ?? -1));
  }, 30_000);

  it("reconnects after a remote drop and then closes cleanly", async () => {
    const { url, requests } = await mjpegServer(true);
    const seen: string[] = [];
    const statuses: LiveStatus[] = [];
    const stream = track(
      new LiveStream(url, streamOptions(), {
        onFrame: (frame) => seen.push(frame.uri),
        onStatus: (status) => statuses.push(status),
      }),
    );
    stream.start();
    await waitFor(() => requests() >= 2 && seen.length >= 6);
    expect(statuses).toContain("reconnecting");
    const pid = stream.processId;
    await stream.close();
    await waitFor(() => !pidAlive(pid ?? -1));
    expect(stream.status).toBe("closed");
  }, 30_000);
});
