//! Deterministic treasure hunt forecast. The game rolls upgrades and the split
//! of the leftover budget at departure. A forecast never credits unrolled loot.

use crate::{
    calc,
    rounding::{rfloor, round_int},
    state::{DominionState, QueueEntry},
};
use serde::Serialize;
use std::collections::BTreeMap;

const HUNT_HOURS: i64 = 12;
const RARITIES: [(&str, i64, i64); 5] = [
    ("common", 5000, 10000),
    ("uncommon", 10000, 20000),
    ("rare", 25000, 50000),
    ("epic", 37500, 75000),
    ("legendary", 50000, 100000),
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Estimate {
    pub ships: i64,
    pub value: i64,
    pub finder_rarity: &'static str,
    pub maps: BTreeMap<&'static str, i64>,
    pub relics: BTreeMap<&'static str, i64>,
    pub leftover: i64,
}

pub fn spy_ratio(s: &DominionState) -> f64 {
    let units: i64 = (1..=4)
        .map(|i| {
            rfloor(
                calc::military_slot_count(s, i) as f64
                    * calc::unit_perk_scalar(s, i, "counts_as_spy"),
            )
        })
        .sum();
    let raw =
        (s.military_spies + 2 * s.military_assassins + units) as f64 / s.total_land().max(1) as f64;
    let bonus = calc::race_perk(s, "spy_power")
        + calc::race_perk(s, "spy_power_offense")
        + calc::spell_perk(s, "spy_power")
        + calc::tp(s, "spy_power");
    raw * (1.0
        + bonus / 100.0
        + calc::hero_perk_multiplier(s, "spy_power")
        + calc::hero_perk_multiplier(s, "ops_power"))
}

pub fn search_progress(s: &DominionState, intensity: i64) -> f64 {
    if !s.protection_finished || s.round_day < 4 {
        return 0.0;
    }
    search_progress_at(spy_ratio(s), intensity)
}

pub fn search_progress_at(offensive_spa: f64, intensity: i64) -> f64 {
    if !matches!(intensity, 1 | 2) {
        return 0.0;
    }
    intensity as f64 * 2.8 * (offensive_spa - 0.25).max(0.0)
}

fn finder_tier(land: i64, offensive_spa: f64) -> usize {
    let land_score = ((land as f64 - 350.0) / 5650.0).clamp(0.0, 1.0);
    let score = (land_score + offensive_spa.clamp(0.0, 1.0)) / 2.0;
    ((score * RARITIES.len() as f64).floor() as usize).min(RARITIES.len() - 1)
}

pub fn finder_rarity(land: i64, offensive_spa: f64) -> &'static str {
    RARITIES[finder_tier(land, offensive_spa)].0
}

pub fn is_rarity(key: &str) -> bool {
    RARITIES.iter().any(|&(rarity, _, _)| key == rarity)
}

pub fn market_price(rarity: &str, hours_held: i64) -> Option<i64> {
    let &(_, min, max) = RARITIES.iter().find(|&&(key, _, _)| key == rarity)?;
    Some(round_int(
        min as f64 + (max - min) as f64 * (hours_held.clamp(0, 48) as f64 / 48.0),
    ))
}

pub fn estimate(s: &DominionState) -> Estimate {
    let ships = rfloor(s.resource_treasure_ships).max(0);
    let raw_cost = calc::construct_platinum_raw(s) + calc::construct_lumber_raw(s);
    let factor = (raw_cost as f64 / 1000.0).max(0.1).powf(1.5);
    let per_hour = 4.2 * (s.round_day.max(1) + 2) as f64 / factor;
    let value = round_int(ships as f64 / calc::SHIPS_PER_BUILDING_HOUR * per_hour);
    let tier = finder_tier(s.total_land(), spy_ratio(s));
    let mut result = Estimate {
        ships,
        value,
        finder_rarity: RARITIES[tier].0,
        maps: BTreeMap::new(),
        relics: BTreeMap::new(),
        leftover: value,
    };
    for &(key, min, max) in RARITIES[..=tier].iter().rev() {
        if min + max <= result.leftover {
            result.maps.insert(key, 1);
            result.leftover -= min + max;
            break;
        }
    }
    for &(key, min, max) in RARITIES[..=tier].iter().rev() {
        let cost = (min + max) / 2;
        let count = result.leftover / cost;
        if count > 0 {
            result.relics.insert(key, count);
            result.leftover -= count * cost;
        }
    }
    result
}

pub fn can_send(s: &DominionState) -> bool {
    s.protection_finished
        && s.round_day >= 4
        && calc::round_toggle(s, "treasure_hunts", None)
        && rfloor(s.resource_treasure_ships) > 0
        && !s
            .queue
            .iter()
            .any(|q| q.source == "expedition" && q.resource == "resource_ships" && q.amount > 0)
}

pub fn send(s: &mut DominionState) -> bool {
    if !can_send(s) {
        return false;
    }
    let amount = rfloor(s.resource_treasure_ships);
    s.resource_treasure_ships -= amount as f64;
    s.queue.push(QueueEntry {
        source: "expedition".into(),
        resource: "resource_ships".into(),
        hours: HUNT_HOURS,
        amount,
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finder_threshold_and_market_cap_follow_relic_rules() {
        assert_eq!(finder_rarity(350, 0.0), "common");
        assert_eq!(finder_rarity(6000, 1.2), "legendary");
        assert_eq!(search_progress_at(0.25, 2), 0.0);
        assert_eq!(search_progress_at(0.75, 2), 2.8);
        assert_eq!(search_progress_at(1.0, 3), 0.0);
        assert_eq!(market_price("rare", 0), Some(25000));
        assert_eq!(market_price("rare", 24), Some(37500));
        assert_eq!(market_price("rare", 49), Some(50000));
    }
}
