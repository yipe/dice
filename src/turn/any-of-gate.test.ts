import { describe, expect, it } from "vitest";
import { d6, d20, flat, roll, Turn, TurnSpecError } from "../builder";
import type { AttackMarginal, AttackOptions, ConditionSpec, Source, TurnSpec } from "../builder";
import type { PMF } from "../pmf/pmf";
import { inspectTurn } from "./turn";

// `d20+6` against AC 15: a miss 0.4, a hit 0.55, a crit 0.05 (a natural 20). With advantage: a miss 0.16, a crit 0.0975.
const P = { miss: 0.4, hit: 0.55, crit: 0.05 };
const ADV = { miss: 0.16, crit: 1 - 0.95 * 0.95 };
const swing = d20.plus(6).ac(15).onHit(flat(2));
const row = (id: string, source: Source = swing, extra: Partial<AttackOptions> = {}) => ({ id, source, ...extra });
const gated = (after: NonNullable<AttackOptions["after"]>, source: Source = roll(1, d6)) => ({ id: "g", source, after });

const occurs = (t: Turn, id: string): number => (t.marginal(id) as AttackMarginal).occurs;

function codeOf(spec: TurnSpec): string | undefined {
  try {
    Turn.from(spec).mean();
  } catch (error) {
    if (error instanceof TurnSpecError) return error.code;
    throw error;
  }
  return undefined;
}

function sameBits(a: PMF, b: PMF): boolean {
  const values = new Set([...a.support(), ...b.support()]);
  return [...values].every((value) => Object.is(a.pAt(value), b.pAt(value)));
}

describe("an attack gated on any of several rows (`after.of` lists them)", () => {
  it("happens where at least one of them hit, as the exact joint of the turn", () => {
    const t = Turn.from({ attacks: [row("a"), row("b"), gated({ of: ["a", "b"], landing: "hit" })] });
    const land = 1 - P.miss;
    expect(occurs(t, "g")).toBeCloseTo(1 - P.miss ** 2, 12);
    // Totals: 2 per landing, plus the gated 1d6 wherever either landed.
    const reference = new Map<number, number>();
    for (const a of [0, 1]) {
      for (const b of [0, 1]) {
        const p = (a ? land : P.miss) * (b ? land : P.miss);
        const base = 2 * (a + b);
        if (a + b === 0) reference.set(base, (reference.get(base) ?? 0) + p);
        else for (let face = 1; face <= 6; face++) reference.set(base + face, (reference.get(base + face) ?? 0) + p / 6);
      }
    }
    for (const value of new Set([...reference.keys(), ...t.pmf.support()])) {
      expect(t.pmf.pAt(value)).toBeCloseTo(reference.get(value) ?? 0, 12);
    }
  });

  it("reads a crit of any of them", () => {
    const t = Turn.from({ attacks: [row("a"), row("b"), row("c"), gated({ of: ["a", "b", "c"], landing: "crit" })] });
    expect(occurs(t, "g")).toBeCloseTo(1 - (1 - P.crit) ** 3, 12);
    expect(t.marginal("g").pmf.mean()).toBeCloseTo((1 - (1 - P.crit) ** 3) * 3.5, 12);
  });

  it("reads 'any' as any of them happening, and 'damage' as any of them dealing some", () => {
    const half = [row("a", swing, { chance: 0.5 }), row("b", swing, { chance: 0.5 })];
    expect(occurs(Turn.from({ attacks: [...half, gated({ of: ["a", "b"], landing: "any" })] }), "g")).toBeCloseTo(0.75, 12);
    // A 0-damage hit lands but deals nothing.
    const blank = d20.plus(6).ac(15).onHit(flat(0));
    const t = Turn.from({ attacks: [row("a"), row("z", blank), gated({ of: ["a", "z"], landing: "damage" })] });
    expect(occurs(t, "g")).toBeCloseTo(1 - P.miss, 12);
  });

  it("opens on a save row under 'damage' only where the save dealt some", () => {
    // A pass halves 1 to 0: only a failure (0.55) deals damage.
    const save = d20.plus(3).dc(15).onSaveFailure(flat(1)).saveHalf();
    const fail = 0.55;
    expect(occurs(Turn.from({ attacks: [row("s", save), gated({ of: "s", landing: "damage" })] }), "g")).toBeCloseTo(fail, 12);
    const list = Turn.from({ attacks: [row("a"), row("s", save), gated({ of: ["a", "s"], landing: "damage" })] });
    expect(occurs(list, "g")).toBeCloseTo(1 - P.miss * (1 - fail), 12);
    // 'any' reads that the save happened, whatever it dealt.
    expect(occurs(Turn.from({ attacks: [row("s", save), gated({ of: "s", landing: "any" })] }), "g")).toBeCloseTo(1, 12);
  });

  it("is the same gate, bit for bit, as one name when the list has one", () => {
    for (const landing of ["hit", "damage", "crit", "any"] as const) {
      const attacks = [row("a"), row("b")];
      const one = Turn.from({ attacks: [...attacks, gated({ of: "b", landing })] });
      const list = Turn.from({ attacks: [...attacks, gated({ of: ["b"], landing })] });
      expect(sameBits(one.pmf, list.pmf), landing).toBe(true);
      expect(Object.is(occurs(one, "g"), occurs(list, "g")), landing).toBe(true);
    }
    // A rider named alone, too.
    const riders = [{ id: "sneak", on: "first-hit" as const, of: ["a", "b"], damage: flat(10) }];
    const one = Turn.from({ attacks: [row("a"), row("b"), gated({ of: "sneak", landing: "hit" })], riders });
    const list = Turn.from({ attacks: [row("a"), row("b"), gated({ of: ["sneak"], landing: "hit" })], riders });
    expect(sameBits(one.pmf, list.pmf)).toBe(true);
  });

  it("shares the group a first-hit rider over the same rows has: the gate opens exactly where it fires", () => {
    const t = Turn.from({
      attacks: [row("a"), row("b"), gated({ of: ["b", "a"], landing: "hit" })],
      riders: [{ id: "sneak", on: "first-hit", of: ["a", "b"], damage: flat(10) }],
    });
    expect(occurs(t, "g")).toBeCloseTo(t.fireProbability("sneak"), 12);
    expect(inspectTurn(t).groupCount).toBe(1);
  });

  it("refuses what it cannot read", () => {
    const attacks = [row("a"), row("b")];
    const save = d20.plus(3).dc(15).onSaveFailure(roll(2, d6));
    const riders = [{ id: "sneak", on: "first-hit" as const, of: ["a"], damage: flat(10) }];
    expect(codeOf({ attacks: [...attacks, gated({ of: [], landing: "hit" })] })).toBe("unknown-id");
    expect(codeOf({ attacks: [...attacks, gated({ of: ["a", "nope"], landing: "hit" })] })).toBe("unknown-id");
    expect(codeOf({ attacks: [row("a"), gated({ of: ["a", "b"], landing: "hit" }), row("b")] })).toBe("unknown-id");
    expect(codeOf({ attacks: [...attacks, gated({ of: ["a", "sneak"], landing: "hit" })], riders })).toBe("unsupported-trigger");
    expect(codeOf({ attacks: [...attacks, gated({ of: "sneak", landing: "crit" })], riders })).toBe("unsupported-trigger");
    expect(codeOf({ attacks: [row("a"), row("s", save), gated({ of: ["a", "s"], landing: "crit" })] })).toBe("not-an-attack");
    expect(codeOf({ attacks: [...attacks, gated({ of: ["a"], landing: "nat20" as never })] })).toBe("unsupported-trigger");
  });
});

describe("a crit gate is read jointly with the conditions of the same rows (Hew beside Topple)", () => {
  // Two Attack-action swings; each hit knocks the target prone with probability q (a failed save), which gives
  // every later attack roll advantage. Hew, a bonus swing, happens only after a crit among the two.
  const q = 0.4;
  const topple: ConditionSpec = { id: "topple", on: "every-hit", of: ["a", "b"], chance: q, grants: [{ advantage: true, until: "end-of-turn" }] };
  const spec: TurnSpec = {
    attacks: [row("a"), row("b"), { id: "hew", source: swing, after: { of: ["a", "b"], landing: "crit" } }],
    conditions: [topple],
  };

  /** Exact: E[Hew] by enumerating a and b, with b rolling at advantage where a's hit toppled. */
  function hewMean(): { joint: number; gate: number; prone: number } {
    let joint = 0;
    let gate = 0;
    let prone = 0;
    for (const a of ["miss", "hit", "crit"] as const) {
      const pa = P[a];
      const aToppled = a === "miss" ? [[false, 1]] : [[true, q], [false, 1 - q]];
      for (const [aProne, pTopple] of aToppled as [boolean, number][]) {
        const odds = aProne ? { miss: ADV.miss, crit: ADV.crit, hit: 1 - ADV.miss - ADV.crit } : P;
        for (const b of ["miss", "hit", "crit"] as const) {
          const pb = odds[b];
          const bToppled = b === "miss" || aProne ? [[aProne, 1]] : [[true, q], [false, 1 - q]];
          for (const [isProne, pB] of bToppled as [boolean, number][]) {
            const p = pa * pTopple * pb * pB;
            if (isProne) prone += p;
            if (a !== "crit" && b !== "crit") continue;
            gate += p;
            // Hew deals 2 per landing.
            joint += p * 2 * (1 - (isProne ? ADV : P).miss);
          }
        }
      }
    }
    return { joint, gate, prone };
  }

  it("prices Hew with the joint crit and prone odds", () => {
    const t = Turn.from(spec);
    const { joint, gate } = hewMean();
    expect(occurs(t, "hew")).toBeCloseTo(gate, 12);
    expect(t.marginal("hew").pmf.mean()).toBeCloseTo(joint, 12);
  });

  it("differs from the independent mixture of the gate and the prone odds", () => {
    const { joint, gate, prone } = hewMean();
    const mixture = gate * (prone * 2 * (1 - ADV.miss) + (1 - prone) * 2 * (1 - P.miss));
    // A crit is a landing, and a landing may topple: given the gate, prone is likelier than on average.
    expect(joint).toBeGreaterThan(mixture + 1e-4);
  });
});
