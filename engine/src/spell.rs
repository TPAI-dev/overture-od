//! Self-spell costs, durations, and cast application.
//! Apply tech and mastery adjustments before rounding, then apply Amplify
//! and round again. The planner has no realm wonder inputs.

use crate::calc;
use crate::data;
use crate::rounding::round_int;
use crate::state::{ActiveSpell, DominionState};

const WIZARD_MASTERY_CAP: i64 = 1_000;
const WIZARD_MASTERY_MAX_COST_DISCOUNT: f64 = -0.20;

fn amplify_applies(s: &DominionState, key: &str) -> bool {
    data::spell_is_self(key)
        && data::spell_cooldown(key) == 0
        && s.spells
            .iter()
            .any(|spell| spell.key == "amplify_magic" && spell.duration > 0)
}

/// Exact mana charged for a self-spell on the current state.
///
pub fn mana_cost(s: &DominionState, key: &str) -> i64 {
    let mut multiplier = 1.0 + data::tech_perk(&s.techs, "spell_cost") / 100.0;
    if data::spell_is_self(key) {
        multiplier += data::tech_perk(&s.techs, "self_spell_cost") / 100.0;
    }
    if data::spell_is_racial(key) {
        multiplier += data::tech_perk(&s.techs, "racial_spell_cost") / 100.0;
    }
    if key == "fools_gold" {
        multiplier += data::tech_perk(&s.techs, "fools_gold_cost") / 100.0;
    }
    multiplier += s.wizard_mastery.min(WIZARD_MASTERY_CAP) as f64 / WIZARD_MASTERY_CAP as f64
        * WIZARD_MASTERY_MAX_COST_DISCOUNT;

    let mut cost = round_int(data::spell_cost_mana(key) * s.total_land() as f64 * multiplier);
    if amplify_applies(s, key) {
        cost = round_int(cost as f64 * (1.0 + calc::spell_perk(s, "self_spell_cost") / 100.0));
    }
    cost
}

pub fn duration(s: &DominionState, key: &str) -> i64 {
    let duration = data::spell_duration(key);
    if amplify_applies(s, key) {
        round_int(duration as f64 * (1.0 + calc::spell_perk(s, "self_spell_duration") / 100.0))
    } else {
        duration
    }
}

/// Return the mana charged, or zero for a refused cast.
pub fn cast_self_spell(s: &mut DominionState, key: &str) -> i64 {
    if !data::spell_castable_in_context(key, &s.race, s.protection_finished)
        || s.wizard_strength < 30.0
    {
        return 0;
    }

    let new_duration = duration(s, key);
    if let Some(active) = s
        .spells
        .iter()
        .find(|spell| spell.key == key && spell.duration > 0)
    {
        // Live self-spell recasts only extend a shorter remaining duration;
        // Amplify itself may never be refreshed while active.
        if active.duration >= new_duration || key == "amplify_magic" {
            return 0;
        }
    }

    let mana = mana_cost(s, key);
    if s.resource_mana < mana {
        return 0;
    }

    // Capture this before mutating the active-spell list. Casting Amplify itself
    // does not consume the new spell; casting the next eligible self-spell does.
    let consumed_amplify = amplify_applies(s, key);
    s.resource_mana -= mana;
    s.wizard_strength -= data::spell_cost_strength(key) as f64
        + data::hero_upgrade_perk(&s.hero_upgrades, "self_spell_strength_cost");
    s.spells.retain(|spell| spell.key != key);
    s.spells.push(ActiveSpell {
        key: key.to_string(),
        duration: new_duration,
    });

    // SpellActionService applies cancellation perks after activating the new spell.
    if let Some(spell_data) = data::get().spells.get(key) {
        let cancelled = spell_data
            .perks
            .iter()
            .filter(|(perk, value)| perk.starts_with("cancels_") && **value != 0.0)
            .filter_map(|(perk, _)| perk.strip_prefix("cancels_"))
            .collect::<Vec<_>>();
        s.spells
            .retain(|active| !cancelled.iter().any(|key| *key == active.key.as_str()));
    }
    if consumed_amplify {
        s.spells.retain(|spell| spell.key != "amplify_magic");
    }
    mana
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config;

    #[test]
    fn mastery_then_amplify_use_two_rounding_steps() {
        let mut s = config::advanced_start();
        s.race = "human".into();
        s.wizard_mastery = 501;
        s.spells.push(ActiveSpell {
            key: "amplify_magic".into(),
            duration: 6,
        });

        // round(2.5 * 350 * (1 - .1002)) = 787; Amplify then doubles it.
        assert_eq!(mana_cost(&s, "midas_touch"), 1_574);
        assert_eq!(duration(&s, "midas_touch"), 18);
    }

    #[test]
    fn amplified_cast_consumes_amplify_and_keeps_extended_target() {
        let mut s = config::advanced_start();
        s.race = "human".into();
        s.protection_finished = true;
        s.resource_mana = 10_000;
        s.spells.push(ActiveSpell {
            key: "amplify_magic".into(),
            duration: 6,
        });

        assert_eq!(cast_self_spell(&mut s, "midas_touch"), 1_750);
        assert!(!s.spells.iter().any(|spell| spell.key == "amplify_magic"));
        assert_eq!(
            s.spells
                .iter()
                .find(|spell| spell.key == "midas_touch")
                .map(|spell| spell.duration),
            Some(18)
        );
    }

    #[test]
    fn successful_cast_applies_cancels_perks_for_every_caller() {
        let mut s = config::advanced_start();
        s.race = "wood-elf-rework".into();
        s.protection_finished = true;
        s.resource_mana = 10_000;
        s.spells.push(ActiveSpell {
            key: "gaias_shadow".into(),
            duration: 7,
        });
        s.spells.push(ActiveSpell {
            key: "harmony".into(),
            duration: 5,
        });

        assert!(cast_self_spell(&mut s, "gaias_light") > 0);
        assert!(s.spells.iter().any(|spell| spell.key == "gaias_light"));
        assert!(!s.spells.iter().any(|spell| spell.key == "gaias_shadow"));
        assert!(s.spells.iter().any(|spell| spell.key == "harmony"));
    }

    #[test]
    fn refused_cast_does_not_apply_cancels_perks() {
        let mut s = config::advanced_start();
        s.race = "wood-elf-rework".into();
        s.protection_finished = true;
        s.resource_mana = 0;
        s.spells.push(ActiveSpell {
            key: "gaias_shadow".into(),
            duration: 7,
        });

        assert_eq!(cast_self_spell(&mut s, "gaias_light"), 0);
        assert!(s.spells.iter().any(|spell| spell.key == "gaias_shadow"));
        assert!(!s.spells.iter().any(|spell| spell.key == "gaias_light"));
    }
}
