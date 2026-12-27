import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readMoverFrames, shutterTimes } from "./frames";
import { type Affine, IDENTITY, createPoseReader, multiply, translate } from "./pose";

/** Fixed layout for jsdom: an element's offset box and its client rect. */
function laidOut(el: HTMLElement, w: number, h: number, rect: [number, number, number, number]) {
  Object.defineProperty(el, "offsetWidth", { value: w, configurable: true });
  Object.defineProperty(el, "offsetHeight", { value: h, configurable: true });
  const [left, top, right, bottom] = rect;
  el.getBoundingClientRect = () =>
    ({ left, top, right, bottom, width: right - left, height: bottom - top }) as DOMRect;
}

const stubReader = (pose: () => Affine): ReturnType<typeof createPoseReader> => ({
  pose,
  reset: () => {},
  newFrame: () => {},
});

const rect = ([left, top, right, bottom]: [number, number, number, number]) =>
  ({ left, top, right, bottom, width: right - left, height: bottom - top }) as DOMRect;

/** jsdom has no Range rects: the text inside a node measures as `of(node)`. */
function textRects(of: (node: Node) => [number, number, number, number]) {
  let node: Node | null = null;
  const proto = Range.prototype as unknown as Record<string, unknown>;
  proto.selectNodeContents = (n: Node) => {
    node = n;
  };
  proto.getBoundingClientRect = () => rect(node ? of(node) : [0, 0, 0, 0]);
}

function read(mover: HTMLElement, scene: HTMLElement, pose: Affine) {
  return readMoverFrames({
    movers: [mover],
    reader: stubReader(() => pose),
    seek: () => {},
    t: 0.5,
    fps: 30,
    reads: 2,
    shutterSeconds: 1 / 45,
    taps: 4,
    frameW: 1920,
    frameH: 1080,
    scene,
  }).frames[0];
}

const RANGE_STUBS = ["selectNodeContents", "getBoundingClientRect"];
const realRange = RANGE_STUBS.map(
  (k) => (Range.prototype as unknown as Record<string, unknown>)[k],
);

describe("readMoverFrames", () => {
  beforeEach(() => textRects(() => [0, 0, 0, 0]));
  afterEach(() => {
    RANGE_STUBS.forEach((k, i) => {
      (Range.prototype as unknown as Record<string, unknown>)[k] = realRange[i];
    });
    document.body.innerHTML = "";
  });

  // A wordmark in a 540 px box whose one-line text runs to 1528 px: the box is the layout, the
  // text is the picture. Cropping to the box drew "HyperFra" for "HyperFrames Studio".
  it("sizes the redraw to content that overflows the mover's box", () => {
    const scene = document.createElement("div");
    const brand = document.createElement("div");
    const word = document.createElement("div");
    brand.append(word);
    scene.append(brand);
    document.body.append(scene);
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(brand, 540, 240, [100, 50, 640, 290]);
    laidOut(word, 1528, 240, [100, 50, 1628, 290]);
    const pose = translate(IDENTITY, 100, 50);
    const reader = stubReader(() => pose);
    let x = 0;
    const { frames } = readMoverFrames({
      movers: [brand],
      reader,
      seek: (t) => {
        x = t;
      },
      t: 0.5,
      fps: 30,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    });
    expect(x).toBe(0.5);
    expect(frames[0]?.w).toBeGreaterThanOrEqual(1528);
    expect(frames[0]?.h).toBeGreaterThanOrEqual(240);
  });

  it("keeps the box as it is when its content stays inside", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    const child = document.createElement("span");
    box.append(child);
    scene.append(box);
    document.body.append(scene);
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 100, [10, 10, 210, 110]);
    laidOut(child, 50, 20, [20, 20, 70, 40]);
    const pose = translate(IDENTITY, 10, 10);
    const { frames } = readMoverFrames({
      movers: [box],
      reader: stubReader(() => pose),
      seek: () => {},
      t: 0.5,
      fps: 30,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    });
    expect(frames[0]).toMatchObject({ w: 200, h: 100, now: pose });
  });
  // A block child is as wide as the mover however long its text: only the text's own rects show it.
  it("sizes the redraw to text that overflows a block child", () => {
    const scene = document.createElement("div");
    const brand = document.createElement("div");
    const word = document.createElement("div");
    word.textContent = "HyperFrames Studio";
    brand.append(word);
    scene.append(brand);
    document.body.append(scene);
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(brand, 540, 110, [100, 50, 640, 160]);
    laidOut(word, 540, 110, [100, 50, 640, 160]);
    textRects(() => [100, 50, 981, 160]);
    expect(read(brand, scene, translate(IDENTITY, 100, 50))?.w).toBe(881);
  });

  // Upright client rects of a rotated mover's children cover its corners, not its content.
  it("keeps a rotated mover's box when its content stays inside", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    const fill = document.createElement("div");
    box.append(fill);
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const upright: [number, number, number, number] = [1059, 600, 1341, 883];
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, upright);
    laidOut(fill, 200, 200, upright);
    textRects(() => upright);
    const frame = read(box, scene, { a: c, b: c, c: -c, d: c, e: 1200, f: 600 });
    expect(frame).toMatchObject({ w: 200, h: 200 });
  });

  // Its unrotated text at local y 90-110 runs to x 260; rotated, that lands in the upright rect's corner.
  it("sizes a rotated mover's redraw to text that overflows it", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    box.setAttribute("style", "transform: rotate(45deg)");
    box.textContent = "HyperFrames";
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const rotated: Affine = { a: c, b: c, c: -c, d: c, e: 1200, f: 600 };
    const unrotated = translate(IDENTITY, 1100, 600);
    const off = () => box.getAttribute("style")?.includes("transform: none") ?? false;
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, [0, 0, 0, 0]);
    box.getBoundingClientRect = () => rect(off() ? [1100, 600, 1300, 800] : [1059, 600, 1341, 883]);
    textRects(() => (off() ? [1100, 690, 1360, 710] : [1122, 663, 1320, 862]));
    const frame = readMoverFrames({
      movers: [box],
      reader: stubReader(() => (off() ? unrotated : rotated)),
      seek: () => {},
      t: 0.5,
      fps: 30,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    }).frames[0];
    expect(frame).toMatchObject({ w: 260, h: 200 });
    expect(box.getAttribute("style")).toBe("transform: rotate(45deg)");
  });

  // transform: none alone would move an absolute child to an outer containing block while measured.
  it("keeps a rotated mover the containing block while it is measured", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    const tag = document.createElement("div");
    box.setAttribute("style", "transform: rotate(45deg)");
    box.append(tag);
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const held = () => box.getAttribute("style")?.includes("will-change: transform") ?? false;
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, [1100, 600, 1300, 800]);
    laidOut(tag, 100, 20, [0, 0, 0, 0]);
    tag.getBoundingClientRect = () => rect(held() ? [1400, 690, 1500, 710] : [300, 90, 400, 110]);
    const rotated: Affine = { a: c, b: c, c: -c, d: c, e: 1200, f: 600 };
    const unrotated = translate(IDENTITY, 1100, 600);
    const off = () => box.getAttribute("style")?.includes("transform: none") ?? false;
    const frame = readMoverFrames({
      movers: [box],
      reader: stubReader(() => (off() ? unrotated : rotated)),
      seek: () => {},
      t: 0.5,
      fps: 30,
      reads: 2,
      shutterSeconds: 1 / 45,
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    }).frames[0];
    expect(frame).toMatchObject({ w: 400, h: 200, origin: [0, 0] });
  });

  it("leaves a mover turned only by an ancestor untouched", () => {
    const scene = document.createElement("div");
    const box = document.createElement("div");
    scene.append(box);
    document.body.append(scene);
    const c = Math.SQRT1_2;
    const styles: Array<string | null> = [];
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(box, 200, 200, [1059, 600, 1341, 883]);
    const measure = box.getBoundingClientRect;
    box.getBoundingClientRect = () => {
      styles.push(box.getAttribute("style"));
      return measure();
    };
    read(box, scene, { a: c, b: c, c: -c, d: c, e: 1200, f: 600 });
    expect(styles.length).toBeGreaterThan(0);
    expect(styles.every((s) => s === null)).toBe(true);
  });
});

describe("readMoverFrames with one mover inside another", () => {
  beforeEach(() => textRects(() => [0, 0, 0, 0]));
  afterEach(() => {
    RANGE_STUBS.forEach((k, i) => {
      (Range.prototype as unknown as Record<string, unknown>)[k] = realRange[i];
    });
  });

  /** Ids blurred at 1 s; `card` and the `strip` inside it are posed per time by `poses`. */
  function blurredAt1s(
    poses: { card: (t: number) => Affine; strip: (t: number) => Affine },
    shutterDeg = 240,
  ) {
    const scene = document.createElement("div");
    const card = scene.appendChild(document.createElement("div"));
    const strip = card.appendChild(document.createElement("div"));
    card.id = "card";
    strip.id = "strip";
    laidOut(scene, 1920, 1080, [0, 0, 1920, 1080]);
    laidOut(card, 400, 300, [0, 0, 400, 300]);
    laidOut(strip, 200, 100, [0, 0, 200, 100]);
    let now = 0;
    const { els, frames } = readMoverFrames({
      movers: [card, strip],
      reader: {
        ...stubReader(() => IDENTITY),
        pose: (el) => (el === card ? poses.card(now) : multiply(poses.card(now), poses.strip(now))),
      },
      seek: (t) => {
        now = t;
      },
      t: 1,
      fps: 30,
      reads: 8,
      ...shutterTimes(shutterDeg, null, 30),
      taps: 4,
      frameW: 1920,
      frameH: 1080,
      scene,
    });
    return { ids: els.map((el) => el.id), frames };
  }
  // Px per frame at 30 fps.
  const sliding = (speed: number) => (t: number) => translate(IDENTITY, speed * 30 * (t - 1), 0);
  const held = () => IDENTITY;

  it("blurs the strip along its own path while the card holds", () => {
    const { ids, frames } = blurredAt1s({ card: held, strip: sliding(30) });
    expect(ids).toEqual(["strip"]);
    expect(frames).toHaveLength(1);
    const xs = frames[0]?.taps.map((m) => m.e) ?? [];
    // 240 degrees of 30 px/frame is 20 px; four taps sit in the middle of its quarters.
    expect((xs[3] ?? 0) - (xs[0] ?? 0)).toBeCloseTo(15, 5);
  });

  it("blurs only the card while it slides, whatever the strip does", () => {
    expect(blurredAt1s({ card: sliding(30), strip: sliding(-30) }).ids).toEqual(["card"]);
    expect(blurredAt1s({ card: sliding(30), strip: held }).ids).toEqual(["card"]);
  });

  it("lets the strip blur in a card that only drifts, at any shutter angle", () => {
    for (const shutter of [90, 240, 720])
      expect(blurredAt1s({ card: sliding(1), strip: sliding(30) }, shutter).ids).toEqual(["strip"]);
  });

  it("does not take a slow turn of the card for a move of the strip in it", () => {
    const turn = (t: number): Affine => {
      const a = 0.004 * 30 * (t - 1);
      return { a: Math.cos(a), b: Math.sin(a), c: -Math.sin(a), d: Math.cos(a), e: 0, f: 0 };
    };
    // 1000 px from the pivot the strip crosses 4 px a frame, all of it the card's turn.
    const far = () => translate(IDENTITY, 1000, 0);
    expect(blurredAt1s({ card: turn, strip: far }).ids).toEqual(["card"]);
  });

  it("leaves the blur with a card scaled to nothing during the shutter", () => {
    const flat = (t: number): Affine => ({ ...IDENTITY, a: t < 1 ? 0 : 0.001, d: 0 });
    expect(blurredAt1s({ card: flat, strip: sliding(30) }).ids).toEqual(["card"]);
  });
});

/** The times a frame's pose reads land on, for a shutter of `shutterDeg` at 30 fps. */
function readTimes(t: number, shutterDeg: number, phaseDeg: number | null, reads = 8): number[] {
  const scene = document.createElement("div");
  const mover = scene.appendChild(document.createElement("div"));
  const times: number[] = [];
  readMoverFrames({
    movers: [mover],
    reader: createPoseReader(scene, new Set()),
    seek: (at) => times.push(at),
    restore: () => undefined,
    t,
    fps: 30,
    reads,
    ...shutterTimes(shutterDeg, phaseDeg, 30),
    taps: 4,
    frameW: 100,
    frameH: 100,
  });
  return times;
}

describe("shutter phase", () => {
  it("reads exactly the times a centred shutter always read when no phase is set", () => {
    const shutter = 240 / 360 / 30;
    const expected = Array.from({ length: 8 }, (_, j) => 2 - shutter / 2 + (j / 7) * shutter);
    expect(readTimes(2, 240, null)).toEqual(expected);
  });

  it("opens at the frame at phase 0 and stays open for the shutter", () => {
    const times = readTimes(2, 180, 0);
    expect(times[0]).toBe(2);
    expect(times[times.length - 1]).toBeCloseTo(2 + 1 / 60, 10);
  });

  it("opens one whole frame late at phase 360", () => {
    expect(readTimes(2, 299, 360)[0]).toBeCloseTo(2 + 1 / 30, 10);
  });

  it("matches the centred shutter when the phase is minus half the angle", () => {
    expect(readTimes(2, 180, -90)).toEqual(readTimes(2, 180, null));
  });

  it("still never reads before the start of the timeline", () => {
    expect(readTimes(0, 180, -180)[0]).toBe(0);
  });
});
