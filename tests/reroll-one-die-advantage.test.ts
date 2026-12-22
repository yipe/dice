import { describe, expect, it } from "vitest";
import { d20 } from "../src/builder/factory";
import { pmfFromRollBuilder } from "../src/builder/ast";
import type { Rng } from "../src/common/rng";

/** rng whose die() answers come from a queue (in order). */
const dice = (faces: number[]): Rng => ({
  die: (sides) => {
    const f = faces.shift();
    if (f === undefined || f > sides)
      throw new Error(`bad script ${f} for d${sides}`);
    return f;
  },
  chance: () => {
    throw new Error("chance() not expected");
  },
});

/**
 * PHB 2014 p.173: "When you have advantage or disadvantage and something in the game, such as the
 * halfling's Lucky trait, lets you reroll or replace the d20, you can reroll or replace only one of
 * the dice." XPHB: "you can reroll or replace only one die, not both." A builder's reroll beside a
 * roll type rerolls one die: the lowest showing a rerollable face.
 */
describe("a d20 reroll beside advantage or disadvantage rerolls one die", () => {
  it("advantage: a natural 1 needs two 1s and a rerolled 1", () => {
    const pmf = pmfFromRollBuilder(d20.reroll(1).withAdvantage());
    expect(pmf.pAt(1)).toBeCloseTo(1 / 8000, 15);
    expect(pmf.mean()).toBeCloseTo(14.13375, 9);
  });

  it("disadvantage: two 1s keep a 1 whatever the reroll shows", () => {
    const pmf = pmfFromRollBuilder(d20.reroll(1).withDisadvantage());
    // One 1 and the other die above it: the 1 is rerolled (2 × 19/400 × 1/20); two 1s stay a 1 (1/400).
    expect(pmf.pAt(1)).toBeCloseTo((2 * 19) / 400 / 20 + 1 / 400, 15);
    expect(pmf.mean()).toBeCloseTo(7.7925, 9);
  });

  it("elven accuracy rerolls one of the three dice", () => {
    const pmf = pmfFromRollBuilder(d20.reroll(1).withElvenAccuracy());
    expect(pmf.pAt(1)).toBeCloseTo(1 / 160000, 15);
    expect(pmf.mean()).toBeCloseTo(15.713125, 9);
  });

  it("a flat roll keeps the single-die reroll", () => {
    const pmf = pmfFromRollBuilder(d20.reroll(1));
    expect(pmf.pAt(1)).toBeCloseTo(1 / 400, 15);
  });

  it("a minimum still floors each die after the reroll", () => {
    const pmf = pmfFromRollBuilder(d20.reroll(1).minimum(10).withAdvantage());
    expect(Math.min(...pmf.support())).toBe(10);
    expect([...pmf.support()].reduce((p, k) => p + pmf.pAt(k), 0)).toBeCloseTo(
      1,
      12,
    );
  });

  it("sampling rerolls one die: the lowest showing a 1", () => {
    // Faces 1 and 20, then the reroll of the 1 shows 1 again: one reroll, and the 1 stays.
    const adv = d20
      .reroll(1)
      .withAdvantage()
      .sample(dice([1, 20, 1, 20]));
    expect(adv.total).toBe(20);
    expect(adv.dice.filter((x) => x.reroll)).toHaveLength(1);
    expect(
      d20
        .reroll(1)
        .withDisadvantage()
        .sample(dice([1, 20, 1, 20])).total,
    ).toBe(1);
  });

  it("sampling with two 1s rerolls one and keeps the other", () => {
    expect(
      d20
        .reroll(1)
        .withDisadvantage()
        .sample(dice([1, 1, 20])).total,
    ).toBe(1);
    expect(
      d20
        .reroll(1)
        .withAdvantage()
        .sample(dice([1, 1, 20])).total,
    ).toBe(20);
  });
});
