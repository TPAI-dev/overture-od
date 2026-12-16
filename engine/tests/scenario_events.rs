use std::collections::HashMap;

use engine::state::{ActiveSpell, DominionState};
use engine::{calc, combat, scenario_event, tick};

fn invasion_state() -> DominionState {
    let mut state = DominionState::default();
    state.race = "human".to_string();
    state.land_plain = 1_000;
    state.peasants = 1_000;
    state.military_draftees = 3_000;
    state.military_unit1 = 300;
    state.military_unit4 = 300;
    state.resource_boats = 20.0;
    state.resource_food = 1_000_000;
    state.morale = 100;
    state.prestige = 250;
    state
}

#[test]
fn invasion_queues_typed_land_and_slot_specific_returns() {
    let mut state = invasion_state();
    state.military_draftees = 6_750;
    state.military_unit1 = 600;
    state.military_unit4 = 600;
    state.resource_boats = 40.0;
    let before_population = calc::population(&state);
    let event: scenario_event::ScenarioEvent = serde_json::from_value(serde_json::json!({
        "type": "invasion",
        "id": "hit-1",
        "hour": 49,
        "targetLand": 800,
        "targetDp": 1_000,
        "sent": [600, 0, 0, 600],
        "landByType": {
            "plain": 10, "swamp": 10, "hill": 10, "mountain": 10,
            "forest": 10, "cavern": 10, "water": 10
        },
        "prestige": 40,
        "casualtiesOverride": [10, 0, 0, 20]
    }))
    .unwrap();

    let outcome = scenario_event::apply_event(&mut state, &event).unwrap();
    assert_eq!(outcome.target_dp, 4_750.0);
    assert_eq!(outcome.return_hours, [12, 12, 12, 9]);
    assert_eq!(outcome.casualties, [10, 0, 0, 20]);
    assert_eq!(outcome.survivors, [590, 0, 0, 580]);
    assert_eq!(outcome.land_return_hour, Some(61));
    assert_eq!(outcome.prestige_return_hour, Some(61));
    assert_eq!(outcome.population_freed, 30);
    assert_eq!(calc::population(&state), before_population - 30);
    assert_eq!(
        scenario_event::returning_invasion_units(&state),
        [590, 0, 0, 580]
    );
    assert_eq!(state.military_unit1, 0);
    assert_eq!(state.military_unit4, 0);
    assert_eq!(state.stat_total_land_conquered, 70);
    assert_eq!(
        state.total_land(),
        1_000,
        "conquered land is incoming for 12h"
    );
    assert_eq!(
        state.prestige, 250,
        "positive invasion prestige returns with the army"
    );

    for _ in 0..9 {
        state = tick::tick(&state);
    }
    assert_eq!(state.military_unit4, 580, "9h Cavalry survivors returned");
    assert_eq!(
        state.military_unit1, 0,
        "12h Spearman survivors are still away"
    );
    assert_eq!(state.total_land(), 1_000);

    for _ in 0..3 {
        state = tick::tick(&state);
    }
    assert_eq!(state.military_unit1, 590);
    assert_eq!(state.total_land(), 1_070);
    assert_eq!(state.land_plain, 1_010);
    assert_eq!(state.land_water, 10);
    assert_eq!(state.prestige, 290);
    assert_eq!(state.discounted_land, 70);
    assert_eq!(state.resource_boats, 40.0);
}

#[test]
fn casualty_calculation_uses_active_spells_and_researched_techs() {
    let mut attacker = DominionState::default();
    attacker.race = "human".to_string();
    attacker.land_plain = 1_000;
    attacker.military_unit1 = 10_000;
    let mut target = DominionState::default();
    target.land_plain = 800;
    let sent = [10_000, 0, 0, 0];
    let op = 30_000.0;
    let dp = 29_000.0;

    let base = combat::offensive_casualties_given(&attacker, &target, sent, op, dp)[0];

    let mut regeneration_only = attacker.clone();
    regeneration_only.spells.push(ActiveSpell {
        key: "regeneration".to_string(),
        duration: 12,
    });
    let regenerated =
        combat::offensive_casualties_given(&regeneration_only, &target, sent, op, dp)[0];
    assert!(
        regenerated < base,
        "the active casualty-reduction spell must reduce losses"
    );

    let mut field_surgery_only = attacker.clone();
    field_surgery_only.techs.push("tech_11_13".to_string());
    let field_surgery =
        combat::offensive_casualties_given(&field_surgery_only, &target, sent, op, dp)[0];
    assert!(
        field_surgery < base,
        "the researched casualty-reduction tech must reduce losses"
    );

    attacker.spells = regeneration_only.spells;
    attacker.techs = field_surgery_only.techs;
    let reduced = combat::offensive_casualties_given(&attacker, &target, sent, op, dp)[0];
    assert!(
        reduced < regenerated && reduced < field_surgery,
        "the active spell and researched tech must both contribute"
    );

    attacker.spells = vec![ActiveSpell {
        key: "bloodrage".to_string(),
        duration: 12,
    }];
    let penalized = combat::offensive_casualties_given(&attacker, &target, sent, op, dp)[0];
    assert!(
        penalized > field_surgery,
        "the active casualty-increase spell must offset part of the tech reduction"
    );
}

#[test]
fn invalid_manual_casualties_cannot_mint_or_overkill_troops() {
    let mut state = invasion_state();
    let event = scenario_event::ScenarioEvent::Invasion {
        warships: 0,
        id: "bad".to_string(),
        hour: 49,
        target_land: 800,
        target_dp: 1_000.0,
        sent: [20, 0, 0, 0],
        land_by_type: HashMap::new(),
        prestige: 0,
        casualties_override: Some([21, 0, 0, 0]),
    };
    let error = scenario_event::apply_event(&mut state, &event).unwrap_err();
    assert!(error.contains("casualty override"));
    assert_eq!(
        state.military_unit1, 300,
        "rejected event leaves state untouched"
    );
}

#[test]
fn oversized_event_values_are_rejected_without_mutating_state() {
    let mut state = invasion_state();
    let prestige = scenario_event::ScenarioEvent::Prestige {
        id: "too-much-prestige".to_string(),
        hour: 49,
        amount: i64::MAX,
    };
    let before = state.prestige;
    assert!(scenario_event::apply_event(&mut state, &prestige)
        .unwrap_err()
        .contains("too large"));
    assert_eq!(state.prestige, before);

    let event: scenario_event::ScenarioEvent = serde_json::from_value(serde_json::json!({
        "type": "invasion",
        "id": "too-much-land",
        "hour": 49,
        "targetLand": 800,
        "targetDp": 1,
        "sent": [1, 0, 0, 0],
        "landByType": { "plain": i64::MAX, "swamp": 1 },
        "prestige": 0
    }))
    .unwrap();
    assert!(event
        .validate()
        .unwrap_err()
        .contains("land total is too large"));
    assert_eq!(state.total_land(), 1_000);
}

#[test]
fn prestige_adjustments_apply_immediately_and_cannot_go_negative() {
    let mut state = invasion_state();
    let add = scenario_event::ScenarioEvent::Prestige {
        id: "prestige-add".to_string(),
        hour: 49,
        amount: 125,
    };
    let outcome = scenario_event::apply_event(&mut state, &add).unwrap();
    assert_eq!(state.prestige, 375);
    assert_eq!(outcome.prestige, 125);
    assert_eq!(outcome.prestige_return_hour, Some(49));

    let remove_too_much = scenario_event::ScenarioEvent::Prestige {
        id: "prestige-remove".to_string(),
        hour: 50,
        amount: -376,
    };
    let before = state.clone();
    assert!(scenario_event::apply_event(&mut state, &remove_too_much)
        .unwrap_err()
        .contains("below zero"));
    assert_eq!(state, before);
}

#[test]
fn invasion_enforces_live_morale_and_home_force_rules_without_mutating_state() {
    let mut low_morale = invasion_state();
    low_morale.morale = 79;
    let event = scenario_event::ScenarioEvent::Invasion {
        warships: 0,
        id: "illegal-hit".to_string(),
        hour: 49,
        target_land: 800,
        target_dp: 100.0,
        sent: [0, 0, 0, 100],
        land_by_type: HashMap::new(),
        prestige: 0,
        casualties_override: None,
    };
    let before = low_morale.clone();
    assert!(scenario_event::apply_event(&mut low_morale, &event)
        .unwrap_err()
        .contains("80 morale"));
    assert_eq!(low_morale, before);

    let mut exposed_home = invasion_state();
    // Keep the land floor below the army's actual DP so this isolates the
    // percentage rule rather than passing through min-defense clamping.
    exposed_home.round_day = 2;
    exposed_home.land_plain = 350;
    exposed_home.military_draftees = 0;
    let exposed_event = scenario_event::ScenarioEvent::Invasion {
        warships: 0,
        id: "exposed-home".to_string(),
        hour: 49,
        target_land: 300,
        target_dp: 100.0,
        sent: [0, 0, 0, 300],
        land_by_type: HashMap::new(),
        prestige: 0,
        casualties_override: None,
    };
    let before = exposed_home.clone();
    let error = scenario_event::apply_event(&mut exposed_home, &exposed_event).unwrap_err();
    assert!(
        error.contains("40% rule"),
        "expected the 40% home-force rejection, got: {error}"
    );
    assert_eq!(exposed_home, before);

    let mut excess_offense = invasion_state();
    excess_offense.military_draftees = 0;
    excess_offense.military_unit1 = 1_000;
    excess_offense.resource_boats = 100.0;
    let ceiling_event = scenario_event::ScenarioEvent::Invasion {
        warships: 0,
        id: "excess-offense".to_string(),
        hour: 49,
        target_land: 525,
        target_dp: 100.0,
        sent: [1_000, 0, 0, 0],
        land_by_type: HashMap::new(),
        prestige: 0,
        casualties_override: None,
    };
    let before = excess_offense.clone();
    assert!(
        scenario_event::apply_event(&mut excess_offense, &ceiling_event)
            .unwrap_err()
            .contains("5:4 rule")
    );
    assert_eq!(excess_offense, before);
}

#[test]
fn overture_adapter_extends_only_for_the_event_return_window() {
    let base = serde_json::json!({
        "race": "human",
        "opening": {},
        "hours": (0..48).map(|_| serde_json::json!([])).collect::<Vec<_>>()
    });
    let mut prestige = base.clone();
    prestige["events"] = serde_json::json!([{
        "type": "prestige", "id": "p", "hour": 49, "amount": 10
    }]);
    let prestige_scenario = engine::plan::scenario_value_from_overture_plan(&prestige);
    assert_eq!(
        prestige_scenario["postOopTicks"].as_array().unwrap().len(),
        1,
        "an immediate prestige event needs its own hour but no 12h return tail"
    );

    let mut invasion = base;
    invasion["events"] = serde_json::json!([{
        "type": "invasion", "id": "i", "hour": 49,
        "targetLand": 300, "targetDp": 1, "sent": [1, 0, 0, 0],
        "landByType": { "plain": 1 }, "prestige": 0
    }]);
    let invasion_scenario = engine::plan::scenario_value_from_overture_plan(&invasion);
    assert_eq!(
        invasion_scenario["postOopTicks"].as_array().unwrap().len(),
        12,
        "an invasion replay includes the +12 land-arrival row"
    );
}

#[test]
fn day_one_defense_applies_only_when_sending_defensive_power() {
    let mut state = invasion_state();
    state.round_day = 1;
    state.land_plain = 600;
    state.military_unit4 = 200;
    state.military_draftees = 2_749;
    let event = |sent: [i64; 4]| {
        serde_json::from_value(serde_json::json!({
            "type":"invasion", "id":"opening", "hour":49, "targetLand":400, "targetDp":800,
            "sent":sent
        }))
        .unwrap()
    };
    let cavalry = event([0, 0, 0, 200]);
    let before = state.clone();
    let error = scenario_event::apply_event(&mut state, &cavalry).unwrap_err();
    assert!(error.contains("minimum defense"));
    assert_eq!(state, before);

    // A pure offense send is exempt, and a force leaving exactly the minimum is legal.
    state.military_unit4 = 0;
    scenario_event::apply_event(&mut state, &event([300, 0, 0, 0])).unwrap();
    state = before.clone();
    state.military_draftees += 1;
    scenario_event::apply_event(&mut state, &cavalry).unwrap();
    state = before;
    state.round_day = 2;
    scenario_event::apply_event(&mut state, &cavalry).unwrap();
}

#[test]
fn warships_reduce_the_garou_needed_to_break_the_target() {
    let mut state = invasion_state();
    state.race = "lycanthrope".into();
    state.land_plain = 900;
    state.prestige = 0;
    state.morale = 90;
    state.military_draftees = 7_000;
    state.military_unit4 = 1_100;
    state.resource_boats = 40.0;
    state.resource_warships = 90.0;
    for (ships, expected) in [(0, 45), (90, 37)] {
        let event = serde_json::from_value(serde_json::json!({
            "type":"invasion", "id":"garou", "hour":49, "targetLand":900, "targetDp":6000,
            "sent":[0,0,0,1100], "warships":ships
        }))
        .unwrap();
        let outcome = scenario_event::apply_event(&mut state.clone(), &event).unwrap();
        // 1,000 Garou at 6 OP, or 834 at 7.2 OP. Each 22 converts one Werewolf.
        assert_eq!(outcome.converted, [0, 0, expected, 0]);
    }
}

#[test]
fn invasion_research_uses_defender_losses_and_arrives_with_the_slowest_survivor() {
    let mut state = invasion_state();
    state.round_day = 1;
    state.military_draftees = 6_750;
    state.military_unit4 = 1_200;
    state.resource_boats = 41.0;
    state.hero_upgrades.push("scribes_journal".into());

    // At parity the defender loses 60 acres. Scribe's Journal adds 10% to 300.
    // Smaller hits use the 250 minimum with a half award at 60% and none below it.
    for (land, points) in [(1_000, 330), (750, 275), (600, 138), (599, 0)] {
        let event = serde_json::from_value(serde_json::json!({
            "type":"invasion","id":"research","hour":49,"targetLand":land,"targetDp":1000,
            "sent":[1,0,0,1200],"casualtiesOverride":[1,0,0,0],"landByType":{"plain":120}
        }))
        .unwrap();
        let mut s = state.clone();
        let outcome = scenario_event::apply_event(&mut s, &event).unwrap();
        assert_eq!(outcome.research_points, points);
        assert_eq!(outcome.research_return_hour, (points > 0).then_some(58));
        for _ in 0..8 {
            s = tick::tick(&s);
        }
        assert_eq!(s.resource_tech, 0);
        assert_eq!(tick::post_arrival_state(&s).resource_tech, points);
        s = tick::tick(&s);
        assert_eq!(s.resource_tech, points);
        assert_eq!(s.total_land(), 1_000);
        for _ in 0..3 {
            s = tick::tick(&s);
        }
        assert_eq!(s.resource_tech, points);
    }
}

#[test]
fn warships_change_the_break_then_retire_with_cargo() {
    let mut s = invasion_state();
    s.resource_warships = 100.75;
    s.spells.push(ActiveSpell {
        key: "low_tide".into(),
        duration: 5,
    });
    let event = |warships: i64| {
        serde_json::from_value(serde_json::json!({
            "type":"invasion", "id":"fleet", "hour":49, "targetLand":420, "targetDp":1000,
            "sent":[300,0,0,0], "warships":warships, "landByType":{"water":11}
        }))
        .unwrap()
    };
    let before = s.clone();
    for ships in [0, -1, 101] {
        assert!(scenario_event::apply_event(&mut s, &event(ships)).is_err());
        assert_eq!(s, before);
    }
    let out = scenario_event::apply_event(&mut s, &event(100)).unwrap();
    assert_eq!(out.land_by_type["plain"], 9);
    assert_eq!(out.land_by_type["water"], 2);
    assert_eq!(s.resource_warships, 0.75);
    for _ in 0..11 {
        s = tick::tick(&s);
    }
    assert_eq!(s.resource_gems, 0);
    s = tick::tick(&s);
    assert_eq!(
        (s.resource_gems, s.resource_ore, s.resource_lumber),
        (6000, 3000, 2475)
    );
    assert_eq!(s.resource_warships, 0.75);
    assert!(s.queue.is_empty());
}

#[test]
fn round_toggles_override_opening_and_later_construction() {
    use engine::plan;
    let mut sc: plan::Scenario = serde_json::from_value(serde_json::json!({
        "race":"merfolk","protectionType":"advanced",
        "openingBuild":{"shipyard":20,"shrine":15,"farm":50},
        "roundPerks":[{"key":"enable_building","value":"shipyard","untilDay":1}],
        "ticks":[]
    }))
    .unwrap();
    let mut s = plan::run_with_events(&sc, &[]).unwrap().pop().unwrap();
    assert_eq!(calc::barren_by_type(&s, "water"), 265);
    s.round_day = 2;
    assert!(!plan::can_construct(&s, "shipyard"));
    sc.round_perks.as_mut().unwrap().push(
        serde_json::from_value(serde_json::json!({"key":"disable_building","value":"shipyard"}))
            .unwrap(),
    );
    assert!(plan::run_with_events(&sc, &[]).is_err());
    sc.opening_build.remove("shipyard");
    sc.ticks.push(vec![
        serde_json::json!({"type":"construct","data":{"building_shipyard":3}}),
    ]);
    assert!(plan::run_with_events(&sc, &[]).is_err());
}
