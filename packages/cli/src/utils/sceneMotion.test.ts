// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import type { MotionAssertion } from "./motionSpec.js";
import {
  filmMotionSpecs,
  inSceneTerms,
  mountedScenes,
  mountsInPage,
  sceneMotionStatus,
  type MountedScene,
  type SceneMotionSpec,
} from "./sceneMotion.js";

const HOST = '[data-composition-id="scene-b"]';

function mounted(overrides: Partial<MountedScene> = {}): MountedScene {
  return {
    file: "compositions/scene-b.html",
    selector: HOST,
    authoredId: "scene-b",
    start: 3,
    end: 6,
    trimmed: false,
    ...overrides,
  };
}

function sidecar(assertions: MotionAssertion[], duration?: number): SceneMotionSpec {
  return {
    path: "/project/compositions/scene-b.motion.json",
    file: "compositions/scene-b.motion.json",
    parsed: { ok: true, spec: { assertions, ...(duration ? { duration } : {}) } },
  };
}

async function inFilm(assertion: MotionAssertion, scene = mounted()) {
  const [film] = await filmMotionSpecs([sidecar([assertion])], [scene]);
  return film?.assertions[0];
}

describe("filmMotionSpecs", () => {
  it("moves assertion times to the scene's place in the film", async () => {
    expect(await inFilm({ kind: "appearsBy", selector: "#x", bySec: 0.5 })).toEqual({
      kind: "appearsBy",
      selector: `${HOST} #x`,
      bySec: 3.5,
    });
    expect(
      await inFilm({ kind: "visibleDuring", selector: "#x", fromSec: 1, toSec: 2 }),
    ).toMatchObject({
      fromSec: 4,
      toSec: 5,
    });
  });

  it("does not put a deadline a rounding error before its sample", async () => {
    const scene = mounted({ start: 4.35, end: 6 });
    expect(4.35 + 0.1).toBeLessThan(4.45);
    expect(await inFilm({ kind: "appearsBy", selector: "#x", bySec: 0.1 }, scene)).toMatchObject({
      bySec: 4.45,
    });
  });

  it("scopes every selector of a list, the file's own id and its own root id", async () => {
    const scene = mounted({
      selector: '[data-composition-id="scene-b__hf2"]',
      authoredRootId: "root",
    });
    const selectorFor = (selector: string) => inFilm({ kind: "staysInFrame", selector }, scene);
    const copy = scene.selector;
    expect(await selectorFor(".a, .b")).toMatchObject({ selector: `${copy} .a, ${copy} .b` });
    expect(await selectorFor(`${HOST} .a`)).toMatchObject({ selector: `${copy} .a` });
    expect(await selectorFor("#root .a")).toMatchObject({
      selector: `${copy} [data-hf-authored-id="root"] .a`,
    });
  });

  it("limits whole-composition liveness to the scene", async () => {
    expect(await inFilm({ kind: "keepsMoving", maxStaticSec: 1 })).toEqual({
      kind: "keepsMoving",
      withinSelector: HOST,
      maxStaticSec: 1,
    });
  });

  it("checks each copy of a scene in its own window, and none that starts partway", async () => {
    const spec = sidecar([{ kind: "appearsBy", selector: "#x", bySec: 1 }], 2);
    const scenes = [
      mounted(),
      mounted({ start: 8, end: 9 }),
      mounted({ start: 10, end: 12, trimmed: true }),
      mounted({ file: "compositions/other.html" }),
    ];
    expect((await filmMotionSpecs([spec], scenes)).map(({ start, end }) => [start, end])).toEqual([
      [3, 5],
      [8, 9],
    ]);
  });
});

it("tells a mounted sidecar from one that cannot be checked", () => {
  const spec = sidecar([{ kind: "staysInFrame", selector: "#x" }]);
  const trimmed = mounted({ trimmed: true });
  expect(sceneMotionStatus(spec, [trimmed, mounted()])).toBe("mounted");
  expect(sceneMotionStatus(spec, [trimmed])).toBe("trimmed");
  expect(sceneMotionStatus(spec, [])).toBe("unmounted");
});

it("reports the sidecar's own selector, its file and its clock", async () => {
  const [film] = await filmMotionSpecs(
    [sidecar([{ kind: "appearsBy", selector: "#x", bySec: 1 }, { kind: "keepsMoving" }])],
    [mounted()],
  );
  if (!film) throw new Error("expected a film spec");
  const issue = { sourceFile: "index.html", time: 0 };
  expect(
    inSceneTerms(
      { ...issue, code: "motion_selector_missing", message: `${HOST} #x matched no element` },
      film,
    ),
  ).toEqual({
    code: "motion_selector_missing",
    sourceFile: "compositions/scene-b.html",
    time: 3,
    message: "#x matched no element (film time; compositions/scene-b.motion.json counts from 3s)",
  });
  expect(
    inSceneTerms(
      { ...issue, time: 4, code: "motion_frozen", message: `nothing moves within ${HOST}` },
      film,
    ),
  ).toMatchObject({
    time: 4,
    message: expect.stringMatching(/^nothing moves within compositions\/scene-b\.html \(/),
  });
});

describe("mounted scenes in the page", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    Reflect.deleteProperty(window, "__clipManifest");
  });

  function read(html: string, manifest: object): MountedScene[] {
    document.body.innerHTML = `<div data-composition-id="main">${html}</div>`;
    Reflect.set(window, "__clipManifest", manifest);
    return mountedScenes(mountsInPage());
  }

  const copy = (id: string) => `<div data-composition-id="${id}"
      data-hf-original-composition-id="outer" data-composition-file="./compositions/outer.html?v=1">
    <div data-hf-inner-root="true" data-hf-authored-id="root">
      <div data-composition-id="inner" data-composition-file="compositions/inner.html"></div>
    </div></div>`;

  it("tells apart copies of a nested scene that share an id", () => {
    const scenes = read(copy("outer__hf1") + copy("outer__hf2"), {
      scenes: [
        { id: "outer__hf1", start: 0, duration: 3 },
        { id: "inner", start: 1, duration: 4 },
        { id: "outer__hf2", start: 3, duration: 3 },
        { id: "inner", start: 4, duration: 1 },
      ],
    });
    expect(scenes).toMatchObject([
      { file: "compositions/outer.html", authoredId: "outer", authoredRootId: "root" },
      { file: "compositions/inner.html", start: 1, end: 3, trimmed: false },
      { selector: '[data-composition-id="outer__hf2"]', start: 3, end: 6 },
      { start: 4, end: 5 },
    ]);
    expect(scenes[1]).not.toHaveProperty("authoredRootId");
    expect(scenes.map((scene) => document.querySelectorAll(scene.selector).length)).toEqual([
      1, 1, 1, 1,
    ]);
  });

  it("reads captions from the clips, and marks a scene with an in-point as trimmed", () => {
    const host = (id: string, attributes = "") =>
      `<div data-composition-id="${id}" data-composition-file="${id}.html" ${attributes}></div>`;
    const scenes = read(
      host("captions") + host("late", 'data-playback-start="1"') + host("untimed"),
      {
        scenes: [{ id: "late", start: 2, duration: 2 }],
        clips: [{ compositionId: "captions", start: 1, duration: 3 }],
      },
    );
    expect(scenes).toMatchObject([
      { file: "captions.html", start: 1, end: 4, trimmed: false },
      { file: "late.html", start: 2, end: 4, trimmed: true },
    ]);
  });
});
