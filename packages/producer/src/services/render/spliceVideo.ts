import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fpsToNumber, type Fps } from "@hyperframes/core";
import {
  applyFaststart,
  concatListInputArgs,
  describeFfmpegFailure,
  muxVideoWithAudio,
  runFfmpeg,
  runFfprobe,
  writeVideoConcatList,
} from "@hyperframes/engine";
import { localContainerInputArgs } from "@hyperframes/parsers/ff-binaries";
import { encoderFailureError } from "./encoderInterruption.js";
import type { FrameWindow } from "./frameWindow.js";

/** The earlier file is the caller's: it opens as a local MP4 or not at all, whatever its name says. */
const MP4_ONLY = localContainerInputArgs("mov");
const PACKET_LIST_MAX_CHARS = 64 * 1024 * 1024;

/** An earlier MP4 of the same film cannot take the re-rendered part. */
export class SpliceMismatchError extends Error {
  // fallow-ignore-next-line unused-class-member
  readonly code = "SPLICE_MISMATCH" as const;

  constructor(basePath: string, reason: string) {
    super(`Cannot splice into ${basePath}: ${reason}`);
    this.name = "SpliceMismatchError";
  }
}

/** Refuses options a splice cannot take; `format` left out means MP4. */
export function assertSpliceOptions(options: {
  spliceInto?: unknown;
  range?: unknown;
  format?: unknown;
}): void {
  if (options.spliceInto === undefined) return;
  if (options.range === undefined) {
    throw new Error("spliceInto needs a range: the part of the film to render again");
  }
  if (options.format !== undefined && options.format !== "mp4") {
    throw new Error(`spliceInto works with MP4 only, not ${String(options.format)}`);
  }
}

export interface VideoPacket {
  seconds: number;
  key: boolean;
}

interface VideoStream {
  container: string;
  codec: string;
  width: number;
  height: number;
  /** Hash of the decoder parameters the container holds once for the whole stream. */
  parameterHash: string;
  /** Ticks per second of the stream's times. */
  timescale: number;
}

export interface SplicePlan {
  basePath: string;
  base: VideoStream;
  /** The frames to render: the asked range, widened to the base file's cut points. */
  window: FrameWindow;
  filmFrames: number;
  fps: Fps;
}

/** Film frame of each packet in stored order, or undefined unless they are exactly frames 0 to n-1 at `fps`. */
export function packetFrames(packets: readonly VideoPacket[], fps: Fps): number[] | undefined {
  const first = packets.reduce((min, { seconds }) => Math.min(min, seconds), Infinity);
  const frames = packets.map(({ seconds }) => Math.round((seconds - first) * fpsToNumber(fps)));
  const seen = new Set(frames);
  const complete = seen.size === frames.length && frames.every((frame) => frame < frames.length);
  return complete ? frames : undefined;
}

/**
 * Frames where the stream can be cut without decoding: a keyframe with every earlier frame stored
 * before it and every later one after. An open GOP's keyframe fails this, since frames shown before it follow it.
 */
export function cutPoints(packets: readonly VideoPacket[], frames: readonly number[]): number[] {
  const cuts: number[] = [];
  let latest = -1;
  frames.forEach((frame, stored) => {
    if (packets[stored]?.key && frame === stored && latest === stored - 1) cuts.push(frame);
    latest = Math.max(latest, frame);
  });
  return cuts;
}

/** The smallest window that holds `window` and starts and ends on a cut point or the film's end. */
export function widenToCuts(
  window: FrameWindow,
  cuts: readonly number[],
  filmFrames: number,
): FrameWindow {
  return {
    startFrame: Math.max(0, ...cuts.filter((cut) => cut <= window.startFrame)),
    endFrame: Math.min(filmFrames, ...cuts.filter((cut) => cut >= window.endFrame)),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readVideoStream(path: string, signal?: AbortSignal): Promise<VideoStream> {
  const stdout = await runFfprobe(
    path,
    [
      ...[
        "-show_entries",
        "stream=codec_name,width,height,time_base,extradata_hash:format=format_name",
      ],
      ...["-select_streams", "v:0", "-show_data_hash", "SHA256", "-of", "json"],
    ],
    signal,
  );
  const parsed: unknown = JSON.parse(stdout);
  const streams = isRecord(parsed) && Array.isArray(parsed.streams) ? parsed.streams : [];
  const stream: unknown = streams[0];
  if (!isRecord(stream)) throw new Error("it has no video stream");
  const format = isRecord(parsed) && isRecord(parsed.format) ? parsed.format : {};
  return {
    container: String(format.format_name),
    codec: String(stream.codec_name),
    width: Number(stream.width),
    height: Number(stream.height),
    parameterHash: String(stream.extradata_hash),
    timescale: Number(String(stream.time_base).split("/")[1]),
  };
}

async function readVideoPackets(path: string, signal?: AbortSignal): Promise<VideoPacket[]> {
  const stdout = await runFfprobe(
    path,
    ["-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0"],
    signal,
    { maxChars: PACKET_LIST_MAX_CHARS },
  );
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [seconds, flags] = line.split(",");
      return { seconds: Number.parseFloat(seconds ?? ""), key: flags?.includes("K") ?? false };
    });
}

async function readFrameCount(path: string, fps: Fps, signal?: AbortSignal) {
  return packetFrames(await readVideoPackets(path, signal), fps)?.length;
}

/** A 4:2:0 encode pads an odd side up by one pixel. */
const sideFits = (want: number, got: number) => got === want || got === want + (want % 2);

/** Checks that `basePath` is an earlier render of this film and picks the frames to render again. */
export async function planSplice(input: {
  basePath: string;
  window: FrameWindow;
  filmFrames: number;
  fps: Fps;
  width: number;
  height: number;
  signal?: AbortSignal;
}): Promise<SplicePlan> {
  const { basePath, window, filmFrames, fps, width, height, signal } = input;
  const read = async () =>
    [await readVideoStream(basePath, signal), await readVideoPackets(basePath, signal)] as const;
  const [base, packets] = await read().catch((error: unknown) => {
    signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    throw new SpliceMismatchError(basePath, `it could not be read as a video (${reason}).`);
  });
  if (!base.container.split(",").includes("mp4")) {
    throw new SpliceMismatchError(basePath, `it is not an MP4 (${base.container}).`);
  }
  if (!sideFits(width, base.width) || !sideFits(height, base.height)) {
    throw new SpliceMismatchError(
      basePath,
      `it is ${base.width}x${base.height} and this render is ${width}x${height}.`,
    );
  }
  const rate = `${fps.num}/${fps.den} fps`;
  if (packets.length !== filmFrames) {
    throw new SpliceMismatchError(
      basePath,
      `it has ${packets.length} frames and the film now has ${filmFrames} at ${rate}. ` +
        "A change of length or frame rate needs a full render.",
    );
  }
  const frames = packetFrames(packets, fps);
  if (!frames)
    throw new SpliceMismatchError(basePath, `its frames are not evenly timed at ${rate}.`);
  const widened = widenToCuts(window, cutPoints(packets, frames), filmFrames);
  return { basePath, base, window: widened, filmFrames, fps };
}

async function runCopy(label: string, args: string[], timeout: number, signal?: AbortSignal) {
  const result = await runFfmpeg(["-xerror", ...args], { signal, timeout });
  signal?.throwIfAborted();
  if (!result.success) {
    throw encoderFailureError(label, {
      error: describeFfmpegFailure(result, timeout),
      failureReason: result.failureReason,
    });
  }
}

/** The rendered part replaces its frames in the base only when one decoder setup reads both. */
async function readFittingPart(
  plan: SplicePlan,
  partPath: string,
  signal?: AbortSignal,
): Promise<VideoStream> {
  const { basePath, base, window, fps } = plan;
  const part = await readVideoStream(partPath, signal);
  if (part.codec !== base.codec || part.parameterHash !== base.parameterHash) {
    throw new SpliceMismatchError(
      basePath,
      `its ${base.codec} video was encoded with other settings than this ${part.codec} render. ` +
        "Use the --quality, --crf and other encoder options that made it, or render the whole film.",
    );
  }
  const expected = window.endFrame - window.startFrame;
  const count = await readFrameCount(partPath, fps, signal);
  if (count !== expected) {
    throw new Error(
      `The re-rendered part has ${count ?? "unevenly timed"} frames, not ${expected}.`,
    );
  }
  return part;
}

/**
 * The base's video before and after the window, each as its own file that starts at 0. They take the
 * rendered part's timescale: ffmpeg's concat reads every file's times in one.
 */
async function splitBase(
  plan: SplicePlan,
  timescale: number,
  workDir: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<{ before?: string; after?: string }> {
  const { startFrame, endFrame } = plan.window;
  const cuts = [startFrame, endFrame].filter((cut) => cut > 0 && cut < plan.filmFrames);
  if (cuts.length === 0) return {};
  await runCopy(
    "Splitting the earlier render failed",
    [
      ...[...MP4_ONLY, "-i", plan.basePath, "-map", "0:v:0", "-c", "copy"],
      ...["-f", "segment", "-segment_frames", cuts.join(",")],
      ...["-segment_format", "mp4", "-reset_timestamps", "1"],
      ...["-segment_format_options", `video_track_timescale=${timescale}`],
      ...["-y", join(workDir, "part-%d.mp4")],
    ],
    timeout,
    signal,
  );
  return {
    ...(startFrame > 0 && { before: join(workDir, "part-0.mp4") }),
    ...(endFrame < plan.filmFrames && { after: join(workDir, `part-${cuts.length}.mp4`) }),
  };
}

async function copyBaseAudio(
  plan: SplicePlan,
  workDir: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const streams = await runFfprobe(
    plan.basePath,
    ["-select_streams", "a:0", "-show_entries", "stream=index", "-of", "csv=p=0"],
    signal,
  );
  if (streams.trim() === "") return undefined;
  const audioPath = join(workDir, "audio.m4a");
  await runCopy(
    "Copying the earlier render's audio failed",
    [...MP4_ONLY, "-i", plan.basePath, "-map", "0:a:0", "-c", "copy", "-y", audioPath],
    timeout,
    signal,
  );
  return audioPath;
}

/** Writes the whole film to `outputPath`: the base's frames and audio around the re-rendered part, all stream-copied. */
export async function spliceVideo(input: {
  plan: SplicePlan;
  partPath: string;
  outputPath: string;
  workDir: string;
  ffmpegProcessTimeout: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { plan, partPath, outputPath, ffmpegProcessTimeout, signal } = input;
  const workDir = join(input.workDir, "splice");
  mkdirSync(workDir, { recursive: true });
  const { timescale } = await readFittingPart(plan, partPath, signal);
  const { before, after } = await splitBase(plan, timescale, workDir, ffmpegProcessTimeout, signal);
  const audioPath = await copyBaseAudio(plan, workDir, ffmpegProcessTimeout, signal);
  const parts = [before, partPath, after].filter((path) => path !== undefined);
  const videoInputArgs = concatListInputArgs(writeVideoConcatList(workDir, parts));
  const config = { ffmpegProcessTimeout, videoInputArgs };
  const written = audioPath
    ? await muxVideoWithAudio(partPath, audioPath, outputPath, signal, config, plan.fps)
    : await applyFaststart(partPath, outputPath, signal, config, plan.fps);
  signal?.throwIfAborted();
  if (!written.success) throw encoderFailureError("Joining the spliced film failed", written);
  if ((await readFrameCount(outputPath, plan.fps, signal)) !== plan.filmFrames) {
    throw new Error(`The spliced film does not hold its ${plan.filmFrames} frames in order.`);
  }
}
