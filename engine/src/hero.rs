//! Dominion hero progression shared by simulation, replay, and planning.
use crate::{calc, data, state::DominionState};

pub fn create_hero(s: &mut DominionState, class: &str) -> bool {
    if !s.hero_class.is_empty() || !is_basic_class(class) {
        return false;
    }
    s.hero_class = class.into();
    s.hero_experience = 0.0;
    s.hero_skills.clear();
    s.hero_renown = 0;
    s.hero_class_changed = false;
    s.hero_last_battle_reward_day = None;
    true
}

fn is_basic_class(class: &str) -> bool {
    data::hero_class(class).is_some_and(|c| c.enabled && c.class_type == "basic")
}

pub fn available_renown(s: &DominionState) -> i64 {
    s.hero_renown - s.hero_skills.values().sum::<i64>() * data::hero_constants().renown_per_rank
}

pub fn rank_up_skill(s: &mut DominionState, key: &str) -> bool {
    let c = data::hero_constants();
    if !data::hero_skill(key).is_some_and(|skill| skill.enabled)
        || s.hero_skills.get(key).copied().unwrap_or_default()
            >= calc::hero_level(s).min(c.max_skill_rank)
        || available_renown(s) < c.renown_per_rank
    {
        return false;
    }
    *s.hero_skills.entry(key.into()).or_default() += 1;
    true
}

fn can_switch(s: &DominionState, class: &str) -> bool {
    !s.hero_class.is_empty() && s.hero_class != class && s.hero_class != "scion"
}

pub fn can_change_class(s: &DominionState, class: &str, _round_day: i64) -> bool {
    let Some(c) = data::hero_class(class) else {
        return false;
    };
    can_switch(s, class)
        && c.enabled
        && !s.hero_class_changed
        && (c.class_type == "basic"
            || (c.requirement_stat == "stat_total_land_conquered"
                && s.stat_total_land_conquered >= c.requirement_value))
}

pub fn change_class_pre_round(s: &mut DominionState, class: &str) -> bool {
    if !is_basic_class(class) || !can_switch(s, class) || s.round_started || s.protection_finished {
        return false;
    }
    s.hero_class = class.into();
    true
}

pub fn change_class(s: &mut DominionState, class: &str, _round_day: i64) -> bool {
    change_class_with_upgrades(s, class, &[])
}

/// Live class changes keep upgrades, refund ranks and lose a share of total renown.
/// Validate every optional choice before changing the dominion.
pub fn change_class_with_upgrades(s: &mut DominionState, class: &str, choices: &[String]) -> bool {
    if !can_change_class(s, class, s.round_day) {
        return false;
    }
    let offered = |key: &String, upgrade: &data::HeroUpgrade| {
        upgrade.level == 0
            && upgrade.active
            && upgrade.classes.iter().any(|v| v == class)
            && !s.hero_upgrades.contains(key)
    };
    if !choices.iter().all(|key| {
        data::hero_upgrade(key).is_some_and(|u| u.r#type != "directive" && offered(key, u))
    }) {
        return false;
    }
    let mut granted = data::get()
        .heroes
        .upgrades
        .iter()
        .filter(|(key, u)| offered(key, u) && (u.r#type == "directive" || choices.contains(key)))
        .map(|(key, _)| key.clone())
        .collect::<Vec<_>>();
    granted.sort();
    for key in granted {
        let refund = data::hero_upgrade(&key)
            .and_then(|u| u.perks.get("tech_refund"))
            .copied()
            .unwrap_or_default();
        if refund > 0.0 {
            // All simulator techs are directly researched (no shared tech grants).
            let count = s.techs.len();
            let refunds = count.min(5) as f64 + count.saturating_sub(5) as f64 * (refund / 100.);
            s.resource_tech += (calc::tech_cost(s) as f64 * refunds) as i64;
            s.techs.clear();
        }
        s.hero_upgrades.push(key);
    }
    s.hero_experience = s
        .hero_experience
        .min(data::hero_level_xp(calc::hero_level(s)));
    s.hero_skills.clear();
    s.hero_renown = (s.hero_renown as f64 * (1. - data::hero_constants().class_change_renown_loss))
        .floor() as i64;
    s.hero_class_changed = true;
    s.hero_class = class.into();
    true
}

/// One permanent pick per upgrade level. Level zero is reserved for class changes.
pub fn unlock_upgrade(s: &mut DominionState, key: &str) -> bool {
    let Some(u) = data::hero_upgrade(key) else {
        return false;
    };
    if !u.active
        || u.level == 0
        || calc::hero_level(s) < u.level
        || (!u.classes.is_empty() && !u.classes.contains(&s.hero_class))
        || s.hero_upgrades
            .iter()
            .filter_map(|key| data::hero_upgrade(key))
            .any(|old| old.r#type != "directive" && old.level == u.level)
    {
        return false;
    }
    s.hero_upgrades.push(key.into());
    true
}

/// Hero::save rounds once across all levels earned on this save. Later changes
/// to shrine coverage do not alter previously awarded renown.
pub fn set_experience(s: &mut DominionState, xp: f64) {
    if s.hero_class.is_empty() {
        return;
    }
    let levels = data::hero_level_for_xp(xp) - calc::hero_level(s);
    if levels > 0 {
        s.hero_renown += crate::rounding::round_int(
            (levels * data::hero_constants().renown_per_level) as f64
                * (1. + calc::hero_shrine_bonus(s)),
        );
    }
    s.hero_experience = xp;
}

pub fn collect_bounties(s: &mut DominionState, count: i64) {
    let c = data::hero_constants();
    sync_daily_rewards(s);
    let n = count.clamp(0, (c.bounty_daily_limit - s.bounties_collected).max(0));
    s.bounties_collected += n;
    s.resource_tech += c.bounty_reward_rp * n;
    set_experience(s, s.hero_experience + (c.bounty_reward_xp * n) as f64);
}

pub fn daily_ops_xp_cap(class: &str) -> f64 {
    let Some(c) = data::hero_class(class) else {
        return 0.;
    };
    c.ops_xp_cap.unwrap_or_else(|| {
        if ["magic", "spy"]
            .iter()
            .any(|k| c.xp.get(*k).is_some_and(|v| *v > 0.))
        {
            data::hero_constants().default_ops_xp_cap
        } else {
            0.
        }
    })
}

pub fn gain_ops_xp(s: &mut DominionState, value: f64, source: &str) {
    sync_daily_rewards(s);
    if value <= 0. || !matches!(source, "magic" | "spy") {
        return;
    }
    let remaining = (daily_ops_xp_cap(&s.hero_class) - s.daily_xp).max(0.);
    let raw = calc::hero_raw_experience_gain(s, value, source).min(remaining);
    if raw > 0. {
        set_experience(
            s,
            s.hero_experience + raw * calc::hero_experience_multiplier(s),
        );
        s.daily_xp += raw;
    }
}

pub fn sync_daily_rewards(s: &mut DominionState) {
    if s.daily_rewards_day != s.round_day {
        s.daily_xp = 0.0;
        s.bounties_collected = 0;
        s.daily_rewards_day = s.round_day;
    }
}

pub fn gain_exploration_xp(s: &mut DominionState, acres: i64) {
    if s.protection_finished && acres > 0 {
        set_experience(
            s,
            s.hero_experience + calc::hero_experience_gain(s, acres as f64, "exploration"),
        );
    }
}

pub fn can_invade(s: &DominionState) -> bool {
    data::hero_upgrade_perk(&s.hero_upgrades, "cannot_invade") == 0.
}

pub fn gain_invasion_xp(s: &mut DominionState, acres: i64, range_percent: f64) {
    if acres > 0 && range_percent >= 75. {
        set_experience(
            s,
            s.hero_experience + calc::hero_experience_gain(s, acres as f64, "invasion"),
        );
    }
}

pub fn gain_battle_xp(s: &mut DominionState) {
    if let Some(c) = data::hero_class(&s.hero_class) {
        if c.daily_battle_xp > 0 && s.hero_last_battle_reward_day != Some(s.round_day) {
            set_experience(s, s.hero_experience + c.daily_battle_xp as f64);
            s.hero_last_battle_reward_day = Some(s.round_day);
        }
    }
}

pub fn gain_tournament_win_xp(s: &mut DominionState) {
    if let Some(c) = data::hero_class(&s.hero_class) {
        set_experience(s, s.hero_experience + c.tournament_win_xp as f64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hero_state(class: &str) -> DominionState {
        let mut s = crate::config::start_state("advanced", 0, "human");
        assert!(create_hero(&mut s, class));
        s
    }

    #[test]
    fn class_change_preserves_level_and_upgrades_and_consumes_one_switch() {
        let mut s = hero_state("vanguard");
        assert!(!create_hero(&mut s, "champion"));
        assert!(!change_class_pre_round(&mut s, "scion"));
        assert!(change_class_pre_round(&mut s, "shadow"));
        assert!(change_class_pre_round(&mut s, "champion"));
        s.round_started = true;
        assert!(!change_class_pre_round(&mut s, "shadow"));
        s.building_shrine = 1;
        set_experience(&mut s, 2850.);
        assert_eq!(s.hero_renown, 6686);
        assert!(rank_up_skill(&mut s, "architect"));
        assert!(unlock_upgrade(&mut s, "letters_of_marque"));
        assert!(!unlock_upgrade(&mut s, "transmutation"));
        assert!(!unlock_upgrade(&mut s, "lead_from_the_front"));
        assert!(change_class(&mut s, "vanguard", 1));
        assert_eq!(s.hero_experience, 2300.);
        assert_eq!(available_renown(&s), 5014);
        assert!(s.hero_skills.is_empty());
        assert_eq!(s.hero_upgrades, ["letters_of_marque"]);
        assert!(!change_class(&mut s, "champion", 40));
    }

    #[test]
    fn scion_revised_strategy_is_optional_and_atomic() {
        let mut s = hero_state("shadow");
        s.stat_total_land_conquered = 499;
        assert!(!change_class(&mut s, "scion", 1));
        s.stat_total_land_conquered = 500;
        s.techs = (1..=6).map(|i| format!("tech_{i}_1")).collect();
        let expected = s.resource_tech + calc::tech_cost(&s) * 11 / 2;
        assert!(!change_class_with_upgrades(
            &mut s,
            "scion",
            &["martyrdom".into()]
        ));
        assert!(!unlock_upgrade(&mut s, "revised_strategy"));
        assert!(change_class_with_upgrades(
            &mut s,
            "scion",
            &["revised_strategy".into()]
        ));
        assert_eq!(s.hero_upgrades, ["disarmament", "revised_strategy"]);
        assert_eq!(s.resource_tech, expected);
        assert!(s.techs.is_empty());
    }

    #[test]
    fn level_up_records_shrine_coverage_and_ranks_spend_renown() {
        let mut s = hero_state("vanguard");
        gain_exploration_xp(&mut s, 200);
        assert_eq!(s.hero_experience, 0.);
        s.protection_finished = true;
        gain_exploration_xp(&mut s, 200);
        assert!(rank_up_skill(&mut s, "alchemist"));
        assert!(!rank_up_skill(&mut s, "farmer"));
        s.building_shrine = 20;
        gain_invasion_xp(&mut s, 90, 74.99);
        assert_eq!(s.hero_experience, 320.);
        gain_invasion_xp(&mut s, 90, 75.);
        assert_eq!(s.hero_experience, 500.);
        assert_eq!(s.hero_renown, 4000);
        assert!(rank_up_skill(&mut s, "alchemist"));
        assert!(!rank_up_skill(&mut s, "alchemist"));
        assert!(!rank_up_skill(&mut s, "steward"));
        assert!(rank_up_skill(&mut s, "privateer"));
        set_experience(&mut s, 8000.);
        for _ in 2..10 {
            assert!(rank_up_skill(&mut s, "alchemist"));
        }
        assert!(!rank_up_skill(&mut s, "alchemist"));
    }

    #[test]
    fn ops_and_champion_xp_reset_daily_and_bounties_remain_flat() {
        let mut s = hero_state("champion");
        s.round_day = 1;
        gain_ops_xp(&mut s, 50., "spy");
        gain_ops_xp(&mut s, 20., "magic");
        gain_battle_xp(&mut s);
        gain_battle_xp(&mut s);
        assert_eq!(s.hero_experience, 100.);
        s.round_day = 2;
        gain_battle_xp(&mut s);
        gain_ops_xp(&mut s, 30., "magic");
        gain_tournament_win_xp(&mut s);
        assert_eq!(s.hero_experience, 700.);
        let rp = s.resource_tech;
        collect_bounties(&mut s, 3);
        collect_bounties(&mut s, 12);
        assert_eq!(s.resource_tech - rp, calc::daily_bounty_research());
        assert_eq!(s.hero_experience, 780.);
        s.round_day += 1;
        collect_bounties(&mut s, 1);
        assert_eq!(s.hero_experience, 790.);
    }
}
