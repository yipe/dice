import type { DiceMatchInfo, HasDiceMatchInfo, RollType } from "../common/types";
import type { PMF } from "../pmf/pmf";
import type { AbilityName, MissRerollSpec } from "../builder/types";
import type { AttackBuilder } from "../builder/attack";
import type { RollBuilder } from "../builder/roll";
import type { SaveBuilder } from "../builder/save";

export type { DiceMatchInfo, HasDiceMatchInfo };

/**
 * The version of the plain-data `TurnSpec` v2 contract this module declares. A consumer holding
 * its own copy of the contract can assert it matches.
 */
export const CONTRACT_REVISION = 8;

/**
 * Triggers that read the outcomes of source attacks, as opposed to `not-fired`,
 * which reads another rider. Includes `any-miss`/`first-miss`, so this is not "hit triggers".
 */
export type AttackTriggerOn =
  | "first-hit"
  | "any-crit"
  | "any-miss"
  | "first-miss"
  | "every-hit";

/**
 * When a rider fires. JSON-safe, so a consumer can persist this verbatim and hand
 * it straight back in a {@link TurnSpec}.
 *
 * - `first-hit` — the first source that lands. Fires in that source's mode, so a
 *   crit on the *first* landing attack doubles the rider's dice (Sneak Attack).
 * - `any-crit` — at least one source crit. Always fires in crit mode (Divine Smite).
 * - `any-miss` — at least one source missed. Its step runs after every declared attack,
 *   which is exact only when the reroll is identically distributed to every attack after
 *   the one it replaces. An attack-shaped `any-miss` rider that reads a granted modifier
 *   or applies a condition's grants is refused (`unsupported-trigger`): at the end of the
 *   turn it would see the wrong grants. Use `first-miss` for such rerolls.
 * - `first-miss` — the FIRST source in `of` that missed. Its step runs immediately after
 *   that attack (one slot per watched source, sharing one fire bit), so a reroll lands in
 *   turn order and anything that reads order — a `first-hit` rider's crit mode, or a
 *   granted modifier — sees it where it happened. The exact model of "when you miss, you
 *   may reroll" (Unerring Accuracy, Lucky).
 * - `every-hit` — once per landing source, in that hit's mode (Hunter's Mark, Hex, Rage).
 *   `max` caps it: the rider applies to at most `max` landings among `of`, in turn order
 *   (Superiority dice, "the first three hits"). A positive integer; omit it for no cap.
 *   `max: 1` IS `first-hit`: the plan lowers it, so `otherwise`, `not-fired`, transforms and
 *   the numbers are exactly `onFirstHit`'s. `perSource` gives a payload that depends on the
 *   landing source, on `first-hit` and `every-hit`. A capped or per-source rider that watches
 *   an `any-miss` reroll is refused (`unsupported-trigger`): that reroll resolves after every
 *   declared attack, so a cap would count its landing in the wrong order; use `first-miss`.
 *   `fireProbability` of an every-hit rider is P(at least one landing);
 *   `Turn.expectedApplications` reports the expected count for any rider.
 * - `dice-match` — at least one named source's own damage dice showed a duplicate
 *   value on hit or crit (Chromatic Orb's bounce). `of` is REQUIRED — unlike the
 *   other attack triggers, "every declared attack" has no coherent single meaning
 *   for "the dice matched", so there is no default. Each named source must expose
 *   a {@link HasDiceMatchInfo} descriptor (an `AttackBuilder`-shaped source does);
 *   naming one that doesn't (a bare `PMF`, a `keep`/`bestOf` pool, a string-parsed
 *   expression) is a `TurnSpecError`, not a silent "never matches". A damage rider
 *   fires in crit mode, its dice doubled, when a crit's dice matched (with several
 *   sources, when any matching landing was a crit); otherwise in hit mode.
 * - `not-fired` — the named rider did **not** fire ("flurry of blows if I didn't smite").
 *   It may also name a substitute: it then fires when the substitute was never spent.
 *
 * For the attack triggers besides `dice-match`, `of` is a list of attack ids,
 * attack-shaped rider ids, or declaration tags (see {@link Attack}); a tag expands to
 * every attack carrying it. A rider whose damage is a list of several attacks is not
 * attack-shaped: naming it is `not-an-attack`, and it never joins a default `of`.
 *
 * `of` defaults to every declared attack plus every attack-shaped `any-miss` /
 * `first-miss` rider before it — a reroll continues the attacks it watches. `Turn`'s
 * chaining methods snapshot that at the call that adds the rider (the attacks and
 * rerolls declared so far); a {@link TurnSpec} resolves it when the plan is built,
 * giving a rider the rerolls listed before it in `riders` and a substitute or
 * condition every reroll. Both spellings of one turn therefore watch the same
 * sources. For `not-fired` it is the single required id of the rider being negated —
 * negating a set of riders has no unambiguous meaning, so the type does not offer it.
 */
export type Trigger =
  | { on: Exclude<AttackTriggerOn, "first-hit" | "every-hit">; of?: readonly string[] }
  | { on: "first-hit"; of?: readonly string[]; perSource?: PerSource }
  | { on: "every-hit"; of?: readonly string[]; max?: number; perSource?: PerSource }
  | { on: "not-fired"; of: string }
  | { on: "dice-match"; of: readonly string[] };

/**
 * A payload that depends on which source landed: source id → the payload dealt when that
 * source lands (its damage type, the target's scale for it). A source not listed deals the
 * rider's own `damage`. Keys are attack or attack-shaped rider ids the rider watches; a tag
 * is not accepted. Only `first-hit` and `every-hit` riders take one.
 */
export type PerSource = Readonly<Record<string, RiderPayload>>;

/** Anything that can produce a PMF: `RollBuilder`, `AttackBuilder`, `SaveBuilder`, or a `PMF`. */
export interface ToPMF {
  toPMF(eps?: number): PMF;
}

/**
 * Rider or attack damage. Raw strings are not accepted; wrap one in `d("…")`. On a
 * crit, a rider's dice double and its flats do not: a builder through
 * `doubleDice()`, a `d("…")` string by rewriting its dice terms (`d("2d6+5")` crits
 * as `4d6+5`), a pool inside, then pooled. A bare `PMF` is a fixed distribution with
 * no dice to double, so it is added as-is on a crit. A `d("…")` attack string crits on
 * its own roll: with no crit clause, at its natural 20, with its hit dice doubled.
 */
export type Damage = PMF | ToPMF;

/**
 * The context a row rolls in once the turn state is resolved: what the conditions and
 * grants in force do to it.
 */
export interface RowContext {
  /** The d20 roll type after every grant and condition has combined with the row's own. */
  rollType: RollType;
  /** Every hit lands (no attack roll). */
  autoHit: boolean;
  /** Every landing is a crit. */
  critOnHit: boolean;
  /** A save row fails without rolling. */
  autoFail: boolean;
  /** The target takes double damage from this row. */
  vulnerable: boolean;
  /** Dice subtracted from the target's save roll. */
  penaltyDice: readonly { count: number; sides: number }[];
  /**
   * Ids of the riders whose dice are part of this row's own damage roll in this state: riders
   * that list the row in `joins` and still have a landing left. Sorted; empty for nearly every row.
   */
  joined: readonly string[];
}

/**
 * What a row declares about itself, filled by builders, so the turn knows which effects apply to it.
 *
 * `rollType` is the row's own final d20 before the state's effects: its own walked advantage, three
 * own dice as `"elven accuracy"`, a save row's target d20. `advantageDice: 3` upgrades only an
 * advantage the STATE grants to three dice; it never makes an own `"advantage"` three dice.
 * `pinned`: `rollType` replaces the roll and every advantage or disadvantage the state adds.
 */
export interface RowCheck {
  /** An attack roll, a target's save, or a payload that lands without a roll. */
  kind: "attack" | "save" | "auto";
  /** Melee or ranged, for condition rules keyed by range; attack rows only. */
  range?: "melee" | "ranged";
  /** The save's ability, for condition rules keyed by ability; save rows only. */
  ability?: string;
  /** The row's own roll type before any effect. */
  rollType: RollType;
  /** How many d20s a net advantage rolls: 2, or 3 with Elven Accuracy. */
  advantageDice: 2 | 3;
  /** The roll type is fixed: no grant or condition changes it. */
  pinned: boolean;
  /** The row hits without rolling. */
  autoHit: boolean;
  /** Every landing of the row is a crit. */
  autoCrit: boolean;
  /** The save always fails. */
  autoFail: boolean;
}

/** A source whose PMF depends on the state it rolls in: the turn resolves a {@link RowContext} and asks for it. */
export interface ContextualSource {
  /** What the row declares; read once, when the turn is built. Not the builders' `check`. */
  readonly rowCheck: RowCheck;
  /** The row's outcome-labelled PMF in the given context. */
  under(context: RowContext): PMF;
  /**
   * The row's outcome-labelled PMF in `context` once a first-hit substitute (`reroll-keep-higher`)
   * is spent on it: what the reroll actually does to this row, in place of the keep-higher of its
   * base payload. Use it where the reroll is not keep-higher of the whole payload: dice that join
   * the row in some states (`context.joined`), a reroll of only some of the dice (`maxOf2(weapon) ⊕
   * rider`), or one that must use the new roll. Read per landing outcome and normalised: the d20
   * stands as `under(context)` rolled it, so a hit spends into this PMF's hit damage at the row's
   * own hit odds, and a crit likewise. Absent means keep-higher of the base payload.
   *
   * Such a row spends on every landing: a `below` policy or a `dice-match` rider over it is
   * refused (`unsupported-policy`, `unsupported-trigger`). `Turn.sample` draws a spent row's
   * damage from this PMF, with the first roll's damage dice shown as not kept.
   */
  rerolledUnder?(context: RowContext): PMF;
  /**
   * P(the row deals more than 0 damage of `type` after the target's scale), given it lands as a hit
   * and as a crit, in `context` (its `joined` riders' dice included; a `vulnerable` context has the
   * target's scales off). Read where a condition with `dealing` watches the row.
   */
  dealt?(type: string, context: RowContext): { hit: number; crit: number };
  /**
   * The builder behind `under(context)`, when the row has dice structure to roll; absent means
   * "sample the PMF and show a chip". `undefined` from a present method means the same for that context.
   *
   * Contract: the builder's PMF is EXACTLY `under(context)`, vulnerability included. It is already in
   * `context` (roll type, `autoHit`/`critOnHit`, `autoFail`, penalty dice, `joined` dice, and for a
   * `vulnerable` context the doubling, with the target's scales off where the row models them) and
   * is sampled with no further context; the sampler never scales what it returns. A consumer that
   * cannot build such a roll for a context returns `undefined` there.
   */
  rollUnder?(context: RowContext): AttackBuilder | SaveBuilder | RollBuilder | undefined;
  /**
   * The row's outcome-labelled PMF over its miss branch once that miss is rolled again by `mode` in
   * `context` (see `AttackBuilder.missRerolled`). Absent: the turn uses `rollUnder(context)` when it
   * returns an AttackBuilder, else refuses (`no-rebindable-source`).
   */
  missRerolledUnder?(context: RowContext, mode: MissRerollSpec): PMF;
  /**
   * For an `add-dN` or `add-flat:N` mode (Precision, Guided Strike): the mass of the row's misses in `context` the rescue is never
   * spent on (a natural 1, or a shortfall the die or bonus cannot cover); see `AttackBuilder.missRerollUnspent`. The row's miss payload is assumed independent of the
   * d20 roll, as it is for an attack builder, so the unspent share of the miss mass carries the same damage distribution. Absent: the turn uses `rollUnder(context)`.
   */
  missRerollUnspentUnder?(context: RowContext, mode: MissRerollSpec): number;
}

/**
 * A {@link Damage}, or a {@link ContextualSource} whose PMF depends on the turn state. A
 * damage source must resolve to an *outcome-labelled* PMF carrying hit/crit/miss, which no
 * type can express. Supplying one that does not is a `not-an-attack` {@link TurnSpecError}
 * at build time, not a compile error.
 */
export type Source = Damage | ContextualSource;

/**
 * One payload, or several to convolve: Flurry of Blows is `[flurry, flurry]`. A list of
 * several attacks deals their exact summed damage, but it is one payload, not attacks
 * that each land: nothing can watch it in `of`, and it never joins a default `of`. To
 * watch each strike, declare each as its own rider.
 */
export type RiderDamage = Damage | readonly Damage[];

/**
 * How a rider reads a save row among its sources, since a save has no hit or crit to land on:
 *
 * - `fail`: a failed save lands, whatever damage it dealt; a success never does.
 * - `damage`: "when you deal damage". A failed save that dealt damage lands, and so does a success
 *   under `saveHalf()` that dealt some. A save that dealt nothing (a failure of 0, a pass whose
 *   half floors to 0, a pass with no `saveHalf()`) does not.
 *
 * Everything else is a miss to the rider: `first-miss` and `any-miss` fire on it. It applies to the
 * save rows among a rider's sources only; an attack lands on a hit or a crit whatever it says. A
 * save row is unwatchable without it (`not-an-attack`). A landed save is a hit and never a crit, so
 * `any-crit` never fires over one. Riders may read one save row under different kinds.
 */
export type SaveLanding = "fail" | "damage";

/**
 * The payload a rider deals when one particular source lands: its own damage and, if the
 * doubled-dice default is wrong for it, its own crit damage. Self-contained: a listed
 * source never falls back to the rider's `critDamage`.
 */
export interface RiderPayload {
  damage: RiderDamage;
  critDamage?: RiderDamage;
}

/** Everything about a rider except what it does and when — see `Turn.onFirstHit`. */
export interface RiderOptions {
  /** Required only if another rider names this one in `of`. */
  id?: string;
  /**
   * Which attacks to watch: attack ids, attack-shaped rider ids, or tags (declared, or set by
   * `AttackBuilder.tagged()`); one name or a list. Defaults to the attacks declared so far, plus
   * any attack-shaped `any-miss` / `first-miss` rider declared so far (see {@link Trigger}).
   */
  of?: string | readonly string[];
  /**
   * Defaults to `damage` with its dice doubled (builders and `d("…")` strings that can double);
   * an attack or save builder or string, or a bare `PMF` part, is added as-is. A rider that
   * rolls its own attack — one attack, or a list of several — crits on its own roll, so
   * giving it one is an `unused-crit-damage` error.
   */
  critDamage?: RiderDamage;
  /**
   * How this rider reads a save row among its `of` (see {@link SaveLanding}). Attack
   * sources ignore it. A `not-fired` rider carrying one is `unsupported-trigger`: it
   * watches a rider, not attacks.
   */
  landing?: SaveLanding;
  /**
   * For a first-hit rider named in `of` (a partner): its attacks where this landing counts (default:
   * all of them). See {@link Rider.where}; a condition over the same `of` reads it too.
   */
  where?: Readonly<Record<string, readonly string[]>>;
  /** Attack ids whose own damage roll this call's dice join: damage only. See {@link Rider.joins}. */
  joins?: readonly string[];
  /** One condition name or several (any-of): the rider lands only where the row's creature has one. See {@link ConditionSpec.targetHas}. */
  targetHas?: string | readonly string[];
}

/**
 * What a rider deals on one attack it lands on: as a plain hit, as a crit, and both where that hit
 * used up a vulnerability (doubled, the target's scales off).
 */
export interface LandingPayload {
  onHit: PMF;
  onCrit: PMF;
  vulnerable: { onHit: PMF; onCrit: PMF };
}

/**
 * The rolls behind a {@link LandingPayload}: each builder's PMF is EXACTLY the payload's for that
 * landing (`onHit`, `onCrit`, and `vulnerable.onHit` / `vulnerable.onCrit` where the landing used up a
 * vulnerability). `onCrit` is the crit roll itself (dice already doubled, or whatever the rule says);
 * the sampler never doubles or scales any of them. `vulnerable` may be omitted: a vulnerable landing
 * is then drawn from `at(...).vulnerable` as a chip (exact), never as the plain roll doubled.
 */
export interface LandingRoll {
  onHit: RollBuilder;
  onCrit: RollBuilder;
  vulnerable?: { onHit: RollBuilder; onCrit: RollBuilder };
}

/** Rider damage that depends on the attack it lands on: its type and the target's scale for that attack. */
export interface ContextualPayload {
  at(attackId: string): LandingPayload;
  /** P(the payload on `attackId` deals more than 0 damage of `type` after the target's scale), as a plain hit and as a crit. */
  dealt?(type: string, attackId: string): { hit: number; crit: number };
  /**
   * The builders behind `at(attackId)`, when the payload has dice to roll (the twin of
   * {@link ContextualSource.rollUnder}): their PMFs equal `at(attackId)`'s exactly, sampled with no
   * further context and never scaled by the sampler (see {@link LandingRoll}). Absent means "draw the
   * PMF and show a chip"; `undefined` from a present method means the same for that attack. May be
   * called once per landing: return cheap or cached builders.
   */
  rollAt?(attackId: string): LandingRoll | undefined;
}

/**
 * An `any-crit` rider may land on its first `max` crits (default 1). A rider id in `of` is a
 * partner: the rider lands where that partner lands, on the partner's attacks listed in `where`
 * (default: all of them).
 */
export type Rider = (Trigger | { on: "any-crit"; of?: readonly string[]; max?: number }) & {
  id?: string;
  /** Also a {@link ContextualPayload}: per attack it lands on, with its vulnerable payload. */
  damage: RiderDamage | ContextualPayload;
  critDamage?: RiderDamage;
  /** `"any"` lands whatever the source's outcome, a miss included, once it happens. */
  landing?: SaveLanding | "any";
  /** The probability, in `[0, 1]`, that the rider happens at all this turn: one coin for the whole turn. */
  happens?: number;
  /**
   * Attack ids whose own damage roll this rider's dice join (one reroll pool). On such a row,
   * while the rider has a landing left, the row's source rolls with the rider in `joined` and the
   * rider deals nothing beside it; its landing still counts.
   */
  joins?: readonly string[];
  /** For a rider named in `of`: the partner's attacks where its landing counts (default: all of them). */
  where?: Readonly<Record<string, readonly string[]>>;
  /** Lands only where, in the state the landing row rolled in, its creature has at least one of these conditions. See {@link ConditionSpec.targetHas}. */
  targetHas?: readonly string[];
};

/** How an attack is declared: `id` names it for `of`; `tag` groups it with others. */
export interface AttackOptions {
  id?: string;
  /**
   * A name several attacks can share. An `of` entry that is not an id expands to
   * every attack carrying that tag, so a reordered turn cannot silently retarget
   * the way a positional `attack 2` can. A tag matching nothing is `unknown-id`.
   */
  tag?: string;
  /**
   * The probability the attack happens at all, in `[0, 1]`; defaults to 1. With
   * `1 − chance` probability the attack does **not** happen: it deals no damage,
   * is **not** a miss for `any-miss` / `first-miss`, and is **not** a landing for
   * a hit trigger — the turn proceeds as if the attack were never declared. It
   * replaces gating a source's PMF in place (`applyHitFrequency`), which a
   * not-happened attack must not do: that folds the skipped mass into the
   * missNone outcome and lets a skipped round spend a `next-attack` grant or fire
   * a miss trigger.
   */
  chance?: number;
  /** The creature the attack is aimed at; defaults to `"target"`. Effects on that creature apply to it. */
  target?: string;
  /**
   * The attack happens only where an earlier row `of` landed, at its own place in the turn. An attack
   * that does not happen consumes nothing; its `chance` is a further coin.
   *
   * - `of` names an earlier attack: it happens where that attack landed for `landing` (a hit, damage
   *   dealt, a crit, or `"any"`: it happened).
   * - `of` lists several earlier attacks: it happens where at least one of them landed for `landing`
   *   (Cleave, Sudden Strike, Quivering Palm: "when you hit a creature with ..."). The gate is read in
   *   the same walk as everything else, so it is exact jointly with the turn's riders and conditions:
   *   a row gated on `landing: "crit"` over the Attack action's rows (Great Weapon Master's Hew) sees
   *   the prone those same rows' Topple saves left, not an independent mixture. One name and a list of
   *   that one name are the same gate.
   * - `of` names a rider: it happens where that rider fired this turn, the event whose probability is
   *   `fireProbability(rider)` ("immediately after you deal Sneak Attack damage"). For a `first-hit`
   *   rider over several attacks that is "some attack hit", not "the first attack hit". A rider is
   *   read as a whole, so `"hit"`, `"damage"` and `"any"` all mean the rider fired; the rider's own
   *   `landing` says what counts as its landing. Every row in the rider's `of` must come before the
   *   gated attack (`unknown-id` otherwise). A `not-fired` rider, a rider that rolls its own attack and
   *   a rider that may not happen (`happens` below 1) are `unsupported-trigger`, and so is a rider in a
   *   list of several rows or under `landing: "crit"`.
   *
   * `landing: "crit"` reads attack rolls only: a save or a plain roll in `of` is `not-an-attack`.
   *
   * A name that is both an attack and a rider is `duplicate-id`, so there is no ambiguity.
   */
  after?: { of: string | readonly string[]; landing: "hit" | "damage" | "crit" | "any" };
}

/**
 * A bare source gets the id `attack 1`, `attack 2`, … in declaration order.
 *
 * Unlike {@link Rider}, the id lives in a wrapper rather than on the value
 * itself: an attack's value is a builder or PMF that this module does not own,
 * so there is nowhere to hang a field.
 */
export type Attack = Source | (AttackOptions & { source: Source });

/**
 * When a substitute may be spent: on the first landing it sees (`always`, the
 * default), only when the base payload total (dice plus the payload's own flat
 * bonus, excluding separate-damage channels) is below the threshold for that
 * mode (`below`; a landing spends regardless when no later watched step can
 * still land in that turn state), or by backward induction (`optimal` — not
 * supported in this release).
 */
export type SubstitutePolicy =
  | { kind: "always" }
  | { kind: "below"; hit: number; crit: number }
  | { kind: "optimal" };

/**
 * A once-per-turn rewrite of a watched attack's outcome or payload. Two kinds:
 *
 * - `{ on: "first-hit", substitute: "reroll-keep-higher" }`: at the first watched landing the
 *   policy accepts, the attack's base payload is replaced by a transform of itself. The
 *   JSON-safe form of `Turn.onFirstHit(keepBestDamage())`; callers write the factory, never the
 *   string.
 * - `{ on: "first-miss", substitute: "hit" }`: the first watched attack that misses hits
 *   instead, in turn order — any miss, a natural 1 included, after the roll's own advantage or
 *   reroll. The converted row is a plain hit, never a crit: it deals the row's hit damage and is
 *   a landing for every rider and condition a hit lands. Every watched source must roll to hit
 *   and not be watched by an attack-shaped miss rider (the reroll resolves first, so convert the
 *   reroll instead). No policy. `Turn.convertFirstMiss()`; `fireProbability(id)` is P(converted).
 * - `{ on: "first-miss", substitute: "crit" }`: the same, but the converted row is a natural 20: a
 *   crit, dealing the row's crit damage and landing every rider and condition a crit lands
 *   (Stroke of Luck: "turn the roll into a 20"). `Turn.convertFirstMissToCrit()`.
 *
 * Several conversions (`hit` or `crit`) may watch one attack: they chain in declaration order. At a
 * watched miss the first one still unspent converts it, so a later one converts only a miss the
 * earlier ones left (Boon of Combat Prowess, then Noble Scion's Minor Wish). A conversion still
 * shares no attack with a reroll or a first-hit transform (`duplicate-substitute`).
 */
export interface SubstituteSpec {
  id?: string;
  on: "first-hit" | "first-miss";
  /**
   * Omit it: defaults to every declared attack plus every attack-shaped `any-miss` /
   * `first-miss` rider, the same sources the chaining spelling watches (see {@link Trigger}).
   */
  of?: readonly string[];
  /** Named transform, so a {@link TurnSpec} stays JSON-safe and persistable. */
  substitute: "reroll-keep-higher" | "hit" | "crit" | "reroll";
  /** `reroll` only; default `"reroll"`. */
  mode?: MissRerollSpec;
  /** Defaults to `{ kind: "always" }`. `first-hit` only. */
  policy?: SubstitutePolicy;
}

/**
 * One granted modifier: what it does to the attack rolls that read it, how long it
 * lasts, and which attack rolls read it. JSON-safe — the persisted form of a
 * `Grant` built with `advantage().untilNextAttack()` and friends.
 *
 * - `advantage` / `disadvantage` combine with the reading attack's own roll type by
 *   cancellation; a net advantage rolls as many dice as that attacker's
 *   `advantageDice` (`ACBuilder.threeDiceAdvantage()`).
 * - `critOnHit` makes every landing attack a crit; a natural 1 still misses.
 * - `until: "next-attack"` is consumed by the next attack roll that reads it, hit or
 *   miss; `"end-of-turn"` lasts for the rest of the turn.
 * - `to` lists attack ids, attack-shaped rider ids or tags. Omitted, every later
 *   attack roll reads it, attack-shaped riders included (an attack-shaped `any-miss`
 *   rider that would read it is refused; see {@link Trigger}).
 */
export interface GrantSpec {
  advantage?: true;
  disadvantage?: true;
  critOnHit?: true;
  until: "next-attack" | "end-of-turn";
  to?: readonly string[];
}

/** What a condition does to an attack roll against the creature. */
export type AttackRuleModifier = "advantage" | "disadvantage" | "critOnHit" | "vulnerable";

/** What a condition does to the creature's save; `disadvantage` is `saveDisadvantage`. */
export type SaveRuleModifier = "autoFail" | "saveDisadvantage" | "disadvantage";

/** What a condition does to a row it applies to. */
export type Modifier = AttackRuleModifier | SaveRuleModifier;

/**
 * A condition's effect on rows, as data: the modifiers an attack against the creature gets
 * by range, and the modifiers its saves get by ability.
 */
export interface ConditionRule {
  /** Modifiers on attack rolls against the creature, by the attack's range. */
  attack?: { melee?: readonly AttackRuleModifier[]; ranged?: readonly AttackRuleModifier[] };
  /** Modifiers on the creature's saves, keyed by ability (its full name or three-letter form). */
  save?: Readonly<Partial<Record<AbilityName, readonly SaveRuleModifier[]>>>;
  /** The creature's own attack rolls and ability checks. Neither is a row of a turn, so a turn never reads this; it is data for consumers. */
  own?: { attack?: readonly ("advantage" | "disadvantage")[]; check?: readonly ("advantage" | "disadvantage")[] };
  /** A non-negative integer taken off every D20 Test the creature makes (2024 Exhaustion: 2 × level). A turn reads it on the creature's saves. */
  d20Penalty?: number;
  /** The condition the creature is left with when this one ends early (Unconscious leaves Prone). */
  onEnd?: { condition: string; rule: ConditionRule };
}

/** One effect a grant puts on a creature. Every effect states its lifetime. */
export type EffectSpec =
  | GrantSpec
  | { condition: string; rule: ConditionRule; until: "end-of-turn" | "until-damaged" }
  | { vulnerability: true; until: "next-hit" }
  | { saveDisadvantage: true; until: "end-of-turn" | "next-save"; to?: readonly string[] }
  | { savePenalty: { count: number; sides: number }; until: "end-of-turn" | "next-save"; to?: readonly string[] };

/**
 * A grant's save, state-aware: a DC and bonus the library rolls in the target's current
 * context, or a fail chance computed from that context.
 */
export type GrantSaveSpec =
  | { ability?: string; dc: number; bonus: number; rollType?: RollType }
  | { ability?: string; failChance: (context: RowContext) => number };

/**
 * Grants applied by the outcomes of earlier attacks to later attack rolls: "a hit
 * gives the next attack advantage". The JSON-safe form of `Turn.onEveryHit(grant)`.
 *
 * `on` says which outcome among `of` applies the grants: `every-hit` on each
 * landing, `first-hit` on the first landing only, `any-crit` on each crit,
 * `first-miss` on the first miss, `any-miss` on each miss. Miss damage
 * (`halfOnMiss`, `onMiss`) is a miss, never a landing.
 *
 * `chance` is the probability each application takes (a target's failed save);
 * `grants` apply on that branch and `onSave` on the other one. Each application
 * rolls it afresh, except that an application whose grants are all `end-of-turn`
 * and all already in force is skipped: nothing is rolled and `onSave` does not
 * apply. An application with any `next-attack` grant is always rolled.
 */
export interface ConditionSpec {
  id?: string;
  /**
   * Adds `first-crit` (the first crit among `of` only) and `start` (in force from the start
   * of the turn, on the `target` creature).
   */
  on: AttackTriggerOn | "first-crit" | "start";
  /**
   * Omit it: defaults to every declared attack plus every attack-shaped `any-miss` /
   * `first-miss` rider (see {@link Trigger}). May also name a first-hit, first-crit or
   * any-crit rider: the condition fires where that rider landed.
   */
  of?: readonly string[];
  /** For a rider named in `of`: the attacks where its landing counts (default: every attack it watches). */
  where?: Readonly<Record<string, readonly string[]>>;
  /** In `[0, 1]`; defaults to 1. */
  chance?: number;
  /**
   * Applies only where, in the state the landing row rolled in (before its own landing applies anything), the row's
   * creature has at least one of these conditions: a condition effect (`condition(name, rule)`) or an `onEnd` left
   * behind, from `atStart` or any grant. A name nothing in the turn applies never opens the gate. Not on
   * `first-hit`, `first-crit` or `first-miss` (`unsupported-trigger`).
   */
  targetHas?: readonly string[];
  /** How a save row among `of` lands the condition: on a failed save or on damage dealt (see {@link SaveLanding}). */
  landing?: SaveLanding;
  /** The landing must deal damage of this type. */
  dealing?: string;
  /** The creature a `start` condition is on. */
  target?: string;
  /** The target's save against the grants: one, or several of which the target picks the likeliest pass. */
  save?: GrantSaveSpec | readonly GrantSaveSpec[];
  /** Applied on the fail branch, or with probability `chance`. */
  grants: readonly EffectSpec[];
  /** Applied on the success branch. Requires `chance`. */
  onSave?: readonly EffectSpec[];
  /** Optional ("you can"): the turn takes it only where that raises the mean. */
  optional?: true;
}

/**
 * A probability the walk reports without adding any damage: read it with
 * {@link Turn.fireProbability}. JSON-safe. Only `any-crit` exists today: P(at least one of `of`
 * crit), from the walk itself, so a `critOnHit` grant, a reroll, a substitute and a
 * `chance` on the attack are all accounted for. A row that cannot crit (a save, a flat
 * payload) is skipped, so the default `of` works on a mixed turn; a probe with no source
 * that can crit reports 0.
 *
 * `of` takes the same names as a rider's (attack ids, attack-shaped rider ids, tags) and
 * defaults to every declared attack plus every attack-shaped `any-miss` / `first-miss` rider,
 * the way a condition's does. `id` defaults to `probe 1`, `probe 2`, … in declaration order. A
 * probe keeps its source group live to the end of the walk, so it counts against
 * {@link MAX_TRIGGER_GROUPS} for the whole turn, and no `of` can name it.
 */
export interface ProbeSpec {
  id?: string;
  on: "any-crit";
  of?: readonly string[];
}

export interface TurnSpec {
  attacks: readonly Attack[];
  riders?: readonly Rider[];
  substitutes?: readonly SubstituteSpec[];
  conditions?: readonly ConditionSpec[];
  /** Probabilities to report; see {@link ProbeSpec}. They add no damage. */
  observe?: readonly ProbeSpec[];
  /** The most distinct turn states the walk may carry; more is `too-many-states`. */
  stateLimit?: number;
}

export type TurnSpecErrorCode =
  | "unknown-id"
  | "duplicate-id"
  | "self-reference"
  | "cycle"
  | "not-an-attack"
  | "unused-crit-damage"
  | "too-many-groups"
  | "too-many-counters"
  | "no-dice-descriptor"
  | "duplicate-substitute"
  | "attack-after-rider"
  | "no-rebindable-source"
  | "unsupported-trigger"
  | "unsupported-policy"
  /** @deprecated Never thrown since 0.17: flags share bits, and a turn past the bit budget is `too-many-states`. */
  | "too-many-flags"
  | "unknown-key"
  | "non-string-id"
  /** A row's check names a range other than `melee` / `ranged`. */
  | "unknown-range"
  /** A row's check or a save names an ability the turn does not know. */
  | "unknown-ability"
  /** The walk would carry more distinct states than `stateLimit` allows. */
  | "too-many-states"
  /** A save is declared without the ability it is made with, where a condition rule needs one. */
  | "save-without-ability"
  /**
   * The joint distribution of a turn whose conditions need a damage type dealt (`dealing`): the
   * library knows only the odds a landing dealt the type, so it answers every per-row and per-rider
   * reader and `mean()`, but not the turn's joint `pmf`.
   */
  | "dealing-joint-unsupported";

/**
 * A malformed turn. `code` is a stable contract: consumer UIs map it to their own
 * states (greyed dropdown option, "trigger missing" row error, …) instead of
 * re-implementing validation.
 */
export class TurnSpecError extends Error {
  constructor(
    readonly code: TurnSpecErrorCode,
    readonly id: string,
    message: string
  ) {
    super(message);
    this.name = "TurnSpecError";
  }
}

/**
 * How many distinct `of` sets a single turn may keep live at once.
 *
 * A group is live from the first step that can advance it to the last step that reads it (to the
 * end of the walk, for an `every-hit` rider or a probe), and two groups whose lives do not overlap
 * share one slot, so a turn may name more than this many source sets as long as no more than this
 * many are live together. A `bounce()` chain has two live at a time whatever its length: each
 * beam's group dies after its one reader.
 *
 * Each live group multiplies the state space, so the cap is a cost ceiling rather than a modelling
 * limit. Measured on four attacks with two riders per group (every group fed by multiple
 * independent sources, the expensive dense case): 2.1ms for one group, 3.1 for two, 5.9 for
 * three, 23.5 for four, roughly 4x per group. A `bounce()` chain is the opposite case: each group
 * is fed by exactly ONE step, and the chain is strictly sequential (group N+1 only ever reads a
 * nonzero state once group N has already resolved), so its reachable state space grows close to
 * linearly rather than combinatorially; see `dice-match.test.ts`'s latency measurement.
 *
 * 9, not 4: a turn tracking 9 independent dense groups is the pathological case the latency table
 * above warns about, but every turn 0.14 accepted stays valid, and real builds use one or two (the
 * goliath rogue/monk/paladin uses one).
 */
export const MAX_TRIGGER_GROUPS = 9;

/**
 * How many capped `every-hit` riders may watch one attack, counting riders that share their
 * sources and their `max` once (they apply on the same landings, so they share a counter).
 *
 * Every attack a capped rider watches carries a with-rider and a without-rider draw set per
 * such rider, so the draws double with each one: a cost ceiling, not a modelling limit. Six
 * counters means 64 draw sets on an attack; real builds use one or two (a maneuver die pool,
 * a hex).
 */
export const MAX_CAPPED_COUNTERS = 6;
