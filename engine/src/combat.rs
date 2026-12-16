//! Post-protection combat calculators — faithful ports of the pinned ruleset's
//! MilitaryCalculator / RangeCalculator. Pure functions over `DominionState` (and a
//! second land value for range). NOT used by the protection sim; this is the
//! attacker/full-round layer, validated against the oracle's golden vectors.

use crate::calc;
use crate::config::*;
use crate::rounding::{rceil, round_int};
use crate::state::DominionState;

pub const LAND_TYPE_KEYS: [&str; 7] = [
    "plain", "mountain", "swamp", "cavern", "forest", "hill", "water",
];

/// Per-type land result from InvadeActionService::handleLandGrabs.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
pub struct InvasionLandBreakdown {
    pub defender_loses: [i64; 7],
    pub attacker_gains: [i64; 7],
    pub total_lost: i64,
    pub total_gained: i64,
    pub auto_rezone_type: Option<String>,
    pub auto_rezone_percent: f64,
}

/// Reduction applied to a DEFENDER's DP multiplier by THIS dominion's temples when it
/// attacks: `min(1.35% × temples/land, 27%)` (MilitaryCalculator::getTempleReduction;
/// wonder `enemy_defense` term = 0 here).
pub fn temple_reduction(s: &DominionState) -> f64 {
    let land = calc::total_land(s).max(1) as f64;
    (TEMPLE_DP_REDUCTION_COEF * s.building_temple as f64 / land).min(TEMPLE_DP_REDUCTION_MAX)
}

/// Defensive power this dominion shows to an attacker whose temple reduction is
/// `attacker_temple_reduction`. Mirrors getDefensivePower(..., multiplierReduction):
/// raw × max(mult − reduction, 1) × morale, floored at the minimum-defense gate (the
/// non-attacking-forces path, i.e. land-based defenses apply).
pub fn defensive_power_vs(s: &DominionState, attacker_temple_reduction: f64) -> f64 {
    let dp = calc::defensive_power_raw(s)
        * calc::defensive_power_multiplier_reduced(s, attacker_temple_reduction)
        * calc::morale_multiplier(s);
    dp.max(calc::min_defense(s))
}

/// Offensive power per acre of land (getOffensivePowerRatio).
pub fn offensive_power_ratio(s: &DominionState) -> f64 {
    calc::offensive_power(s) / calc::total_land(s).max(1) as f64
}

/// Defensive power per acre of land (getDefensivePowerRatio).
pub fn defensive_power_ratio(s: &DominionState) -> f64 {
    calc::defensive_power(s) / calc::total_land(s).max(1) as f64
}

/// Relative size of `target` vs `attacker`, as a percentage (getDominionRange):
/// `target_land / attacker_land × 100`. 100 = same size.
pub fn dominion_range(attacker_land: i64, target_land: i64) -> f64 {
    target_land as f64 / attacker_land.max(1) as f64 * 100.0
}

/// Whether `attacker` may invade `target` at all (RangeCalculator::isInRange, no guard
/// membership → both modifiers = MINIMUM_RANGE 0.4). Symmetric land-ratio band.
pub fn in_range(attacker_land: i64, target_land: i64) -> bool {
    let (a, t) = (attacker_land as f64, target_land as f64);
    let m = MINIMUM_RANGE;
    t >= a * m && t <= a / m && a >= t * m && a <= t / m
}

// ----------------------------------------------------------------------------
// Invasion outcome (InvadeActionService). No-war, non-repeat base case (war bonuses
// and repeat-invasion penalties need realm/history the protection engine doesn't carry).
// ----------------------------------------------------------------------------

/// The defender's DP as the attacker actually faces it — reduced by the attacker's
/// temples (getDefensivePowerWithTemples). Draftees count (base case: attacker has no
/// `ignore_draftees` spell).
pub fn defensive_power_with_temples(target: &DominionState, attacker: &DominionState) -> f64 {
    defensive_power_vs(target, temple_reduction(attacker))
}

/// Offensive power AGAINST a specific target — like `offensive_power`, but including the
/// landRatio-dependent `offense_staggered_land_range` perk that the target-less version
/// omits (so it equals `offensive_power` for races without that perk). Assumes the whole
/// army is sent; the per-unit pairing/land/building/prestige perks already fold in.
pub fn offensive_power_combat(attacker: &DominionState, target: &DominionState) -> f64 {
    offensive_power_with_warships(attacker, target, 0)
}

pub fn offensive_power_with_warships(
    attacker: &DominionState,
    target: &DominionState,
    warships: i64,
) -> f64 {
    let land_ratio = calc::total_land(target) as f64 / calc::total_land(attacker).max(1) as f64;
    let raw: f64 = (1..=4)
        .map(|slot| {
            (calc::unit_offense_modified(attacker, slot)
                + calc::unit_offense_staggered(attacker, slot, land_ratio))
                * calc::military_slot_count(attacker, slot) as f64
        })
        .sum::<f64>()
        + calc::pairing_offense_bonus(attacker);
    raw * invasion_offense_multiplier(attacker, warships) * calc::morale_multiplier(attacker)
}

// Conversions share the invasion multiplier, but only combat power includes morale.
fn invasion_offense_multiplier(attacker: &DominionState, warships: i64) -> f64 {
    calc::offensive_power_multiplier(attacker) + calc::warship_offense_bonus(attacker, warships)
}

/// Acres the target loses on a successful hit (MilitaryCalculator::getLandLost, no war):
/// a piecewise function of the land ratio × 0.75 × attacker land, floored at 10.
pub fn land_lost(attacker_land: i64, target_land: i64) -> i64 {
    let a = attacker_land as f64;
    let ratio = target_land as f64 / a.max(1.0);
    let base = if ratio < 0.55 {
        0.304 * ratio * ratio - 0.227 * ratio + 0.048
    } else if ratio < 0.75 {
        0.154 * ratio - 0.069
    } else {
        0.129 * ratio - 0.048
    };
    let acres = base * LAND_LOSS_MULTIPLIER * a; // war multiplier = 1
    crate::rounding::rfloor(acres).max(10)
}

/// Total acres the attacker GAINS = conquered + generated (bonus) land. Non-repeat:
/// generated = conquered × LAND_GEN_RATIO, so gained = conquered × (1 + LAND_GEN_RATIO).
pub fn land_gained(attacker_land: i64, target_land: i64) -> i64 {
    let conquered = land_lost(attacker_land, target_land);
    conquered + crate::rounding::round_int(conquered as f64 * LAND_GEN_RATIO)
}

// InvadeActionService::handleResearchPoints uses defender losses before generated land.
const INVASION_TECH_CHANGE_BASE: i64 = 250;

pub fn invasion_research_points_no_war(
    attacker: &DominionState,
    target_land: i64,
    success: bool,
    repeat_invasion: bool,
) -> i64 {
    if !success || repeat_invasion {
        return 0;
    }

    let attacker_land = calc::total_land(attacker);
    let range_pct = dominion_range(attacker_land, target_land);
    let range_multiplier = if range_pct < 60.0 {
        0.0
    } else if range_pct < 75.0 {
        0.5
    } else {
        1.0
    };
    if range_multiplier == 0.0 {
        return 0;
    }

    let base = (5 * land_lost(attacker_land, target_land)).max(INVASION_TECH_CHANGE_BASE);
    let perk_multiplier = 1.0
        + calc::race_perk(attacker, "tech_production") / 100.0
        + calc::race_perk(attacker, "tech_production_invasion") / 100.0
        + calc::round_perk_multiplier(attacker, "tech_production")
        + calc::hero_upgrade_multiplier(attacker, "tech_production_invasion");
    round_int(base as f64 * range_multiplier * perk_multiplier)
}

fn land_by_type(s: &DominionState) -> [i64; 7] {
    [
        s.land_plain,
        s.land_mountain,
        s.land_swamp,
        s.land_cavern,
        s.land_forest,
        s.land_hill,
        s.land_water,
    ]
}

/// Distribute the defender's total conquered acres across its land types exactly like
/// LandCalculator::getLandLostByLandType: largest land type first, `rceil(type × ratio)`, with
/// the final type clamped to the remaining total. Stable sorting preserves LandHelper order on ties.
pub fn land_lost_by_type(target: &DominionState, total_lost: i64) -> [i64; 7] {
    let land = land_by_type(target);
    let total = land.iter().sum::<i64>().max(1);
    let mut remaining = total_lost.clamp(0, total);
    let ratio = remaining as f64 / total as f64;
    let mut order: Vec<(usize, i64)> = land.iter().copied().enumerate().collect();
    order.sort_by(|a, b| b.1.cmp(&a.1));
    let mut lost = [0i64; 7];
    for (idx, amount) in order {
        if remaining == 0 {
            break;
        }
        let n = rceil(amount as f64 * ratio).clamp(0, remaining);
        if n > 0 {
            lost[idx] = n;
            remaining -= n;
        }
    }
    lost
}

/// Apply Low Tide before racial spells. PHP sorts the land losses by target acreage
/// and keeps that insertion order to break equal fractional remainders.
pub fn rezone_gains(
    attacker: &DominionState,
    gains: &mut [i64; 7],
    order: [usize; 7],
) -> Option<(usize, &'static str, f64)> {
    let home = calc::race_home_land_type(&attacker.race);
    let low = calc::spell_perk(attacker, "auto_rezone_water_to_home");
    let tide = low > 0.0 && home != "water";
    let mut last = None;
    if tide {
        let dst = LAND_TYPE_KEYS.iter().position(|&t| t == home)?;
        rezone_share(gains, &[6], dst, low);
        last = Some((dst, home, low));
    }
    for (dst, key) in [(4, "auto_rezone_forest"), (6, "auto_rezone_water")] {
        let pct = calc::spell_perk(attacker, key);
        if pct > 0.0 {
            let sources: Vec<_> = order
                .into_iter()
                .filter(|&i| i != dst && (!tide || i != 6))
                .collect();
            rezone_share(gains, &sources, dst, pct);
            return Some((dst, LAND_TYPE_KEYS[dst], pct));
        }
    }
    last
}

fn rezone_share(gains: &mut [i64; 7], sources: &[usize], dst: usize, pct: f64) {
    let mut remainders = Vec::new();
    let mut exact = 0.0;
    let mut moved = 0;
    for &i in sources {
        let share = gains[i] as f64 * (pct / 100.0);
        exact += share;
        let n = crate::rounding::rfloor(share);
        gains[i] -= n;
        moved += n;
        remainders.push((i, share - n as f64));
    }
    let total = round_int(crate::rounding::php_round(exact, 10));
    remainders.sort_by(|a, b| b.1.total_cmp(&a.1));
    for (i, _) in remainders.into_iter().take((total - moved).max(0) as usize) {
        gains[i] -= 1;
    }
    gains[dst] += total;
}

/// Full non-destructive land result for a successful invasion, including generated land and the
/// active attacker's Erosion/Verdant Bloom auto-rezone. `repeat_invasion` suppresses ordinary
/// generated land, matching the live service's repeat flag.
pub fn invasion_land_breakdown(
    attacker: &DominionState,
    target: &DominionState,
    repeat_invasion: bool,
) -> InvasionLandBreakdown {
    let attacker_land = calc::total_land(attacker);
    let target_land = calc::total_land(target);
    let total_lost = land_lost(attacker_land, target_land);
    let defender_loses = land_lost_by_type(target, total_lost);

    let mut attacker_gains = defender_loses.map(|acres| {
        acres
            + if repeat_invasion {
                0
            } else {
                round_int(acres as f64 * LAND_GEN_RATIO)
            }
    });
    let target_terrain = land_by_type(target);
    let mut order = [0, 1, 2, 3, 4, 5, 6];
    order.sort_by_key(|&i| std::cmp::Reverse(target_terrain[i]));
    let auto = rezone_gains(attacker, &mut attacker_gains, order);

    InvasionLandBreakdown {
        defender_loses,
        total_lost: defender_loses.iter().sum(),
        total_gained: attacker_gains.iter().sum(),
        attacker_gains,
        auto_rezone_type: auto.map(|(_, name, _)| name.to_string()),
        auto_rezone_percent: auto.map(|(_, _, pct)| pct).unwrap_or(0.0),
    }
}

/// Does `attacker` (sending all its offensive units) break `target`? OP > DP-with-temples.
pub fn invasion_successful(attacker: &DominionState, target: &DominionState) -> bool {
    offensive_power_combat(attacker, target) > defensive_power_with_temples(target, attacker)
}

/// Attacker overwhelmed: a failed hit where OP fell ≥ 20% short of DP (bonus attacker
/// casualties / reduced defender casualties). Never true on a success.
pub fn is_overwhelmed(attacker: &DominionState, target: &DominionState) -> bool {
    let op = offensive_power_combat(attacker, target);
    let dp = defensive_power_with_temples(target, attacker);
    if op > dp || dp <= 0.0 {
        return false;
    }
    (1.0 - op / dp) >= OVERWHELMED_PERCENTAGE
}

// ----------------------------------------------------------------------------
// Prestige & morale (PrestigeCalculator / InvadeActionService). Base case: no
// wonder or war perks. Morale affects the gain.
// ----------------------------------------------------------------------------

/// Attacker prestige GAINED on a successful 75–119-range hit (PrestigeCalculator::
/// getPrestigeGain = round(raw × multiplier)).
pub fn prestige_gain(attacker: &DominionState, target: &DominionState) -> i64 {
    let al = calc::total_land(attacker).max(1) as f64;
    let tl = calc::total_land(target) as f64;
    let range = tl / al;
    let raw = (range * PRESTIGE_RANGE_MULTIPLIER + PRESTIGE_CHANGE_BASE).min(PRESTIGE_CAP)
        + (tl + PRESTIGE_LAND_BASE).max(0.0) / PRESTIGE_LAND_FACTOR;
    let mult = 1.0 - (100 - attacker.morale) as f64 / 100.0
        + (calc::race_perk(attacker, "prestige_gains") + calc::tp(attacker, "prestige_gains"))
            / 100.0;
    let privateer = if target.race == "pirate" {
        calc::hero_perk_multiplier(attacker, "prestige_gains_vs_pirate")
    } else {
        0.0
    };
    round_int(raw * (mult + privateer))
}

/// Target prestige LOST on a successful hit (5% of its prestige, capped at the
/// attacker's gain). Returned negative.
pub fn prestige_loss(target: &DominionState, attacker_gain: i64) -> i64 {
    let loss =
        (target.prestige as f64 * PRESTIGE_LOSS_PERCENTAGE / 100.0).min(attacker_gain as f64);
    round_int(-loss)
}

/// Attacker prestige PENALTY on an overwhelmed / out-of-band failed hit: −5% of its
/// prestige, with a steeper scaling penalty for real targets below 60% range. Negative.
pub fn prestige_penalty(
    attacker: &DominionState,
    target: &DominionState,
    target_has_user: bool,
) -> i64 {
    let al = calc::total_land(attacker).max(1) as f64;
    let tl = calc::total_land(target) as f64;
    let range = tl / al;
    let mut loss = attacker.prestige as f64 * -(PRESTIGE_LOSS_PERCENTAGE / 100.0);
    if target_has_user && range < 0.60 {
        let scaling = 16.0 / (range * range);
        loss = -(attacker.prestige as f64).min((-loss).max(scaling));
    }
    round_int(loss)
}

// ----------------------------------------------------------------------------
// Casualties (InvadeActionService::handleOffensive/DefensiveCasualties).
// Unit perks plus active spell and researched-tech modifiers are modeled here.
// Hero skills also modify the casualty multiplier.
// ----------------------------------------------------------------------------

/// Dominion-wide casualty multiplier from active spells and researched techs.
/// This is the live calculator's `1 - min(0.8, reduction)` rule. Positive
/// casualty perks are penalties; negative perks reduce losses.
fn non_unit_casualty_multiplier(s: &DominionState, offensive: bool) -> f64 {
    let direction = if offensive {
        "casualties_offense"
    } else {
        "casualties_defense"
    };
    let tech_points = calc::tp(s, "casualties") + calc::tp(s, direction);
    let perk_points =
        calc::spell_perk(s, "casualties") + calc::spell_perk(s, direction) + tech_points;
    let reduction = -perk_points / 100.0 - calc::hero_perk_multiplier(s, "casualties");
    1.0 - reduction.min(0.8)
}

/// Per-slot casualty multiplier (CasualtiesCalculator::get{Offensive,Defensive}-
/// CasualtiesMultiplierForUnitSlot). Handles active spell and tech modifiers,
/// immortal (→ 0), immortal_vs_land_range (offense only), immortal_from_pairing,
/// flat unit casualty perks, and reduce_combat_losses. `units` is the sent army.
fn casualty_multiplier(
    s: &DominionState,
    slot: usize,
    land_ratio: f64,
    units: &[i64; 4],
    offensive: bool,
) -> f64 {
    // `cancels_immortal` is the live calculator's first spell gate: it restores
    // the unmodified multiplier and cancels every unit/non-unit reduction,
    // including immortality.
    if calc::spell_perk(s, "cancels_immortal") != 0.0 {
        return 1.0;
    }
    if calc::unit_perk_scalar(s, slot, "immortal") != 0.0 {
        return 0.0;
    }
    if offensive {
        let ivlr = calc::unit_perk_scalar(s, slot, "immortal_vs_land_range");
        if ivlr != 0.0 && land_ratio >= ivlr / 100.0 {
            return 0.0;
        }
    }
    // Flat reduction: `casualties` (both directions) takes precedence, else the
    // direction-specific perk. Value is negative (e.g. -25) → a positive reduction.
    let dir = if offensive {
        "casualties_offense"
    } else {
        "casualties_defense"
    };
    let cas = {
        let c = calc::unit_perk_scalar(s, slot, "casualties");
        if c != 0.0 {
            c
        } else {
            calc::unit_perk_scalar(s, slot, dir)
        }
    };
    let mut unit_bonus = 0.0;
    // Each paired defensive unit can make one sent unit immortal. When the paired
    // slot has zero offense, PHP draws the pairing count from troops at home;
    // otherwise it uses the paired slot's sent count.
    if offensive {
        if let Some(spec) = calc::unit_perk(s, slot, "immortal_from_pairing") {
            let parts = spec
                .as_str()
                .map(|value| value.split(',').collect::<Vec<_>>());
            if let Some(parts) = parts {
                if parts.len() >= 2 && units[slot - 1] > 0 {
                    let paired_slot = parts[0].trim().parse::<usize>().unwrap_or(0);
                    let number_required = parts[1].trim().parse::<i64>().unwrap_or(0);
                    if (1..=4).contains(&paired_slot) && number_required > 0 {
                        let paired_count = if calc::unit_offense(s, paired_slot) == 0.0 {
                            calc::military_slot_count(s, paired_slot)
                        } else {
                            units[paired_slot - 1]
                        };
                        unit_bonus += ((paired_count as f64 / number_required as f64)
                            / units[slot - 1] as f64)
                            .min(1.0);
                    }
                }
            }
        }
    }
    unit_bonus -= cas / 100.0;
    if offensive && land_ratio >= 0.75 {
        unit_bonus -= calc::unit_perk_scalar(s, slot, "casualties_offense_range") / 100.0;
    }
    // reduce_combat_losses pairing (none in the active race set; faithful if added).
    if let Some(rcl) =
        (1..=4).find(|&sl| calc::unit_perk_scalar(s, sl, "reduce_combat_losses") != 0.0)
    {
        let (cnt, total) = if offensive {
            (units[rcl - 1], units.iter().sum::<i64>())
        } else {
            let total = (1..=4)
                .map(|sl| calc::military_slot_count(s, sl))
                .sum::<i64>()
                + s.military_draftees;
            (calc::military_slot_count(s, rcl), total)
        };
        if total > 0 {
            unit_bonus += (cnt as f64 / total as f64) / 2.0;
        }
    }
    non_unit_casualty_multiplier(s, offensive) * (1.0 - unit_bonus)
}

/// Attacker units lost [u1..u4]. Base 8.5%; on a SUCCESS the killed count scales with the
/// share of the force needed to break the target, on a FAILURE the whole sent amount is
/// exposed; then × the per-slot multiplier. `fixed_casualties` units bypass all of this.
pub fn offensive_casualties(
    attacker: &DominionState,
    target: &DominionState,
    units: [i64; 4],
) -> [i64; 4] {
    let op = offensive_power_combat(attacker, target);
    let dp = defensive_power_with_temples(target, attacker);
    offensive_casualties_given(attacker, target, units, op, dp)
}

/// `offensive_casualties` with OP and DP supplied by the caller. Same per-slot multiplier
/// path (immortal → 0, `immortal_vs_land_range`, `fixed_casualties` bypass, spell/tech,
/// pairing, flat `casualties_*` reductions, `reduce_combat_losses`), reading `attacker`'s race/unit perks
/// — only the success flag and the needed-force share come from `op`/`dp`. For the intel
/// layer, which knows the sent OP and the target's temple-adjusted DP from scouted
/// multipliers it can't fold back into a full `DominionState`. `attacker` still needs its
/// race, the sent per-slot counts (for `reduce_combat_losses`), and land (land-ratio).
pub fn offensive_casualties_given(
    attacker: &DominionState,
    target: &DominionState,
    units: [i64; 4],
    op: f64,
    dp: f64,
) -> [i64; 4] {
    let total_sent: i64 = units.iter().sum();
    let mut lost = [0i64; 4];
    if total_sent <= 0 {
        return lost;
    }
    let success = op > dp;
    let pct = CASUALTIES_OFFENSIVE_BASE_PCT / 100.0;
    let avg_op = op / total_sent as f64;
    let needed = (dp / avg_op).round();
    let land_ratio = calc::total_land(target) as f64 / calc::total_land(attacker).max(1) as f64;
    for slot in 1..=4 {
        let amount = units[slot - 1];
        if amount == 0 {
            continue;
        }
        let fixed = calc::unit_perk_scalar(attacker, slot, "fixed_casualties");
        if fixed != 0.0 {
            lost[slot - 1] = crate::rounding::rceil(amount as f64 * fixed / 100.0);
            continue;
        }
        let unit_count = if success {
            (needed * (amount as f64 / total_sent as f64)).round()
        } else {
            amount as f64
        };
        let base = crate::rounding::rceil(unit_count * pct);
        let mult = casualty_multiplier(attacker, slot, land_ratio, &units, true);
        lost[slot - 1] = if (mult - 1.0).abs() > 1e-12 {
            crate::rounding::rceil(base as f64 * mult)
        } else {
            base
        };
    }
    lost
}

/// Defender losses on a hit: (draftees_lost, [u1..u4] lost). Base 3.6% × clamp(landRatio,
/// 0.4, 1) × (OP/DP), capped 4.8%; on a failure it scales linearly from 0 (overwhelmed)
/// to base at OP==DP. Per-slot multiplier then applies (immortal → 0; floored 0.9% when
/// the unit takes any casualties). Overwhelmed → none.
pub fn defensive_casualties(attacker: &DominionState, target: &DominionState) -> (i64, [i64; 4]) {
    let op = offensive_power_combat(attacker, target);
    let dp = defensive_power_with_temples(target, attacker);
    defensive_casualties_given(attacker, target, op, dp)
}

/// `defensive_casualties` with OP and DP supplied by the caller — see
/// `offensive_casualties_given` for why the intel layer needs this. Per-slot multipliers
/// still read `target`'s race/unit perks (immortal defenders → 0, flat `casualties_defense`,
/// etc.); `op`/`dp` only drive overwhelmed/scale.
pub fn defensive_casualties_given(
    attacker: &DominionState,
    target: &DominionState,
    op: f64,
    dp: f64,
) -> (i64, [i64; 4]) {
    let mut lost = [0i64; 4];
    // overwhelmed: failed hit where OP fell ≥ 20% short (mirrors `is_overwhelmed`, on the
    // supplied op/dp so it can't diverge from the casualty scaling below).
    if dp > 0.0 && op <= dp && (1.0 - op / dp) >= OVERWHELMED_PERCENTAGE {
        return (0, lost);
    }
    let success = op > dp;
    let mut pct = CASUALTIES_DEFENSIVE_BASE_PCT / 100.0;
    let land_ratio = calc::total_land(target) as f64 / calc::total_land(attacker).max(1) as f64;
    if success {
        pct *= crate::rounding::clamp(land_ratio, 0.4, 1.0);
        pct *= op / dp;
        pct = pct.min(CASUALTIES_DEFENSIVE_MAX_PCT / 100.0);
    } else {
        // linear from 0% at overwhelmed (OP/DP = 0.8) to base at OP==DP, ×(1/0.2)=×5
        pct *= (op / dp - (1.0 - OVERWHELMED_PERCENTAGE)) * (1.0 / OVERWHELMED_PERCENTAGE);
    }
    let floor = CASUALTIES_DEFENSIVE_MIN_PCT / 100.0;
    // Draftees (null slot): no immortal/casualties perk; per-slot multiplier = 1 for the
    // active race set (no reduce_combat_losses). recent-invasion modifier = 1.
    let draftees_lost = crate::rounding::rfloor(target.military_draftees as f64 * pct.max(floor));
    for slot in 1..=4 {
        if calc::unit_defense(target, slot) == 0.0 {
            continue;
        }
        let m = casualty_multiplier(target, slot, land_ratio, &[0; 4], false);
        let final_pct = if m > 0.0 { (pct * m).max(floor) } else { 0.0 };
        lost[slot - 1] =
            crate::rounding::rfloor(calc::military_slot_count(target, slot) as f64 * final_pct);
    }
    (draftees_lost, lost)
}

/// Home defensive power AFTER sending `units` on offense — they leave home for ~12h, so
/// this is the attacker's counter-attack exposure. `defensive_power` on the home army.
pub fn defensive_power_after_send(attacker: &DominionState, units: [i64; 4]) -> f64 {
    let mut home = attacker.clone();
    home.military_unit1 -= units[0];
    home.military_unit2 -= units[1];
    home.military_unit3 -= units[2];
    home.military_unit4 -= units[3];
    calc::defensive_power(&home)
}

/// Population over the housing cap (max(0, population − max_population)). A dominion is
/// "overpopulated" when this is > 0 — e.g. a target whose max-pop dropped after losing
/// land in an invasion. Pure state metric (population & max_population are validated).
pub fn overpopulation_excess(s: &DominionState) -> i64 {
    (calc::population(s) - calc::max_population(s)).max(0)
}

/// Units the attacker CONVERTS from the breaking force on a successful hit
/// (InvadeActionService::handleConversions) — returns [→u1,→u2,→u3,→u4] gained. Base
/// case: no conversion-rate spell perks, no upgrade_casualties. Faithful to the game's
/// hardcoded conversion-race list (note: spirit has the perk but does NOT convert).
pub fn conversions(attacker: &DominionState, target: &DominionState, units: [i64; 4]) -> [i64; 4] {
    let op = offensive_power_combat(attacker, target);
    let dp = defensive_power_with_temples(target, attacker);
    conversions_given(attacker, target, units, op, dp)
}

/// `conversions` with OP and DP supplied by the caller. Also wires the slot-3
/// Werewolf conversion enabled by Feral Hunger and the live conversion-rate
/// spell multiplier.
pub fn conversions_given(
    attacker: &DominionState,
    target: &DominionState,
    units: [i64; 4],
    op: f64,
    dp: f64,
) -> [i64; 4] {
    conversions_given_with_warships(attacker, target, units, op, dp, 0)
}

pub(crate) fn conversions_given_with_warships(
    attacker: &DominionState,
    target: &DominionState,
    units: [i64; 4],
    op: f64,
    dp: f64,
    warships: i64,
) -> [i64; 4] {
    let mut converted = [0i64; 4];
    if op <= dp {
        return converted;
    }
    if !matches!(
        attacker.race.as_str(),
        "lycanthrope" | "undead" | "vampire" | "dark-elf-rework" | "undead-rework"
    ) {
        return converted;
    }
    let land_ratio =
        (calc::total_land(target) as f64 / calc::total_land(attacker).max(1) as f64).min(1.0);
    // Round 51 makes conversion-rate bonuses fair-range only.
    let conv_mult = if land_ratio >= 0.75 {
        1.0 + calc::spell_perk(attacker, "conversion_rate") / 100.0
    } else {
        1.0
    };
    let off_mod = invasion_offense_multiplier(attacker, warships);
    let mut target_dp = dp;

    // (sentSlot, convertIntoSlot, base_offense_power, conversionRate), highest rate first.
    let mut converters: Vec<(usize, usize, f64, f64)> = Vec::new();
    for slot in 1..=4 {
        if units[slot - 1] == 0 {
            continue;
        }
        if let Some(serde_json::Value::String(spec)) = calc::unit_perk(attacker, slot, "conversion")
        {
            let p: Vec<&str> = spec.split(',').collect();
            if p.len() < 2 {
                continue;
            }
            let convert_slot: usize = p[0].trim().parse().unwrap_or(0);
            let divisor: f64 = p[1].trim().parse().unwrap_or(0.0);
            if !(1..=4).contains(&convert_slot) || divisor == 0.0 {
                continue;
            }
            converters.push((
                slot,
                convert_slot,
                calc::unit_offense(attacker, slot),
                1.0 / divisor,
            ));
        }
    }
    // Feral Hunger: sent Werewolves convert into Werewolves while the spell is active.
    let convert_werewolves = calc::spell_perk(attacker, "convert_werewolves");
    if convert_werewolves > 0.0 && units[2] > 0 {
        converters.push((
            3,
            3,
            calc::unit_offense(attacker, 3),
            1.0 / convert_werewolves,
        ));
    }
    converters.sort_by(|a, b| b.3.partial_cmp(&a.3).unwrap_or(std::cmp::Ordering::Equal));

    for (slot, convert_slot, power, rate) in converters {
        if target_dp <= 0.0 || power * off_mod <= 0.0 {
            continue;
        }
        let needed = crate::rounding::rceil(target_dp / (power * off_mod));
        let converting = needed.min(units[slot - 1]);
        target_dp -= converting as f64 * power * off_mod;
        let mut converts = converting as f64 * rate * conv_mult;
        if land_ratio < 0.75 {
            converts *= 1.25 * land_ratio * land_ratio; // bottom-feeding penalty
        }
        converted[convert_slot - 1] += crate::rounding::rfloor(converts);
    }
    converted
}

/// Apply self-effects triggered by a completed successful invasion. Round 51
/// Feast of Blood applies Satiated Thirst for 48 hours at 75%+ range.
pub fn apply_post_invasion_self_effects(
    attacker: &mut DominionState,
    success: bool,
    range_pct: f64,
) -> Vec<String> {
    if !success || range_pct < 75.0 || calc::spell_perk(attacker, "apply_satiated_thirst") == 0.0 {
        return Vec::new();
    }

    let key = "satiated_thirst";
    let duration = crate::data::spell_duration(key);
    if duration <= 0 {
        return Vec::new();
    }
    if let Some(active) = attacker.spells.iter_mut().find(|spell| spell.key == key) {
        active.duration = duration;
    } else {
        attacker.spells.push(crate::state::ActiveSpell {
            key: key.to_string(),
            duration,
        });
    }
    vec![key.to_string()]
}

/// Survivors with `upgrade_survivors: "toSlot,pct"` return as the upgraded
/// unit at 75%+ range. The result is a delta over the surviving army.
pub fn conversion_upgrades(
    attacker: &DominionState,
    surviving: [i64; 4],
    range_pct: f64,
) -> [i64; 4] {
    let mut delta = [0i64; 4];
    if !matches!(
        attacker.race.as_str(),
        "lycanthrope" | "undead" | "vampire" | "dark-elf-rework" | "undead-rework"
    ) || range_pct < 75.0
    {
        return delta;
    }
    for slot in 1..=4 {
        if surviving[slot - 1] == 0 {
            continue;
        }
        if let Some(serde_json::Value::String(spec)) =
            calc::unit_perk(attacker, slot, "upgrade_survivors")
        {
            let p: Vec<&str> = spec.split(',').collect();
            if p.len() < 2 {
                continue;
            }
            let to_slot: usize = p[0].trim().parse().unwrap_or(0);
            let pct: f64 = p[1].trim().parse().unwrap_or(0.0);
            if to_slot < 1 || to_slot > 4 || pct == 0.0 {
                continue;
            }
            let upgraded = crate::rounding::rfloor(surviving[slot - 1] as f64 * pct / 100.0);
            delta[slot - 1] -= upgraded;
            delta[to_slot - 1] += upgraded;
        }
    }
    delta
}

/// Units created from the attacker's own casualties on a successful hit
/// (InvadeActionService::handleConversions "Special case for Upgrades"):
/// `upgrade_casualties: "slot,pct"` returns `rfloor(lost * pct / 100)` units of
/// `slot` with the army. PHP applies it inside the conversion-race gate and with
/// a 75% range minimum.
pub fn casualty_upgrades(
    attacker: &DominionState,
    units_lost: [i64; 4],
    range_pct: f64,
) -> [i64; 4] {
    let mut gained = [0i64; 4];
    if !matches!(
        attacker.race.as_str(),
        "lycanthrope" | "undead" | "vampire" | "dark-elf-rework" | "undead-rework"
    ) {
        return gained;
    }
    for slot in 1..=4 {
        if range_pct < 75.0 || units_lost[slot - 1] <= 0 {
            continue;
        }
        if let Some(serde_json::Value::String(spec)) =
            calc::unit_perk(attacker, slot, "upgrade_casualties")
        {
            let p: Vec<&str> = spec.split(',').collect();
            if p.len() < 2 {
                continue;
            }
            let to_slot: usize = p[0].trim().parse().unwrap_or(0);
            let pct: f64 = p[1].trim().parse().unwrap_or(0.0);
            if !(1..=4).contains(&to_slot) || pct == 0.0 {
                continue;
            }
            gained[to_slot - 1] +=
                crate::rounding::rfloor(units_lost[slot - 1] as f64 * pct / 100.0);
        }
    }
    gained
}

// ----------------------------------------------------------------------------
// Return timing (InvasionService). OVERTURE does not model the Portals wonder,
// so only each unit's data-driven `faster_return` perk applies.
// ----------------------------------------------------------------------------

/// Hours slot `slot`'s units take to return from a hit: 12 minus the unit perk.
pub fn unit_return_hours(s: &DominionState, slot: usize) -> i64 {
    warship_return_hours(s) - calc::unit_perk_scalar(s, slot, "faster_return") as i64
}

pub fn warship_return_hours(s: &DominionState) -> i64 {
    (12 - calc::spell_perk(s, "faster_return") as i64).max(1)
}

/// Slowest return among slots actually sent; defaults to 12 for an empty send.
pub fn slowest_unit_return_hours(s: &DominionState, sent: [i64; 4]) -> i64 {
    (1..=4)
        .filter(|slot| sent[*slot - 1] > 0)
        .map(|slot| unit_return_hours(s, slot))
        .max()
        .unwrap_or(12)
}

/// Conquered/generated land always returns in 12 hours; unit perks do not alter it.
pub fn resource_return_hours() -> i64 {
    12
}

pub fn invasion_morale_cost(attacker: &DominionState, range_pct: f64) -> i64 {
    morale_cost(range_pct)
        + crate::data::hero_upgrade_perk(&attacker.hero_upgrades, "invasion_morale") as i64
}

/// Morale the attacker loses for an invasion (InvadeActionService::handleMoraleChanges):
/// 5, increased for hitting weak targets (< 75% range). `range_pct` is the % range.
pub fn morale_cost(range_pct: f64) -> i64 {
    let mut change = 5.0;
    if range_pct < 75.0 {
        let adj = ((range_pct / 100.0 - 0.4) * 100.0 / 7.0) - 5.0;
        change -= crate::rounding::php_round(adj, 0).max(-5.0);
    }
    change as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with_land(plain: i64) -> DominionState {
        let mut s = DominionState::default();
        s.land_plain = plain;
        s
    }

    #[test]
    fn temple_reduction_caps_at_27pct() {
        let mut s = with_land(1000);
        s.building_temple = 100; // 100/1000 = 10% → 1.35×10 = 13.5%
        assert!((temple_reduction(&s) - 0.135).abs() < 1e-9);
        s.building_temple = 300; // 30% → 1.35×30 = 40.5% → capped 27%
        assert!((temple_reduction(&s) - TEMPLE_DP_REDUCTION_MAX).abs() < 1e-9);
    }

    #[test]
    fn range_formula_and_band() {
        // target 800 vs attacker 1000 → 80%
        assert!((dominion_range(1000, 800) - 80.0).abs() < 1e-9);
        // MINIMUM_RANGE 0.4: in-range band is [40%, 250%]
        assert!(in_range(1000, 400)); // exactly 40%
        assert!(in_range(1000, 2500)); // exactly 250%
        assert!(!in_range(1000, 399)); // below band
        assert!(!in_range(1000, 2501)); // above band
    }

    #[test]
    fn morale_cost_base_and_weak_target() {
        assert_eq!(morale_cost(80.0), 5); // ≥75% range → flat 5
        assert_eq!(morale_cost(100.0), 5);
        // 60% range: adj = ((0.6−0.4)·100/7) − 5 = −2.143 → round −2 → 5 − (−2) = 7
        assert_eq!(morale_cost(60.0), 7);
    }

    #[test]
    fn dp_after_send_drops_home_defense() {
        let mut s = with_land(350);
        s.race = "human".to_string();
        s.military_unit2 = 1000; // archers stay home
        s.military_unit4 = 1000; // cavalry sent on offense
        let full = calc::defensive_power(&s);
        let after = defensive_power_after_send(&s, [0, 0, 0, 1000]);
        assert!(
            after < full,
            "sending units must lower home DP: {after} < {full}"
        );
    }

    #[test]
    fn overpopulation_excess_detects_overcrowding() {
        let mut s = with_land(350);
        s.race = "human".to_string();
        assert_eq!(overpopulation_excess(&s), 0); // empty dominion → no overpop
        s.military_unit1 = 5000; // far over the housing cap
        assert!(overpopulation_excess(&s) > 0);
    }
}
