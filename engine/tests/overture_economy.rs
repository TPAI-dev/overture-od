use engine::{calc, config, plan, state::QueueEntry, tick};
use serde_json::{json, Value};

fn replay(input: &Value) -> Vec<engine::state::DominionState> {
    let scenario = serde_json::from_value(plan::scenario_value_from_overture_plan(input)).unwrap();
    plan::run_with_guard(&scenario, &[], plan::guard_schedule(input).unwrap()).unwrap()
}

#[test]
fn overture_defaults_apply_to_new_plans_and_respect_explicit_empty_perks() {
    let mut input = json!({
        "race": "human",
        "opening": {"alchemy": 150, "farm": 100, "home": 80, "dock": 20},
        "hours": vec![json!([]); 98],
    });
    let states = replay(&input);
    let opening = &states[1];
    assert!(plan::can_construct(opening, "shipyard"));
    assert!(!plan::can_construct(opening, "gryphon_nest"));
    assert!(calc::round_toggle(opening, "treasure_hunts", None));
    input["roundPerks"] = json!([]);
    let standard = replay(&input);
    assert!(!plan::can_construct(&standard[1], "shipyard"));
    assert!(plan::can_construct(&standard[1], "gryphon_nest"));
    let end = states.len() - 1;
    // After 96 ticks the fleet has 96 boats. Day 3 protects 48 of them.
    assert_eq!(states[end - 2].round_day, 2);
    assert_eq!(states[end - 2].resource_boats, 96.0);
    for (index, difference) in [(end - 2, 0), (end - 1, 144), (end, 291)] {
        assert_eq!(
            states[index].resource_platinum - standard[index].resource_platinum,
            difference
        );
    }

    input["guardFromHour"] = json!(97);
    let guarded = replay(&input);
    assert!(!guarded[end - 2].in_royal_or_elite_guard);
    assert_eq!(
        guarded[end - 2].resource_platinum,
        states[end - 2].resource_platinum
    );
    for index in [end - 1, end] {
        assert!(guarded[index].in_royal_or_elite_guard);
        let raw = calc::population_employed(&guarded[index - 1]) * 27 + 150 * 450;
        assert_eq!(
            guarded[index].resource_platinum - guarded[index - 1].resource_platinum,
            raw * 98 / 1000
        );
    }
}

#[test]
fn guard_takes_effect_at_oop_and_rejects_invalid_hours() {
    let input = json!({
        "race": "human", "opening": {"farm": 100}, "guardFromHour": 49,
        "hours": vec![json!([]); 49]
    });
    let states = replay(&input);
    let end = states.len() - 1;
    assert!(!states[end - 2].in_royal_or_elite_guard);
    assert!(states[end - 1].in_royal_or_elite_guard);
    assert!(states[end].in_royal_or_elite_guard);
    for value in [json!(48), json!(49.5), json!("49")] {
        assert!(plan::overture_plan_error(&json!({"guardFromHour":value})).is_some());
    }
}

#[test]
fn api_perks_include_returning_boats_and_guard_removes_income_before_tax() {
    let mut state = config::start_state("advanced", 1, "human");
    state.round_perks = Some(
        serde_json::from_value(json!([{
            "key": "unprotected_boat_platinum_production", "value": "3", "name": null,
            "from_day": 3, "until_day": 3
        }]))
        .unwrap(),
    );
    state.building_dock = 10;
    state.peasants = 100;
    state.resource_boats = 20.5;
    state.queue.push(QueueEntry {
        source: "invasion".into(),
        resource: "resource_boats".into(),
        hours: 1,
        amount: 10,
    });
    assert_eq!(calc::smuggling_income(&state), 0.0);
    state.round_day = 4;
    assert_eq!(calc::smuggling_income(&state), 0.0);
    state.round_day = 3;
    assert_eq!(calc::unprotected_boats(&state), 6.5);
    assert_eq!(calc::smuggling_income(&state), 19.5);
    assert_eq!(
        tick::tick(&state).resource_platinum - state.resource_platinum,
        289
    );
    state.in_royal_or_elite_guard = true;
    assert_eq!(calc::platinum_production(&state), 264);
    state.techs.push("tech_17_9".into());
    assert_eq!(calc::platinum_production(&state), 267);
}

#[test]
fn fractional_shipyard_cap_uses_the_last_partial_acre() {
    let mut state = config::start_state("advanced", 0, "human");
    state.land_plain += 1;
    state.building_shipyard = 70;
    state.queue.push(QueueEntry {
        source: "construction".into(),
        resource: "building_shipyard".into(),
        hours: 2,
        amount: 5,
    });
    assert_eq!(calc::shipyard_cap_count(&state), 71);
    assert_eq!(tick::tick(&state).resource_warships, 1.755);
    state.resource_warships = 69.5;
    assert_eq!(tick::tick(&state).resource_warships, 70.0);
}

#[test]
fn guard_invasion_range_uses_the_current_hour_and_post_action_acres() {
    let mut hours = vec![json!([]); 50];
    hours[36] = json!([
        {"type":"bank", "source":"resource_platinum", "target":"resource_ore", "amount":100_000},
        {"type":"train", "slot":1, "n":1000},
        {"type":"train", "slot":2, "n":900}
    ]);
    let mut input = json!({
        "race":"human", "guardFromHour":50, "hours":hours,
        "opening":{"alchemy":180, "farm":90, "dock":30, "home":50},
        "events":[{"type":"invasion", "id":"hit", "hour":50, "targetLand":210,
                   "targetDp":750, "sent":[1000,0,0,0]}]
    });
    let invade = |input: &Value| -> Result<(), String> {
        let scenario =
            serde_json::from_value(plan::scenario_value_from_overture_plan(input)).unwrap();
        let events = plan::scenario_events_from_overture_plan(input)?;
        plan::run_with_guard(&scenario, &events, plan::guard_schedule(input)?).map(|_| ())
    };
    // Royal Guard is the default for plans saved before the Guard selector.
    invade(&input).unwrap();
    for (kind, low, high) in [("royal", 210, 583), ("elite", 263, 466)] {
        input["guardType"] = json!(kind);
        for acres in [low, high] {
            input["events"][0]["targetLand"] = json!(acres);
            invade(&input).unwrap();
        }
        for acres in [low - 1, high + 1] {
            input["events"][0]["targetLand"] = json!(acres);
            let error = invade(&input).unwrap_err();
            assert!(error.contains("Guard range"), "{error}");
            input["events"][0]["hour"] = json!(49);
            invade(&input).unwrap();
            input["events"][0]["hour"] = json!(50);
        }
    }
    // A same-hour claim raises the Elite Guard minimum from 263 to 278.
    input["events"][0]["targetLand"] = json!(263);
    input["hours"][49] = json!([{"type":"claim_land"}]);
    assert!(invade(&input).unwrap_err().contains("278"));
    input["guardType"] = json!("other");
    assert!(plan::overture_plan_error(&input)
        .unwrap()
        .contains("guardType"));
}
