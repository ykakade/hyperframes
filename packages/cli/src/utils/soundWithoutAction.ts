import { classifyAudioName } from "@hyperframes/core/audio-carve";
import { onsets } from "@hyperframes/core/audio-analysis";
import { findFfBinary, mediaInputArgs } from "@hyperframes/parsers/ff-binaries";
import { decodeAudio } from "../audio/analysis/decode.js";
import { createProbeGate } from "../timeline/describeProject.js";
import { filmFinding } from "./craftFinding.js";
import type { CheckAuditDriver, CraftFinding, SoundClip } from "./checkTypes.js";

const SOUND = {
  /** How far a picture may sit from the sound that belongs to it. */
  reachSec: 0.2,
  /** references/sound.md lines a sound up by its first onset this strong. */
  hitStrength: 0.5,
  /** A longer sound builds or plays under the scene, so no one moment on screen belongs to it. */
  maxSec: 3,
  stepSec: 0.1,
  lastFrameSec: 1 / 30,
  maxSounds: 60,
  decodeConcurrency: 4,
} as const;

const CUE_NAME =
  /(?<![a-z])(?:tick|chime|pop|ping|snap|knock|glitch|sparkle|swish|notification|key[-_ ]?press)s?(?![a-z])/i;
const NO_SINGLE_MOMENT = /riser|ambien|room[-_ ]?tone/i;

/** Seconds from the clip's start to its hit; null when no one moment of it is the hit. */
export type HitReader = (clip: SoundClip) => Promise<number | null>;

export function isSoundEffect({ id, projectPath }: Pick<SoundClip, "id" | "projectPath">): boolean {
  if (NO_SINGLE_MOMENT.test(`${id} ${projectPath}`)) return false;
  const kind = classifyAudioName(id, projectPath);
  return kind === "sfx" || (kind === "unknown" && CUE_NAME.test(`${id} ${projectPath}`));
}

export const readHit: HitReader = async ({ absolutePath, mediaStart, duration, rate }) => {
  const seconds = Math.min(duration, SOUND.maxSec + SOUND.reachSec) * rate;
  const decoded = await decodeAudio(absolutePath, { from: mediaStart, seconds }, undefined, {
    mono: true,
    inputArgs: mediaInputArgs(findFfBinary("ffmpeg") ?? "ffmpeg", absolutePath, {
      playlists: true,
    }),
  }).catch(() => null);
  if (!decoded) return null;
  const { signal } = decoded;
  const heard = (signal.channels[0]?.length ?? 0) / signal.sampleRate / rate;
  if (heard > SOUND.maxSec) return null;
  const hit = onsets(signal).events.find(({ strength }) => strength >= SOUND.hitStrength);
  return hit ? hit.t / rate : null;
};

/** Short sound effects whose hit has no visible change near it, captions and decoration left out. */
export async function detectSoundsWithoutAction(
  driver: Pick<CheckAuditDriver, "collectSoundClips" | "captureWithoutOverlays" | "framesDiffer">,
  duration: number,
  hitOf: HitReader = readHit,
): Promise<CraftFinding[]> {
  if (!driver.collectSoundClips || !driver.captureWithoutOverlays) return [];
  const clips = (await driver.collectSoundClips()).filter(isSoundEffect).slice(0, SOUND.maxSounds);
  const hits = await readHits(clips, hitOf);
  const findings: CraftFinding[] = [];
  for (const [index, clip] of clips.entries()) {
    const hit = hits[index];
    if (hit === null || hit === undefined) continue;
    const from = clip.start - SOUND.reachSec;
    const to = Math.min(clip.start + hit + SOUND.reachSec, duration - SOUND.lastFrameSec);
    // A sound that opens the film belongs to the first frame, which has nothing before it to differ from.
    if (from <= 0 || to <= from) continue;
    if (await staysStill(driver, sampleTimes(from, to))) findings.push(finding(clip, from, to));
  }
  return findings;
}

function readHits(clips: SoundClip[], hitOf: HitReader): Promise<(number | null)[]> {
  const withSlot = createProbeGate(SOUND.decodeConcurrency);
  const known = new Map<string, Promise<number | null>>();
  return Promise.all(
    clips.map((clip) => {
      const key = JSON.stringify([clip.absolutePath, clip.mediaStart, clip.duration, clip.rate]);
      const hit = known.get(key) ?? withSlot(() => hitOf(clip));
      known.set(key, hit);
      return hit;
    }),
  );
}

/** Both ends first: most actions still show at the end, so one comparison settles them. */
function sampleTimes(from: number, to: number): number[] {
  const steps = Math.ceil((to - from) / SOUND.stepSec);
  const between = Array.from(
    { length: steps - 1 },
    (_, index) => from + ((index + 1) * (to - from)) / steps,
  );
  return [from, to, ...between].map(round);
}

async function staysStill(
  driver: Pick<CheckAuditDriver, "captureWithoutOverlays" | "framesDiffer">,
  times: number[],
): Promise<boolean> {
  let first: string | undefined;
  for (const time of times) {
    const frame = await driver.captureWithoutOverlays?.(time);
    if (!frame) return false;
    first ??= frame;
    if (await driver.framesDiffer(first, frame)) return false;
  }
  return true;
}

function finding(clip: SoundClip, from: number, to: number): CraftFinding {
  return filmFinding(
    "sound_without_action",
    round(clip.start),
    `The sound effect ${clip.projectPath} plays at ${clip.start.toFixed(2)} s, but nothing on screen changes from ${from.toFixed(2)} s to ${to.toFixed(2)} s, captions and data-layout-ignore elements left out: move it to the action it belongs to, or remove it. If it should be heard on its own, put data-layout-ignore on the <audio>; see references/sound.md.`,
    {
      selector: clip.selector,
      sourceFile: clip.sourceFile,
      timeRange: [round(from), round(to)],
    },
  );
}

function round(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}
