//! Scenario runner — mirrors the PHP oracle's emit flow:
//! create start state -> place opening build -> building-phase tick -> for each
//! tick: apply actions then advance one protection tick. Produces one state
//! snapshot per oracle step so output can be diffed against the golden vectors.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;

use crate::calc;
use crate::config;
use crate::data;
use crate::scenario_event::{self, ScenarioEvent};
use crate::state::{DominionState, QueueEntry};

#[derive(Deserialize, Debug, Default, Clone)]
pub struct Scenario {
    pub race: String,
    #[serde(rename = "protectionType", default)]
    pub protection_type: String,
    #[serde(rename = "openingBuild", default)]
    pub opening_build: HashMap<String, i64>,
    #[serde(default)]
    pub ticks: Vec<Vec<Value>>,
    #[serde(rename = "oopActions", default)]
    pub oop_actions: Vec<Value>,
    /// Post-OOP hours (49..N), each a list of actions, run with `post_oop_tick`
    /// after the OOP boundary. Explicit scenario events are supplied separately. Default-empty ⇒ every
    /// existing caller (app / feasibility / golden JSON) is byte-identical.
    #[serde(rename = "postOopTicks", default)]
    pub post_oop_ticks: Vec<Vec<Value>>,
    #[serde(rename = "daysLate", default)]
    pub days_late: i64,
    /// Oracle round clock (`Round.start_date` relative to the run, e.g. "+3 days"
    /// or "-1 days"). When present the scenario pins its own round: a past start
    /// means the round has started from creation, and the embedded ruleset's
    /// round perks are replaced by `roundPerks` (or none).
    #[serde(rename = "roundStart", default)]
    pub round_start: Option<String>,
    /// Round perks the oracle inserted for its round (see `data::RoundPerk`).
    #[serde(rename = "roundPerks", default)]
    pub round_perks: Option<Vec<data::RoundPerk>>,
}

impl Scenario {
    /// A past, explicit oracle start pins the date while the PHP service
    /// advances ticks. Ordinary plans use the moving OVERTURE clock.
    pub fn round_day_for_hour(&self, hour: i64) -> i64 {
        if let Some(days) = self
            .round_start
            .as_deref()
            .and_then(|s| s.trim().strip_prefix('-'))
            .and_then(|s| s.strip_suffix(" days").or_else(|| s.strip_suffix(" day")))
            .and_then(|s| s.parse::<i64>().ok())
            .filter(|days| *days >= 0)
        {
            days.saturating_add(1)
        } else {
            round_day_for_hour(self.days_late, hour)
        }
    }
}

pub fn start_state(sc: &Scenario) -> DominionState {
    let mut s = config::start_state(&sc.protection_type, sc.days_late, &sc.race);
    s.round_day = sc.round_day_for_hour(0);
    if sc.round_start.is_some() || sc.round_perks.is_some() {
        s.round_perks = Some(sc.round_perks.clone().unwrap_or_default());
        if sc
            .round_start
            .as_deref()
            .is_some_and(|start| start.trim_start().starts_with('-'))
        {
            s.round_started = true;
        }
    }
    s
}

/// On-time protection happens before the round starts. Round::daysInRound
/// returns 1 before the start and throughout the first 24 live hours.
/// Late starts already have a running calendar at their first action.
pub fn round_day_for_hour(days_late: i64, hour: i64) -> i64 {
    let first_hour = if days_late > 0 {
        1
    } else {
        scenario_event::FIRST_EVENT_HOUR
    };
    1 + days_late.max(0) + hour.saturating_sub(first_hour).max(0) / 24
}

/// Run a scenario, returning one snapshot per oracle step.
pub fn run(sc: &Scenario) -> Vec<DominionState> {
    run_with_events(sc, &[]).expect("invalid scenario")
}

fn apply_checked_action(s: &mut DominionState, a: &Value) -> Result<(), String> {
    if a["type"] == "treasure_hunt" && !crate::treasure::can_send(s) {
        return Err("treasure hunt requires an enabled round, day 4 or later, protection finished, a whole ship and no active expedition".into());
    }
    if a["type"] == "construct" {
        for (key, value) in a["data"].as_object().into_iter().flatten() {
            if value.as_i64().is_some_and(|v| v > 0) && !can_construct(s, key) {
                return Err(format!("cannot construct {key} on day {}", s.round_day));
            }
        }
    }
    apply_action(s, a);
    Ok(())
}

/// Checked scenario-event replay used by OVERTURE. Events are passed beside the
/// long-standing Scenario type so existing protection callers remain compatible.
pub fn run_with_events(
    sc: &Scenario,
    events: &[ScenarioEvent],
) -> Result<Vec<DominionState>, String> {
    run_with_guard(sc, events, None)
}

#[derive(Clone, Copy, Debug)]
enum GuardType {
    Royal,
    Elite,
}

#[derive(Clone, Copy, Debug)]
pub struct GuardSchedule {
    from_hour: i64,
    kind: GuardType,
}

pub fn guard_schedule(plan: &Value) -> Result<Option<GuardSchedule>, String> {
    let kind = match plan.get("guardType") {
        None | Some(Value::Null) => GuardType::Royal,
        Some(value) if value == "royal" => GuardType::Royal,
        Some(value) if value == "elite" => GuardType::Elite,
        _ => return Err("guardType must be royal or elite".into()),
    };
    match plan.get("guardFromHour") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_i64()
            .filter(|&h| h >= scenario_event::FIRST_EVENT_HOUR)
            .map(|from_hour| Some(GuardSchedule { from_hour, kind }))
            .ok_or_else(|| "guardFromHour must be an integer at or after hour 49".into()),
    }
}

pub fn guard_active(guard: Option<GuardSchedule>, hour: i64) -> bool {
    guard.is_some_and(|schedule| hour >= schedule.from_hour)
}

// RangeCalculator::isInRange checks each side. Scenario targets use the
// ordinary range, so only the attacker's Guard narrows the existing check.
fn check_guard_range(
    guard: GuardSchedule,
    hour: i64,
    land: i64,
    events: &[ScenarioEvent],
) -> Result<(), String> {
    let modifier = match guard.kind {
        GuardType::Royal => 0.60,
        GuardType::Elite => 0.75,
    };
    let minimum = land as f64 * modifier;
    let maximum = land as f64 / modifier;
    for event in events.iter().filter(|event| event.hour() == hour) {
        if let ScenarioEvent::Invasion { target_land, .. } = event {
            let target = *target_land as f64;
            if target < minimum || target > maximum {
                return Err(format!(
                    "Hour {hour}: target at {target_land} acres is outside the {:?} Guard range of {:.0} to {:.0} acres",
                    guard.kind, minimum.ceil(), maximum.floor()
                ));
            }
        }
    }
    Ok(())
}

/// Membership takes effect at the start of the specified OVERTURE hour.
pub fn run_with_guard(
    sc: &Scenario,
    events: &[ScenarioEvent],
    guard: Option<GuardSchedule>,
) -> Result<Vec<DominionState>, String> {
    scenario_event::validate_events(events)?;
    let mut s = start_state(sc);
    let mut steps = Vec::new();

    if let Some(err) = opening_build_error_for_state(&s, &sc.opening_build) {
        return Err(err);
    }
    steps.push(s.clone()); // "created"

    apply_starting_buildings(&mut s, &sc.opening_build);
    steps.push(s.clone()); // "opening_build"

    // Building-phase tick: decrement only, no production (per getTickDominion).
    if s.protection_ticks_remaining > s.protection_ticks {
        s.protection_ticks_remaining -= 1;
    }
    steps.push(s.clone()); // "building_phase_done"

    for (index, actions) in sc.ticks.iter().enumerate() {
        s.round_day = sc.round_day_for_hour(index as i64 + 1);
        for a in actions {
            apply_checked_action(&mut s, a)?;
        }
        protection_tick(&mut s);
        steps.push(s.clone());
    }

    // OOP boundary: the moment you leave protection — apply the OOP cast (e.g. Ares) and
    // snapshot. This is the OOP headline / row-49 state. Pushed when there are OOP actions
    // OR a post-OOP window to follow; with no post-OOP window the condition reduces to the
    // old `!oop_actions.is_empty()`, so existing callers are byte-identical.
    if !sc.oop_actions.is_empty() || !sc.post_oop_ticks.is_empty() || !events.is_empty() {
        // Out of protection from here on: enable racial spells that require OOP
        // and the live round perks before applying this boundary's actions.
        s.protection_finished = true;
        let hour = sc.ticks.len() as i64 + 1;
        s.round_day = sc.round_day_for_hour(hour);
        s.in_royal_or_elite_guard = guard_active(guard, hour);
        for a in &sc.oop_actions {
            apply_checked_action(&mut s, a)?;
        }
        steps.push(s.clone());
    }

    // Post-OOP hours (49..N): the same per-hour economy as protection, with any explicit
    // scenario events applied after actions and before `post_oop_tick`.
    for (index, actions) in sc.post_oop_ticks.iter().enumerate() {
        let hour = scenario_event::FIRST_EVENT_HOUR + index as i64;
        s.round_day = sc.round_day_for_hour(hour);
        s.in_royal_or_elite_guard = guard_active(guard, hour);
        for a in actions {
            apply_checked_action(&mut s, a)?;
        }
        if let Some(schedule) = guard.filter(|_| s.in_royal_or_elite_guard) {
            check_guard_range(schedule, hour, s.total_land(), events)?;
        }
        scenario_event::apply_events_for_hour(&mut s, events, hour)?;
        post_oop_tick(&mut s, index + 1);
        steps.push(s.clone());
    }
    Ok(steps)
}

// ---------------------------------------------------------------------------
// OVERTURE plan { race, opening, hours, oopActions }  ->  engine Scenario.
// Single source of truth shared by the desktop importer (app/src-tauri/src/main.rs)
// and the headless replay path, so both build byte-identical scenarios.
// ---------------------------------------------------------------------------

fn one_kv(key: String, val: Value) -> Value {
    let mut m = serde_json::Map::new();
    m.insert(key, val);
    Value::Object(m)
}

/// Reshape one OVERTURE shorthand action (the editor/import form) into the engine
/// `apply_action` shape. Mirrors the desktop importer's `reshape_action`.
pub fn reshape_overture_action(a: &Value, home: &str) -> Value {
    use serde_json::json;
    let t = a.get("type").and_then(Value::as_str).unwrap_or("");
    let n = a.get("n").and_then(Value::as_i64).unwrap_or(0);
    match t {
        "construct" => {
            let b = a.get("building").and_then(Value::as_str).unwrap_or("home");
            json!({ "type": "construct", "data": one_kv(format!("building_{b}"), json!(n)) })
        }
        "rezone" => {
            let from = a.get("from").and_then(Value::as_str).unwrap_or("plain");
            let to = a.get("to").and_then(Value::as_str).unwrap_or("plain");
            let mut top = serde_json::Map::new();
            top.insert("type".into(), json!("rezone"));
            top.insert("remove".into(), one_kv(from.to_string(), json!(n)));
            top.insert("add".into(), one_kv(to.to_string(), json!(n)));
            Value::Object(top)
        }
        "explore" => {
            let lt = a
                .get("land")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(home);
            json!({ "type": "explore", "data": one_kv(format!("land_{lt}"), json!(n)) })
        }
        "train" => {
            if let Some(kind) = a.get("slot").and_then(Value::as_str) {
                json!({ "type": "train", "data": one_kv(format!("military_{kind}"), json!(n)) })
            } else {
                let slot = a.get("slot").and_then(Value::as_i64).unwrap_or(2);
                json!({ "type": "train", "data": one_kv(format!("military_unit{slot}"), json!(n)) })
            }
        }
        "destroy" => {
            let b = a.get("building").and_then(Value::as_str).unwrap_or("home");
            json!({ "type": "destroy", "data": one_kv(format!("building_{b}"), json!(n)) })
        }
        "release" => {
            let key = if let Some(u) = a.get("unit").and_then(Value::as_str) {
                if u == "draftees" {
                    "draftees".to_string()
                } else {
                    format!("military_{u}")
                }
            } else if let Some(slot) = a.get("slot").and_then(Value::as_i64) {
                format!("military_unit{slot}")
            } else {
                "draftees".to_string()
            };
            json!({ "type": "release", "data": one_kv(key, json!(n)) })
        }
        // spell / bank / claim_platinum / claim_land / draft_rate / improve /
        // research are already in engine shape.
        _ => a.clone(),
    }
}

/// Build an engine `Scenario` JSON from an OVERTURE plan. `hours[0..48)` are the
/// protection ticks; `hours[48..]` are the post-OOP economy hours; `oopActions`
/// is the OOP-boundary cast applied between them.
pub fn scenario_value_from_overture_plan(plan_in: &Value) -> Value {
    use serde_json::json;
    let race = plan_in
        .get("race")
        .and_then(Value::as_str)
        .unwrap_or("human")
        .to_string();
    let home = calc::race_home_land_type(&race);
    let opening = plan_in.get("opening").cloned().unwrap_or_else(|| json!({}));
    let hours = plan_in
        .get("hours")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut all_hours: Vec<Value> = hours
        .iter()
        .map(|hour| {
            let acts = hour.as_array().cloned().unwrap_or_default();
            Value::Array(
                acts.iter()
                    .map(|a| reshape_overture_action(a, home))
                    .collect(),
            )
        })
        .collect();
    let events = plan_in
        .get("events")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // A hit at hour H with a 12h land return needs ticks through H+11 so the
    // trace includes the arrival row at H+12. Imported plans need not pre-pad
    // their action array; inert hours are added only in this adapter.
    let required_hours = events
        .iter()
        .filter_map(|event| {
            let hour = event.get("hour").and_then(Value::as_i64)?;
            (scenario_event::FIRST_EVENT_HOUR..=scenario_event::MAX_EVENT_HOUR)
                .contains(&hour)
                .then_some((event, hour))
        })
        .map(|(event, hour)| {
            let tail = if event.get("type").and_then(Value::as_str) == Some("invasion") {
                scenario_event::LAND_RETURN_HOURS - 1
            } else {
                0
            };
            hour.saturating_add(tail) as usize
        })
        .max()
        .unwrap_or(0);
    while all_hours.len() < required_hours {
        all_hours.push(Value::Array(Vec::new()));
    }
    const PROTECTION_HOURS: usize = 48;
    let split = all_hours.len().min(PROTECTION_HOURS);
    let ticks: Vec<Value> = all_hours[..split].to_vec();
    let post_oop_ticks: Vec<Value> = all_hours
        .get(split..)
        .map(<[_]>::to_vec)
        .unwrap_or_default();
    let oop_actions: Vec<Value> = plan_in
        .get("oopActions")
        .or_else(|| plan_in.get("oop_actions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
        .map(|a| reshape_overture_action(a, home))
        .collect();
    json!({
        "race": race,
        "protectionType": "advanced",
        "openingBuild": opening,
        "ticks": Value::Array(ticks),
        "oopActions": Value::Array(oop_actions),
        "postOopTicks": Value::Array(post_oop_ticks),
        "events": Value::Array(events),
        "daysLate": plan_in.get("daysLate").and_then(Value::as_i64).unwrap_or(0),
        "roundStart": plan_in.get("roundStart"),
        "roundPerks": plan_in.get("roundPerks")
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| json!(data::get().ruleset.overture_round_perks)),
    })
}

/// Parse and validate the event stream stored beside an OVERTURE action plan.
pub fn scenario_events_from_overture_plan(plan_in: &Value) -> Result<Vec<ScenarioEvent>, String> {
    let events: Vec<ScenarioEvent> = serde_json::from_value(
        plan_in
            .get("events")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new())),
    )
    .map_err(|error| format!("scenario events are malformed: {error}"))?;
    scenario_event::validate_events(&events)?;
    Ok(events)
}

fn protection_tick(s: &mut DominionState) {
    s.protection_ticks_remaining -= 1;
    if s.protection_ticks_remaining == 0
        || (s.protection_ticks_remaining == 24 && s.protection_type != "quick")
    {
        s.daily_platinum = false;
        s.daily_land = false;
    }
    *s = crate::tick::tick(s);
    // The final protection tick produces without pre-start round perks. Its
    // completed state is the OOP boundary even when no OOP actions were supplied.
    if s.protection_ticks_remaining == 0 {
        s.protection_finished = true;
    }
}

/// Daily bonuses reset every 24 post-protection hours, independently of
/// the protection countdown, which stops at zero.
fn post_oop_tick(s: &mut DominionState, hours_elapsed: usize) {
    s.protection_finished = true;
    s.protection_ticks_remaining = (s.protection_ticks_remaining - 1).max(0);
    if hours_elapsed % 24 == 0 {
        s.daily_platinum = false;
        s.daily_land = false;
    }
    *s = crate::tick::tick(s);
}

pub fn apply_action(s: &mut DominionState, a: &Value) {
    apply_action_at_round_day(s, a, s.round_day.max(1));
}

/// Apply one action with the simulated current round day available to mechanics
/// whose live formulas read the round clock.
pub fn apply_action_at_round_day(s: &mut DominionState, a: &Value, round_day: i64) {
    s.round_day = round_day;
    match a["type"].as_str().unwrap_or("") {
        "explore" => {
            let plat_per = calc::explore_platinum_cost(s);
            let draftee_per = calc::explore_draftee_cost(s);
            let mut total = 0i64;
            if let Some(data) = a["data"].as_object() {
                for (k, v) in data {
                    let n = v.as_i64().unwrap_or(0);
                    total += n;
                    s.queue.push(QueueEntry {
                        source: "exploration".into(),
                        resource: k.clone(),
                        hours: 12,
                        amount: n,
                    });
                }
            }
            s.resource_platinum -= plat_per * total;
            s.military_draftees -= draftee_per * total;
            let drop = (1).max(crate::rounding::rfloor((total as f64 + 2.0) / 3.0));
            s.morale -= drop.min(s.morale);
            crate::hero::gain_exploration_xp(s, total);
        }
        "construct" => {
            let mut total = 0i64;
            if let Some(data) = a["data"].as_object() {
                for (k, v) in data {
                    let n = v.as_i64().unwrap_or(0);
                    if n <= 0 || !can_construct(s, k) {
                        continue;
                    }
                    total += n;
                    s.queue.push(QueueEntry {
                        source: "construction".into(),
                        resource: k.clone(),
                        hours: 12,
                        amount: n,
                    });
                }
            }
            s.resource_platinum -= calc::construct_platinum_total_cost(s, total, round_day);
            s.resource_lumber -= calc::construct_lumber_total_cost(s, total, round_day);
            s.discounted_land = (s.discounted_land - total).max(0);
        }
        "rezone" => {
            let plat_per = calc::rezone_platinum_cost(s);
            let mut total = 0i64;
            if let Some(remove) = a["remove"].as_object() {
                for (k, v) in remove {
                    let n = v.as_i64().unwrap_or(0);
                    total += n;
                    add_land(s, k, -n);
                }
            }
            if let Some(add) = a["add"].as_object() {
                for (k, v) in add {
                    add_land(s, k, v.as_i64().unwrap_or(0));
                }
            }
            s.resource_platinum -= plat_per * total;
        }
        "train" => {
            if let Some(data) = a["data"].as_object() {
                for (k, v) in data {
                    let n = v.as_i64().unwrap_or(0);
                    let unit = k.strip_prefix("military_").unwrap_or(k);
                    let Some(costs) = calc::training_costs_for(s, unit) else {
                        continue;
                    };
                    for &(res, per) in &costs.resources {
                        add_resource_bare(s, res, -per * n);
                    }
                    s.military_draftees -= costs.draftees * n;
                    s.military_spies -= costs.spies * n;
                    s.military_wizards -= costs.wizards * n;
                    s.queue.push(QueueEntry {
                        source: "training".into(),
                        resource: k.clone(),
                        hours: costs.hours,
                        amount: n,
                    });
                }
            }
        }
        "spell" => {
            if let Some(key) = a["spell"].as_str() {
                crate::spell::cast_self_spell(s, key);
            }
        }
        "improve" => {
            let resource = a["resource"].as_str().unwrap_or("");
            if !is_investment_resource(resource) {
                return;
            }
            let worth = match resource {
                "platinum" => 1,
                "lumber" | "ore" => 2,
                "gems" => 12,
                _ => return,
            };
            let have = match resource {
                "platinum" => s.resource_platinum,
                "lumber" => s.resource_lumber,
                "ore" => s.resource_ore,
                "gems" => s.resource_gems,
                _ => 0,
            };
            let Some(data) = a["data"].as_object() else {
                return;
            };
            let mut investments = Vec::with_capacity(data.len());
            let mut total = 0i64;
            if a["all"].as_bool() == Some(true) {
                // Invest-all (the app's auto-invest rules): the resource's ENTIRE current stock
                // into exactly one improvement, resolved here at execution so every replay of the
                // same plan invests the identical exact amount. The data value is a placeholder.
                if data.len() != 1 {
                    return;
                }
                let (typ, _) = data.iter().next().unwrap();
                if !is_known_improvement(typ) {
                    return;
                }
                total = have;
                investments.push((typ, have));
            } else {
                for (typ, value) in data {
                    let Some(amount) = value.as_i64() else {
                        return;
                    };
                    if !is_known_improvement(typ) || amount < 0 {
                        return;
                    }
                    let Some(next_total) = total.checked_add(amount) else {
                        return;
                    };
                    total = next_total;
                    investments.push((typ, amount));
                }
            }
            if total > 0 && total <= have {
                for (typ, amount) in investments {
                    let mult = calc::investment_multiplier(s, resource, typ);
                    let points = crate::rounding::rfloor(amount as f64 * worth as f64 * mult);
                    add_improvement(s, typ, points);
                }
                match resource {
                    "platinum" => s.resource_platinum -= total,
                    "lumber" => s.resource_lumber -= total,
                    "ore" => s.resource_ore -= total,
                    "gems" => s.resource_gems -= total,
                    _ => {}
                }
            }
        }
        "treasure_hunt" => {
            crate::treasure::send(s);
        }
        "bank" => {
            let source = a["source"].as_str().unwrap_or("");
            let target = a["target"].as_str().unwrap_or("");
            let amount = a["amount"].as_i64().unwrap_or(0);
            let mana_rate = data::hero_upgrade_perk(&s.hero_upgrades, "exchange_mana");
            if (source == "resource_mana" || target == "resource_mana") && mana_rate <= 0.0 {
                return;
            }
            let amt = amount.min(resource_get(s, source)).max(0);
            if amt > 0 {
                let gained = crate::rounding::rfloor(
                    amt as f64
                        * bank_sell(source, mana_rate)
                        * bank_buy(target)
                        * (1.0 + calc::tp(s, "exchange_bonus") / 100.0),
                );
                resource_set(s, source, resource_get(s, source) - amt);
                resource_set(s, target, resource_get(s, target) + gained);
            }
        }
        "draft_rate" => {
            if let Some(r) = a["rate"].as_i64() {
                s.draft_rate = r;
            }
        }
        "destroy" => {
            if let Some(data) = a["data"].as_object() {
                for (k, v) in data {
                    let b = k.strip_prefix("building_").unwrap_or(k);
                    let count = v.as_i64().unwrap_or(0);
                    if matches!(
                        b,
                        "dock" | "gryphon_nest" | "guard_tower" | "smithy" | "temple"
                    ) && data::hero_upgrade_perk(&s.hero_upgrades, "raze_mod_building_discount")
                        > 0.0
                        && count > 0
                        && count <= calc::building_by_type(s, b)
                    {
                        s.discounted_land += count;
                    }
                    add_building(s, b, -count);
                }
            }
        }
        // Release troops: units -> draftees, draftees -> peasants. Instant, free;
        // 15%-DP-loss cap skipped under protection. ReleaseActionService.php.
        "release" => {
            if let Some(data) = a["data"].as_object() {
                for (k, v) in data {
                    let n = v.as_i64().unwrap_or(0);
                    let unit = k.strip_prefix("military_").unwrap_or(k);
                    if unit == "draftees" {
                        s.military_draftees -= n;
                        s.peasants += n;
                    } else {
                        add_military(s, unit, -n);
                        s.military_draftees += n;
                    }
                }
            }
        }
        "research" => {
            if let Some(key) = a["tech"].as_str() {
                let cost = crate::calc::tech_cost(s);
                let already = s.techs.iter().any(|t| t == key);
                if !already
                    && s.resource_tech >= cost
                    && crate::data::tech_prereqs_met(key, &s.techs)
                {
                    s.resource_tech -= cost;
                    s.techs.push(key.to_string());
                }
            }
        }
        // --- hero actions (HeroActionService; rules in crate::hero) ---
        "create_hero" => {
            if let Some(class) = a["class"].as_str() {
                crate::hero::create_hero(s, class);
            }
        }
        "hero_class" => {
            if let Some(class) = a["class"].as_str() {
                let choices = a
                    .get("upgrades")
                    .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
                    .transpose();
                if let Ok(choices) = choices {
                    let choices = choices.unwrap_or_default();
                    if s.round_started || s.protection_finished {
                        crate::hero::change_class_with_upgrades(s, class, &choices);
                    } else if choices.is_empty() {
                        crate::hero::change_class_pre_round(s, class);
                    }
                }
            }
        }
        "hero_skill" => {
            if let Some(key) = a["key"].as_str() {
                crate::hero::rank_up_skill(s, key);
            }
        }
        "hero_upgrade" => {
            if let Some(key) = a["upgrade"].as_str() {
                crate::hero::unlock_upgrade(s, key);
            }
        }
        // Daily bounty run: flat +10 RP / +10 hero XP per bounty (≤ 8/day).
        "bounties" => {
            let count = a["count"]
                .as_i64()
                .unwrap_or(crate::data::hero_constants().bounty_daily_limit);
            crate::hero::collect_bounties(s, count);
        }
        "set_hero_xp" => {
            crate::hero::set_experience(s, a["xp"].as_f64().unwrap_or_default());
        }
        "hero_battle" => crate::hero::gain_battle_xp(s),
        "hero_tournament_win" => crate::hero::gain_tournament_win_xp(s),
        // XP from the info ops themselves (strength spent).
        "ops_xp" => {
            crate::hero::gain_ops_xp(
                s,
                a["value"].as_f64().unwrap_or(0.0),
                a["source"].as_str().unwrap_or("magic"),
            );
        }
        // Oracle-parity fixture setup only: mirror the harness's force-filled
        // dominion columns so focused golden vectors can skip unrelated buildup.
        // OVERTURE's public plan validator never admits this action type.
        "set_attrs" => {
            if let Some(data) = a["data"].as_object() {
                for (key, value) in data {
                    let n = value.as_i64().unwrap_or(0);
                    match key.as_str() {
                        "peasants" => s.peasants = n,
                        "military_draftees" => s.military_draftees = n,
                        "military_unit1" => s.military_unit1 = n,
                        "military_unit2" => s.military_unit2 = n,
                        "military_unit3" => s.military_unit3 = n,
                        "military_unit4" => s.military_unit4 = n,
                        "resource_platinum" => s.resource_platinum = n,
                        "resource_food" => s.resource_food = n,
                        "resource_lumber" => s.resource_lumber = n,
                        "resource_ore" => s.resource_ore = n,
                        "resource_mana" => s.resource_mana = n,
                        "resource_gems" => s.resource_gems = n,
                        "resource_tech" => s.resource_tech = n,
                        "prestige" => s.prestige = n,
                        _ => {}
                    }
                }
            }
        }
        "claim_platinum" => {
            // One claim per day. The game (DailyBonusesActionService) blocks a second claim
            // until the daily flag resets on the 24h tick, and the log export re-gates the same
            // way — so without this guard a plan that issues two claims in a day mints
            // peasants*4 platinum (+350 research) twice, diverging UP from the real game.
            if !s.daily_platinum {
                s.resource_platinum += s.peasants * 4;
                s.resource_tech += 350;
                s.daily_platinum = true;
            }
        }
        "claim_land" => {
            // One claim per day (see claim_platinum) — guard against a double-mint of land.
            if !s.daily_land {
                let home = calc::race_home_land_type(&s.race); // race's home land type (DailyBonusesActionService)
                add_land(s, home, 20);
                s.daily_land = true;
            }
        }
        other => {
            eprintln!("apply_action: unhandled {other}");
        }
    }
}

/// Add `delta` to a bare-named resource (platinum/ore/mana/lumber/gems).
fn add_resource_bare(s: &mut DominionState, res: &str, delta: i64) {
    match res {
        "platinum" => s.resource_platinum += delta,
        "ore" => s.resource_ore += delta,
        "mana" => s.resource_mana += delta,
        "lumber" => s.resource_lumber += delta,
        "gems" => s.resource_gems += delta,
        "boats" => s.resource_boats += delta as f64,
        _ => {}
    }
}

fn bank_sell(k: &str, mana_rate: f64) -> f64 {
    match k {
        "resource_mana" => mana_rate,
        "resource_platinum" | "resource_lumber" | "resource_ore" => 0.5,
        "resource_gems" => 2.0,
        _ => 0.0,
    }
}
fn bank_buy(k: &str) -> f64 {
    match k {
        "resource_platinum" | "resource_lumber" | "resource_ore" => 1.0,
        "resource_food" => 0.5,
        _ => 0.0,
    }
}
fn resource_get(s: &DominionState, k: &str) -> i64 {
    match k {
        "resource_platinum" => s.resource_platinum,
        "resource_lumber" => s.resource_lumber,
        "resource_ore" => s.resource_ore,
        "resource_gems" => s.resource_gems,
        "resource_food" => s.resource_food,
        "resource_mana" => s.resource_mana,
        _ => 0,
    }
}
fn resource_set(s: &mut DominionState, k: &str, v: i64) {
    match k {
        "resource_platinum" => s.resource_platinum = v,
        "resource_lumber" => s.resource_lumber = v,
        "resource_ore" => s.resource_ore = v,
        "resource_gems" => s.resource_gems = v,
        "resource_food" => s.resource_food = v,
        "resource_mana" => s.resource_mana = v,
        _ => {}
    }
}

fn add_improvement(s: &mut DominionState, typ: &str, points: i64) {
    match typ {
        "science" => s.improvement_science += points,
        "keep" => s.improvement_keep += points,
        "spires" => s.improvement_spires += points,
        "forges" => s.improvement_forges += points,
        "walls" => s.improvement_walls += points,
        "harbor" => s.improvement_harbor += points,
        _ => {}
    }
}

fn add_military(s: &mut DominionState, unit: &str, n: i64) {
    match unit {
        "unit1" => s.military_unit1 += n,
        "unit2" => s.military_unit2 += n,
        "unit3" => s.military_unit3 += n,
        "unit4" => s.military_unit4 += n,
        "spies" => s.military_spies += n,
        "assassins" => s.military_assassins += n,
        "wizards" => s.military_wizards += n,
        "archmages" => s.military_archmages += n,
        "draftees" => s.military_draftees += n,
        _ => {}
    }
}

fn add_land(s: &mut DominionState, t: &str, n: i64) {
    match t {
        "plain" => s.land_plain += n,
        "mountain" => s.land_mountain += n,
        "swamp" => s.land_swamp += n,
        "cavern" => s.land_cavern += n,
        "forest" => s.land_forest += n,
        "hill" => s.land_hill += n,
        "water" => s.land_water += n,
        _ => {}
    }
}

fn clear_land(s: &mut DominionState) {
    s.land_plain = 0;
    s.land_mountain = 0;
    s.land_swamp = 0;
    s.land_cavern = 0;
    s.land_forest = 0;
    s.land_hill = 0;
    s.land_water = 0;
}

/// The building types the engine models (current roster). Keys may appear with or
/// without a `building_` prefix in opening builds; both forms are accepted. Used to
/// validate imported openings and to harden `apply_starting_buildings` against unknown
/// keys — which would otherwise mint barren land with no building behind it.
pub const KNOWN_BUILDINGS: [&str; 20] = [
    "home",
    "alchemy",
    "farm",
    "smithy",
    "masonry",
    "ore_mine",
    "gryphon_nest",
    "tower",
    "wizard_guild",
    "temple",
    "diamond_mine",
    "school",
    "lumberyard",
    "forest_haven",
    "factory",
    "guard_tower",
    "shrine",
    "barracks",
    "dock",
    "shipyard",
];

pub const CONSTRUCTIBLE_BUILDINGS: [&str; 18] = [
    "home",
    "alchemy",
    "farm",
    "smithy",
    "masonry",
    "ore_mine",
    "gryphon_nest",
    "tower",
    "wizard_guild",
    "temple",
    "diamond_mine",
    "school",
    "lumberyard",
    "factory",
    "guard_tower",
    "shrine",
    "barracks",
    "dock",
];

/// True if `b` (with or without a `building_` prefix) is a building the engine models.
pub fn is_known_building(b: &str) -> bool {
    KNOWN_BUILDINGS.contains(&b.trim_start_matches("building_"))
}

pub fn can_construct(s: &DominionState, building: &str) -> bool {
    let b = building.strip_prefix("building_").unwrap_or(building);
    if !KNOWN_BUILDINGS.contains(&b)
        || (matches!(b, "home" | "barracks") && calc::race_perk(s, "housing_disabled") != 0.0)
    {
        return false;
    }
    !calc::round_toggle(s, "disable_building", Some(b))
        && (CONSTRUCTIBLE_BUILDINGS.contains(&b)
            || calc::round_toggle(s, "enable_building", Some(b)))
}

/// Default availability without seasonal or racial overrides.
pub fn is_constructible_building(b: &str) -> bool {
    CONSTRUCTIBLE_BUILDINGS.contains(&b.trim_start_matches("building_"))
}

/// The seven land types the engine models. Keys may appear with or without a `land_`
/// prefix in imported actions; both forms are accepted.
pub const KNOWN_LAND: [&str; 7] = [
    "plain", "swamp", "hill", "mountain", "forest", "cavern", "water",
];

/// True if `t` (with or without a `land_` prefix) is a land type the engine models.
pub fn is_known_land(t: &str) -> bool {
    KNOWN_LAND.contains(&t.trim_start_matches("land_"))
}

/// Castle-improvement keys accepted by the live ImproveActionService.
pub const KNOWN_IMPROVEMENTS: [&str; 6] =
    ["science", "keep", "forges", "walls", "spires", "harbor"];

/// Normal castle investments. Transmutation permits mana exchange at the bank.
pub const INVESTMENT_RESOURCES: [&str; 4] = ["platinum", "lumber", "ore", "gems"];

pub fn is_known_improvement(improvement: &str) -> bool {
    KNOWN_IMPROVEMENTS.contains(&improvement)
}

pub fn is_investment_resource(resource: &str) -> bool {
    INVESTMENT_RESOURCES.contains(&resource)
}

/// Validate ONE OVERTURE shorthand action (the editor/import form, pre-reshape).
/// Returns `Some(message)` for the first structural problem, or `None` if legal.
/// `where_` is a human label for the location (e.g. "hour 5", "OOP") for the message.
fn overture_action_error(a: &Value, where_: &str) -> Option<String> {
    let t = a.get("type").and_then(Value::as_str).unwrap_or("");
    // Count-bearing actions carry an integer amount that must be a NON-NEGATIVE integer.
    // A negative count runs the cost math backwards (minting platinum/draftees) and pushes a
    // negative amount into the build/train/explore queues; a non-integer would silently zero.
    let count_field = match t {
        "construct" | "destroy" | "explore" | "train" | "rezone" | "release" => Some("n"),
        "bank" | "improve" => Some("amount"),
        _ => None,
    };
    if let Some(field) = count_field {
        match a.get(field) {
            None | Some(Value::Null) => {}
            Some(Value::Number(num)) => match num.as_i64() {
                Some(i) if i < 0 => {
                    return Some(format!("negative {field} in {t} action at {where_}: {i}"))
                }
                Some(_) => {}
                None => {
                    return Some(format!(
                        "non-integer {field} in {t} action at {where_}: {num}"
                    ))
                }
            },
            Some(other) => {
                return Some(format!(
                    "non-numeric {field} in {t} action at {where_}: {other}"
                ))
            }
        }
    }
    // Unknown / non-buildable keys (same gate the opening build already enforces).
    match t {
        "construct" | "destroy" => {
            if let Some(b) = a.get("building").and_then(Value::as_str) {
                if !is_known_building(b) {
                    return Some(format!(
                        "unknown building in {t} action at {where_}: \"{b}\""
                    ));
                }
            }
        }
        "explore" => {
            if let Some(l) = a.get("land").and_then(Value::as_str) {
                if !l.is_empty() && !is_known_land(l) {
                    return Some(format!(
                        "unknown land in explore action at {where_}: \"{l}\""
                    ));
                }
            }
        }
        "rezone" => {
            for key in ["from", "to"] {
                if let Some(l) = a.get(key).and_then(Value::as_str) {
                    if !is_known_land(l) {
                        return Some(format!("unknown land in rezone {key} at {where_}: \"{l}\""));
                    }
                }
            }
        }
        "improve" => {
            let resource = a.get("resource").and_then(Value::as_str).unwrap_or("");
            if !is_investment_resource(resource) {
                return Some(format!(
                    "invalid castle-investment resource at {where_}: \"{resource}\" (use platinum, lumber, ore, or gems)"
                ));
            }
            let Some(data) = a.get("data").and_then(Value::as_object) else {
                return Some(format!(
                    "missing improvement allocation data in improve action at {where_}"
                ));
            };
            // Invest-all shape ({all:true}): the amount is resolved from the live stock at
            // execution, so the data value is a placeholder — require exactly one known
            // improvement and skip the positive-total checks.
            if a.get("all").and_then(Value::as_bool) == Some(true) {
                if data.len() != 1 {
                    return Some(format!(
                        "invest-all needs exactly one improvement at {where_}"
                    ));
                }
                let (improvement, _) = data.iter().next().unwrap();
                if !is_known_improvement(improvement) {
                    return Some(format!(
                        "unknown castle improvement at {where_}: \"{improvement}\""
                    ));
                }
                return None;
            }
            let mut total = 0i64;
            for (improvement, value) in data {
                if !is_known_improvement(improvement) {
                    return Some(format!(
                        "unknown castle improvement at {where_}: \"{improvement}\""
                    ));
                }
                let Some(amount) = value.as_i64() else {
                    return Some(format!(
                        "non-integer investment in {improvement} at {where_}: {value}"
                    ));
                };
                if amount < 0 {
                    return Some(format!(
                        "negative investment in {improvement} at {where_}: {amount}"
                    ));
                }
                let Some(next_total) = total.checked_add(amount) else {
                    return Some(format!("castle investment is too large at {where_}"));
                };
                total = next_total;
            }
            if total <= 0 {
                return Some(format!(
                    "castle investment must allocate a positive amount at {where_}"
                ));
            }
            if let Some(amount) = a.get("amount").and_then(Value::as_i64) {
                if amount != total {
                    return Some(format!(
                        "castle investment total mismatch at {where_}: amount is {amount}, allocations total {total}"
                    ));
                }
            }
        }
        _ => {}
    }
    None
}

/// Validate an imported/hand-edited OVERTURE plan's per-hour + OOP action stream BEFORE it
/// is simulated. The action-stream companion to `opening_build_error`: it returns
/// `Some(message)` for the first structurally-illegal action found, so a corrupt
/// *.overture.json can't silently simulate a different (or impossible) dominion.
///
/// Rejected (illegal ACTIONS): negative or non-integer counts (`n` / bank·improve `amount`);
/// unknown or non-buildable buildings; unknown land types; an unknown race.
///
/// NOT rejected (legal STATE): resource OVERSPEND. Going platinum/draftee/lumber-negative by
/// over-spending is a legitimate, intentionally-surfaced balance in the editor — the
/// honest-overspend display — not an illegal action, so it is left untouched.
pub fn overture_plan_error(plan: &Value) -> Option<String> {
    // The PHP schema still carries historical building keys. A custom import
    // must not make retired buildings selectable in the Round 53 editor.
    if plan["roundPerks"].as_array().is_some_and(|perks| {
        perks.iter().any(|p| {
            p["key"] == "enable_building"
                && p["value"]
                    .as_str()
                    .is_some_and(|v| v.trim() == "forest_haven")
        })
    }) {
        return Some("Forest Havens are unavailable in Round 53".into());
    }
    if let Err(error) = guard_schedule(plan) {
        return Some(error);
    }
    if let Some(race) = plan.get("race").and_then(Value::as_str) {
        if data::get()
            .live_disabled
            .contains(&race.to_ascii_lowercase())
        {
            return Some(format!("{race} is not available for player plans"));
        }
        if !race.is_empty() && !data::get().races.contains_key(race) {
            return Some(format!("unknown race: \"{race}\""));
        }
    }
    if let Some(hours) = plan.get("hours").and_then(Value::as_array) {
        for (h, hour) in hours.iter().enumerate() {
            if let Some(acts) = hour.as_array() {
                for a in acts {
                    if let Some(err) = overture_action_error(a, &format!("hour {h}")) {
                        return Some(err);
                    }
                }
            }
        }
    }
    if let Some(acts) = plan
        .get("oopActions")
        .or_else(|| plan.get("oop_actions"))
        .and_then(Value::as_array)
    {
        for a in acts {
            if let Some(err) = overture_action_error(a, "OOP") {
                return Some(err);
            }
        }
    }
    None
}

/// Validate an imported opening build against the dominion's starting land. Returns
/// `Some(message)` describing the first problem found, or `None` if the opening is
/// legal. Rejects unknown building keys and negative counts, and rejects a total that
/// exceeds `start_land` (which would conjure land out of thin air). A total *under*
/// `start_land` leaves the unused acres barren on the race home terrain.
pub fn opening_build_error(opening: &HashMap<String, i64>, start_land: i64) -> Option<String> {
    validate_opening(opening, start_land, is_constructible_building)
}

pub fn opening_build_error_for_state(
    s: &DominionState,
    opening: &HashMap<String, i64>,
) -> Option<String> {
    validate_opening(opening, s.total_land(), |b| can_construct(s, b))
}

fn validate_opening(
    opening: &HashMap<String, i64>,
    start_land: i64,
    allowed: impl Fn(&str) -> bool,
) -> Option<String> {
    let mut total = 0i64;
    for (building, count) in opening {
        if !is_known_building(building) {
            return Some(format!("unknown building in opening build: \"{building}\""));
        }
        if *count < 0 {
            return Some(format!(
                "negative count for {building} in opening build: {count}"
            ));
        }
        if *count > 0 && !allowed(building) {
            return Some(format!("cannot construct {building} in opening build"));
        }
        let Some(next) = total.checked_add(*count) else {
            return Some("opening total overflow".into());
        };
        total = next;
    }
    if total > start_land {
        return Some(format!(
            "opening build totals {total} acres but the dominion starts with only {start_land}"
        ));
    }
    None
}

fn apply_starting_buildings(s: &mut DominionState, opening: &HashMap<String, i64>) {
    let total_land = calc::total_land(s);
    clear_land(s);
    let mut remaining = total_land;
    for (key, &count) in opening {
        let building = key.strip_prefix("building_").unwrap_or(key);
        if count <= 0 || !can_construct(s, building) {
            continue;
        }
        add_building(s, building, count);
        add_land(s, calc::building_land_type(&s.race, building), count);
        remaining -= count;
    }
    add_land(s, calc::race_home_land_type(&s.race), remaining.max(0));
    s.peasants = calc::max_peasant_population(s);
}

fn add_building(s: &mut DominionState, b: &str, c: i64) {
    match b {
        "home" => s.building_home += c,
        "alchemy" => s.building_alchemy += c,
        "farm" => s.building_farm += c,
        "smithy" => s.building_smithy += c,
        "masonry" => s.building_masonry += c,
        "ore_mine" => s.building_ore_mine += c,
        "gryphon_nest" => s.building_gryphon_nest += c,
        "tower" => s.building_tower += c,
        "wizard_guild" => s.building_wizard_guild += c,
        "temple" => s.building_temple += c,
        "diamond_mine" => s.building_diamond_mine += c,
        "school" => s.building_school += c,
        "lumberyard" => s.building_lumberyard += c,
        "forest_haven" => s.building_forest_haven += c,
        "factory" => s.building_factory += c,
        "guard_tower" => s.building_guard_tower += c,
        "shrine" => s.building_shrine += c,
        "barracks" => s.building_barracks += c,
        "dock" => s.building_dock += c,
        "shipyard" => s.building_shipyard += c,
        _ => {}
    }
}
