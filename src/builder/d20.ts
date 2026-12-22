import { EPS, PMF, pmfCache } from "../";
import { d20PmfFromCdf } from "./prob";
import type { RollType } from "./types";

const cacheKeyMap: Record<string, string> = {
  "flat-flat": "d20",
  "flat-reroll": "hd20",
  "advantage-flat": "d20 > d20",
  "advantage-reroll": "hd20 > hd20",
  "disadvantage-flat": "d20 < d20",
  "disadvantage-reroll": "hd20 < hd20",
  "elven accuracy-flat": "d20 > d20 > d20",
  "elven accuracy-reroll": "hd20 > hd20 > hd20",
};

/** Lift a single d20 PMF into advantage, disadvantage, or elven (triple-advantage). */
export function d20RollPMF(
  rollType: RollType | undefined,
  rerollOne: boolean = false,
): PMF {
  rollType = rollType || "flat";
  const cacheKeyLookup = `${rollType}-${rerollOne ? "reroll" : "flat"}`;
  const cacheKey = cacheKeyMap[cacheKeyLookup];
  if (!cacheKey) {
    throw new Error(`Invalid roll type: ${rollType}`);
  }

  const cached = pmfCache.get(cacheKey);
  if (cached) return cached;

  const base = d20PMF(rerollOne);
  if (!rollType || rollType === "flat") {
    pmfCache.set(cacheKey, base);
    return base;
  }
  if (rerollOne) {
    const lifted = liftWithOneReroll(20, 1, 0, rollType, 0);
    pmfCache.set(cacheKey, lifted);
    return lifted;
  }

  const p: number[] = new Array(21).fill(0); // indices 1..20
  for (const [r, rec] of base) {
    const pr = typeof rec === "number" ? rec : rec.p;
    if (r >= 1 && r <= 20) p[r] = pr;
  }
  const F: number[] = new Array(21).fill(0);
  for (let k = 1; k <= 20; k++) F[k] = F[k - 1] + p[k];

  const eps = 0;
  let result = base;
  if (rollType === "advantage") {
    result = d20PmfFromCdf((k) => Math.pow(F[k], 2), eps);
  } else if (rollType === "elven accuracy") {
    result = d20PmfFromCdf((k) => Math.pow(F[k], 3), eps);
  } else if (rollType === "disadvantage") {
    result = d20PmfFromCdf((k) => 1 - Math.pow(1 - F[k], 2), eps);
  }

  pmfCache.set(cacheKey, result);
  return result;
}

export function d20PMF(rerollOne: boolean): PMF {
  const cacheKey = `flat-${rerollOne ? "reroll" : "flat"}`;
  const cached = pmfCache.get(cacheKey);
  if (cached) return cached;

  const m = new Map<number, number>();
  const base = 1 / 20;
  const rerollShare = base * base;
  if (!rerollOne) {
    for (let r = 1; r <= 20; r++) {
      m.set(r, base);
    }
  } else {
    for (let r = 1; r <= 20; r++) {
      m.set(r, (r === 1 ? 0 : base) + rerollShare);
    }
  }
  const result = PMF.fromMap(m, EPS);
  pmfCache.set(cacheKey, result);
  return result;
}

/**
 * A d20 rolled with advantage, disadvantage or elven accuracy whose faces `1..reroll` may be
 * rerolled once, with ONE die rerolled, not each. PHB 2014 p.173: "When you have advantage or
 * disadvantage and something in the game, such as the halfling's Lucky trait, lets you reroll or
 * replace the d20, you can reroll or replace only one of the dice. You choose which one." XPHB:
 * "you can reroll or replace only one die, not both." The die rerolled is the lowest one showing a
 * rerollable face (the best choice for every roll type), and the new roll is kept. `minimum`
 * floors each die after any reroll, as {@link resolveSingleDie} does.
 */
export function liftWithOneReroll(
  sides: number,
  reroll: number,
  minimum: number,
  rollType: Exclude<RollType, "flat">,
  eps: number = EPS,
): PMF {
  const s = Math.max(1, Math.floor(sides));
  const k = Math.min(Math.max(0, Math.floor(reroll)), s);
  const floor = (face: number) => Math.max(face, minimum);
  const count = rollType === "elven accuracy" ? 3 : 2;
  const best = rollType === "disadvantage" ? Math.min : Math.max;
  const out = new Map<number, number>();
  const add = (value: number, p: number) =>
    out.set(value, (out.get(value) ?? 0) + p);
  const tupleP = Math.pow(1 / s, count);
  const faces: number[] = new Array(count).fill(1);
  for (;;) {
    const lowest = Math.min(...faces);
    if (lowest <= k) {
      const rest = [...faces];
      rest.splice(rest.indexOf(lowest), 1);
      const kept = best(...rest.map(floor));
      for (let face = 1; face <= s; face++)
        add(best(kept, floor(face)), tupleP / s);
    } else {
      add(best(...faces.map(floor)), tupleP);
    }
    let i = 0;
    while (i < count && faces[i] === s) faces[i++] = 1;
    if (i === count) break;
    faces[i]++;
  }
  return PMF.fromMap(out, eps);
}
