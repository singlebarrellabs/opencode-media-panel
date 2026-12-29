import { describe, expect, it } from "vitest";
import {
  cellsFor,
  DEFAULT_MEDIA_OPTIONS,
  fitCells,
  MAX_FULLSCREEN_HEIGHT_CELLS,
  normalizeOptions,
  panelCells,
  pixelsWide,
} from "../src/options";

describe("normalizeOptions", () => {
  it("returns the defaults for missing input", () => {
    expect(normalizeOptions(undefined)).toEqual(DEFAULT_MEDIA_OPTIONS);
  });

  it("clamps numbers into the renderable range", () => {
    expect(normalizeOptions({ fps: 0 }).fps).toBe(1);
    expect(normalizeOptions({ fps: 999 }).fps).toBe(30);
    expect(normalizeOptions({ width: 2 }).width).toBe(8);
    expect(normalizeOptions({ width: 4000 }).width).toBe(120);
    expect(normalizeOptions({ maxFrames: 0 }).maxFrames).toBe(1);
    expect(normalizeOptions({ maxFrames: 10_000 }).maxFrames).toBe(2000);
    expect(normalizeOptions({ fps: 7.6 }).fps).toBe(8);
  });

  it("falls back to the default for values of the wrong type", () => {
    expect(normalizeOptions({ fps: "15" }).fps).toBe(DEFAULT_MEDIA_OPTIONS.fps);
    expect(normalizeOptions({ fps: Number.NaN }).fps).toBe(DEFAULT_MEDIA_OPTIONS.fps);
    expect(normalizeOptions({ loop: "no" }).loop).toBe(true);
  });

  it("only accepts the known presentation", () => {
    expect(normalizeOptions({ presentation: "fullscreen" }).presentation).toBe("fullscreen");
    expect(normalizeOptions({ presentation: "window" }).presentation).toBe("panel");
  });

  it("keeps a custom ffmpeg path and cache directory", () => {
    const options = normalizeOptions({
      ffmpeg: "/opt/homebrew/bin/ffmpeg",
      cacheDirectory: "/tmp/frames",
    });
    expect(options.ffmpeg).toBe("/opt/homebrew/bin/ffmpeg");
    expect(options.cacheDirectory).toBe("/tmp/frames");
  });
});

describe("cell geometry", () => {
  it("scales pixels to cells at four by eight", () => {
    expect(pixelsWide(44)).toBe(176);
    expect(cellsFor({ width: 176, height: 176 })).toEqual({ width: 44, height: 22 });
    expect(cellsFor({ width: 160, height: 90 })).toEqual({ width: 40, height: 11 });
  });

  it("never reports a zero-cell frame", () => {
    expect(cellsFor({ width: 1, height: 1 })).toEqual({ width: 1, height: 1 });
  });
});

describe("fitCells", () => {
  it("fills the panel width at the frame aspect ratio", () => {
    // 176x99 px is a 16:9 frame extracted at the default width.
    expect(fitCells({ width: 176, height: 99 }, 120)).toEqual({ width: 120, height: 34 });
  });

  it("caps height on an ultrawide panel and narrows to match", () => {
    expect(fitCells({ width: 176, height: 99 }, 300)).toEqual({
      width: 228,
      height: MAX_FULLSCREEN_HEIGHT_CELLS,
    });
  });

  it("binds the cap only past the boundary width", () => {
    // 229 cells wide needs exactly 64 rows; 230 would need 65, so it narrows.
    expect(fitCells({ width: 176, height: 99 }, 229)).toEqual({ width: 229, height: 64 });
    expect(fitCells({ width: 176, height: 99 }, 230)).toEqual({ width: 228, height: 64 });
  });

  it("preserves the pixel aspect ratio of a portrait frame", () => {
    const fitted = fitCells({ width: 99, height: 176 }, 120);
    expect(fitted.height).toBe(MAX_FULLSCREEN_HEIGHT_CELLS);
    // Cells are twice as tall as wide, so compare in pixels, not cells.
    const pixelAspect = (fitted.width * 4) / (fitted.height * 8);
    expect(Math.abs(pixelAspect - 99 / 176)).toBeLessThan(0.02);
  });

  it("never reports a zero-cell size", () => {
    expect(fitCells({ width: 176, height: 99 }, 0)).toEqual({ width: 1, height: 1 });
    expect(fitCells({ width: 0, height: 0 }, 80).height).toBeGreaterThan(0);
  });
});

describe("panelCells", () => {
  const frame = { width: 176, height: 99 };

  it("keeps the extracted cell size in panel mode", () => {
    expect(panelCells(frame, "panel", 44)).toEqual(cellsFor(frame));
    expect(panelCells(frame, "panel", 300)).toEqual(cellsFor(frame));
  });

  it("expands to the panel width in fullscreen", () => {
    expect(panelCells(frame, "fullscreen", 122)).toEqual(fitCells(frame, 120));
  });

  it("falls back to panel sizing when fullscreen reports no width", () => {
    expect(panelCells(frame, "fullscreen", 0)).toEqual(cellsFor(frame));
  });
});
