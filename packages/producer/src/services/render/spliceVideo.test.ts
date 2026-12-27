import { describe, expect, it } from "vitest";
import { assertSpliceOptions, cutPoints, packetFrames, widenToCuts } from "./spliceVideo.js";

const FPS = { num: 30, den: 1 };
const NTSC = { num: 30000, den: 1001 };

/** Packets in stored order: `I` marks a keyframe, the number is the shown frame. */
function stored(text: string, fps = FPS, offset = 0) {
  return text.split(" ").map((entry) => ({
    key: entry.startsWith("I"),
    seconds: offset + (Number(entry.replace("I", "")) * fps.den) / fps.num,
  }));
}

describe("packetFrames", () => {
  it("reads film frames from times that start anywhere and are stored out of order", () => {
    expect(packetFrames(stored("I0 3 1 2", NTSC, 0.067), NTSC)).toEqual([0, 3, 1, 2]);
  });

  it("refuses a gap, a repeated frame and a missing time", () => {
    expect(packetFrames(stored("I0 1 3"), FPS)).toBeUndefined();
    expect(packetFrames(stored("I0 1 1"), FPS)).toBeUndefined();
    expect(packetFrames([...stored("I0 1"), { key: false, seconds: NaN }], FPS)).toBeUndefined();
  });
});

describe("cutPoints", () => {
  const cuts = (text: string) => cutPoints(stored(text), packetFrames(stored(text), FPS) ?? []);

  it("takes each keyframe of a closed GOP", () => {
    expect(cuts("I0 3 1 2 I4 7 5 6")).toEqual([0, 4]);
  });

  it("skips an open GOP's keyframe, which frames shown before it follow", () => {
    expect(cuts("I0 2 1 I5 3 4 I6 7")).toEqual([0, 6]);
  });
});

describe("widenToCuts", () => {
  const cuts = [0, 30, 60, 90];

  it("moves the start back and the end forward to the nearest cut", () => {
    expect(widenToCuts({ startFrame: 40, endFrame: 61 }, cuts, 100)).toEqual({
      startFrame: 30,
      endFrame: 90,
    });
  });

  it("keeps a window already on the cuts, and ends at the film's end after the last one", () => {
    expect(widenToCuts({ startFrame: 30, endFrame: 60 }, cuts, 100)).toEqual({
      startFrame: 30,
      endFrame: 60,
    });
    expect(widenToCuts({ startFrame: 95, endFrame: 99 }, cuts, 100)).toEqual({
      startFrame: 90,
      endFrame: 100,
    });
  });
});

it("refuses a splice with no range or another format", () => {
  const range = { startSeconds: 1 };
  expect(() => assertSpliceOptions({ spliceInto: "a.mp4" })).toThrow("needs a range");
  expect(() => assertSpliceOptions({ spliceInto: "a.mp4", range, format: "webm" })).toThrow("MP4");
  expect(() => assertSpliceOptions({ spliceInto: "a.mp4", range })).not.toThrow();
  expect(() => assertSpliceOptions({ format: "webm" })).not.toThrow();
});
