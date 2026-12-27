/** A real splice render checked frame by frame against whole renders. Needs Chrome + ffmpeg. */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { FFMPEG, FFPROBE, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { createRenderJob, executeRenderJob, type RenderConfig } from "../renderOrchestrator.js";

const FPS = 30;
const DURATION_SECONDS = 4;
const [WIDTH, HEIGHT] = [160, 90];

/** Four one-second scenes, each a flat gray; the tone is the film's audio. */
const composition = (grays: readonly number[]) => `<!DOCTYPE html>
<html><head><meta charset="UTF-8" /><style>
  body { margin: 0; overflow: hidden; background: #000; }
  .clip { position: absolute; inset: 0; }
</style></head><body>
  <div id="root" data-composition-id="splice" data-start="0" data-duration="${DURATION_SECONDS}"
    data-width="${WIDTH}" data-height="${HEIGHT}" data-fps="${FPS}" data-no-timeline>
    ${grays
      .map(
        (gray, i) =>
          `<div id="s${i}" class="clip" data-start="${i}" data-duration="1" data-track-index="0" style="background: rgb(${gray},${gray},${gray})"></div>`,
      )
      .join("\n")}
    <audio id="tone" src="tone.wav" data-start="0" data-duration="${DURATION_SECONDS}" data-track-index="1"></audio>
  </div>
</body></html>`;

function run(command: string, args: readonly string[]): Buffer {
  const result = spawnSync(command, args, { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`${command} failed: ${result.stderr}`);
  return result.stdout;
}

const frames = (path: string): Buffer[] => {
  const raw = run(FFMPEG, [
    ...["-v", "error", "-i", path, "-map", "0:v:0"],
    ...["-f", "rawvideo", "-pix_fmt", "gray", "-"],
  ]);
  const size = WIDTH * HEIGHT;
  return Array.from({ length: raw.length / size }, (_, i) =>
    raw.subarray(i * size, (i + 1) * size),
  );
};
const levels = (path: string) =>
  frames(path).map((f) => f.reduce((sum, v) => sum + v, 0) / f.length);
const audio = (path: string) =>
  run(FFMPEG, [
    "-v",
    "error",
    "-i",
    path,
    "-map",
    "0:a:0",
    "-c",
    "copy",
    "-f",
    "md5",
    "-",
  ]).toString();

describe.skipIf(NO_FFMPEG)("splice render", () => {
  let root: string;
  let base: string;

  async function render(name: string, extra: Partial<RenderConfig> = {}) {
    const output = join(root, name);
    const job = createRenderJob({
      fps: { num: FPS, den: 1 },
      quality: "draft",
      format: "mp4",
      hdrMode: "force-sdr",
      workers: 1,
      keyframeIntervalSeconds: 1,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      producerConfig: resolveConfig({ browserGpuMode: "software" }),
      ...extra,
    });
    await executeRenderJob(job, root, output);
    return { job, output };
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "hf-splice-render-"));
    const tone = `sine=frequency=440:duration=${DURATION_SECONDS}`;
    run(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", tone, join(root, "tone.wav")]);
    writeFileSync(join(root, "index.html"), composition([40, 80, 120, 160]));
    base = (await render("base.mp4")).output;
    // Scene 2 is the edit; scene 3 changes too, outside the part a splice renders.
    writeFileSync(join(root, "index.html"), composition([40, 80, 220, 10]));
  }, 300_000);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("renders the asked part again, widened to keyframes, and keeps the rest and the audio", async () => {
    const range = { startSeconds: 2.2, endSeconds: 2.8 };
    const { job, output } = await render("spliced.mp4", { range, spliceInto: base });
    expect(job.frameWindow).toEqual({ startFrame: 60, endFrame: 90 });
    expect(job.splicedFilmFrames).toBe(120);
    const [before, after, full] = [
      levels(base),
      levels(output),
      levels((await render("full.mp4")).output),
    ];
    expect(after).toHaveLength(120);
    expect(after.slice(0, 60)).toEqual(before.slice(0, 60));
    expect(after.slice(90)).toEqual(before.slice(90));
    after.slice(60, 90).forEach((level, i) => expect(level).toBeCloseTo(full[60 + i]!, 0));
    expect(Math.abs(after[60]! - before[60]!)).toBeGreaterThan(50);
    expect(audio(output)).toBe(audio(base));
    const duration = run(FFPROBE, [
      ...["-v", "error", "-select_streams", "v:0"],
      ...["-show_entries", "stream=duration", "-of", "csv=p=0", "--", output],
    ]);
    expect(Number(duration.toString())).toBeCloseTo(DURATION_SECONDS, 3);
  }, 300_000);

  it("refuses other encoder settings and leaves the earlier file as it was", async () => {
    const original = frames(base);
    const range = { startSeconds: 2, endSeconds: 3 };
    await expect(render("base.mp4", { range, spliceInto: base, quality: "high" })).rejects.toThrow(
      /encoded with other settings/,
    );
    expect(frames(base)).toEqual(original);
  }, 300_000);

  it("can write over the file it splices into", async () => {
    const range = { startSeconds: 2, endSeconds: 3 };
    await render("base.mp4", { range, spliceInto: base });
    const after = levels(base);
    expect(after).toHaveLength(120);
    expect(after[75]!).toBeGreaterThan(after[59]! + 100);
  }, 300_000);
});
