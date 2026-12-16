use engine::{calc, config, data, plan};
use serde_json::json;

#[test]
fn round53_elite_orders_pay_updated_prices() {
    for (race, slot, price, ore) in [("icekin", 3, 995, 100), ("lycanthrope", 4, 1135, 110)] {
        let mut state = config::start_state("advanced", 0, race);
        state.resource_ore = 1000;
        let platinum = state.resource_platinum;
        plan::apply_action(
            &mut state,
            &json!({"type": "train", "data": {format!("military_unit{slot}"): 2}}),
        );
        assert_eq!(state.resource_platinum, platinum - 2 * price);
        assert_eq!(state.resource_ore, 1000 - 2 * ore);
        assert_eq!(state.military_draftees, 298);
        assert_eq!(state.queue[0].hours, 12);
    }
}

#[test]
fn official_round53_data_and_player_roster() {
    assert_eq!(data::get().races["sylvan"].units[3].cost["platinum"], 925);
    assert_eq!(
        data::get().spells["arcane_infusion"].perks["train_archmages_from_draftees"],
        1400.0
    );
    assert_eq!(data::get().races["demon"].units[1].power["offense"], 0.0);
    assert_eq!(data::get().races["demon"].units[2].power["offense"], 1.0);
    assert!(data::get().ruleset.production_overrides.is_empty());
    assert!(plan::overture_plan_error(&json!({"race":"pirate"})).is_none());
    assert!(plan::overture_plan_error(&json!({"race":"merfolk"})).is_none());
}

fn example_perks() -> Vec<data::RoundPerk> {
    serde_json::from_value(json!([
        {"key":"invest_bonus","value":10,"alignment":"good","untilDay":18},
        {"key":"invest_bonus","value":5,"alignment":"good","fromDay":19,"untilDay":33},
        {"key":"tech_production","value":15,"alignment":"evil","untilDay":33}
    ]))
    .unwrap()
}

#[test]
fn round_perks_respect_start_alignment_and_inclusive_days() {
    let mut good = config::start_state("advanced", 0, "human");
    good.round_perks = Some(example_perks());
    assert_eq!(calc::investment_multiplier(&good, "gems", "keep"), 1.0);
    good.protection_finished = true;
    for (day, expected) in [(1, 1.10), (18, 1.10), (19, 1.05), (33, 1.05), (34, 1.0)] {
        good.round_day = day;
        assert_eq!(calc::investment_multiplier(&good, "gems", "keep"), expected);
    }
    let mut evil = config::start_state("advanced", 1, "lycanthrope");
    evil.round_perks = Some(example_perks());
    evil.building_school = 35;
    assert_eq!(calc::investment_multiplier(&evil, "gems", "keep"), 1.0);
    assert_eq!(calc::tech_production(&evil), 36);
    evil.round_day = 34;
    assert_eq!(calc::tech_production(&evil), 31);
}

#[test]
fn empty_hours_advance_round_perk_calendar_and_override_context_survives_import() {
    let imported = plan::scenario_value_from_overture_plan(&json!({
        "race": "human", "daysLate": 17, "opening": {"home": 150, "farm": 120, "alchemy": 80},
        "roundPerks": example_perks(),
        "hours": vec![json!([]); 25]
    }));
    let scenario: plan::Scenario = serde_json::from_value(imported).unwrap();
    let steps = plan::run(&scenario);
    assert_eq!(steps[26].round_day, 18);
    assert_eq!(steps[27].round_day, 19);
    assert_eq!(
        calc::investment_multiplier(&steps[26], "gems", "keep"),
        1.10
    );
    assert_eq!(
        calc::investment_multiplier(&steps[27], "gems", "keep"),
        1.05
    );

    let imported = plan::scenario_value_from_overture_plan(&json!({
        "race": "human", "daysLate": 1, "roundStart": "-1 days", "roundPerks": []
    }));
    let scenario: plan::Scenario = serde_json::from_value(imported).unwrap();
    let state = plan::start_state(&scenario);
    assert_eq!(state.round_perks, Some(vec![]));
    assert_eq!(calc::investment_multiplier(&state, "gems", "keep"), 1.0);
}

#[test]
fn direct_actions_preserve_expired_round_perk_context() {
    let mut state = config::start_state("advanced", 33, "human");
    state.round_perks = Some(example_perks());
    state.resource_gems = 100;
    plan::apply_action(
        &mut state,
        &json!({"type": "improve", "resource": "gems", "data": {"keep": 100}}),
    );
    assert_eq!(state.round_day, 34);
    assert_eq!(state.improvement_keep, 1200);
}

#[test]
fn empty_oop_and_post_oop_plans_share_the_same_completed_protection_state() {
    let mut scenario: plan::Scenario = serde_json::from_value(json!({
        "race": "lycanthrope", "protectionType": "advanced",
        "openingBuild": {"home": 150, "farm": 120, "alchemy": 45, "school": 35},
        "roundPerks": example_perks(),
        "ticks": vec![json!([]); 48]
    }))
    .unwrap();
    let protection = plan::run(&scenario);
    let oop = protection.last().unwrap();
    assert!(oop.protection_finished);
    assert_eq!(oop.round_day, 1);
    assert!(!protection[protection.len() - 2].protection_finished);
    // Before the final tick, schools yield 31; OOP enables the +15% perk (36).
    assert_eq!(oop.resource_tech, 48 * 31);
    assert_eq!(calc::tech_production(oop), 36);
    scenario.post_oop_ticks = vec![vec![]];
    let continuation = plan::run(&scenario);
    assert_eq!(oop, &continuation[protection.len() - 1]);
    assert_eq!(continuation.last().unwrap().resource_tech, 48 * 31 + 36);
}

#[test]
fn seasonal_day_three_begins_after_48_live_hours() {
    let mut scenario: plan::Scenario = serde_json::from_value(json!({
        "race": "human", "protectionType": "advanced", "openingBuild": {"home": 250, "dock": 2},
        "roundPerks": [{"key":"enable_building", "value":"shipyard", "fromDay":3}],
        "ticks": vec![json!([]); 48],
        "postOopTicks": vec![json!([]); 49]
    }))
    .unwrap();
    let order = json!({"type":"construct", "data":{"building_shipyard":1}});
    scenario.post_oop_ticks[47].push(order.clone());
    assert!(plan::run_with_events(&scenario, &[])
        .unwrap_err()
        .contains("shipyard on day 2"));
    scenario.post_oop_ticks[47].clear();
    scenario.post_oop_ticks[48].push(json!({"type":"destroy", "data":{"dock":1}}));
    scenario.post_oop_ticks[48].push(order);
    let day_three = plan::run(&scenario).pop().unwrap();
    assert_eq!(day_three.round_day, 3);
    assert_eq!(day_three.resource_warships, 0.025);
}

#[test]
fn daily_land_claim_resets_after_24_post_protection_hours() {
    let mut scenario: plan::Scenario = serde_json::from_value(json!({
        "race": "human", "protectionType": "advanced",
        "openingBuild": {"home": 150, "farm": 120, "alchemy": 80},
        "ticks": vec![json!([]); 48],
        "postOopTicks": vec![json!([]); 25]
    }))
    .unwrap();
    for index in [0, 23, 24] {
        scenario.post_oop_ticks[index].push(json!({"type":"claim_land"}));
    }
    let steps = plan::run(&scenario);
    let before = &steps[steps.len() - 2];
    let after = steps.last().unwrap();
    assert_eq!(before.total_land(), 370);
    assert_eq!(after.total_land(), 390);
    assert_eq!(after.protection_ticks_remaining, 0);
}

#[test]
fn transmutation_requires_the_upgrade_and_uses_the_bank_tech_rate() {
    let mut state = config::start_state("advanced", 1, "human");
    let bank =
        json!({"type":"bank","source":"resource_mana","target":"resource_platinum","amount":100});
    let before = state.clone();
    plan::apply_action(&mut state, &bank);
    assert_eq!(state, before);
    plan::apply_action(&mut state, &json!({"type":"create_hero","class":"shadow"}));
    engine::hero::set_experience(&mut state, 1200.);
    plan::apply_action(
        &mut state,
        &json!({"type":"hero_upgrade","upgrade":"transmutation"}),
    );
    state.techs.push("tech_4_3".into());
    plan::apply_action(&mut state, &bank);
    assert_eq!(state.resource_mana, before.resource_mana - 100);
    assert_eq!(state.resource_platinum, before.resource_platinum + 115);
}

#[test]
fn disarmament_awards_discounted_land_only_for_eligible_buildings() {
    let mut state = config::start_state("advanced", 1, "human");
    state.stat_total_land_conquered = 500;
    state.building_dock = 20;
    state.building_farm = 20;
    plan::apply_action(&mut state, &json!({"type":"create_hero","class":"shadow"}));
    plan::apply_action(&mut state, &json!({"type":"hero_class","class":"scion"}));
    assert!(!engine::hero::can_invade(&state));
    plan::apply_action(
        &mut state,
        &json!({"type":"destroy","data":{"dock":5,"farm":8}}),
    );
    assert_eq!(state.discounted_land, 5);
}
