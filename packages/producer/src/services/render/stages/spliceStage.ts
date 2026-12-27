import type { ProducerLogger } from "../../../logger.js";
import type { ProgressCallback, RenderJob } from "../../renderOrchestrator.js";
import type { FrameWindow } from "../frameWindow.js";
import { updateJobStatus } from "../shared.js";
import { planSplice, spliceVideo, type SplicePlan } from "../spliceVideo.js";
import type { AssembleStageResult } from "./assembleStage.js";

/** Plans a `spliceInto` render before any frame is captured, so an earlier file that does not fit fails early. */
export async function planJobSplice(
  job: RenderJob,
  window: FrameWindow | undefined,
  film: {
    filmFrames: number;
    width: number;
    height: number;
    signal: AbortSignal;
    log: ProducerLogger;
  },
): Promise<SplicePlan | undefined> {
  const { spliceInto: basePath, fps } = job.config;
  if (basePath === undefined || !window) return undefined;
  const { log, ...facts } = film;
  const plan = await planSplice({ basePath, window, fps, ...facts });
  job.splicedFilmFrames = plan.filmFrames;
  log.info("[Render] Splicing into an earlier render", {
    askedFrames: window,
    renderedFrames: plan.window,
    filmFrames: plan.filmFrames,
  });
  return plan;
}

/** The assemble stage of a `spliceInto` render. */
export async function runSpliceStage(
  job: RenderJob,
  onProgress: ProgressCallback | undefined,
  input: Parameters<typeof spliceVideo>[0],
): Promise<AssembleStageResult> {
  const start = Date.now();
  updateJobStatus(job, "assembling", "Splicing into the earlier render", 90, onProgress, {
    code: "assemble",
  });
  await spliceVideo(input);
  return { assembleMs: Date.now() - start };
}
