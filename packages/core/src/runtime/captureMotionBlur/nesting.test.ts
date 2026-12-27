import { describe, expect, it } from "vitest";
import type { Mover } from "./mover";
import { moversOfFrame, scheduleTurns, visibleSmear } from "./nesting";

/** card > list > (row, chip), and a badge beside the card. */
function nested() {
  const make = (id: string): HTMLElement => Object.assign(document.createElement("div"), { id });
  const card = make("card");
  const list = make("list");
  const row = make("row");
  const chip = make("chip");
  const badge = make("badge");
  // A plain wrapper between two movers: nesting is by ancestry, not by parent.
  const wrapper = document.createElement("div");
  card.append(wrapper);
  wrapper.append(list);
  list.append(row, chip);
  document.createElement("div").append(card, badge);
  return { card, list, row, chip, badge, all: [card, list, row, chip, badge] };
}

describe("scheduleTurns", () => {
  it("keeps an inner mover that is fast while every mover around it holds", () => {
    const { card, list, row, all } = nested();
    const steps = [new Set([card]), new Set([list, row]), new Set([row])];
    const { movers } = scheduleTurns(all, steps);
    expect(movers.map((el) => el.id)).toEqual(["card", "list", "row", "badge"]);
  });

  it("leaves out an inner mover that only ever moves along with an outer one", () => {
    const { card, list, row } = nested();
    const steps = [new Set([card, row]), new Set([list, row])];
    expect(scheduleTurns([card, list, row], steps).movers).toEqual([card, list]);
  });

  it("offers a nested mover only around its turns, and an outermost one always", () => {
    const { card, list } = nested();
    const steps = Array.from({ length: 41 }, (_, k) => new Set(k === 20 ? [list] : [card]));
    const { moversNear } = scheduleTurns([card, list], steps);
    for (const step of [0, 10, 15.9, 24.1, 40]) expect(moversNear(step)).toEqual([card]);
    // Three frames either side: as far as a 720 degree shutter at phase 360 can reach.
    for (const step of [17, 19.5, 20, 23]) expect(moversNear(step)).toEqual([card, list]);
  });
});

describe("moversOfFrame", () => {
  const pick = (movers: HTMLElement[], smears: Map<Mover, number>) =>
    moversOfFrame(movers, (el) => smears.get(el) ?? 0, 2).map((el) => el.id);

  it("gives a moving outer mover the whole subtree", () => {
    const { card, list, all } = nested();
    const smears = new Map<Mover, number>([
      [card, 2],
      [list, 90],
    ]);
    expect(pick(all, smears)).toEqual(["card", "badge"]);
  });

  it("hands a held mover's blur to every outermost mover inside it", () => {
    const { card, list, row, chip, all } = nested();
    expect(pick(all, new Map<Mover, number>([[list, 9]]))).toEqual(["list", "badge"]);
    const deep = new Map<Mover, number>([
      [card, 1.9],
      [row, 9],
      [chip, 5],
    ]);
    expect(pick(all, deep)).toEqual(["row", "chip", "badge"]);
  });

  it("keeps the outer mover on a frame where nothing inside it moves either", () => {
    const { all } = nested();
    expect(pick(all, new Map())).toEqual(["card", "badge"]);
  });

  it("measures an inner mover against the nearest mover around it, and a lone one not at all", () => {
    const { card, list, row, badge } = nested();
    const asked: string[] = [];
    moversOfFrame(
      [card, list, row, badge],
      (el, outer) => {
        asked.push(`${el.id} in ${outer?.id ?? "scene"}`);
        return 0;
      },
      2,
    );
    expect(asked).toEqual(["card in scene", "list in card", "row in list"]);
  });
});

describe("visibleSmear", () => {
  it("is 2 px per frame of open shutter, and never short enough for a rounded offset to reach", () => {
    expect(visibleSmear(2)).toBe(4);
    expect(visibleSmear(0.25)).toBeGreaterThan(Math.SQRT2);
  });
});
