/** Splices real encoded clips and compares every frame and audio packet. Needs ffmpeg. */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FFMPEG, FFPROBE, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { planSplice, SpliceMismatchError, spliceVideo } from "./spliceVideo.js";

const FPS = { num: 30, den: 1 };
const NTSC = { num: 30000, den: 1001 };

describe.skipIf(NO_FFMPEG)("splicing real files", { timeout: 60_000 }, () => {
  const WIDTH = 160;
  const HEIGHT = 90;
  const FILM_FRAMES = 60;
  const X264 = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-crf", "20"];
  let root: string;

  function run(command: string, args: readonly string[]): string {
    const result = spawnSync(command, args, { encoding: "utf-8" });
    if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
    return result.stdout.trim();
  }

  interface Clip {
    fps?: typeof FPS;
    frames?: number;
    source?: string;
    audio?: boolean;
    encoder?: string[];
    timescale?: number;
  }

  function clip(name: string, options: Clip = {}): string {
    const { fps = FPS, frames = FILM_FRAMES, source = "testsrc2", audio = false } = options;
    const path = join(root, name);
    run(FFMPEG, [
      ...["-v", "error", "-f", "lavfi"],
      ...["-i", `${source}=size=${WIDTH}x${HEIGHT}:rate=${fps.num}/${fps.den}`],
      ...(audio ? ["-f", "lavfi", "-i", "sine=frequency=440", "-c:a", "aac"] : []),
      ...["-t", String((frames * fps.den) / fps.num), "-frames:v", String(frames)],
      ...["-pix_fmt", "yuv420p", ...(options.encoder ?? [...X264, "-g", "15"])],
      ...(options.timescale ? ["-video_track_timescale", String(options.timescale)] : []),
      ...["-y", path],
    ]);
    return path;
  }

  const frameHashes = (path: string) =>
    run(FFMPEG, ["-v", "error", "-i", path, "-map", "0:v:0", "-f", "framemd5", "-"])
      .split("\n")
      .filter((line) => !line.startsWith("#"))
      .map((line) => line.split(",").at(-1)?.trim());

  const audioPackets = (path: string) =>
    run(FFPROBE, [
      ...["-v", "error", "-select_streams", "a:0", "-show_data_hash", "MD5"],
      ...["-show_entries", "packet=pts,data_hash", "-of", "csv=p=0", "--", path],
    ]);

  const plan = (basePath: string, startFrame: number, endFrame: number, fps = FPS) =>
    planSplice({
      basePath,
      window: { startFrame, endFrame },
      filmFrames: FILM_FRAMES,
      fps,
      width: WIDTH,
      height: HEIGHT,
    });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "hf-splice-video-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    { name: "middle", fps: FPS, asked: [20, 40], rendered: [15, 45] },
    { name: "start", fps: FPS, asked: [0, 15], rendered: [0, 15] },
    { name: "end", fps: FPS, asked: [50, 60], rendered: [45, 60] },
    { name: "whole", fps: FPS, asked: [1, 59], rendered: [0, 60] },
    { name: "ntsc", fps: NTSC, asked: [20, 40], rendered: [15, 45] },
    { name: "timescale", fps: FPS, asked: [20, 40], rendered: [15, 45], timescale: 90000 },
  ])("replaces only the $name and keeps the audio packets", async ({ name, fps, ...at }) => {
    const base = clip(`${name}-base.mp4`, { fps, audio: true });
    const splice = await plan(base, at.asked[0]!, at.asked[1]!, fps);
    expect(splice.window).toEqual({ startFrame: at.rendered[0], endFrame: at.rendered[1] });
    const { startFrame, endFrame } = splice.window;
    const part = clip(`${name}-part.mp4`, {
      fps,
      source: "testsrc",
      frames: endFrame - startFrame,
      timescale: at.timescale,
    });
    const outputPath = join(root, `${name}-out.mp4`);
    await spliceVideo({
      plan: splice,
      partPath: part,
      outputPath,
      workDir: mkdtempSync(join(root, "work-")),
      ffmpegProcessTimeout: 60_000,
    });
    const expected = frameHashes(base);
    expected.splice(startFrame, endFrame - startFrame, ...frameHashes(part));
    expect(frameHashes(outputPath)).toEqual(expected);
    expect(audioPackets(outputPath)).toBe(audioPackets(base));
  });

  it("writes a silent film when the earlier file has no audio", async () => {
    const outputPath = join(root, "silent-out.mp4");
    await spliceVideo({
      plan: await plan(clip("silent-base.mp4"), 15, 30),
      partPath: clip("silent-part.mp4", { frames: 15 }),
      outputPath,
      workDir: mkdtempSync(join(root, "work-")),
      ffmpegProcessTimeout: 60_000,
    });
    expect(frameHashes(outputPath)).toHaveLength(FILM_FRAMES);
    expect(audioPackets(outputPath)).toBe("");
  });

  it("refuses an earlier file of another length, size, frame rate or kind", async () => {
    const refuses = (path: string, reason: RegExp) =>
      expect(plan(path, 0, 15)).rejects.toThrow(reason);
    await refuses(clip("short.mp4", { frames: 59 }), /has 59 frames and the film now has 60/);
    await refuses(clip("ntsc.mp4", { fps: { num: 24, den: 1 } }), /not evenly timed at 30\/1/);
    const text = join(root, "text.mp4");
    writeFileSync(text, "not a video");
    await refuses(text, /could not be read as a video/);
    await refuses(clip("matroska.mkv"), /is not an MP4/);
    const playlist = join(root, "playlist.mp4");
    writeFileSync(playlist, "ffconcat version 1.0\nfile size.mp4\n");
    await refuses(playlist, /could not be read as a video/);
    await expect(
      planSplice({
        basePath: clip("size.mp4"),
        window: { startFrame: 0, endFrame: 15 },
        filmFrames: FILM_FRAMES,
        fps: FPS,
        width: 320,
        height: 180,
      }),
    ).rejects.toThrow(/is 160x90 and this render is 320x180/);
  });

  it("refuses a part encoded with other settings than the earlier file", async () => {
    const outputPath = join(root, "mismatch-out.mp4");
    const encoder = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-crf", "30"];
    const spliced = spliceVideo({
      plan: await plan(clip("mismatch-base.mp4"), 15, 30),
      partPath: clip("mismatch-part.mp4", { frames: 15, encoder }),
      outputPath,
      workDir: mkdtempSync(join(root, "work-")),
      ffmpegProcessTimeout: 60_000,
    });
    await expect(spliced).rejects.toThrow(SpliceMismatchError);
    await expect(spliced).rejects.toMatchObject({ code: "SPLICE_MISMATCH" });
    await expect(spliced).rejects.toThrow(/encoded with other settings/);
  });
});
