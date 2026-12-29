import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import type { SoundClip } from "./checkTypes.js";
import { detectSoundsWithoutAction, isSoundEffect, readHit } from "./soundWithoutAction.js";

function clip(overrides: Partial<SoundClip> = {}): SoundClip {
  return {
    id: "pop-1",
    selector: "#pop-1",
    sourceFile: "compositions/map.html",
    absolutePath: "/project/assets/sfx/pop.mp3",
    projectPath: "assets/sfx/pop.mp3",
    start: 4,
    duration: Number.POSITIVE_INFINITY,
    mediaStart: 0,
    rate: 1,
    ...overrides,
  };
}

/** A 10 s film whose picture at each time is what `picture(t)` names. */
function driver(clips: SoundClip[], picture: (time: number) => string | undefined) {
  return {
    collectSoundClips: async () => clips,
    captureWithoutOverlays: vi.fn(async (time: number) => picture(time)),
    framesDiffer: async (first: string, second: string) => first !== second,
  };
}

const hitAt = (seconds: number | null) => async () => seconds;
const STILL = () => "same";

describe("isSoundEffect", () => {
  it.each([
    ["a1", "assets/sfx/8f3c.mp3"],
    ["whoosh-in", "assets/8f3c.mp3"],
    ["a1", "assets/chime.mp3"],
    ["tick2", "assets/8f3c.mp3"],
    ["a1", "sounds/key-press.wav"],
  ])("takes %s playing %s", (id, projectPath) => {
    expect(isSoundEffect({ id, projectPath })).toBe(true);
  });

  it.each([
    ["narration", "assets/line-07.mp3"],
    ["bgm", "assets/music/bed.mp3"],
    ["a1", "assets/8f3c.mp3"],
    ["a1", "assets/popular-song.mp3"],
    ["a1", "assets/sfx/riser.mp3"],
    ["ambience", "assets/sfx/rain.mp3"],
  ])("leaves %s playing %s alone", (id, projectPath) => {
    expect(isSoundEffect({ id, projectPath })).toBe(false);
  });
});

describe("detectSoundsWithoutAction", () => {
  it("warns with the sound, its file and the span it looked at when the picture stays the same", async () => {
    const findings = await detectSoundsWithoutAction(driver([clip()], STILL), 10, hitAt(0.11));
    expect(findings).toMatchObject([
      {
        code: "sound_without_action",
        severity: "warning",
        selector: "#pop-1",
        sourceFile: "compositions/map.html",
        time: 4,
        timeRange: [3.8, 4.31],
      },
    ]);
    expect(findings[0]?.message).toContain("assets/sfx/pop.mp3 plays at 4.00 s");
  });

  it("settles a sound with an action from the two ends of its span", async () => {
    const film = driver([clip()], (time) => (time < 4 ? "before" : "after"));
    expect(await detectSoundsWithoutAction(film, 10, hitAt(0))).toEqual([]);
    expect(film.captureWithoutOverlays.mock.calls).toEqual([[3.8], [4.2]]);
  });

  it("sees a flash that is over before the span ends", async () => {
    const film = driver([clip()], (time) => (time > 3.95 && time < 4.05 ? "flash" : "same"));
    expect(await detectSoundsWithoutAction(film, 10, hitAt(0))).toEqual([]);
  });

  it("looks as far as a late hit: a chime started early to land on its picture is in sync", async () => {
    const lands = (time: number) => (time < 4.4 ? "before" : "after");
    expect(await detectSoundsWithoutAction(driver([clip()], lands), 10, hitAt(0.41))).toEqual([]);
    expect(await detectSoundsWithoutAction(driver([clip()], lands), 10, hitAt(0))).toHaveLength(1);
  });

  it.each([
    ["a sound that opens the film", clip({ start: 0.1 }), STILL, 0],
    ["a sound after the last frame", clip({ start: 10.5 }), STILL, 0],
    ["a sound with no hit of its own", clip(), STILL, null],
    ["a video frame that was not read", clip(), () => undefined, 0],
    ["a voice", clip({ id: "vo-3", projectPath: "assets/vo-3.mp3" }), STILL, 0],
  ])("does not warn on %s", async (_name, sound, picture, hit) => {
    expect(await detectSoundsWithoutAction(driver([sound], picture), 10, hitAt(hit))).toEqual([]);
  });

  it("decodes one file once, however many clips play it", async () => {
    const hitOf = vi.fn(hitAt(0));
    const clips = [clip(), clip({ id: "pop-2", start: 6 }), clip({ id: "pop-3", mediaStart: 0.1 })];
    expect(await detectSoundsWithoutAction(driver(clips, STILL), 10, hitOf)).toHaveLength(3);
    expect(hitOf).toHaveBeenCalledTimes(2);
  });

  it("stays quiet with a driver that cannot list sounds", async () => {
    expect(await detectSoundsWithoutAction({ framesDiffer: async () => false }, 10)).toEqual([]);
  });
});

describe.skipIf(!findFfBinary("ffmpeg") || !findFfBinary("ffprobe"))("readHit", () => {
  const RATE = 48_000;
  const dir = mkdtempSync(join(tmpdir(), "hf-sound-hit-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Silence, then a decaying 1 kHz strike at `hit`: a mono 16-bit WAV of `seconds`. */
  function strike(name: string, seconds: number, hit: number): string {
    const frames = Math.round(seconds * RATE);
    const wav = Buffer.alloc(44 + frames * 2);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + frames * 2, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(RATE, 24);
    wav.writeUInt32LE(RATE * 2, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(frames * 2, 40);
    for (let i = Math.round(hit * RATE); i < frames; i++) {
      const since = i / RATE - hit;
      const level = Math.exp(-since * 12) * Math.sin(2 * Math.PI * 1000 * since);
      wav.writeInt16LE(Math.round(level * 28_000), 44 + i * 2);
    }
    const file = join(dir, name);
    writeFileSync(file, wav);
    return file;
  }

  it("measures the hit from the clip's start, through its trim and speed", async () => {
    const file = strike("late.wav", 1.5, 0.6);
    expect(await readHit(clip({ absolutePath: file }))).toBeCloseTo(0.6, 1);
    expect(await readHit(clip({ absolutePath: file, mediaStart: 0.5 }))).toBeCloseTo(0.1, 1);
    expect(await readHit(clip({ absolutePath: file, rate: 2 }))).toBeCloseTo(0.3, 1);
  });

  it("finds no single hit in a sound over 3 s, silence or an unreadable file", async () => {
    const long = strike("long.wav", 4, 0.1);
    expect(await readHit(clip({ absolutePath: long }))).toBeNull();
    expect(await readHit(clip({ absolutePath: long, duration: 1 }))).toBeCloseTo(0.1, 1);
    expect(await readHit(clip({ absolutePath: strike("silent.wav", 1, 1) }))).toBeNull();
    expect(await readHit(clip({ absolutePath: join(dir, "missing.wav") }))).toBeNull();
  });
});
