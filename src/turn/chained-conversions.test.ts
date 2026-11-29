import { describe, expect, it, vi } from "vitest";
import { d8, d20, flat, roll, turn, Turn, TurnSpecError } from "../builder";
import type { SubstituteSpec, TurnSpec } from "../builder";
import type { Rng } from "../common/rng";

// Sampling runs: slow under machine load.
vi.setConfig({ testTimeout: 60_000 });

type Mode = "miss" | "hit" | "crit";
const MODES: Mode[] = ["miss", "hit", "crit"];

/** P(miss/hit/crit) for `d20 + bonus` against AC 15, crit on a natural 20 only. */
function odds(bonus: number): Record<Mode, number> {
  const out: Record<Mode, number> = { miss: 0, hit: 0, crit: 0 };
  for (let r = 1; r <= 20; r++) out[r === 20 ? "crit" : r === 1 || r + bonus < 15 ? "miss" : "hit"] += 1 / 20;
  return out;
}

// Flat damage, one digit per row, so a total says exactly which rows landed; a Sneak Attack-like rider adds 1000.
const ROWS = [
  { id: "a", bonus: 6, damage: 1 },
  { id: "b", bonus: 6, damage: 10 },
  { id: "c", bonus: 4, damage: 100 },
];
const SNEAK = 1000;

type Conversion = { of: readonly string[]; to: "hit" | "crit" };

/** Exact enumeration: at each miss, in turn order, the first conversion (declaration order) watching the row and unspent converts it. */
function enumerate(conversions: readonly Conversion[]): { pmf: Map<number, number>; fired: number[] } {
  const pmf = new Map<number, number>();
  const fired = conversions.map(() => 0);
  const walk = (row: number, p: number, total: number, landed: boolean, spent: readonly boolean[]): void => {
    if (row === ROWS.length) {
      const value = total + (landed ? SNEAK : 0);
      pmf.set(value, (pmf.get(value) ?? 0) + p);
      spent.forEach((each, k) => (fired[k] += each ? p : 0));
      return;
    }
    const { id, bonus, damage } = ROWS[row];
    const o = odds(bonus);
    for (const rolled of MODES) {
      if (o[rolled] === 0) continue;
      let mode: Mode = rolled;
      let next = spent;
      if (mode === "miss") {
        const k = conversions.findIndex((each, index) => !spent[index] && each.of.includes(id));
        if (k !== -1) {
          mode = conversions[k].to;
          next = spent.map((each, index) => each || index === k);
        }
      }
      const lands = mode !== "miss";
      walk(row + 1, p * o[rolled], total + (lands ? damage : 0), landed || lands, next);
    }
  };
  walk(0, 1, 0, false, conversions.map(() => false));
  return { pmf, fired };
}

function specOf(conversions: readonly Conversion[]): TurnSpec {
  return {
    attacks: ROWS.map(({ id, bonus, damage }) => ({ id, source: d20.plus(bonus).ac(15).onHit(flat(damage)) })),
    riders: [{ id: "sneak", on: "first-hit", damage: flat(SNEAK) }],
    substitutes: conversions.map(
      ({ of, to }, k): SubstituteSpec => ({ id: `c${k}`, on: "first-miss", substitute: to, of })
    ),
  };
}

const CASES: { name: string; conversions: Conversion[] }[] = [
  { name: "two over every row", conversions: [{ of: ["a", "b", "c"], to: "hit" }, { of: ["a", "b", "c"], to: "hit" }] },
  { name: "overlapping on b", conversions: [{ of: ["a", "b"], to: "hit" }, { of: ["b", "c"], to: "hit" }] },
  { name: "the narrow one first", conversions: [{ of: ["b"], to: "hit" }, { of: ["a", "b", "c"], to: "hit" }] },
  {
    name: "three over every row",
    conversions: [
      { of: ["a", "b", "c"], to: "hit" },
      { of: ["a", "b", "c"], to: "hit" },
      { of: ["a", "b", "c"], to: "hit" },
    ],
  },
  { name: "a crit conversion, then a hit", conversions: [{ of: ["a", "b", "c"], to: "crit" }, { of: ["a", "b", "c"], to: "hit" }] },
];

describe("chained first-miss conversions", () => {
  for (const { name, conversions } of CASES) {
    it(`is the exact joint of the turn: ${name}`, () => {
      const t = Turn.from(specOf(conversions));
      const expected = enumerate(conversions);
      for (const value of new Set([...expected.pmf.keys(), ...t.pmf.support()])) {
        expect(Math.abs(t.pmf.pAt(value) - (expected.pmf.get(value) ?? 0)), `at ${value}`).toBeLessThanOrEqual(1e-12);
      }
      conversions.forEach((_, k) => expect(t.fireProbability(`c${k}`)).toBeCloseTo(expected.fired[k], 12));
      // Each row's marginal is what its draws dealt, converted or not.
      const rows = ROWS.reduce((sum, { id }) => sum + t.marginal(id).pmf.mean(), 0);
      expect(rows + t.marginal("sneak").pmf.mean()).toBeCloseTo(t.mean(), 9);
    });
  }

  it("the second converts only a miss the first left (Peerless Aim, then Minor Wish)", () => {
    const sword = d20.plus(6).ac(15).onHit(roll(1, d8).plus(3));
    const once = turn([sword, sword, sword]).convertFirstMiss({ id: "aim" });
    const twice = once.convertFirstMiss({ id: "wish" });
    const miss = odds(6).miss;
    // The first is unchanged; the second fires where at least two rows missed.
    expect(twice.fireProbability("aim")).toBeCloseTo(once.fireProbability("aim"), 12);
    expect(twice.fireProbability("aim")).toBeCloseTo(1 - (1 - miss) ** 3, 12);
    expect(twice.fireProbability("wish")).toBeCloseTo(miss ** 3 + 3 * miss ** 2 * (1 - miss), 12);
    // Each spend turns a miss into a 7.5 hit.
    expect(twice.mean() - once.mean()).toBeCloseTo(twice.fireProbability("wish") * 7.5, 12);
  });

  it("writes the same spec fluently and as plain data", () => {
    const sword = d20.plus(6).ac(15).onHit(roll(1, d8).plus(3));
    const fluent = turn([sword, sword]).convertFirstMiss({ id: "aim" }).convertFirstMissToCrit({ id: "luck" });
    const data = Turn.from({
      attacks: [sword, sword],
      substitutes: [
        { id: "aim", on: "first-miss", substitute: "hit" },
        { id: "luck", on: "first-miss", substitute: "crit" },
      ],
    });
    expect(data.mean()).toBe(fluent.mean());
    expect(data.fireProbability("luck")).toBe(fluent.fireProbability("luck"));
  });

  it("sampling agrees with the exact mean", () => {
    let state = 2797;
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
    const rng: Rng = { die: (sides) => 1 + Math.floor(next() * sides), chance: (p) => next() < p };
    const sword = d20.plus(2).ac(15).onHit(roll(1, d8).plus(3));
    const t = turn([sword, sword, sword])
      .onFirstHit(roll(2, d8), { id: "sneak" })
      .convertFirstMiss({ id: "aim" })
      .convertFirstMissToCrit({ id: "luck", of: ["attack 2", "attack 3"] });
    const n = 60000;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += t.sample(rng).total;
    expect(Math.abs(sum / n - t.mean())).toBeLessThan(0.1);
  });

  it("still refuses a conversion beside a reroll or a first-hit transform on the same attack", () => {
    const sword = d20.plus(6).ac(15).onHit(roll(1, d8).plus(3));
    const code = (substitutes: SubstituteSpec[]): string | undefined => {
      try {
        Turn.from({ attacks: [sword, sword], substitutes }).mean();
      } catch (error) {
        if (error instanceof TurnSpecError) return error.code;
        throw error;
      }
      return undefined;
    };
    const hit = (id: string): SubstituteSpec => ({ id, on: "first-miss", substitute: "hit" });
    expect(code([hit("c1"), hit("c2"), { id: "r", on: "first-miss", substitute: "reroll" }])).toBe("duplicate-substitute");
    expect(code([hit("c1"), hit("c2"), { id: "k", on: "first-hit", substitute: "reroll-keep-higher" }])).toBe("duplicate-substitute");
    expect(code([{ id: "r", on: "first-miss", substitute: "reroll" }, hit("c1"), hit("c2")])).toBe("duplicate-substitute");
    expect(code([hit("c1"), hit("c2")])).toBeUndefined();
  });
});
