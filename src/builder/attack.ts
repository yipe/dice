import type { DiceMatchInfo, OutcomeType } from "../common/types";
import { EPS } from "../common/types";
import type { Rng } from "../common/rng";
import { diceSumDistribution, faceWeights, jointSumAndMatch } from "../common/bounce";
import { Mixture } from "../pmf/mixture";
import { PMF } from "../pmf/pmf";
import type { DiceQuery } from "../pmf/query";
import { scaleValue } from "../pmf/sample";
import { AmbiguousCritDoublingError } from "../parser/scaleDice";
import type { ACBuilder } from "./ac";
import { dieNodeFromConfig, naturalDieConfig, pmfFromRollBuilder, rerollablePool, resolveRootD20 } from "./ast";
import { assertMissRerollSpec, isAddDie, missRerollCheckExpression, missRerollOdds, missRerollOf, modesOf, rescueOf, type Rescue } from "./miss-reroll";
import { readCheckDice, sampleDie, type RollSample, type SampledDie } from "./sample";
import { splitAtThreshold } from "./prob";
import { checkExpression, rootDieExpression } from "./expression";
import { requireFinite, rerollUpToArguments } from "./arguments";
import { clearMatchCache, rerollUpToMatch } from "./reroll-pool";
import {
  AlwaysCritBuilder,
  AlwaysHitBuilder,
  naturalRollIndex,
  ParsedRollBuilder,
  RerollUpToRollBuilder,
  RollBuilder,
  type RerollUpToOptions,
} from "./roll";
import type { AttackRange, AttackResolution, Check, CheckBuilder, MissRerollMode, MissRerollSpec, RollConfig, RollType } from "./types";
import type { ConditionOptions, Lasting, SaveGated } from "../turn/effects";
import { isSaveGated, unpackSave } from "../turn/effects";
import type { ContextualSource, RowCheck, RowContext } from "../turn/types";
import { IGNORES_JOINED } from "../turn/context";

type ActionEffect = RollBuilder;

/** A `rerollDamageUpTo()` budget and the number of whole rolls it chooses from. */
interface RerollPoolSpec {
  readonly budget: number;
  readonly rolls: number;
}

/**
 * A condition a builder carries into a turn: when this attack's outcome fires,
 * the grants apply to later attack rolls. Attached by {@link AttackBuilder.onEveryHit}
 * / {@link AttackBuilder.onAnyCrit} / {@link AttackBuilder.onFirstCrit}; `Turn` reads each entry into one
 * `ConditionSpec` with `of` = this attack's id.
 */
export interface AttachedCondition {
  on: "every-hit" | "any-crit" | "first-crit";
  grants: Lasting | readonly Lasting[];
  gate?: ConditionGate;
}

/** What gates an attached condition's grants: the same fields `Turn`'s trigger verbs accept. */
export type ConditionGate = Pick<
  ConditionOptions,
  "save" | "chance" | "onSave" | "landing" | "dealing" | "optional" | "targetHas"
>;

/**
 * Resolved-attack PMF cache. `resolve()`/`toPMF()` re-runs the damage convolution + hit/crit/miss mixture
 * every call; a DPR sweep resolves the SAME attack thousands of times (dprcalc measured ~99.9% repeats).
 * Keyed by {@link AttackBuilder.cacheKey} — a cheap serialization of the check + effect {@link RollConfig}s
 * (NOT the AST-walking `toExpression`), which fully determines the PMF. `null` key ⇒ an effect opted out
 * (parsed/pooled/half/scale/max/composite) ⇒ resolve uncached. Cached PMFs are immutable (every PMF op
 * returns a new instance), so sharing is safe.
 */
const attackPMFCache = PMF.createCache(4000);

/**
 * Rerolled-miss PMF cache ({@link AttackBuilder.missRerolled}), keyed by the attack's {@link AttackBuilder.cacheKey}
 * plus the reroll mode: that key fixes the check (so the reroll odds), the payloads and the landing scale, which is all
 * `missRerolled` reads. A Turn builds this PMF for every row of every plan it prices, and a sweep's rows repeat by content,
 * so equal rows share one PMF (and, with it, the outcome slices a plan memoizes on it). Same immutability argument as above.
 */
const missRerolledCache = PMF.createCache(4000);
let missRerolledCacheEnabled = true;

/** Test seam: with `false`, {@link AttackBuilder.missRerolled} bypasses its cache (exactness checks compare both paths). */
export function setMissRerolledCacheEnabled(enabled: boolean): void {
  missRerolledCacheEnabled = enabled;
}

/** Clears the resolved-attack PMF cache (test/bench seam; mirrors {@link clearParserCache}). */
export function clearAttackCache(): void {
  attackPMFCache.clear();
  missRerolledCache.clear();
  clearMatchCache();
}

/** `check` declared `range` again: a rebuilt check (`withCheck`, `under`) keeps the attack's range. */
function withRange<C extends ACBuilder | AlwaysHitBuilder | AlwaysCritBuilder>(check: C, range: AttackRange | undefined): C {
  if (range === undefined) return check;
  return (range === "ranged" ? check.ranged() : check.melee()) as C;
}

/** One roll of an attack: the check dice, the payload dice and what landed. */
export interface AttackSample {
  outcome: "hit" | "crit" | "miss";
  /** The d20s (dropped ones `kept: false`), then the bonus dice; empty for `alwaysHits().alwaysCrits()`. */
  check: SampledDie[];
  /** The base payload's dice (the doubled pool on a crit), then each separate channel's, or the miss payload's. */
  damage: SampledDie[];
  total: number;
  /** On a landing, the payload split at the base (see {@link AttackBuilder.samplePayload}); absent on a miss. */
  payload?: AttackPayloadSample;
}

/** One landing's payload dice, split at the base, and the whole-roll scale its total takes (see {@link AttackBuilder.samplePayload}). */
export interface AttackPayloadSample {
  base: RollSample;
  separate: RollSample[];
  scale: 1 | 2;
}

export class AttackBuilder implements CheckBuilder, ContextualSource {
  /** A turn rolls no rider's dice into this row (`Rider.joins`): `under` ignores `context.joined`. */
  readonly [IGNORES_JOINED] = true;

  constructor(
    readonly check: ACBuilder | AlwaysHitBuilder | AlwaysCritBuilder,
    private readonly hitEffect?: ActionEffect,
    private readonly critEffect?: ActionEffect | null,
    private readonly missEffect?: ActionEffect,
    // Extra damage channels convolved into hit AND crit — their dice double on a crit like any
    // attack damage — but excluded from base-payload transforms (rerollDamage/minimumDamageDie
    // here; the turn-level reroll substitution). Several `plusSeparateDamage()` calls accumulate.
    private readonly separateDamage: readonly RollBuilder[] = [],
    // The raw (uncapped) argument rerollDamage() was last called with, tracked separately from
    // the transformed dice so a second call with a DIFFERENT value is refused while a repeat of
    // the SAME value stays a no-op.
    private readonly rerollThreshold?: number,
    private readonly minimumDieValue?: number,
    private readonly halfOnMissFlag: boolean = false,
    /** Conditions carried into a turn, read by `Turn` into one `ConditionSpec` each. */
    readonly attached: readonly AttachedCondition[] = [],
    // The `rerollDamageUpTo()` budget, applied last to the base payload's dice (hit, and the crit
    // branch, whose dice double while the budget does not), so it never depends on call order.
    private readonly rerollPool?: RerollPoolSpec,
    /** The one damage type of the whole row, set by {@link typed}. */
    readonly damageType?: string,
    /** Names a turn's `of` and `to` can watch this attack by, set by {@link tagged}. */
    readonly tags: readonly string[] = [],
    // Damage dealt only when the kept d20 shows a natural 20, verbatim (never doubled): see
    // `plusNatural20Damage()`. Several calls accumulate.
    private readonly natural20Damage: readonly RollBuilder[] = [],
    /**
     * 2 for the attack {@link rollUnder} returns in a vulnerable context: every landing's total is
     * doubled as a whole roll, in the PMF and in {@link sample}, so the builder's PMF is `under(context)`.
     * Set only there; a builder derived from it (`noCrit`, `typed`, ...) is built unscaled.
     */
    private readonly landingScale: 1 | 2 = 1
  ) {
    if (damageType !== undefined) this.dealt = this.dealtOdds.bind(this);
  }

  /**
   * Present only on a {@link typed} attack, so an untyped row cannot say what type it deals
   * (a `dealing` condition that reads one is `not-an-attack`). See {@link ContextualSource.dealt}.
   */
  declare readonly dealt?: (type: string, context: RowContext) => { hit: number; crit: number };

  /**
   * Declares the row's whole damage — hit, crit, miss and every separate channel — as one
   * `damageType`, so a turn condition with `dealing` can read it: `dealt(type, context)` is
   * P(damage > 0) given a hit and given a crit in `context` when `type` matches, else 0. Exact
   * for a single-typed row only; a row that deals several types needs a hand-written
   * {@link ContextualSource} whose `dealt` knows its split. Changes no number the attack resolves.
   * The receiver is unchanged.
   *
   * ```ts
   * const ray = d20.plus(7).ac(16).onHit(roll(2, d8)).typed("cold");
   * ```
   */
  typed(damageType: string): AttackBuilder {
    if (typeof damageType !== "string" || damageType.length === 0) {
      throw new TypeError("typed() takes a damage type name, such as \"cold\".");
    }
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * Names this attack for a turn's `of` and `to`: an entry that is not an id matches every
   * attack carrying it. Free-form; `@yipe/dice/dnd5e` lists the names its rules use (`TAGS`).
   * Repeated calls add to the tags. Changes no number the attack resolves. The receiver is unchanged.
   *
   * ```ts
   * const fist = d20.plus(7).ac(15).onHit(d8.plus(4)).tagged("unarmed");
   * turn([fist, fist]).onFirstHit(d6, { of: "unarmed" });
   * ```
   *
   * @throws {TypeError} on no tag, or one that is not a non-empty string.
   */
  tagged(...tags: string[]): AttackBuilder {
    if (tags.length === 0) throw new TypeError("tagged() takes at least one tag, such as \"finesse\".");
    const bad = tags.findIndex((tag) => typeof tag !== "string" || tag.length === 0);
    if (bad !== -1) throw new TypeError(`tagged() takes non-empty strings, got ${String(JSON.stringify(tags[bad]))}.`);
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      [...new Set([...this.tags, ...tags])],
      this.natural20Damage
    );
  }

  private dealtOdds(type: string, context: RowContext): { hit: number; crit: number } {
    if (type !== this.damageType) return { hit: 0, crit: 0 };
    const pmf = this.under(context);
    // A modifier can take a roll to 0 or below: none of that deals damage.
    const nothing = pmf.support().filter((value) => value <= 0);
    const odds = (outcome: "hit" | "crit"): number => {
      const landed = pmf.outcomeProbability(outcome);
      const none = nothing.reduce((sum, value) => sum + pmf.outcomeAt(value, outcome), 0);
      return landed > 0 ? (landed - none) / landed : 0;
    };
    return { hit: odds("hit"), crit: odds("crit") };
  }

  onCrit(val: number): AttackBuilder;
  onCrit(val: string): AttackBuilder;
  onCrit(val: RollBuilder): AttackBuilder;
  onCrit(count: number, die: RollBuilder): AttackBuilder;
  onCrit(count: number, sides: number): AttackBuilder;
  onCrit(count: number, die: RollBuilder, modifier: number): AttackBuilder;
  onCrit(count: number, sides: number, modifier: number): AttackBuilder;
  onCrit(...args: any[]): AttackBuilder {
    // The explicit crit is base payload: carry any rerollDamage/minimumDamageDie already set, so
    // the result does not depend on whether onCrit() came before or after them.
    const damageRoll = this.withStoredBaseTransforms(RollBuilder.fromArgs(...args));
    if (this.rerollPool) AttackBuilder.requirePlainDice(damageRoll, "rerollDamageUpTo");
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      damageRoll,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  onMiss(val: number): AttackBuilder;
  onMiss(val: string): AttackBuilder;
  onMiss(val: RollBuilder): AttackBuilder;
  onMiss(count: number, die: RollBuilder): AttackBuilder;
  onMiss(count: number, sides: number): AttackBuilder;
  onMiss(count: number, die: RollBuilder, modifier: number): AttackBuilder;
  onMiss(count: number, sides: number, modifier: number): AttackBuilder;
  onMiss(...args: any[]): AttackBuilder {
    if (this.halfOnMissFlag) {
      throw new Error(
        "onMiss() cannot be combined with halfOnMiss(): the miss branch can only be one or the other."
      );
    }
    const damageRoll = RollBuilder.fromArgs(...args);
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      damageRoll,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  noCrit(): AttackBuilder {
    if (this.natural20Damage.length > 0) throw AttackBuilder.natural20NoCritError();
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      null,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * Adds a second damage channel, convolved into the hit AND crit payloads (its dice double on
   * a crit like any attack damage) but excluded from base-payload transforms — base-payload
   * rerolls and once-per-turn reroll substitutions never touch it. Chainable; several calls
   * accumulate into one convolved channel.
   */
  plusSeparateDamage(damage: RollBuilder): AttackBuilder {
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      [...this.separateDamage, damage],
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * Adds damage dealt only when the attack's d20 shows a natural 20 ("when you roll a 20 on the
   * d20 for an attack roll": Boon of Irresistible Offense, Vicious, Sharpness, Life Stealing),
   * on top of the crit payload. The natural 20 is the kept die: with advantage either d20 showing
   * 20 (P = 1 - (19/20)^2), with three-dice advantage any of three, with disadvantage both. A crit
   * from a crit range (`critOn(18)`), from `alwaysCrits()` or from a crit-on-hit grant on a natural
   * 2..19 does not deal it; an always-hitting, always-critting check still rolls its d20 for it,
   * and a check with no d20 never does. The damage is dealt verbatim: its dice never double on the
   * crit (double them first for a rule that says so), and like `plusSeparateDamage` it is outside
   * the base payload, so `rerollDamage`, `rerollDamageUpTo` and a turn's reroll substitution never
   * touch it. A vulnerable target doubles it with the rest of the landing. Chainable; several calls
   * accumulate. A natural 20 always crits, so the extra rides the crit branch: `resolve().crit` is
   * `critBase` with `critSeparate`, whose share P(natural 20) / P(crit) carries the extra. Refuses
   * `noCrit()`, which leaves a natural 20 no crit branch to ride; `toExpression()` has no spelling.
   *
   * ```ts
   * // Champion (crits on 18-20) with Boon of Irresistible Offense (+5 on a natural 20 only).
   * const boon = d20.plus(9).ac(17).critOn(18).onHit(d8.plus(5)).plusNatural20Damage(flat(5));
   * ```
   */
  plusNatural20Damage(damage: RollBuilder): AttackBuilder {
    if (this.critEffect === null) throw AttackBuilder.natural20NoCritError();
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      [...this.natural20Damage, damage]
    );
  }

  private static natural20NoCritError(): Error {
    return new Error(
      "plusNatural20Damage() cannot be combined with noCrit(): a natural 20 always crits, and its damage rides the crit branch noCrit() removes."
    );
  }

  /**
   * Lets every die group of the BASE payload (hit, and the crit branch when it is explicit)
   * reroll low faces once, leaving `plusSeparateDamage` channels untouched — so a weapon reads in
   * whichever order the caller likes. The threshold is a permission cap, not an obligation: a
   * group rerolls faces `1..min(threshold, cap)`, where `cap` is the largest face whose kept value
   * `max(face, floor)` is below the expected value of a fresh floored face (`floor` from the
   * group's own `minimum` and {@link minimumDamageDie}; with no floor, `floor(sides / 2)`). For a
   * die that does not explode that is optimal play, and the result is monotone in `threshold`.
   * A group's own `reroll` is kept when it is higher. `RollBuilder.reroll()` keeps its own
   * obligation semantics; this is the attack-level verb.
   */
  rerollDamage(threshold: number): AttackBuilder {
    if (isNaN(threshold)) throw new Error("Invalid NaN value for rerollDamage threshold");
    requireFinite(threshold, "rerollDamage() threshold");
    if (this.rerollThreshold !== undefined) {
      if (threshold === this.rerollThreshold) return this;
      throw new Error(
        `Conflicting rerollDamage() threshold: already set to ${this.rerollThreshold}, cannot change to ${threshold}. Repeating the same value is a no-op.`
      );
    }
    const transform = AttackBuilder.baseTransform(threshold, this.minimumDieValue);
    return new AttackBuilder(
      this.check,
      this.hitEffect
        ? AttackBuilder.mapEveryDieGroup(this.hitEffect, "rerollDamage", transform)
        : this.hitEffect,
      this.critEffect
        ? AttackBuilder.mapEveryDieGroup(this.critEffect, "rerollDamage", transform)
        : this.critEffect,
      this.missEffect,
      this.separateDamage,
      threshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * Raises every die of the BASE payload (hit, and the crit branch when it is explicit) to at
   * least `minimum`, leaving `plusSeparateDamage` channels untouched. A group's own higher
   * `minimum` is kept. Order-independent with respect to `plusSeparateDamage` and
   * `rerollDamage` (whose cap accounts for the floor).
   */
  minimumDamageDie(minimum: number): AttackBuilder {
    if (isNaN(minimum)) throw new Error("Invalid NaN value for minimumDamageDie");
    requireFinite(minimum, "minimumDamageDie()");
    if (this.minimumDieValue !== undefined) {
      if (minimum === this.minimumDieValue) return this;
      throw new Error(
        `Conflicting minimumDamageDie() value: already set to ${this.minimumDieValue}, cannot change to ${minimum}. Repeating the same value is a no-op.`
      );
    }
    const transform = AttackBuilder.baseTransform(this.rerollThreshold, minimum);
    return new AttackBuilder(
      this.check,
      this.hitEffect
        ? AttackBuilder.mapEveryDieGroup(this.hitEffect, "minimumDamageDie", transform)
        : this.hitEffect,
      this.critEffect
        ? AttackBuilder.mapEveryDieGroup(this.critEffect, "minimumDamageDie", transform)
        : this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      minimum,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * Lets the BASE payload (hit, and the crit branch when it is explicit) reroll up to `budget` of its
   * dice once all are seen, keeping each new roll: Piercer, Empowered Spell. `plusSeparateDamage`
   * channels are never rerolled. On a crit the dice double and the budget does not, so a crit
   * usually rerolls fewer dice than it rolls. Best play for the most damage; see
   * {@link RollBuilder.rerollUpTo} for the policy. With `{ rolls: 2 }` the payload is rolled twice
   * first and the roll worth more after its own rerolls is used (Savage Attacker with Piercer).
   *
   * Applied after `rerollDamage`, `minimumDamageDie` and `onCrit`, whatever the call order: the
   * dice it acts on already carry their `reroll` and `minimum`. Refuses a payload that is not plain
   * dice (a parsed string, a keep, a roll type, a half/scale/max/pooled/composite payload).
   * Repeating the same call is a no-op; a different budget or roll count throws. No string spelling
   * exists, so `toExpression()` throws. A `dice-match` trigger reads the dice that land after the
   * rerolls, the caster rerolling for the most damage; see {@link diceMatchInfo}.
   */
  rerollDamageUpTo(budget: number, options?: RerollUpToOptions): AttackBuilder {
    const spec = rerollUpToArguments(budget, options, "rerollDamageUpTo()");
    if (this.rerollPool !== undefined) {
      if (spec.budget === this.rerollPool.budget && spec.rolls === this.rerollPool.rolls) return this;
      throw new Error(
        `Conflicting rerollDamageUpTo(): already set to ${this.rerollPool.budget} (${this.rerollPool.rolls} roll(s)), ` +
          `cannot change to ${spec.budget} (${spec.rolls} roll(s)). Repeating the same call is a no-op.`
      );
    }
    // Refuse at the call, not at the first resolve.
    for (const effect of [this.hitEffect, this.critEffect]) {
      if (effect) AttackBuilder.requirePlainDice(effect, "rerollDamageUpTo");
    }
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      spec,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * The miss payload becomes `floor(resolved hit payload / 2)` — base plus every
   * `plusSeparateDamage` channel, never the crit payload. Labelled `missDamage`: it is not a
   * landing, so no `first-hit`/`every-hit`/condition trigger reads it, and no reroll
   * substitution touches it. Mutually exclusive with `onMiss()`.
   */
  halfOnMiss(): AttackBuilder {
    if (this.missEffect) {
      throw new Error(
        "halfOnMiss() cannot be combined with onMiss(): the miss branch can only be one or the other."
      );
    }
    if (this.halfOnMissFlag) return this;
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      true,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * A missed attack roll is rolled again, once: Heroic Inspiration (`reroll`: the kept d20 is replaced and
   * the new roll stands) or 2014 Lucky (`add-d20`, the default: one more d20, the best of every d20 rolled
   * is kept), Master Duelist (`advantage`), a list of those rolled in turn, or a Precision die added to the total
   * (`add-d8` ..). Exact in the PMF and in {@link sample}; see {@link ACBuilder.rerollMisses}. An attack that
   * always hits has no miss: `this`. Throws for a check with no d20 natural roll.
   */
  rerollMisses(mode: MissRerollSpec = "add-d20"): AttackBuilder {
    assertMissRerollSpec(mode);
    const check = this.check;
    if (check instanceof AlwaysHitBuilder || (check instanceof AlwaysCritBuilder && check.fromAlwaysHit)) return this;
    return this.withCheck((c) => ({ ...c, missReroll: Array.isArray(mode) ? [...mode] : mode }));
  }

  /**
   * The outcome-labelled PMF over this attack's MISS branch once that miss's d20 is rolled again by `mode`:
   * total mass P(miss) in `context`; the hit and crit parts carry the row's own hit and crit payload (natural-20
   * damage at the reroll's own share), the rest stays the miss payload. Empty for an always-hit check.
   *
   * @throws if the check already rerolls its misses (`rerollMisses`).
   */
  missRerolled(mode: MissRerollSpec, context?: RowContext, eps: number = 0): PMF {
    assertMissRerollSpec(mode);
    const attack = context ? this.rollUnder(context) : this;
    const check = attack.check;
    if (missRerollOf(check) !== undefined) {
      throw new Error("missRerolled() needs a check that does not already rerollMisses().");
    }
    if (check instanceof AlwaysHitBuilder || (check instanceof AlwaysCritBuilder && check.fromAlwaysHit)) {
      return PMF.empty(eps);
    }
    const key = attack.cacheKey(eps);
    const cacheKey = key === null || !missRerolledCacheEnabled ? null : `${mode}*${key}`;
    if (cacheKey !== null) {
      const cached = missRerolledCache.get(cacheKey);
      if (cached) return cached;
    }
    const odds = missRerollOdds(check, mode, eps);
    const rerolled = odds.hit + odds.crit + odds.miss;
    if (!(rerolled > 0)) return PMF.empty(eps);
    const slices = attack.resolveWeighted(eps, attack.landingScale, {
      pHit: odds.hit,
      pCrit: odds.crit,
      pMiss: odds.miss,
      natural20Share: odds.crit > 0 ? Math.min(1, odds.natural20 / odds.crit) : 0,
    });
    const pmf = slices.pmf.scaleMass(rerolled);
    if (cacheKey !== null) missRerolledCache.set(cacheKey, pmf);
    return pmf;
  }

  /**
   * The crit this attack deals when a miss is turned into a natural 20 (`Turn.convertFirstMissToCrit`): unit mass, and every
   * such crit deals `plusNatural20Damage`, where a rolled crit deals it only on its natural-20 share. `undefined` for an attack
   * with no `plusNatural20Damage`, whose ordinary crit is already the converted one.
   */
  convertedCrit(context?: RowContext, eps: number = 0): AttackResolution | undefined {
    const attack = context ? this.rollUnder(context) : this;
    if (attack.natural20Damage.length === 0) return undefined;
    return attack.resolveWeighted(eps, attack.landingScale, { pHit: 0, pCrit: 1, pMiss: 0, natural20Share: 1 });
  }

  /**
   * The odds that a crit from {@link convertedCrit} deals damage of `type`, as {@link ContextualSource.dealt} reads an ordinary crit's.
   * `undefined` where there is no `plusNatural20Damage` (the ordinary odds apply).
   */
  convertedCritDealt(type: string, context?: RowContext, eps: number = 0): number | undefined {
    const attack = context ? this.rollUnder(context) : this;
    const converted = attack.convertedCrit(undefined, eps);
    if (converted === undefined) return undefined;
    if (type !== attack.damageType) return 0;
    const pmf = converted.pmf;
    const landed = pmf.outcomeProbability("crit");
    const none = pmf.support().filter((value) => value <= 0).reduce((sum, value) => sum + pmf.outcomeAt(value, "crit"), 0);
    return landed > 0 ? (landed - none) / landed : 0;
  }

  /**
   * The mass of this attack's misses in `context` that an `add-dN` mode (Precision) or `add-flat:N` mode (Guided Strike) never
   * spends its rescue on: a natural 1, or a total short of the AC by more than the die's faces or the flat bonus. Those misses stay misses and keep the die; every other miss
   * is {@link missRerolled}. 0 for any other mode and for an always-hit check.
   */
  missRerollUnspent(mode: MissRerollSpec, context?: RowContext, eps: number = 0): number {
    assertMissRerollSpec(mode);
    const attack = context ? this.rollUnder(context) : this;
    const check = attack.check;
    if (!isAddDie(mode) || check instanceof AlwaysHitBuilder || (check instanceof AlwaysCritBuilder && check.fromAlwaysHit)) return 0;
    return missRerollOdds(check, mode, eps).unspent;
  }

  /**
   * The one way to re-derive hit/crit/miss probabilities for an existing attack: `vsAC` and the
   * turn-level condition variants are both callers. Throws if this attack's check has no AC (an
   * `AlwaysHitBuilder`, or a crit-from-always-hit override) — there is nothing to rebind.
   */
  withCheck(fn: (check: Check) => Check): AttackBuilder {
    const next = fn(this.toCheck());
    return this.rebuilt(withRange(AttackBuilder.buildCheck(next), this.check.attackConfig.range));
  }

  /** This attack with another check and every other part unchanged. */
  private rebuilt(check: ACBuilder | AlwaysHitBuilder | AlwaysCritBuilder): AttackBuilder {
    return new AttackBuilder(
      check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      this.attached,
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  /**
   * An attack from farther than 5 feet, for a turn's condition rules (Prone, Paralyzed, Unconscious key on
   * "within 5 feet"). A reach attack from 10 feet is `ranged()` for this purpose. A row fact; the PMF does not change.
   */
  ranged(): AttackBuilder {
    return this.rebuilt(this.check.ranged());
  }

  /**
   * An attack from within 5 feet, for a turn's condition rules (Prone, Paralyzed, Unconscious key on "within
   * 5 feet"). A melee reach attack from farther away should be `ranged()`. A row fact; the PMF does not change.
   */
  melee(): AttackBuilder {
    return this.rebuilt(this.check.melee());
  }

  /** No grant or condition in a turn changes this attack's roll type: see {@link RollBuilder.pinned}. */
  pinned(): AttackBuilder {
    return this.rebuilt(this.check.pinned());
  }

  /**
   * What this attack declares to a turn ({@link ContextualSource}). `rollType` is the attack's own
   * final roll: `elven accuracy` when it rolls three dice itself (`withAdvantage()` and
   * `threeDiceAdvantage()`). `advantageDice` is 3 under `threeDiceAdvantage()` or an own Elven
   * Accuracy roll: a turn upgrades an advantage it grants to three dice. `autoHit` is
   * `alwaysHits()`, `autoCrit` is `alwaysCrits()` (both, for `alwaysHits().alwaysCrits()`).
   * Builders never declare `kind: "auto"`.
   */
  get rowCheck(): RowCheck {
    const check = this.check;
    const config = check.attackConfig;
    const rollType = check.rollType;
    const autoCrit = check instanceof AlwaysCritBuilder;
    return {
      kind: "attack",
      ...(config.range === undefined ? {} : { range: config.range }),
      rollType,
      advantageDice:
        rollType === "elven accuracy" || ("advantageDice" in config && config.advantageDice === 3) ? 3 : 2,
      pinned: check.getRootDieConfig()?.pinned === true,
      autoHit: check instanceof AlwaysHitBuilder || (autoCrit && check.fromAlwaysHit),
      autoCrit,
      autoFail: false,
    };
  }

  /**
   * This attack's outcome-labelled PMF (as {@link toPMF}, at `eps`) re-derived in a turn's
   * `context`. `context.rollType` is taken literally — `advantage` rolls two dice, `elven
   * accuracy` three — unless the attack is {@link pinned}, which keeps its own roll. `autoHit`
   * makes it `alwaysHits()`, `critOnHit` makes every hit a crit (`alwaysCrits()`: a natural 1
   * still misses), each on top of the attack's own. `vulnerable` doubles the hit and crit damage
   * as a whole roll; a miss (`onMiss`, `halfOnMiss`) is unchanged. `autoFail` and `penaltyDice`
   * are save facts, and `joined` is ignored: a builder does not pool rider dice into its own roll,
   * so a turn that joins riders resolves them itself. No `chance` is applied.
   *
   * In a context that changes nothing this is `toPMF(eps)`; for a granted advantage,
   * disadvantage or crit-on-hit it is bit-exact with the 0.16 `withCheck` re-derivation.
   */
  under(context: RowContext, eps: number = 0): PMF {
    return this.rollUnder(context).toPMF(eps);
  }

  /**
   * See {@link ContextualSource.rollUnder}: this attack re-derived in `context` ({@link under}'s
   * rebuild), with a vulnerable context's doubling baked in, so its PMF is exactly `under(context)`.
   */
  rollUnder(context: RowContext): AttackBuilder {
    const attack = this.inContext(context);
    if (!context.vulnerable || attack.landingScale === 2) return attack;
    return new AttackBuilder(
      attack.check,
      attack.hitEffect,
      attack.critEffect,
      attack.missEffect,
      attack.separateDamage,
      attack.rerollThreshold,
      attack.minimumDieValue,
      attack.halfOnMissFlag,
      attack.attached,
      attack.rerollPool,
      attack.damageType,
      attack.tags,
      attack.natural20Damage,
      2
    );
  }

  /** `this` when `context` changes nothing, else this attack with its check re-derived in it (see {@link under}). */
  private inContext(context: RowContext): AttackBuilder {
    const own = this.rowCheck;
    const rollType = own.pinned ? own.rollType : context.rollType;
    const autoHit = own.autoHit || context.autoHit;
    const critOnHit = own.autoCrit || context.critOnHit;
    if (rollType === own.rollType && autoHit === own.autoHit && critOnHit === own.autoCrit) return this;
    const range = this.check.attackConfig.range;
    if (autoHit) {
      const configs = this.check.getSubRollConfigs();
      const root = naturalRollIndex(configs);
      if (root !== -1) configs[root].rollType = rollType;
      const always = new AlwaysHitBuilder(new RollBuilder(configs), { critThreshold: this.check.critThreshold, range });
      return this.rebuilt(critOnHit ? always.alwaysCrits() : always);
    }
    // The same re-derivation as `withCheck`, so a granted modifier matches 0.16 bit for bit.
    const base = this.toCheck();
    const literal: Pick<Check, "rollType" | "advantageDice"> =
      rollType === "elven accuracy"
        ? { rollType: "advantage", advantageDice: 3 }
        : rollType === "advantage"
          ? { rollType, advantageDice: 2 }
          : { rollType, advantageDice: base.advantageDice };
    return this.rebuilt(withRange(AttackBuilder.buildCheck({ ...base, ...literal, critOnHit }), range));
  }

  /**
   * One roll of this attack as {@link under} weighs it: the check ({@link ACBuilder.sampleCheck}:
   * the d20s, then the bonus dice), then the landing payload (the base pool, doubled on a crit,
   * then each separate channel in order), or on a miss the miss payload (`onMiss`), or the whole
   * hit payload halved and floored (`halfOnMiss`). `alwaysHits().alwaysCrits()` draws no check,
   * unless the attack has `plusNatural20Damage`, which reads its natural roll.
   * `context.vulnerable` doubles a landing's total as a whole roll and never redraws.
   */
  sample(rng: Rng, context?: RowContext): AttackSample {
    const attack = context ? this.inContext(context) : this;
    const check = attack.check;
    let checkDice: SampledDie[] = [];
    let natural = 0;
    let outcome: AttackSample["outcome"];
    if (check instanceof AlwaysCritBuilder && check.fromAlwaysHit) {
      outcome = "crit";
      if (attack.natural20Damage.length > 0) {
        const drawn = check.sampleCheck(rng);
        checkDice = drawn.check;
        natural = drawn.natural;
      }
    } else {
      // `resolveProbabilities`: a natural 1 misses, a natural 20 crits, any other roll has to reach
      // the AC, inside or outside the crit range. A dieless check's natural roll is a certain 0.
      const drawn = check.sampleCheck(rng);
      checkDice = drawn.check;
      const r = (natural = drawn.natural);
      const inCritRange = r === 20 || (r >= 1 && r >= check.critThreshold);
      if (check instanceof AlwaysHitBuilder) outcome = inCritRange ? "crit" : "hit";
      else if (r === 1) outcome = "miss";
      else if (r === 20) outcome = "crit";
      else if (r + check.modifier + drawn.bonus < (check.attackConfig.ac ?? 0)) outcome = "miss";
      else outcome = check instanceof AlwaysCritBuilder || inCritRange ? "crit" : "hit";
    }
    const mode = missRerollOf(check);
    if (outcome === "miss" && mode !== undefined) {
      return attack.sampleMissReroll({ outcome, check: checkDice, damage: [], total: 0 }, mode, rng, context);
    }
    return attack.finishSample(outcome, natural, checkDice, rng, context);
  }

  /** The payload of a sampled roll: what `outcome` deals (see {@link sample}), the check's `checkDice` carried along. */
  private finishSample(
    rolled: AttackSample["outcome"],
    natural: number,
    checkDice: SampledDie[],
    rng: Rng,
    context: RowContext | undefined
  ): AttackSample {
    let outcome = rolled;
    // `noCrit()`: the crit's weight lands as a hit (`resolveScaled`).
    if (outcome === "crit" && this.critEffect === null) outcome = "hit";

    if (outcome === "miss") {
      const damage: SampledDie[] = [];
      let total = 0;
      const draw = (effect: ActionEffect | undefined): void => {
        if (!effect) return;
        const s = effect.sample(rng);
        total += s.total;
        damage.push(...s.dice);
      };
      if (this.halfOnMissFlag) {
        if (this.hitEffect) draw(this.pooled(this.hitEffect));
        for (const channel of this.separateDamage) draw(channel);
        total = scaleValue(total, 0.5, "floor");
      } else {
        draw(this.missEffect);
      }
      return { outcome, check: checkDice, damage, total };
    }
    const payload = this.samplePayload(outcome, rng, context, outcome === "crit" && natural === 20);
    const { base, separate } = payload;
    const total = scaleValue(base.total + separate.reduce((sum, s) => sum + s.total, 0), payload.scale, "floor");
    return { outcome, check: checkDice, damage: [...base.dice, ...separate.flatMap((s) => s.dice)], total, payload };
  }

  /**
   * `first`, a sampled miss, with its d20 rolled again by `mode` (the bonus dice keep their faces): the
   * new outcome, natural roll and payload. The new d20 is this check's own single die, rolled flat: its
   * reroll of 1s and its minimum apply. `first`'s damage is dropped: a rerolled miss deals what the reroll lands as.
   * The d20s it listed stay in `check`, dropped, and the new one follows them.
   */
  sampleMissReroll(first: AttackSample, mode: MissRerollSpec, rng: Rng, context?: RowContext): AttackSample {
    assertMissRerollSpec(mode);
    if (first.outcome !== "miss") throw new Error("sampleMissReroll() rerolls a sampled miss.");
    const attack = context ? this.inContext(context) : this;
    const check = attack.check;
    const root = naturalDieConfig(check);
    if (check instanceof AlwaysHitBuilder || (check instanceof AlwaysCritBuilder && check.fromAlwaysHit) || root?.sides !== 20) {
      throw new Error("sampleMissReroll() needs an attack check with a d20 natural roll.");
    }
    if (isAddDie(mode)) {
      const rescued = attack.sampleRescue(first, rescueOf(modesOf(mode)[0]) as Rescue, rng, context);
      if (rescued !== undefined) return rescued;
      // The die is not spent: the miss stands, with the damage a miss deals.
      return attack.finishSample("miss", 0, first.check, rng, context);
    }
    const modes = modesOf(mode);
    if (!(modes.length === 1 && (modes[0] === "reroll" || modes[0] === "add-d20"))) {
      return attack.sampleComposedReroll(first, modes, root, rng, context);
    }
    mode = modes[0];
    const { naturals, bonus, rolled } = readCheckDice(check, first.check);
    const drawn = sampleDie(dieNodeFromConfig(root), rng);
    // A flat check has one d20 in play: an earlier reroll's new die, not the one it dropped.
    const flat = check.rollType === "flat";
    const current = naturals.filter((n) => first.check[n.index].kept);
    const faces = (flat && current.length === 1 ? current : naturals).map((n) => n.face);
    // The others of an advantage roll all missed: only the new die can land, so the best face is the result.
    // A flat check's reroll replaces its d20: only the new die counts.
    const natural =
      mode === "reroll" && flat
        ? drawn.face
        : check.rollType === "disadvantage" && mode === "reroll"
          ? Math.min(Math.max(...faces), drawn.face)
          : Math.max(...faces, drawn.face);

    const ac = check.attackConfig.ac ?? 0;
    let outcome: AttackSample["outcome"];
    if (natural === 1) outcome = "miss";
    else if (natural === 20) outcome = "crit";
    else if (natural + check.modifier + bonus < ac) outcome = "miss";
    else outcome = check instanceof AlwaysCritBuilder || natural >= check.critThreshold ? "crit" : "hit";

    // The d20s as rolled, dropped, then the new one, then the bonus dice; the kept d20 is the first final showing `natural`.
    const dice: SampledDie[] = [
      ...first.check.slice(0, rolled).map((die) => ({ ...die, kept: false })),
      ...drawn.dice.map((die) => ({ ...die, kept: false, missReroll: true as const })),
      ...first.check.slice(rolled),
    ];
    const newIndex = rolled + drawn.dice.length - 1;
    const finals = mode === "reroll" && flat ? [newIndex] : [...naturals.map((n) => n.index), newIndex];
    const kept = finals.find((index) => dice[index].face === natural);
    if (kept !== undefined) dice[kept] = { ...dice[kept], kept: true };
    return attack.finishSample(outcome, natural, dice, rng, context);
  }

  /**
   * `first`, a sampled miss, with an `add-dN` die (Precision; `rescue` its sides, or `{ sides }`) or an `add-flat:N` bonus (Guided
   * Strike; `{ flat }`) added to its total. The rescue is spent where the total is short of the AC by at most the die's sides or the
   * bonus and the natural roll is not a 1: the die is rolled and the roll lands iff it covers the shortfall, a flat bonus always lands
   * it (a crit where the natural roll crits). A die is listed last, `rescue: true`; a flat bonus rolls none. `undefined` where the
   * rescue is not spent.
   */
  sampleRescue(first: AttackSample, rescue: number | Rescue, rng: Rng, context?: RowContext): AttackSample | undefined {
    const spec: Rescue = typeof rescue === "number" ? { sides: rescue } : rescue;
    const attack = context ? this.inContext(context) : this;
    const check = attack.check;
    const { naturals, bonus } = readCheckDice(check, first.check);
    const natural = naturals.find((n) => first.check[n.index].kept)?.face ?? Math.max(...naturals.map((n) => n.face));
    const short = ((check as ACBuilder | AlwaysCritBuilder).attackConfig.ac ?? 0) - (natural + check.modifier + bonus);
    if (natural === 1 || short > ("sides" in spec ? spec.sides : spec.flat)) return undefined;
    const landed = (face: number): AttackSample["outcome"] =>
      face >= short ? (check instanceof AlwaysCritBuilder || natural >= check.critThreshold ? "crit" : "hit") : "miss";
    if ("flat" in spec) return attack.finishSample(landed(spec.flat), natural, [...first.check], rng, context);
    const face = rng.die(spec.sides);
    const dice: SampledDie[] = [...first.check, { sides: spec.sides, face, kept: true, rescue: true }];
    return attack.finishSample(landed(face), natural, dice, rng, context);
  }

  /**
   * `first`, a sampled miss, rolled again by each of `modes` in turn while it still misses (see {@link ACBuilder.rerollMisses}):
   * the dice of every step are listed after the natural roll, `missReroll: true`.
   */
  private sampleComposedReroll(
    first: AttackSample,
    modes: readonly MissRerollMode[],
    root: RollConfig,
    rng: Rng,
    context?: RowContext
  ): AttackSample {
    const check = this.check;
    const { naturals, bonus, rolled } = readCheckDice(check, first.check);
    const flat = check.rollType === "flat";
    const current = naturals.filter((n) => first.check[n.index].kept);
    type Live = { face: number; index: number };
    let live: Live[] = (flat && current.length === 1 ? current : naturals).map(({ face, index }) => ({ face, index }));
    // `min`: a disadvantage roll still in force; otherwise the best of the live dice stands.
    let lowest = check.rollType === "disadvantage";
    if (lowest && modes.length > 1 && modes[0] !== "advantage") {
      throw new Error("rerollMisses: a disadvantage roll composes modes only after an advantage reroll, which cancels it.");
    }
    const added: SampledDie[] = [];
    const draw = (): Live => {
      const one = sampleDie(dieNodeFromConfig(root), rng);
      const start = rolled + added.length;
      added.push(...one.dice.map((die) => ({ ...die, kept: false, missReroll: true as const })));
      return { face: one.face, index: start + one.dice.length - 1 };
    };
    const ac = (check as ACBuilder | AlwaysCritBuilder).attackConfig.ac ?? 0;
    const landing = (natural: number): AttackSample["outcome"] => {
      if (natural === 1) return "miss";
      if (natural === 20) return "crit";
      if (natural + check.modifier + bonus < ac) return "miss";
      return check instanceof AlwaysCritBuilder || natural >= check.critThreshold ? "crit" : "hit";
    };
    const naturalOf = (): number => (lowest ? Math.min(...live.map((l) => l.face)) : Math.max(...live.map((l) => l.face)));
    let outcome: AttackSample["outcome"] = "miss";
    for (const mode of modes) {
      if (mode === "advantage") {
        const count = lowest ? 1 : check.rollType === "elven accuracy" ? 3 : 2;
        live = Array.from({ length: count }, draw);
        lowest = false;
      } else if (mode === "reroll") {
        const fresh = draw();
        const best = live.reduce((top, l) => (l.face > top.face ? l : top));
        // The new die replaces the kept one; under disadvantage the other die stays (the replaced die is the lower).
        if (lowest) live = [best, fresh];
        else live = [...live.filter((l) => l !== best), fresh];
      } else {
        live = [...live, draw()];
        lowest = false;
      }
      outcome = landing(naturalOf());
      if (outcome !== "miss") break;
    }
    const natural = naturalOf();
    const dice: SampledDie[] = [
      ...first.check.slice(0, rolled).map((die) => ({ ...die, kept: false })),
      ...added,
      ...first.check.slice(rolled),
    ];
    const keptAt = live.find((l) => l.face === natural);
    if (keptAt !== undefined) {
      // Indices in `live` count original dice below `rolled` and added dice from `rolled`: both are positions in `dice`.
      dice[keptAt.index] = { ...dice[keptAt.index], kept: true };
    }
    return this.finishSample(outcome, natural, dice, rng, context);
  }

  /**
   * The dice of one landing's payload as {@link sample} draws them, split at the base: the base
   * payload (the doubled pool on a crit unless `onCrit` names one, the `rerollDamageUpTo` budget
   * applied), then each separate channel, unscaled, then, on a crit with `natural20`, each
   * `plusNatural20Damage` payload; `scale` is what the landing's total is then
   * multiplied by as a whole roll (2 for a vulnerable `context`, or an attack {@link rollUnder}
   * built for one; else 1). `outcome` is the landing as {@link sample} reports it (`noCrit()`
   * already downgraded). What a turn's substitute re-rolls and a `dice-match` reads.
   */
  samplePayload(outcome: "hit" | "crit", rng: Rng, context?: RowContext, natural20 = false): AttackPayloadSample {
    const attack = context ? this.inContext(context) : this;
    const effect = outcome === "crit" ? (attack.critEffect ?? attack.hitEffect?.copy().doubleDice()) : attack.hitEffect;
    const base = effect ? attack.pooled(effect).sample(rng) : { total: 0, dice: [] };
    const separate = attack.separateDamage.map((channel) => (outcome === "crit" ? channel.copy().doubleDice() : channel).sample(rng));
    if (outcome === "crit" && natural20) separate.push(...attack.natural20Damage.map((extra) => extra.sample(rng)));
    return { base, separate, scale: context?.vulnerable || attack.landingScale === 2 ? 2 : 1 };
  }

  /**
   * Carries a condition into a turn: every time this attack lands, the grants apply
   * to later attack rolls (optionally gated by a save or a chance, or given as one
   * `save()` value). The receiver is unchanged; the result is a new builder. `Turn`
   * reads each attached condition as one `ConditionSpec` with `of` = this attack's id.
   *
   * ```ts
   * const sword = d20.plus(5).ac(15).onHit(d8);
   * turn([sword.onEveryHit(advantage().untilNextAttack()), sword]).mean();
   * ```
   */
  onEveryHit(grants: Lasting | readonly Lasting[] | SaveGated, gate?: ConditionGate): AttackBuilder {
    return this.attach("every-hit", grants, gate);
  }

  /**
   * Carries a condition into a turn: every time this attack crits, the grants apply
   * to later attack rolls. The receiver is unchanged; the result is a new builder.
   */
  onAnyCrit(grants: Lasting | readonly Lasting[] | SaveGated, gate?: ConditionGate): AttackBuilder {
    return this.attach("any-crit", grants, gate);
  }

  /**
   * Carries a condition into a turn: the first time this attack crits, the effects apply.
   * The receiver is unchanged; the result is a new builder.
   */
  onFirstCrit(grants: Lasting | readonly Lasting[] | SaveGated, gate?: ConditionGate): AttackBuilder {
    return this.attach("first-crit", grants, gate);
  }

  /**
   * The shared implementation of the attachment verbs. The `grants` array and
   * the gate (its `onSave` array included) are caller-owned and mutable, so they are
   * copied here: the returned builder must not change if the caller mutates them
   * before `Turn` reads the attachment. A `save()` value is unpacked into grants and gate.
   */
  private attach(
    on: AttachedCondition["on"],
    grants: Lasting | readonly Lasting[] | SaveGated,
    gate?: ConditionGate
  ): AttackBuilder {
    if (isSaveGated(grants)) {
      const unpacked = unpackSave(grants, gate ?? {});
      return this.attach(on, unpacked.effects, unpacked.options);
    }
    return new AttackBuilder(
      this.check,
      this.hitEffect,
      this.critEffect,
      this.missEffect,
      this.separateDamage,
      this.rerollThreshold,
      this.minimumDieValue,
      this.halfOnMissFlag,
      [
        ...this.attached,
        {
          on,
          grants: Array.isArray(grants) ? [...grants] : (grants as Lasting),
          gate:
            gate === undefined
              ? undefined
              : {
                  ...gate,
                  onSave: Array.isArray(gate.onSave) ? [...gate.onSave] : gate.onSave,
                },
        },
      ],
      this.rerollPool,
      this.damageType,
      this.tags,
      this.natural20Damage
    );
  }

  private toCheck(): Check {
    const check = this.check;
    if (check instanceof AlwaysHitBuilder) {
      throw new Error(
        "withCheck() requires an AC-bearing check; this attack always hits with no AC to rebind."
      );
    }
    const ac = check.attackConfig.ac;
    if (ac === undefined) {
      throw new Error(
        "withCheck() requires an AC-bearing check; this attack's crit-on-hit override carries no AC."
      );
    }
    // Duck-typed rather than `instanceof ACBuilder`: importing the `ACBuilder` VALUE here would
    // reintroduce the ac.ts <-> attack.ts <-> roll.ts load cycle at a point where `RollBuilder`
    // is not yet defined (`ACBuilder extends RollBuilder` would throw). `advantageDice` is the
    // one field only `AttackConfig` (ACBuilder's own attackConfig shape) declares.
    const attackConfig = check.attackConfig;
    const rootConfig = check.getRootDieConfig();
    const rawRollType: RollType = rootConfig?.rollType ?? "flat";
    const fromElvenAccuracy = rawRollType === "elven accuracy";
    return {
      roll: new RollBuilder(check.getSubRollConfigs()),
      ac,
      critThreshold: check.critThreshold,
      rollType: fromElvenAccuracy ? "advantage" : rawRollType,
      advantageDice: fromElvenAccuracy
        ? 3
        : "advantageDice" in attackConfig
          ? attackConfig.advantageDice
          : 2,
      critOnHit: check instanceof AlwaysCritBuilder,
      missReroll: missRerollOf(check),
    };
  }

  private static buildCheck(next: Check): ACBuilder | AlwaysCritBuilder {
    if (isNaN(next.ac)) throw new Error("Invalid NaN value for AC in withCheck()");
    requireFinite(next.ac, "AC in withCheck()");
    requireFinite(next.critThreshold, "crit threshold in withCheck()");
    const configs = next.roll.getSubRollConfigs();
    let rewritten: readonly RollConfig[] = configs;
    if (configs.length > 0) {
      const rootIdx = naturalRollIndex(configs);
      const idx = rootIdx === -1 ? 0 : rootIdx;
      const updated = [...configs];
      updated[idx] = { ...updated[idx], rollType: next.rollType };
      rewritten = updated;
    }
    // `.ac()`/`.critOn()`/`.threeDiceAdvantage()` are the `RollBuilder`-prototype surface
    // `ac.ts` augments (the same seam that already keeps roll.ts/ac.ts load-order-safe) — using
    // it instead of `new ACBuilder(...)` avoids importing the `ACBuilder` value here.
    let ac = new RollBuilder(rewritten).ac(next.ac).critOn(next.critThreshold);
    if (next.advantageDice === 3) ac = ac.threeDiceAdvantage();
    if (next.missReroll !== undefined) ac = ac.rerollMisses(next.missReroll);
    return next.critOnHit ? ac.alwaysCrits() : ac;
  }

  /**
   * The base-payload transform for a `rerollDamage` threshold and a `minimumDamageDie` floor
   * (either may be unset). Each only ever raises a group's own `minimum`/`reroll`, and the reroll
   * cap reads the final floor, so applying it again after the other call lands on the same config
   * whichever order the two calls came in.
   */
  private static baseTransform(
    threshold: number | undefined,
    minimum: number | undefined
  ): (config: RollConfig) => RollConfig {
    return (config) => {
      const floor = minimum === undefined ? config.minimum : Math.max(config.minimum, minimum);
      if (threshold === undefined) return { ...config, minimum: floor };
      // Face f is worth rerolling iff max(f, floor) < E[max(X, floor)] = total / sides; the kept
      // value never falls as f rises, so the worthwhile faces are exactly 1..cap. Integer-exact.
      let total = 0;
      for (let f = 1; f <= config.sides; f++) total += Math.max(f, floor);
      let cap = 0;
      for (let f = 1; f <= config.sides; f++) {
        if (Math.max(f, floor) * config.sides < total) cap = f;
      }
      return { ...config, minimum: floor, reroll: Math.max(config.reroll, Math.min(threshold, cap)) };
    };
  }

  /** Applies the `rerollDamage`/`minimumDamageDie` values already set on this builder to `effect`. */
  private withStoredBaseTransforms(effect: ActionEffect): ActionEffect {
    if (this.rerollThreshold === undefined && this.minimumDieValue === undefined) return effect;
    return AttackBuilder.mapEveryDieGroup(
      effect,
      this.rerollThreshold !== undefined ? "rerollDamage" : "minimumDamageDie",
      AttackBuilder.baseTransform(this.rerollThreshold, this.minimumDieValue)
    );
  }

  /** Refuses a payload with no dice descriptor: a parsed string or a half/scale/maxOf/pooled/composite roll. */
  private static requireDiceDescriptor(effect: ActionEffect, methodName: string): void {
    if (effect.cacheKey() === null) {
      throw new Error(
        `${methodName}() requires a dice descriptor: a parsed string or a half/scale/maxOf/pooled/composite payload has none.`
      );
    }
  }

  /** Refuses a payload `rerollUpTo` cannot pool: no dice descriptor, or dice that are not plain (a keep, a roll type, explode). */
  private static requirePlainDice(effect: ActionEffect, methodName: string): void {
    AttackBuilder.requireDiceDescriptor(effect, methodName);
    try {
      rerollablePool(effect.toAST());
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new Error(error.message.replace(/^rerollUpTo\(\)/, `${methodName}()`));
    }
  }

  /** `effect`, a plain roll of the base payload's dice, with the stored `rerollDamageUpTo` budget applied. */
  private pooled(effect: ActionEffect): ActionEffect {
    return this.rerollPool
      ? effect.rerollUpTo(this.rerollPool.budget, { rolls: this.rerollPool.rolls })
      : effect;
  }

  /**
   * Shared by `rerollDamage`/`minimumDamageDie`: rewrite every die-bearing `RollConfig` of a
   * base-payload effect. Refuses (rather than silently no-oping) an effect with no real dice
   * descriptor — a parsed string or a half/scale/maxOf/pooled/composite wrapper — matching the
   * "refuse rather than approximate" bar the reroll substitution's `no-dice-descriptor` uses.
   */
  private static mapEveryDieGroup(
    effect: ActionEffect,
    methodName: string,
    mapConfig: (config: RollConfig) => RollConfig
  ): ActionEffect {
    AttackBuilder.requireDiceDescriptor(effect, methodName);
    const configs = effect.getSubRollConfigs().map((c) => (c.sides > 0 ? mapConfig(c) : c));
    return new RollBuilder(configs);
  }

  /**
   * The attack as a string `parse()` reads back to the same outcomes, up to the natural-1 miss and
   * natural-20 hit, which the grammar does not model. The crit clause is always printed, since a
   * string without one crits with its hit dice doubled: `noCrit()` prints `xcrit0 (<hit>)` (no
   * natural face crits, so every landing is a hit), and a crit range keeps its `xcritN`. A check
   * that crits on every hit (`alwaysCrits()`) prints `xcritS`, S the natural die's size; one that
   * always hits prints just its natural roll, which never totals 0.
   */
  toExpression(): string {
    // The string grammar has no separate-damage channel and no "half the hit payload on a miss"
    // clause; rendering without them would round-trip to a different distribution.
    if (this.separateDamage.length > 0 || this.halfOnMissFlag) {
      throw new Error(
        "toExpression() cannot represent plusSeparateDamage() or halfOnMiss(): the expression grammar has no separate damage channel or half-on-miss clause. Use toPMF() instead."
      );
    }
    if (this.natural20Damage.length > 0) {
      throw new Error(
        "toExpression() cannot represent plusNatural20Damage(): the expression grammar has no natural-20 clause. Use toPMF() instead."
      );
    }
    if (this.rerollPool) {
      throw new Error(
        "toExpression() cannot represent rerollDamageUpTo(): the expression grammar has no reroll-up-to-k syntax. Use toPMF() instead."
      );
    }
    const check = this.check;
    const naturalRoll = rootDieExpression(check);
    let checkPart: string;
    if (check instanceof AlwaysCritBuilder && !check.fromAlwaysHit) {
      const total = missRerollOf(check) === undefined ? checkExpression(check) : missRerollCheckExpression(check);
      checkPart = `(${total} AC ${check.attackConfig.ac ?? 0})`;
    } else if (check instanceof AlwaysHitBuilder || check instanceof AlwaysCritBuilder) {
      checkPart = naturalRoll ?? check.toExpression();
    } else {
      checkPart = check.toExpression();
    }

    let effectPart = "";

    if (this.hitEffect) {
      const hitExpression = this.hitEffect.toExpression();
      effectPart = `(${hitExpression})`;
      if (this.critEffect === null) {
        effectPart += ` xcrit0 (${hitExpression})`;
      } else {
        // A crit doubles the hit payload's dice — parsed and pooled payloads included.
        const critExpression = (this.critEffect ?? this.hitEffect.copy().doubleDice()).toExpression();
        const critThreshold = check.critThreshold;
        if (critThreshold < 1 || critThreshold > 20) {
          throw new Error(
            `Invalid crit threshold: ${critThreshold}. Must be between 1 and 20.`
          );
        }
        if (check instanceof AlwaysCritBuilder && naturalRoll !== undefined) {
          effectPart += ` xcrit${check.getRootDieConfig()!.sides} (${critExpression})`;
        } else if (critThreshold === 20) {
          effectPart += ` crit (${critExpression})`;
        } else {
          effectPart += ` xcrit${21 - critThreshold} (${critExpression})`;
        }
      }

      if (this.missEffect) {
        effectPart += ` miss (${this.missEffect.toExpression()})`;
      }
    }

    return `${checkPart} * ${effectPart}`;
  }

  /**
   * Hit, crit and miss weights of `check`. A natural 1 misses; a natural 20 hits and crits
   * whatever the AC, the crit threshold, or crit-on-hit; any other natural roll hits when the total
   * reaches the AC, and crits when it is in the crit range (or every hit crits: `alwaysCrits()`).
   * An always-hitting check crits on a natural 20 or in its crit range. A check with no die has no
   * natural roll, so it hits exactly when its flat total and bonus dice reach the AC and never
   * crits unless every hit does.
   */
  resolveProbabilities(
    check: ACBuilder | AlwaysHitBuilder | AlwaysCritBuilder,
    eps: number = 0
  ): { pSuccess: number; pHit: number; pCrit: number; pMiss: number } {
    const critThreshold = check.critThreshold;
    const natural = resolveRootD20(check);
    // A dieless check's natural roll is a certain 0: never a natural 1 or 20, never in crit range.
    const inCritRange = (r: number): boolean => r === 20 || (r >= 1 && r >= critThreshold);

    if (check instanceof AlwaysCritBuilder && check.fromAlwaysHit) {
      return { pSuccess: 1, pHit: 0, pCrit: 1, pMiss: 0 };
    }

    if (check instanceof AlwaysHitBuilder) {
      let pCrit = 0;
      let pHit = 0;
      for (const [r, bin] of natural) {
        if (inCritRange(r)) pCrit += bin.p;
        else pHit += bin.p;
      }
      return { pSuccess: 1, pHit, pCrit, pMiss: 0 };
    }

    // An AC check, or one where every hit crits (`alwaysCrits()` / a crit-on-hit grant).
    const critOnHit = check instanceof AlwaysCritBuilder;
    const ac = check.attackConfig.ac ?? 0;
    const staticMod = check.modifier;
    const bonusDicePMFs = check.getBonusDicePMFs(check, eps);
    const bonusPMF = bonusDicePMFs.length
      ? PMF.convolveMany(bonusDicePMFs, eps)
      : PMF.delta(0, eps);

    let pcrit = 0;
    let phit = 0;
    let pmiss = 0;

    for (const [r, bin] of natural) {
      const pr = bin.p;
      if (pr <= 0) continue;

      if (r === 1) {
        pmiss += pr;
        continue;
      }
      if (r === 20) {
        pcrit += pr;
        continue;
      }

      // Any other roll has to reach the AC to hit at all, even inside an expanded crit range.
      const { atLeast, below } = splitAtThreshold(bonusPMF, ac - staticMod - r);
      if (critOnHit || inCritRange(r)) {
        pcrit += pr * atLeast;
      } else {
        phit += pr * atLeast;
      }
      pmiss += pr * below;
    }

    // `rerollMisses`: a miss is rolled again, and the reroll lands as a hit or a crit, or misses for good.
    const mode = missRerollOf(check);
    if (mode !== undefined) {
      const rerolled = missRerollOdds(check, mode, eps);
      phit += rerolled.hit;
      pcrit += rerolled.crit;
      pmiss = rerolled.miss;
    }

    return { pSuccess: phit + pcrit, pHit: phit, pCrit: pcrit, pMiss: pmiss };
  }

  /** Resolves the attack into its weighted slices. `eps` defaults to 0, as for {@link toPMF}: no reachable damage value is pruned. */
  resolve(eps: number = 0): AttackResolution {
    return this.resolveScaled(eps, this.landingScale);
  }

  /**
   * {@link resolve}, with the hit and crit damage of `pmf` multiplied by `landingScale` as a whole
   * roll (2: a vulnerable target, see {@link under}). The miss and every other field are unscaled.
   */
  private resolveScaled(eps: number, landingScale: 1 | 2): AttackResolution {
    const weights = this.resolveProbabilities(this.check, eps);
    // The kept d20 shows a natural 20 on the as-rolled share of the crits, and on the reroll's own share.
    const check = this.check;
    const mode = missRerollOf(check);
    const rerolled = mode === undefined || check instanceof AlwaysHitBuilder ? 0 : missRerollOdds(check, mode, eps).natural20;
    const natural20 = resolveRootD20(check).pAt(20) + rerolled;
    return this.resolveWeighted(eps, landingScale, {
      pHit: weights.pHit,
      pCrit: weights.pCrit,
      pMiss: weights.pMiss,
      natural20Share: weights.pCrit > 0 ? Math.min(1, natural20 / weights.pCrit) : 0,
    });
  }

  /**
   * The attack's slices at the given weights: `natural20Share` of the crit branch deals `plusNatural20Damage`.
   * {@link resolveScaled} gives the weights of a roll; {@link missRerolled} those of a rerolled miss.
   */
  private resolveWeighted(
    eps: number,
    landingScale: 1 | 2,
    { pHit, pCrit, pMiss: pmiss, natural20Share }: { pHit: number; pCrit: number; pMiss: number; natural20Share: number }
  ): AttackResolution {

    const toEffectPMF = (effect: ActionEffect): PMF =>
      effect instanceof ParsedRollBuilder
        ? effect.toPMF(eps)
        : pmfFromRollBuilder(effect, eps);

    const hitBasePMF = this.hitEffect ? toEffectPMF(this.pooled(this.hitEffect)) : PMF.delta(0, eps);

    let critBasePMF: PMF | null = null;
    let phit = pHit;
    let pcrit = pCrit;

    if (this.critEffect === null) {
      critBasePMF = null;
      phit += pcrit;
      pcrit = 0;
    } else {
      // Every damage payload with dice doubles them on a crit — a parsed string by rewriting its
      // dice terms, a pool by doubling inside then pooling. Throws for a parsed payload that
      // contains an attack check, which is not damage.
      const critBuilder = this.critEffect ?? this.hitEffect?.copy().doubleDice();

      if (critBuilder) {
        critBasePMF = toEffectPMF(this.pooled(critBuilder));
      }
    }

    // `plusSeparateDamage` channels convolve into hit AND crit — their dice double on a crit like
    // any attack damage (including under an explicit `onCrit`, which overrides only the base
    // payload's crit branch, not the channel) — but never feed the base-payload transforms above.
    // `crit` is the crit payload whether or not any roll reaches it, so a zero-weight crit branch
    // still reads base ⊛ doubled channels. The one exception: when no roll can crit and a channel
    // has no single doubled form (a die rolled with advantage, an ambiguous keep), the branch
    // nobody reads is not forced through `doubleDice()`, and `crit`/`critSeparate` are `delta(0)`.
    // `plusNatural20Damage` joins the crit channels on the natural-20 share of the crit branch
    // (see `withNatural20`); with it and no channel the channels are `delta(0)`, so `hit` is still
    // a PMF of its own and a turn reads the base payload apart from the extra.
    const hasChannels = this.separateDamage.length > 0 || this.natural20Damage.length > 0;
    const convolveChannels = (channels: readonly RollBuilder[]): PMF =>
      channels.length > 0 ? PMF.convolveMany(channels.map((r) => toEffectPMF(r)), eps) : PMF.delta(0, eps);
    const hitChannelsPMF = hasChannels ? convolveChannels(this.separateDamage) : null;
    // A natural 20 always crits, so the crits that deal `plusNatural20Damage` are the share
    // P(natural 20) / P(crit) of the crit branch; the kept d20 is independent of the damage dice,
    // so that share is a mix inside the crit channels. A forced crit on a 2..19 is the other share.
    const withNatural20 = (channels: PMF): PMF => {
      if (this.natural20Damage.length === 0 || !(pcrit > 0)) return channels;
      const share = natural20Share;
      if (share <= 0) return channels;
      const dealt = PMF.convolveMany([channels, convolveChannels(this.natural20Damage)], eps);
      return share >= 1 ? dealt : channels.scaleMass(1 - share).add(dealt.scaleMass(share));
    };
    let critChannelsPMF: PMF | null = null;
    let critPMF: PMF | null = critBasePMF;
    if (critBasePMF !== null && hasChannels) {
      try {
        critChannelsPMF = withNatural20(convolveChannels(this.separateDamage.map((r) => r.copy().doubleDice())));
        critPMF = PMF.convolveMany([critBasePMF, critChannelsPMF], eps);
      } catch (error) {
        if (pcrit > 0 || !(error instanceof AmbiguousCritDoublingError)) throw error;
        critPMF = null;
      }
    }

    const hitPMF = hitChannelsPMF
      ? PMF.convolveMany([hitBasePMF, hitChannelsPMF], eps)
      : hitBasePMF;

    let missPMF: PMF;
    let missIsDamage: boolean;
    if (this.halfOnMissFlag) {
      // Half of the RESOLVED hit payload (base + every separate channel), never the crit
      // payload — computed after `hitPMF` above, not from `hitBasePMF`.
      missPMF = hitPMF.scaleDamage(0.5, "floor");
      missIsDamage = true;
    } else if (this.missEffect) {
      missPMF = toEffectPMF(this.missEffect);
      missIsDamage = true;
    } else {
      missPMF = PMF.delta(0, eps);
      missIsDamage = false;
    }

    // Weight the hit/crit/miss PMFs into the final mixture.
    const mix = new Mixture<OutcomeType>(eps);
    if (phit > 0) mix.add("hit", landingScale === 1 ? hitPMF : hitPMF.scaleDamage(landingScale, "floor"), phit);
    if (critPMF && pcrit > 0) {
      mix.add("crit", landingScale === 1 ? critPMF : critPMF.scaleDamage(landingScale, "floor"), pcrit);
    }
    if (pmiss > 0) mix.add(missIsDamage ? "missDamage" : "missNone", missPMF, pmiss);

    return {
      pmf: mix.buildPMF(eps) ?? PMF.delta(0, eps),
      check: this.check.toPMF(eps) ?? PMF.delta(0, eps),
      hit: hitPMF ?? PMF.delta(0, eps),
      crit: critPMF ?? PMF.delta(0, eps),
      miss: missPMF ?? PMF.delta(0, eps),
      weights: { hit: phit, crit: pcrit, miss: pmiss },
      hitBase: hitBasePMF,
      critBase: critBasePMF ?? PMF.delta(0, eps),
      hitSeparate: hitChannelsPMF ?? PMF.delta(0, eps),
      critSeparate: critChannelsPMF ?? PMF.delta(0, eps),
    };
  }

  /**
   * For `dice-match` trigger slicing (`turn/types.ts`'s `HasDiceMatchInfo`): the exact
   * per-damage-value match probability for the hit and crit branches, or `null` per branch when no
   * descriptor is available. {@link diceMatchRefusals} says why.
   *
   * "The dice" of a branch are the dice of its base payload that land: one plain pool of dice of one
   * kind, a match being two or more showing the same face. Groups of dice with the same faces are
   * one pool whatever the calls that built them (`roll(2, d8).plus(roll(1, d8))` is 3d8, as is
   * `roll(3, d8)`), and a group with no dice adds none. A single die is a supported source that can
   * never match (an empty map). A branch has no descriptor for:
   *
   * - a string-parsed effect, or a wrapped transform whose PMF isn't fully captured by its
   *   `RollConfig`s (half/scale/maxOf/pooled/summed: `cacheKey()` returns `null` for exactly these);
   * - a `keep`/`bestOf` pool (ambiguous "the dice" under crit doubling), an exploding pool (per-die
   *   `explode` or a pool-wide budget: extra dice join the total), a pool rolled with
   *   advantage/disadvantage (one kept die, not a pool) or a subtracted pool (its faces lower the
   *   damage);
   * - dice of different kinds (a different die, or the same die with another `minimum` or `reroll`),
   *   because which kind must match is not defined (`2d8 + 1d6` has no match, as Chaos Bolt's "the
   *   same number on both d8s" would need the d8s named);
   * - a reroll pool too big to enumerate;
   * - (crit) `noCrit()`.
   *
   * A `rerollDamageUpTo()` attack, or a payload made by {@link RollBuilder.rerollUpTo}, matches the
   * dice that land after the rerolls: those kept and the new rolls. The caster rerolls for the most
   * damage, exactly as the damage PMF does (the dice with the largest positive expected gain, and
   * with `{ rolls: 2 }` the roll worth more after its own rerolls is used). It never rerolls to make
   * the dice match: a caster who does plays a different game, with a different damage PMF too, and
   * the odds `calculateBounceOdds` gives for `rerollDamageDice` are that game's. On a crit the dice
   * double and the budget does not, so the crit branch's match odds are those of the doubled pool
   * with the same budget.
   *
   * The crit branch is built from the SAME crit-effect selection `resolve()` uses (an explicit
   * `onCrit` roll, or the hit dice auto-doubled via `copy().doubleDice()`), so its descriptor
   * reflects the crit branch's REAL doubled pool, not the hit pool re-used blindly.
   *
   * Reads ONLY `hitEffect`/`critEffect` (the base pool) — `plusSeparateDamage` channels are a
   * separate channel, so their dice never count toward a match.
   */
  diceMatchInfo(_eps: number = EPS): { hit: DiceMatchInfo | null; crit: DiceMatchInfo | null } {
    const { hit, crit } = this.matchDescriptors();
    return {
      hit: typeof hit === "string" ? null : hit,
      crit: typeof crit === "string" ? null : crit,
    };
  }

  /**
   * Why {@link diceMatchInfo} has no descriptor for a branch, in words a `Turn` puts in its error:
   * `null` for a branch that has one.
   */
  diceMatchRefusals(): { hit: string | null; crit: string | null } {
    const { hit, crit } = this.matchDescriptors();
    return {
      hit: typeof hit === "string" ? hit : null,
      crit: typeof crit === "string" ? crit : null,
    };
  }

  /** Each branch's descriptor, or the reason it has none. */
  private matchDescriptors(): { hit: DiceMatchInfo | string; crit: DiceMatchInfo | string } {
    const hit = this.matchInfoForEffect(this.hitEffect, this.rerollPool);

    let crit: DiceMatchInfo | string;
    if (this.critEffect === null) {
      crit = "it cannot crit (noCrit())";
    } else if (this.critEffect || this.hitEffect instanceof ParsedRollBuilder) {
      crit = this.matchInfoForEffect(this.critEffect ?? this.hitEffect, this.rerollPool);
    } else {
      let doubled: RollBuilder | undefined;
      let ambiguous = false;
      try {
        doubled = this.hitEffect?.copy().doubleDice();
      } catch (error) {
        // An ambiguous keep or advantage payload has no doubled crit, so no crit descriptor either.
        if (!(error instanceof AmbiguousCritDoublingError)) throw error;
        ambiguous = true;
      }
      crit = ambiguous
        ? "the damage has no single doubled form (a keep, bestOf or advantage pool)"
        : this.matchInfoForEffect(doubled, this.rerollPool);
    }

    return { hit, crit };
  }

  private matchInfoForEffect(
    effect: RollBuilder | undefined,
    attackPool: RerollPoolSpec | undefined
  ): DiceMatchInfo | string {
    if (!effect) return "the damage rolls no dice";
    if (effect instanceof ParsedRollBuilder) {
      return "the damage is a string expression, which has no dice to read (build it with roll())";
    }
    // A payload that is itself a `rerollUpTo` pool carries its budget; an attack's own budget is
    // applied to a plain payload (the two never meet: `rerollDamageUpTo` refuses a pooled payload).
    let pool = attackPool;
    if (effect instanceof RerollUpToRollBuilder) {
      const node = effect.toAST();
      if (node.type === "rerollUpTo" && node.rolledOnce) {
        return "the damage is a rerollUpTo pool with dice rolled once beside dice rolled again, whose match odds are not modelled";
      }
      if (node.type === "rerollUpTo") pool = { budget: node.budget, rolls: node.rolls };
    } else if (effect.cacheKey() === null) {
      // `cacheKey() === null` is exactly the signal this class already uses for "PMF not fully
      // captured by subRollConfigs" (half/scale/maxOf/pooled/composite) — the same condition that
      // would make treating getSubRollConfigs() as the branch's real dice pool WRONG here.
      return "the damage is a half(), scaleResult(), maxOf(), pooled or summed roll, whose dice are not one plain pool";
    }

    const configs = effect.getSubRollConfigs();
    const diceConfigs = configs.filter((c) => c.sides > 0);
    if (diceConfigs.length === 0) return "the damage rolls no dice";
    for (const config of diceConfigs) {
      if (config.keep || config.bestOf > 0) {
        return "the damage keeps some of its dice (keepHighest, keepLowest or bestOf), so which dice match is ambiguous";
      }
      if (config.explode > 0 || config.explodePoolBudget > 0) {
        return "the damage explodes, so extra dice join its total and its pool has no fixed size";
      }
      if (config.rollType !== "flat") {
        return "the damage rolls a die with advantage or disadvantage: one kept die, not a pool";
      }
      if (config.isSubtraction || config.count < 0) {
        return "the damage subtracts dice, whose faces lower it instead of adding to it";
      }
    }

    // Groups whose dice show the same faces with the same odds are one pool; a group with no dice
    // rolls nothing. Two kinds left is a pool whose match is undefined.
    const kinds = new Map<string, { weights: number[]; label: string; count: number; aboveFaces?: string }>();
    for (const config of diceConfigs) {
      if (config.count <= 0) continue;
      const weights = faceWeights(config.sides, config.minimum, config.reroll);
      const key = weights.join(",");
      const kind = kinds.get(key) ?? {
        weights,
        label: `d${config.sides}${config.minimum > 1 ? ` minimum ${config.minimum}` : ""}${
          config.reroll > 0 ? ` reroll ${config.reroll}` : ""
        }`,
        count: 0,
      };
      kind.count += config.count;
      // `faceWeights` puts a minimum above the die's faces on its top face; the die really shows the minimum.
      if (config.minimum > config.sides) kind.aboveFaces = `a minimum of ${config.minimum} on a d${config.sides}`;
      kinds.set(key, kind);
    }
    if (kinds.size > 1) {
      const labels = [...kinds.values()].map((kind) => kind.label).join(" and ");
      return `the damage rolls dice of different kinds (${labels}), and which of them must match is not defined`;
    }
    const kind = kinds.values().next().value;

    // A single die is a SUPPORTED source that can simply never match — `null` is reserved for
    // "no descriptor available at all" (parsed/pooled/keep/bestOf/exploding). Conflating the two
    // previously made a valid 1-die hit pool with an auto-doubled 2-die crit pool (which CAN
    // match) throw `no-dice-descriptor` on the hit branch alone. An empty map still answers every
    // `matchProbabilityByDamage.get(d) ?? 0` lookup with the correct zero.
    if (!kind || kind.count <= 1) return { matchProbabilityByDamage: new Map() };
    if (kind.aboveFaces) return `the damage has ${kind.aboveFaces}, above the die's own faces`;

    const modifier = configs.reduce((sum, config) => sum + config.modifier, 0);
    const matchProbabilityByDamage = new Map<number, number>();

    // A pool that rerolls no die lands the dice it rolled: with `{ rolls: n }` too, since the roll
    // kept is chosen by its total alone, which leaves the dice of a given total as they were.
    if (!pool || Math.min(Math.floor(pool.budget), kind.count) <= 0) {
      const totalDist = diceSumDistribution(kind.count, kind.weights);
      const joint = jointSumAndMatch(kind.count, kind.weights);
      for (const [sum, totalMass] of totalDist) {
        if (totalMass <= 0) continue;
        const matchMass = joint.get(sum) ?? 0;
        matchProbabilityByDamage.set(sum + modifier, matchMass / totalMass);
      }
      return { matchProbabilityByDamage };
    }

    const rerolled = rerollUpToMatch(
      { values: kind.weights.map((_, index) => index + 1), probs: kind.weights, count: kind.count },
      pool.budget,
      pool.rolls
    );
    if (rerolled === null) {
      return `the damage is a rerollUpTo pool of ${kind.count} dice, too many to enumerate its match odds exactly`;
    }
    for (const [sum, totalMass] of rerolled.total) {
      if (totalMass <= 0) continue;
      const matchMass = rerolled.match.get(sum) ?? 0;
      matchProbabilityByDamage.set(sum + modifier, Math.min(1, matchMass / totalMass));
    }
    return { matchProbabilityByDamage };
  }

  /**
   * A cheap, complete key for this attack's resolved PMF, or `null` when it can't be cached soundly (an
   * effect whose PMF isn't captured by its {@link RollConfig}s — see {@link RollBuilder.cacheKey}). Composed
   * from the check + hit/crit/miss effect keys + `eps`. `critEffect === null` (noCrit) and `undefined`
   * (auto-double the hit dice) are distinct crit states, encoded separately.
   */
  private cacheKey(eps: number): string | null {
    // Every field this reads is readonly, so the key is built once per `eps`.
    const memo = (this._cacheKeys ??= new Map<number, string | null>());
    const known = memo.get(eps);
    if (known !== undefined) return known;
    const key = this.buildCacheKey(eps);
    memo.set(eps, key);
    return key;
  }

  private _cacheKeys?: Map<number, string | null>;

  private buildCacheKey(eps: number): string | null {
    const checkKey = this.check.cacheKey();
    if (checkKey === null) return null;

    let hitKey = "";
    if (this.hitEffect) {
      const k = this.hitEffect.cacheKey();
      if (k === null) return null;
      hitKey = k;
    }

    let critKey: string;
    if (this.critEffect === null) critKey = "n";
    else if (this.critEffect === undefined) critKey = "a";
    else {
      const k = this.critEffect.cacheKey();
      if (k === null) return null;
      critKey = k;
    }

    let missKey = "";
    if (this.missEffect) {
      const k = this.missEffect.cacheKey();
      if (k === null) return null;
      missKey = k;
    }

    let channelsKey = "";
    for (const r of this.separateDamage) {
      const k = r.cacheKey();
      if (k === null) return null;
      channelsKey += `|${k}`;
    }
    let natural20Key = "";
    for (const r of this.natural20Damage) {
      const k = r.cacheKey();
      if (k === null) return null;
      natural20Key += `|${k}`;
    }

    const poolKey = this.rerollPool ? `${this.rerollPool.budget}x${this.rerollPool.rolls}` : "";
    return `${checkKey}*H${hitKey}*C${critKey}*M${missKey}*S${channelsKey}*N${natural20Key}*half${
      this.halfOnMissFlag ? 1 : 0
    }*U${poolKey}*V${this.landingScale}*e${eps}`;
  }

  // By default, create PMF with no pruning. Cached by the cheap config key across identical rebuilds.
  toPMF(eps: number = 0): PMF {
    const key = this.cacheKey(eps);
    if (key === null) return this.resolve(eps).pmf;
    const cached = attackPMFCache.get(key);
    if (cached) return cached;
    const pmf = this.resolve(eps).pmf;
    attackPMFCache.set(key, pmf);
    return pmf;
  }

  get pmf() {
    return this.toPMF();
  }

  /** Expected damage of the attack (its DPR when it is the round's only attack), from the exact PMF. */
  mean(): number {
    return this.pmf.mean();
  }

  // By default, create query on PMF with no pruning
  toQuery(eps: number = 0): DiceQuery {
    return this.toPMF(eps).query();
  }
}
