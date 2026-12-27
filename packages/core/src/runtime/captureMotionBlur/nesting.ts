import type { Mover } from "./mover";

/** Under this speed (px per frame) a smear is invisible, so the element stays sharp. */
export const MIN_SPEED = 2;

/** Layout offsets are whole px, so a slow `left` drift can read as a step this long. */
const MIN_SMEAR = 1.5;

function enclosingNearestFirst(el: Mover, set: ReadonlySet<Element>): Element[] {
  const out: Element[] = [];
  for (let n = el.parentElement; n; n = n.parentElement) if (set.has(n)) out.push(n);
  return out;
}

/** Scan steps (a frame or longer) that a 720 degree shutter at phase 360 reaches from its frame. */
const SHUTTER_REACH = 3;

export interface Turns {
  movers: Mover[];
  moversNear: (step: number) => Mover[];
}

/** A nested mover's turns are the steps where it is fast and every mover around it is not. */
export function scheduleTurns(
  candidates: readonly Mover[],
  fastAt: ReadonlyArray<ReadonlySet<Element>>,
): Turns {
  const all = new Set<Element>(candidates);
  const nestedTurns = new Map<Mover, Set<number>>();
  for (const el of candidates) {
    const outers = enclosingNearestFirst(el, all);
    if (outers.length === 0) continue;
    const turns = new Set<number>();
    fastAt.forEach((fast, step) => {
      if (fast.has(el) && !outers.some((outer) => fast.has(outer))) turns.add(step);
    });
    nestedTurns.set(el, turns);
  }
  const movers = candidates.filter((el) => nestedTurns.get(el)?.size !== 0);
  const moversNear = (step: number): Mover[] => {
    const first = Math.floor(step) - SHUTTER_REACH;
    const near = Array.from({ length: 2 * SHUTTER_REACH + 2 }, (_, k) => first + k);
    return movers.filter((el) => {
      const turns = nestedTurns.get(el);
      return !turns || near.some((k) => turns.has(k));
    });
  };
  return { movers, moversNear };
}

export const visibleSmear = (openFrames: number): number =>
  Math.max(MIN_SMEAR, MIN_SPEED * openFrames);

/** Of nested movers, only the outermost that moves on its own, its outer mover held still, blurs. */
export function moversOfFrame(
  movers: readonly Mover[],
  ownSmear: (el: Mover, outer: Mover | null) => number,
  visible: number,
): Mover[] {
  const all = new Set<Element>(movers);
  const inside = new Map<Element | undefined, Mover[]>();
  for (const el of movers) {
    const outer = enclosingNearestFirst(el, all)[0];
    inside.set(outer, [...(inside.get(outer) ?? []), el]);
  }
  const moving = (el: Mover, outer: Mover | null): Mover[] =>
    ownSmear(el, outer) >= visible
      ? [el]
      : (inside.get(el) ?? []).flatMap((inner) => moving(inner, el));
  return (inside.get(undefined) ?? []).flatMap((el) => {
    const picked = inside.has(el) ? moving(el, null) : [];
    return picked.length > 0 ? picked : [el];
  });
}
