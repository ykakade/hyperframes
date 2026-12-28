import { relative } from "node:path";
import { hostInPointSeconds } from "@hyperframes/parsers/media-timing";
import {
  findIgnoredMotionSpecs,
  motionSpecForEntry,
  readMotionSpec,
  type MotionAssertion,
  type MotionSpec,
  type MotionSpecParse,
} from "./motionSpec.js";

/** A sidecar beside a file other than the checked page. */
export interface SceneMotionSpec {
  path: string;
  /** Project-relative, with forward slashes. */
  file: string;
  parsed: MotionSpecParse;
}

/** Where the loaded page mounts a sub-composition file, in film seconds. */
export interface MountedScene {
  file: string;
  /** Matches only this mount: a nested scene keeps its id in every copy of the scene around it. */
  selector: string;
  authoredId: string;
  /** The file's own root `id`, which mounting turns into an attribute. */
  authoredRootId?: string;
  start: number;
  end: number;
  /** Mounted past its own beginning, so its local times do not count from `start`. */
  trimmed: boolean;
}

/** A scene's sidecar in the film's terms: selectors reach only into the mount, and times are film seconds. */
export interface FilmMotionSpec {
  file: string;
  scene: MountedScene;
  start: number;
  end: number;
  assertions: MotionAssertion[];
  authoredSelectors: Map<string, string>;
}

export type SceneMotionStatus = "mounted" | "trimmed" | "unmounted";

export function readSceneMotionSpecs(
  projectDir: string,
  options: Parameters<typeof findIgnoredMotionSpecs>[1],
): SceneMotionSpec[] {
  return findIgnoredMotionSpecs(projectDir, options).map((path) => ({
    path,
    file: (relative(projectDir, path) || path).replace(/\\/g, "/"),
    parsed: readMotionSpec(path),
  }));
}

function mountsOf(spec: SceneMotionSpec, mounted: MountedScene[]): MountedScene[] {
  return mounted.filter((scene) => motionSpecForEntry(scene.file) === spec.file);
}

export function sceneMotionStatus(
  spec: SceneMotionSpec,
  mounted: MountedScene[],
): SceneMotionStatus {
  const mounts = mountsOf(spec, mounted);
  if (mounts.length === 0) return "unmounted";
  return mounts.every((scene) => scene.trimmed) ? "trimmed" : "mounted";
}

export async function filmMotionSpecs(
  specs: SceneMotionSpec[],
  mounted: MountedScene[],
): Promise<FilmMotionSpec[]> {
  if (specs.length === 0) return [];
  // The compiler is heavy, and most projects have no scene sidecar.
  const { scopeCssToComposition } = await import("@hyperframes/core/compiler");
  return specs.flatMap((spec) => {
    const { parsed } = spec;
    if (!parsed.ok) return [];
    return mountsOf(spec, mounted)
      .filter((scene) => !scene.trimmed)
      .map((scene) => toFilm(spec.file, parsed.spec, scene, scopeCssToComposition));
  });
}

/** Milliseconds, as the sample times are: a sum that lands a hair under its sample would read as late. */
export function roundToMs(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

type ScopeCss = typeof import("@hyperframes/core/compiler").scopeCssToComposition;

function toFilm(
  file: string,
  spec: MotionSpec,
  scene: MountedScene,
  scopeCss: ScopeCss,
): FilmMotionSpec {
  const host = scene.selector;
  const authoredSelectors = new Map<string, string>([[host, scene.file]]);
  const select = (selector: string): string => {
    const scoped = scopedSelector(selector, scene, scopeCss);
    if (scoped !== host) authoredSelectors.set(scoped, selector);
    return scoped;
  };
  const at = (seconds: number): number => roundToMs(scene.start + seconds);
  return {
    file,
    scene,
    start: scene.start,
    end: spec.duration === undefined ? scene.end : Math.min(scene.end, at(spec.duration)),
    assertions: spec.assertions.map((assertion) => assertionInFilm(assertion, select, at, host)),
    authoredSelectors,
  };
}

function escapeCssString(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

/** The selector as the scene's own stylesheet would match it once mounted. */
function scopedSelector(selector: string, scene: MountedScene, scopeCss: ScopeCss): string {
  const css = scopeCss(`${selector}{}`, scene.authoredId, scene.selector, scene.authoredRootId);
  return css.endsWith("{}") ? css.slice(0, -2) : `${scene.selector} ${selector}`;
}

function assertionInFilm(
  assertion: MotionAssertion,
  select: (selector: string) => string,
  at: (seconds: number) => number,
  host: string,
): MotionAssertion {
  switch (assertion.kind) {
    case "appearsBy":
      return { ...assertion, selector: select(assertion.selector), bySec: at(assertion.bySec) };
    case "before":
      return { ...assertion, a: select(assertion.a), b: select(assertion.b) };
    case "staysInFrame":
      return { ...assertion, selector: select(assertion.selector) };
    case "keepsMoving":
      return {
        ...assertion,
        withinSelector: assertion.withinSelector ? select(assertion.withinSelector) : host,
      };
    case "visibleDuring":
      return {
        ...assertion,
        selector: select(assertion.selector),
        fromSec: at(assertion.fromSec),
        toSec: at(assertion.toSec),
      };
  }
}

/** Names the sidecar's own selector and clock. A selector that matched nothing has no element to say where it is. */
export function inSceneTerms<T extends SceneIssue>(issue: T, spec: FilmMotionSpec): T {
  const { scene } = spec;
  // Longest first: a scoped selector starts with the host's.
  const scoped = [...spec.authoredSelectors].sort(([a], [b]) => b.length - a.length);
  const message = scoped.reduce(
    (text, [selector, authored]) => text.replaceAll(selector, () => authored),
    issue.message,
  );
  return {
    ...issue,
    ...(issue.code === "motion_selector_missing" ? { sourceFile: scene.file } : {}),
    time: Math.max(issue.time, scene.start),
    message: `${message} (film time; ${spec.file} counts from ${roundToMs(scene.start)}s)`,
  };
}

interface SceneIssue {
  code: string;
  message: string;
  sourceFile: string;
  time: number;
}

interface MountInPage extends Omit<MountedScene, "selector" | "trimmed"> {
  compositionId: string;
  /** Position of the mount around this one in the same list. */
  parent: number;
  attributes: Record<string, string | null>;
}

/** In the page: every host of a sub-composition file, with its window from the runtime's own timeline. */
export function mountsInPage(): MountInPage[] {
  type Timed = { start: number; duration: number };
  const manifest = Reflect.get(window, "__clipManifest") as
    | { scenes?: Array<Timed & { id: string }>; clips?: Array<Timed & { compositionId?: string }> }
    | undefined;
  const hosts = Array.from(
    document.querySelectorAll("[data-composition-file][data-composition-id]"),
  );
  const idOf = (host: Element) => host.getAttribute("data-composition-id") ?? "";
  const hostAround = (element: Element) =>
    hosts.indexOf(
      element.parentElement?.closest("[data-composition-file][data-composition-id]") ?? element,
    );
  // The timeline lists copies that share an id in document order, as the query does. Captions are clips only.
  const windowOf = (host: Element): Timed | undefined => {
    const id = idOf(host);
    const copies = hosts.filter((other) => idOf(other) === id);
    const scenes = (manifest?.scenes ?? []).filter((scene) => scene.id === id);
    const clips = (manifest?.clips ?? []).filter((clip) => clip.compositionId === id);
    const windows = [scenes, clips].find((list) => list.length === copies.length);
    return windows?.[copies.indexOf(host)];
  };
  return hosts.map((host, index) => {
    const { start, duration } = windowOf(host) ?? { start: 0, duration: 0 };
    const root = Array.from(host.querySelectorAll("[data-hf-inner-root]")).find(
      (inner) => hostAround(inner) === index,
    );
    const authoredRootId = (root ?? host).getAttribute("data-hf-authored-id");
    const parent = hostAround(host);
    return {
      file: host.getAttribute("data-composition-file") ?? "",
      compositionId: idOf(host),
      authoredId: host.getAttribute("data-hf-original-composition-id") ?? idOf(host),
      ...(authoredRootId ? { authoredRootId } : {}),
      start,
      end: start + duration,
      parent: parent === index ? -1 : parent,
      attributes: {
        "data-playback-start": host.getAttribute("data-playback-start"),
        "data-media-start": host.getAttribute("data-media-start"),
      },
    };
  });
}

/** Cuts each mount to the mounts around it, since a scene shows only while they do. */
export function mountedScenes(mounts: MountInPage[]): MountedScene[] {
  const scenes: MountedScene[] = [];
  for (const { attributes, parent, compositionId, ...mount } of mounts) {
    const around = scenes[parent];
    const own = `[data-composition-id="${escapeCssString(compositionId)}"]`;
    const start = Math.max(mount.start, around?.start ?? 0);
    const inPoint = hostInPointSeconds({ getAttribute: (name) => attributes[name] ?? null });
    scenes.push({
      ...mount,
      file: mount.file.replace(/[?#].*$/, "").replace(/^\.\//, ""),
      selector: around ? `${around.selector} ${own}` : own,
      start,
      end: Math.min(mount.end, around?.end ?? Infinity),
      trimmed: inPoint > 0 || start > mount.start,
    });
  }
  return scenes.filter((scene) => scene.end > scene.start);
}
