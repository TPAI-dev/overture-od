// OVERTURE — Tauri backend.
//
// This layer is a *thin adapter*. It imports the bit-exact `engine` crate as a
// read-only dependency and translates between the app's own plan/row JSON shapes
// and the engine's public API. It must NEVER reimplement or alter game logic:
// every number it returns comes straight from `engine::plan::run` + `engine::calc::*`
// (the single source of truth, validated against the PHP oracle). If a value looks
// wrong, the fix belongs in the engine + its golden vectors, not here.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// The per-hour row is one large `json!({...})`; the added caps/employment keys push
// the macro past serde_json's default 128-deep expansion. Lift the limit for this crate.
#![recursion_limit = "256"]

mod excel_export;
mod hero_editor;

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};
use tauri::Manager; // path resolver (app.path()) for the per-user storage dir

use engine::state::DominionState;
use engine::{calc, combat, config, data, plan, scenario_event};

// ---------------------------------------------------------------------------
// engine DominionState  ->  app row JSON
// ---------------------------------------------------------------------------

/// Land queued from exploration or invasion (not yet on-hand).
fn incoming_land(s: &DominionState) -> i64 {
    s.queue
        .iter()
        .filter(|q| {
            (q.source == "exploration" || q.source == "invasion") && q.resource.starts_with("land_")
        })
        .map(|q| q.amount)
        .sum()
}

fn incoming_land_by_type(s: &DominionState) -> Value {
    let mut out = Map::new();
    for land in plan::KNOWN_LAND {
        let resource = format!("land_{land}");
        let amount = s
            .queue
            .iter()
            .filter(|q| {
                (q.source == "exploration" || q.source == "invasion") && q.resource == resource
            })
            .map(|q| q.amount)
            .sum::<i64>();
        out.insert(land.to_string(), json!(amount));
    }
    Value::Object(out)
}

fn away_json(s: &DominionState) -> Value {
    let units = scenario_event::returning_invasion_units(s);
    let returns = s
        .queue
        .iter()
        .filter(|q| q.source == "invasion" && q.resource.starts_with("military_unit"))
        .map(|q| {
            let slot = q
                .resource
                .trim_start_matches("military_unit")
                .parse::<i64>()
                .unwrap_or(0);
            json!({ "slot": slot, "hours": q.hours, "amount": q.amount })
        })
        .collect::<Vec<_>>();
    json!({
        "u1": units[0], "u2": units[1], "u3": units[2], "u4": units[3],
        "total": units.iter().sum::<i64>(),
        "returns": returns,
    })
}

/// Trained defensive power, DRAFTEES EXCLUDED (per spec: a race spell negates
/// them). On-hand units only — training queue is excluded, matching
/// `calc::defensive_power_raw`'s semantics, minus the draftee term.
///
/// With `exclude_strike` (the attacker "units sent on attack" setting) the strike
/// army is dropped too, via the shared `calc::standing_defense_raw` partition:
/// offense-dominant units are sent, and a tied unit is sent only when the round
/// data marks it `offensive_elite` (Troll sends the 7/7 Basher, keeps the 7/7
/// Smasher; Goblin has no defensive elite, so both 5/3 Hobgoblin and 6/2 Wolf
/// Rider are sent; Lizardfolk's 4/4 hybrid Chameleon stays home). Pairing is
/// recomputed on the home-only army.
fn trained_raw(s: &DominionState, exclude_strike: bool) -> f64 {
    if exclude_strike {
        return calc::standing_defense_raw(s);
    }
    // Per-unit defense incl. land/building perks + flat pairing bonus (race-generic,
    // matching calc::defensive_power_raw minus the draftee term).
    s.military_unit1 as f64 * calc::unit_defense_modified(s, 1)
        + s.military_unit2 as f64 * calc::unit_defense_modified(s, 2)
        + s.military_unit3 as f64 * calc::unit_defense_modified(s, 3)
        + s.military_unit4 as f64 * calc::unit_defense_modified(s, 4)
        + calc::pairing_defense_bonus(s)
}

/// Use the same building and land keys as the replay engine, including
/// disabled buildings inherited from earlier rulesets.
fn by_key(keys: &[&str], count: impl Fn(&str) -> i64) -> Value {
    Value::Object(
        keys.iter()
            .map(|&k| (k.to_owned(), json!(count(k))))
            .collect(),
    )
}

/// Exact per-unit action costs at this state — the engine's own calculators. The row is
/// rendered from the POST-instant-action state (A_H), so these costs already reflect this
/// tick's claim_land (+20 acres ⇒ a higher land-scaled rezone/construct/explore cost): a
/// NEW action the editor prices off them is the next one in line, applied after everything
/// already queued this hour, so Σ(count × unit_cost) ≤ the remaining wallet is exact even
/// across a same-tick claim → rezone → build chain.
fn costs_json(s: &DominionState) -> Value {
    // Exact training inputs for race units and common ops units. Every key is a
    // wallet/military pool, so the editor can gate Arcane Infusion's draftee
    // Archmages and ordinary spy/wizard upgrades without recreating the rules.
    let train = |unit: &str| {
        let mut t = Map::new();
        if let Some(costs) = calc::training_costs_for(s, unit) {
            for (res, amount) in costs.resources {
                t.insert(res.to_string(), json!(amount));
            }
            for (pool, amount) in [
                ("draftees", costs.draftees),
                ("spies", costs.spies),
                ("wizards", costs.wizards),
            ] {
                if amount > 0 {
                    t.insert(pool.to_string(), json!(amount));
                }
            }
        }
        Value::Object(t)
    };
    json!({
        "explorePlat": calc::explore_platinum_cost(s),
        "exploreDraftee": calc::explore_draftee_cost(s),
        "constructPlat": calc::construct_platinum_cost(s),
        "constructLumber": calc::construct_lumber_cost(s),
        // Fraction of the normal price paid on discounted (conquered) acres.
        "constructDiscountMultiplier": calc::discounted_land_multiplier(s.round_day),
        "rezonePlat": calc::rezone_platinum_cost(s),
        "techCost": calc::tech_cost(s),
        "train": {
            "1": train("unit1"), "2": train("unit2"),
            "3": train("unit3"), "4": train("unit4"),
            "spies": train("spies"), "assassins": train("assassins"),
            "wizards": train("wizards"), "archmages": train("archmages"),
        },
        "spell": spell_costs(s),
    })
}

fn ruleset_json() -> Value {
    let ruleset = &data::get().ruleset;
    json!({
        "id": ruleset.id,
        "round": ruleset.round,
        "sourceTag": ruleset.source_tag,
        "sourceCommit": ruleset.source_commit,
        "productionOverrides": ruleset.production_overrides,
        "roundPerks": ruleset.overture_round_perks,
    })
}

fn spell_costs(s: &DominionState) -> Value {
    let mut costs = Map::new();
    for key in data::get().spells.keys() {
        if data::spell_castable_in_context(key, &s.race, s.protection_finished) {
            costs.insert(key.clone(), json!(engine::spell::mana_cost(s, key)));
        }
    }
    Value::Object(costs)
}

/// Capped ratio-of-land buildings: how many more fit before the bonus saturates.
/// `capCount = floor(cap_ratio × land)`; a negative `count − capCount` ⇒ over-cap
/// (slots that add nothing). Cap ratios + max % come from the engine (single source).
fn caps_json(s: &DominionState) -> Value {
    let entry = |count: i64, cap_count: i64, cur: Option<f64>, max: Option<f64>| -> Value {
        json!({ "count": count, "capCount": cap_count, "curPct": cur, "maxPct": max })
    };
    json!({
        "guard_tower": entry(s.building_guard_tower, calc::guard_tower_cap_count(s),
            Some(calc::guard_tower_bonus(s) * 100.0), Some(config::GUARD_TOWER_DP_MAX * 100.0)),
        "smithy": entry(s.building_smithy, calc::smithy_cap_count(s),
            Some(calc::smithy_reduction(s) * 100.0), Some(config::SMITHY_DISCOUNT_MAX * 100.0)),
        "factory": entry(s.building_factory, calc::factory_cap_count(s),
            Some(calc::factory_reduction(s) * 100.0), Some(config::FACTORY_DISCOUNT_MAX * 100.0)),
        "school": entry(s.building_school, calc::school_cap_count(s), None, None),
        "shipyard": entry(calc::producing_shipyards(s), calc::shipyard_cap_count(s), None, None),
        "gryphon_nest": entry(s.building_gryphon_nest, calc::gryphon_nest_cap_count(s),
            Some(calc::gryphon_nest_bonus(s) * 100.0), Some(config::GRYPHON_NEST_OP_MAX * 100.0)),
    })
}

/// Employment balance: current jobs/employed plus the (perk-adjusted) per-building
/// housing/jobs constants, so the app can prescribe how many homes/barracks vs job
/// buildings would balance work against housing.
fn employment_json(s: &DominionState) -> Value {
    json!({
        "jobs": calc::employment_jobs(s),
        "employed": calc::population_employed(s),
        "peasants": s.peasants,
        "maxPeasantPop": calc::max_peasant_population(s),
        "populationMilitary": calc::population_military(s),
        "jobsPerBuilding": calc::jobs_per_building(),
        "housingPerHome": calc::housing_per_home(s),
        "housingPerNonhome": calc::housing_per_nonhome(),
        "barracksMilitaryHousing": calc::barracks_military_housing(s),
    })
}

/// Current castle-improvement state plus the exact race/tech investment
/// multipliers for each resource offered in the investment editor.
fn improvements_json(s: &DominionState) -> Value {
    let row = |key: &str, points: i64, bonus: f64, secondary: Option<f64>| {
        json!({
            "points": points,
            "bonusPct": bonus * 100.0,
            "secondaryBonusPct": secondary.map(|value| value * 100.0),
            "multipliers": {
                "platinum": calc::investment_multiplier(s, "platinum", key),
                "lumber": calc::investment_multiplier(s, "lumber", key),
                "ore": calc::investment_multiplier(s, "ore", key),
                "gems": calc::investment_multiplier(s, "gems", key),
            },
        })
    };
    json!({
        "science": row("science", s.improvement_science, calc::science_bonus(s), None),
        "keep": row("keep", s.improvement_keep, calc::keep_bonus(s), None),
        "forges": row("forges", s.improvement_forges, calc::forges_bonus(s), None),
        "walls": row("walls", s.improvement_walls, calc::walls_bonus(s), None),
        "spires": row("spires", s.improvement_spires, calc::spires_bonus(s), None),
        "harbor": row(
            "harbor",
            s.improvement_harbor,
            calc::harbor_bonus(s),
            Some(calc::harbor_boat_bonus(s)),
        ),
    })
}

/// Map one engine state to the app's per-hour row (field names match `mock.js`,
/// so the engine and the preview mock are interchangeable behind `bridge.js`).
fn row_json(s: &DominionState, hour: i64, actions: Value, exclude_strike: bool) -> Value {
    // Balances describe this instant. Rates use the same arrivals as the upcoming tick.
    let projected;
    let production = if hour > 0 && s.queue.iter().any(|q| q.hours == 1) {
        projected = engine::tick::post_arrival_state(s);
        &projected
    } else {
        s
    };
    let mult = calc::defensive_power_multiplier(s) * calc::morale_multiplier(s);
    let traw = trained_raw(s, exclude_strike);
    // Offensive power (target-less base), symmetric with the trained-DP fields.
    let op_mult = calc::offensive_power_multiplier(s) * calc::morale_multiplier(s);
    let op_raw = calc::offensive_power_raw(s);
    let spells: Vec<Value> = s
        .spells
        .iter()
        .filter(|sp| sp.duration > 0)
        .map(|sp| json!({ "key": sp.key, "dur": sp.duration }))
        .collect();
    let unit_needs_boat = (1..=4)
        .map(|slot| calc::unit_need_boat(s, slot))
        .collect::<Vec<_>>();
    json!({
        "hour": hour,
        "roundDay": s.round_day,
        "rem": 48 - hour,
        "land": s.total_land(),
        "landBy": by_key(&plan::KNOWN_LAND, |t| calc::land_by_type(s, t)),
        "incoming": incoming_land(s),
        "incomingByType": incoming_land_by_type(s),
        "peasants": s.peasants,
        "draftees": s.military_draftees,
        "population": calc::population(s),
        "populationMilitary": calc::population_military(s),
        "maxPop": calc::max_population(s),
        "employed": calc::population_employed(s),
        "jobs": calc::employment_jobs(s),
        "platinum": s.resource_platinum,
        "food": s.resource_food,
        "lumber": s.resource_lumber,
        "ore": s.resource_ore,
        "mana": s.resource_mana,
        "gems": s.resource_gems,
        "boats": s.resource_boats,
        "warships": s.resource_warships,
        "treasureShips": s.resource_treasure_ships,
        "inRoyalOrEliteGuard": s.in_royal_or_elite_guard,
        "boatsProtected": calc::boats_protected(production),
        "unprotectedBoats": calc::unprotected_boats(production),
        "smugglingIncome": calc::smuggling_income(production),
        "warshipsPerHr": calc::warship_production(production),
        "treasureShipsPerHr": calc::treasure_ship_production(production),
        "hero": (!s.hero_class.is_empty()).then(|| json!({
            "class": s.hero_class,
            "level": calc::hero_level(s),
            "experience": s.hero_experience,
            "skills": s.hero_skills,
            "upgrades": s.hero_upgrades,
            "availableRenown": engine::hero::available_renown(s),
        })),
        "boatCapacity": calc::boat_capacity(s),
        "platPerHr": calc::platinum_production(production),
        "foodNet": calc::food_net_change(production),
        "lumberPerHr": calc::lumber_production(production),
        "manaPerHr": calc::mana_production(production),
        "orePerHr": calc::ore_production(production),
        "gemPerHr": calc::gem_production(production),
        "techPerHr": calc::tech_production(production),
        "boatsPerHr": calc::boat_production(production),
        "trainedRaw": traw,
        "trainedModded": traw * mult,
        "mult": mult,
        "trainedOpRaw": op_raw,
        "trainedOpModded": op_raw * op_mult,
        "opMult": op_mult,
        "unitStrike": (1..=4).map(|slot| calc::unit_is_strike_role(s, slot)).collect::<Vec<_>>(),
        "unitOffense": (1..=4).map(|slot| calc::unit_offense_modified(s, slot)).collect::<Vec<_>>(),
        "unitNeedBoat": unit_needs_boat,
        "unitNeedsBoat": unit_needs_boat,
        "unitReturnHours": (1..=4).map(|slot| combat::unit_return_hours(s, slot)).collect::<Vec<_>>(),
        "morale": s.morale,
        "prestige": s.prestige,
        "tech": s.resource_tech,
        "barren": calc::total_barren_land(s),
        "discountedLand": s.discounted_land,
        // Preserve negative balances so overbuilding flags the affected terrain.
        "freeLandByType": by_key(&plan::KNOWN_LAND, |t|
            calc::land_by_type(s, t) - calc::built_on(s, t) - calc::constructing_on(s, t)),
        "dailyPlatinum": s.daily_platinum,
        "dailyLand": s.daily_land,
        "draftRate": s.draft_rate,
        "techs": s.techs.clone(),
        "costs": costs_json(s),
        "caps": caps_json(s),
        "employment": employment_json(s),
        "improvements": improvements_json(s),
        "buildings": by_key(&plan::KNOWN_BUILDINGS, |b| calc::building_by_type(s, b)),
        "constructibleBuildings": plan::KNOWN_BUILDINGS.into_iter()
            .filter(|b| plan::can_construct(s, b)).collect::<Vec<_>>(),
        "military": {
            "u1": s.military_unit1, "u2": s.military_unit2,
            "u3": s.military_unit3, "u4": s.military_unit4,
            "draftees": s.military_draftees,
            "spies": s.military_spies, "assassins": s.military_assassins,
            "wizards": s.military_wizards, "archmages": s.military_archmages,
        },
        "away": away_json(s),
        "spells": spells,
        "actions": actions,
        "events": [],
    })
}

// Record the actual charge in action order. A later land claim or consumed
// Amplify can change the price before the editor sees the completed row.
fn replay_action(state: &mut DominionState, action: &Value, casts: &mut Vec<Value>) {
    let mana = state.resource_mana;
    plan::apply_action(state, action);
    if action["type"] == "spell" {
        if let Some(key) = action["spell"].as_str() {
            let charged = mana - state.resource_mana;
            let cost = if charged > 0 {
                charged
            } else {
                engine::spell::mana_cost(state, key)
            };
            casts.push(json!({"spell":key, "mana":mana, "cost":cost, "charged":charged}));
        }
    }
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

/// Run the bit-exact engine over the app's plan and return one row per hour
/// (0..=48) plus the out-of-protection `final` summary. Microsecond-cheap, so the
/// frontend re-invokes it on every edit for zero-latency live updates.
#[tauri::command]
fn simulate(plan: Value) -> Result<Value, String> {
    let race = plan
        .get("race")
        .and_then(Value::as_str)
        .unwrap_or("human")
        .to_string();
    let dp_target = plan.get("dpTarget").and_then(Value::as_f64).unwrap_or(0.0);
    // Attacker setting: count only units that stay home (strike army excluded) in
    // the trained-DP fields and the feasibility gate. Default off = every unit.
    let exclude_strike = plan
        .get("dpExcludeStrike")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let scenario_v = plan::scenario_value_from_overture_plan(&plan);
    let sc: plan::Scenario =
        serde_json::from_value(scenario_v).map_err(|e| format!("scenario build failed: {e}"))?;
    let events = plan::scenario_events_from_overture_plan(&plan)?;

    // run_with_events validates openings and allows blank drafts in the editor.
    let draft = sc.opening_build.values().all(|&n| n == 0);
    // Reject illegal per-hour / OOP actions (negative or non-integer counts, unknown
    // buildings/land/race) — the action-stream companion to the opening check above. A
    // hand-edited import with a negative count would otherwise mint resources and corrupt
    // the queues. Resource OVERSPEND is intentionally NOT rejected here (it's the honest
    // negative-balance display the editor relies on).
    if let Some(err) = plan::overture_plan_error(&plan) {
        return Err(err);
    }

    // states = [created, opening_build, building_phase_done, protection ticks 1..P,
    // (OOP-boundary snapshot), post-OOP ticks]. state_idx(H) is the dominion ENTERING hour H
    // (the wallet you act FROM that hour, pre-that-hour's production — the game is act-then-tick;
    // see OracleEmitCommand). Entering hour H == end of hour H-1. For protection (H ≤ P) that's
    // states[BASE + H-1] (hour 0 and hour 1 both enter from building_phase_done = states[BASE]).
    // At the OOP boundary the engine inserts ONE extra snapshot (post-protection + the OOP cast,
    // e.g. Ares) — the headline OOP state, shown as row P+1 (hour 49) — so rows at/after OOP carry
    // a +1 offset (states[BASE + H]). Post-OOP hours (P+2..) are the economy continuing past OOP
    // with explicit scenario events applied after same-hour actions. The displayed ROW is then the entering state with hour H's INSTANT
    // actions replayed on top (A_H) — see the row loop below — so instant effects land in their
    // own tick; only production defers to row H+1.
    let guard_from = plan::guard_schedule(&plan)?;
    let states = plan::run_with_guard(&sc, &events, guard_from)?;
    if states.len() < 3 {
        return Err("engine produced too few states".into());
    }
    const BASE: usize = 2;
    let prot = sc.ticks.len();
    // The engine inserts an extra OOP-BOUNDARY snapshot only when there's an OOP cast or a
    // post-OOP window (`has_oop`). But hour P+1 (OOP) is ALWAYS surfaced as a row — the default
    // view is "through OOP" with NO post-OOP planning — because even without that extra snapshot
    // the OOP state already exists as the last protection tick's result (entering hour P+1 =
    // states.last()). So: with has_oop we show every state past BASE (incl. the boundary snapshot
    // + post-OOP rows); without it we extend exactly one row past protection to that OOP state.
    let has_oop = !sc.oop_actions.is_empty() || !sc.post_oop_ticks.is_empty() || !events.is_empty();
    let last_hour = if has_oop {
        states.len().saturating_sub(BASE + 1)
    } else {
        (prot + 1).min(states.len().saturating_sub(BASE))
    };
    // Row H -> engine state index (entering hour H). The OOP-boundary snapshot (has_oop) adds a
    // +1 offset for hours past P; without it, hour P+1 maps to the last protection tick (which IS
    // entering hour P+1) via the normal BASE+H-1 mapping.
    let state_idx = |h: usize| -> usize {
        if has_oop && h > prot {
            BASE + h
        } else {
            BASE + h.saturating_sub(1)
        }
    };
    let hours_in = plan
        .get("hours")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut rows = Vec::with_capacity(last_hour + 1);
    for h in 0..=last_hour {
        // Row H shows the dominion DURING hour H *after its instant actions* (A_H). states[idx]
        // is the entering wallet E_H (pre-action); we clone it and replay hour H's actions
        // through the engine's own apply_action, so the row reflects this tick's INSTANT effects
        // immediately — spell mana spent from the current pool, daily plat/land claimed, rezones,
        // and the platinum/lumber *payments* for queued builds/explores/training. Crucially the
        // land-scaled costs (rezone/construct/explore) are re-priced AFTER a same-tick claim_land
        // (apply_action processes actions in order at the current land size), so claim → rezone →
        // build all settle at the new, higher land size in one tick. Only PRODUCTION is deferred:
        // it lands at the tick, i.e. in row H+1 (this row's platPerHr is exactly that amount).
        // (This mirrors the engine's own in-tick order — apply_action×N THEN tick — snapshotting
        // the pre-tick point run() itself skips; plan.rs/golden are untouched.)
        let entering = &states[state_idx(h)];
        let mut disp = entering.clone();
        disp.round_day = sc.round_day_for_hour(h as i64);
        disp.in_royal_or_elite_guard = plan::guard_active(guard_from, h as i64);
        // Engine-shaped actions for hour H (already reshaped in build_scenario): protection hours
        // are sc.ticks[h-1]; the OOP hour (P+1) and post-OOP hours are sc.post_oop_ticks[h-P-1].
        let acts_h: &[Value] = if h == 0 {
            &[]
        } else if h <= prot {
            sc.ticks.get(h - 1).map(Vec::as_slice).unwrap_or(&[])
        } else {
            sc.post_oop_ticks
                .get(h - prot - 1)
                .map(Vec::as_slice)
                .unwrap_or(&[])
        };
        // Capture each invest-all action's resolved amount (the resource's stock at its exact
        // point in the hour's action order) so the row echo below can report real numbers in
        // place of the plan's placeholder zeros. The display replay sees the same entering
        // state and action order as the authoritative run, so the resolution is identical.
        let mut all_invests: Vec<i64> = Vec::new();
        let mut casts = Vec::new();
        // The entering OOP snapshot already includes the boundary actions.
        // Replay them on the preceding snapshot only to collect their receipts.
        if h == prot + 1 && !sc.oop_actions.is_empty() {
            let mut boundary = states[BASE + prot].clone();
            boundary.protection_finished = true;
            boundary.round_day = entering.round_day;
            boundary.in_royal_or_elite_guard = disp.in_royal_or_elite_guard;
            for action in &sc.oop_actions {
                replay_action(&mut boundary, action, &mut casts);
            }
        }
        let mut hunt_sent = None;
        for a in acts_h {
            if a["type"] == "treasure_hunt" {
                hunt_sent = Some(engine::treasure::estimate(&disp));
            }
            if a["type"].as_str() == Some("improve") && a["all"].as_bool() == Some(true) {
                let stock = match a["resource"].as_str().unwrap_or("") {
                    "platinum" => disp.resource_platinum,
                    "lumber" => disp.resource_lumber,
                    "ore" => disp.resource_ore,
                    "gems" => disp.resource_gems,
                    _ => 0,
                };
                all_invests.push(stock.max(0));
            }
            replay_action(&mut disp, a, &mut casts);
        }
        // Hunts are actions. Even a same-hour invasion runs after this preview.
        let hunt = (calc::round_toggle(&disp, "treasure_hunts", None)
            && h as i64 >= scenario_event::FIRST_EVENT_HOUR)
            .then(|| {
                let at_sea = disp.queue.iter().find(|q| {
                    q.source == "expedition" && q.resource == "resource_ships" && q.amount > 0
                });
                json!({
                    "canSend": engine::treasure::can_send(&disp),
                    "day": disp.round_day,
                    "returnHour": at_sea.map(|q| h as i64 + q.hours),
                    "estimate": hunt_sent.unwrap_or_else(|| engine::treasure::estimate(&disp)),
                })
            });
        let hero_options = hero_editor::options(&disp);
        let event_outcomes = if h as i64 >= scenario_event::FIRST_EVENT_HOUR {
            scenario_event::apply_events_for_hour(&mut disp, &events, h as i64)?
        } else {
            Vec::new()
        };
        // app-shaped actions ride on the row they're taken from (the queued-action display); none
        // beyond the planned hours (e.g. the trailing post-OOP end row).
        let mut actions = if h >= 1 {
            hours_in.get(h - 1).cloned().unwrap_or_else(|| json!([]))
        } else {
            json!([])
        };
        // Patch invest-all echoes with their resolved amounts (matched in order among the hour's
        // invest-all actions; the engine-shaped list reshapes 1:1 from these app-shaped actions).
        if !all_invests.is_empty() {
            if let Some(list) = actions.as_array_mut() {
                let mut k = 0usize;
                for act in list.iter_mut() {
                    if act["type"].as_str() == Some("improve") && act["all"].as_bool() == Some(true)
                    {
                        let resolved = all_invests.get(k).copied().unwrap_or(0);
                        k += 1;
                        let target = act["data"]
                            .as_object()
                            .and_then(|d| d.keys().next().cloned());
                        if let (Some(t), Some(obj)) = (target, act.as_object_mut()) {
                            obj.insert("data".into(), json!({ t: resolved }));
                            obj.insert("amount".into(), json!(resolved));
                        }
                    }
                }
            }
        }
        let mut row = row_json(&disp, h as i64, actions, exclude_strike);
        row["heroOptions"] = hero_options;
        row["spellCasts"] = Value::Array(casts);
        if let Some(hunt) = hunt {
            row["treasureHunt"] = hunt;
        }
        // Claims and legacy export calculations use the entering wallet.
        if let Some(obj) = row.as_object_mut() {
            obj.insert(
                "events".into(),
                serde_json::to_value(event_outcomes)
                    .map_err(|e| format!("event outcome serialization failed: {e}"))?,
            );
            obj.insert(
                "enter".into(),
                json!({
                    "mana": entering.resource_mana,
                    "dailyPlatinum": entering.daily_platinum,
                    "dailyLand": entering.daily_land,
                    "peasants": entering.peasants,
                    "discountedLand": entering.discounted_land,
                }),
            );
        }
        rows.push(row);
    }

    // `final` = the OOP headline state (the moment you leave protection — hour P+1, always). With
    // an OOP cast / post-OOP window it's the OOP-boundary snapshot; without one it's the last
    // protection tick (= entering hour P+1). Either way it equals row P+1, so the headline and
    // the OOP ledger row agree.
    let oop_hour = prot + 1;
    let oop_idx = if has_oop {
        BASE + prot + 1
    } else {
        states.len() - 1
    };
    let mut oop_state = states[oop_idx].clone();
    oop_state.round_day = sc.round_day_for_hour(oop_hour as i64);
    oop_state.in_royal_or_elite_guard = plan::guard_active(guard_from, oop_hour as i64);
    let last = row_json(&oop_state, oop_hour as i64, json!([]), exclude_strike);
    let tmod = last
        .get("trainedModded")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let land = last.get("land").and_then(Value::as_i64).unwrap_or(0);
    let incoming = last.get("incoming").and_then(Value::as_i64).unwrap_or(0);
    let committed = land + incoming;
    // The badge checks the chosen DP target separately from the leave gate.
    let feasible = !draft && tmod >= dp_target;

    let mut final_obj = last.as_object().cloned().unwrap();
    final_obj.insert("race".into(), json!(race));
    final_obj.insert("committed".into(), json!(committed));
    final_obj.insert("feasible".into(), json!(feasible));
    final_obj.insert("draftOpening".into(), json!(draft));
    final_obj.insert("dpTarget".into(), json!(dp_target));
    final_obj.insert("dpExcludeStrike".into(), json!(exclude_strike));
    final_obj.insert("targetShort".into(), json!((dp_target - tmod).max(0.0)));

    Ok(json!({
        "ruleset": ruleset_json(),
        "rows": rows,
        "final": Value::Object(final_obj),
    }))
}

/// Preview one draft event against the exact state at its hour without mutating
/// the stored plan. If the draft reuses an existing id, that event is replaced
/// in the temporary copy so editing remains previewable.
#[tauri::command]
fn preview_event(mut plan: Value, mut event: Value) -> Result<Value, String> {
    let id = event
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .unwrap_or("__preview__")
        .to_string();
    if event
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .is_empty()
    {
        event
            .as_object_mut()
            .ok_or_else(|| "event preview must be an object".to_string())?
            .insert("id".into(), json!(id));
    }
    let obj = plan
        .as_object_mut()
        .ok_or_else(|| "plan must be an object".to_string())?;
    let events = obj.entry("events").or_insert_with(|| json!([]));
    let list = events
        .as_array_mut()
        .ok_or_else(|| "plan events must be an array".to_string())?;
    if let Some(index) = list
        .iter()
        .position(|existing| existing.get("id").and_then(Value::as_str) == Some(id.as_str()))
    {
        list[index] = event;
    } else {
        list.push(event);
    }

    let out = simulate(plan)?;
    let rows = out
        .get("rows")
        .and_then(Value::as_array)
        .ok_or_else(|| "event preview produced no rows".to_string())?;
    for row in rows {
        if let Some(found) = row
            .get("events")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
            })
        {
            return Ok(json!({ "outcome": found, "row": row }));
        }
    }
    Err("event preview did not reach its scheduled hour".to_string())
}

/// Exact no-war, non-repeat land result for the event editor. The shared combat
/// module owns the live piecewise invasion formula; the UI only displays it.
#[tauri::command]
fn invasion_land_gain(attacker_land: i64, target_land: i64) -> Result<Value, String> {
    if attacker_land <= 0 {
        return Err("attacker land must be positive".to_string());
    }
    if target_land <= 0 {
        return Err("target land must be positive".to_string());
    }
    if !combat::in_range(attacker_land, target_land) {
        return Err(format!(
            "target at {target_land} acres is outside the legal 40%-250% invasion range"
        ));
    }

    let conquered = combat::land_lost(attacker_land, target_land);
    let gained = combat::land_gained(attacker_land, target_land);
    Ok(json!({
        "attackerLand": attacker_land,
        "targetLand": target_land,
        "rangePct": combat::dominion_range(attacker_land, target_land),
        "conquered": conquered,
        "generated": gained - conquered,
        "gained": gained,
    }))
}

/// Race keys for the current live roster (Human first).
#[tauri::command]
fn races() -> Vec<String> {
    // The previous filter here used a `!contains("rework") && !contains("legacy")`
    // string heuristic that was INVERTED for reworked races — it HID the live
    // `*-rework` races (e.g. undead-rework = Crypt Lords) and SHOWED the dead
    // classics (undead = Progeny, playable:false). See engine::data::live_race_keys.
    let mut v = data::live_race_keys();
    v.sort();
    v.sort_by_key(|k| (k != "human", k.clone())); // human pinned first
    v
}

/// Static, race-specific reference the editor needs for labels: trained unit
/// names/DP/base cost, the tech tree, and the building→land map. Pulled straight
/// from the engine's data layer.
#[tauri::command]
fn meta(race: String, round_perks: Option<Vec<data::RoundPerk>>) -> Value {
    let d = data::get();
    let mut return_state = config::start_state("advanced", 0, &race);
    return_state.round_perks =
        Some(round_perks.unwrap_or_else(|| d.ruleset.overture_round_perks.clone()));
    let units: Vec<Value> = d
        .races
        .get(&race)
        .map(|r| {
            r.units
                .iter()
                .enumerate()
                .map(|(i, u)| {
                    json!({
                        "slot": i + 1,
                        "name": u.name,
                        "defense": u.power.get("defense").copied().unwrap_or(0.0),
                        "offense": u.power.get("offense").copied().unwrap_or(0.0),
                        "plat": u.cost.get("platinum").copied().unwrap_or(0),
                        "ore": u.cost.get("ore").copied().unwrap_or(0),
                        "kind": if i < 2 { "specialist" } else { "elite" },
                        "returnHours": combat::unit_return_hours(&return_state, i + 1),
                        "needBoat": u.need_boat,
                        // not_trainable units (e.g. Planewalker's summoned slots) are hidden
                        // from the Train tab — the game can't train them either.
                        "trainable": !u.perks.contains_key("not_trainable"),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut techs: Vec<Value> = d
        .techs
        .iter()
        .map(|(k, t)| json!({ "key": k, "name": t.name, "x": t.x, "y": t.y, "perks": t.perks, "requires": t.requires }))
        .collect();
    techs.sort_by(|a, b| a["key"].as_str().cmp(&b["key"].as_str()));
    let home = calc::race_home_land_type(&race);
    // Ownership and queued construction still occupy terrain after a perk expires.
    let building_land: Map<String, Value> = plan::KNOWN_BUILDINGS
        .into_iter()
        .map(|b| (b.to_owned(), json!(calc::building_land_type(&race, b))))
        .collect();
    // Self-spells THIS race can cast (common + racial), data-driven. We list the full
    // out-of-protection set (`spell_castable_in_context(.., true)`) so the Magic tab knows the
    // names/costs of `invalid_protection` racial spells (Undead-rework's Death and Decay,
    // Dark-Elf's Spellwright's Calling) too — the per-row `costs.spell` gate (which IS
    // protection-aware) then only offers them at post-OOP hours. `invalidProtection` flags those
    // so the editor can label them "out of protection only".
    let mut spells: Vec<Value> = d
        .spells
        .iter()
        .filter(|(k, _)| data::spell_castable_in_context(k, &race, true))
        .map(|(k, sp)| {
            json!({
                "key": k,
                "name": sp.name,
                "costMana": sp.cost_mana,
                "desc": spell_effect_desc(&sp.perks),
                "invalidProtection": sp.perks.get("invalid_protection").copied().unwrap_or(0.0) != 0.0,
            })
        })
        .collect();
    // Stable order: by mana cost then key (common low-cost economy spells first).
    spells.sort_by(|a, b| {
        a["costMana"]
            .as_f64()
            .partial_cmp(&b["costMana"].as_f64())
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a["key"].as_str().cmp(&b["key"].as_str()))
    });
    // Every race can invest ore into castle improvements, even when none of its
    // troops cost ore, so the app must keep that resource visible universally.
    let resources = json!({
        "ore": true,
    });
    json!({
        "units": units, "techs": techs, "buildingLand": building_land,
        "homeLand": home, "spells": spells, "resources": resources,
        "heroes": hero_editor::metadata(),
        "boatCapacity": calc::boat_capacity(&return_state),
        "ruleset": ruleset_json(),
    })
}

/// Short human label for a self-spell's protection-relevant effect (economy/defense),
/// derived from its perks; empty if it has no protection effect.
fn spell_effect_desc(perks: &HashMap<String, f64>) -> String {
    let label = |p: &str| -> Option<&'static str> {
        Some(match p {
            "platinum_production" => "platinum",
            "ore_production" => "ore",
            "lumber_production" => "lumber",
            "food_production" => "food",
            "mana_production" => "mana",
            "gem_production" => "gems",
            "population_growth" => "population growth",
            "defense" => "defense",
            "max_population" => "housing",
            "casualties" => "casualties",
            "casualties_offense" => "offensive casualties",
            _ => return None,
        })
    };
    let mut parts: Vec<String> = Vec::new();
    for (p, v) in perks {
        if p == "auto_rezone_water_to_home" {
            parts.push(format!("{v}% of captured water becomes home land"));
        } else if p == "alchemy_improvement_forges_raw" {
            parts.push(format!("+{v} forge points per alchemy per hour"));
        } else if p == "faster_return" {
            parts.push(format!("{v}h faster return"));
        } else if let Some(name) = label(p) {
            let sign = if *v >= 0.0 { "+" } else { "" };
            parts.push(format!("{sign}{}% {name}", v));
        }
    }
    parts.sort();
    parts.join(" · ")
}

// ---------------------------------------------------------------------------
// build storage + autosave — a user-visible folder tree under <Documents>/OVERTURE
//
// `saves/`     named builds the user explicitly saves (one *.overture.json each).
// `autosaves/` a rolling ring buffer written automatically while editing (newest N kept),
//              read back on launch to offer "restore last session" / crash recovery.
//
// The on-disk format is the SAME {overture, savedAt, plan} wrapper the export/import file
// uses, so files are interchangeable. The core fns take a base `dir` (no Tauri/clock deps)
// so they can be unit-tested against a temp dir; the #[tauri::command] wrappers resolve the
// real per-user dir and stamp the time.
// ---------------------------------------------------------------------------

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Sanitize a user-supplied save name into a safe single-segment filename stem.
fn safe_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    if cleaned.is_empty() {
        "build".to_string()
    } else {
        cleaned
    }
}

fn save_payload(plan: &Value, stamp: u64) -> Value {
    let ruleset = plan.get("ruleset").cloned().unwrap_or_else(ruleset_json);
    json!({ "overture": 1, "ruleset": ruleset, "savedAt": stamp, "plan": plan })
}

fn is_autosave_file(p: &Path) -> bool {
    p.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("autosave-") && n.ends_with(".overture.json"))
}

/// Write a named build into `dir`, returning its path. Creates `dir` if missing; overwrites
/// a same-named build (the name is the identity, so re-saving updates in place).
fn write_named_save(dir: &Path, name: &str, plan: &Value, stamp: u64) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("{}.overture.json", safe_stem(name)));
    std::fs::write(
        &path,
        serde_json::to_vec_pretty(&save_payload(plan, stamp)).unwrap_or_default(),
    )?;
    Ok(path)
}

/// List every saved build in `dir` (newest first) with light metadata for the library UI.
fn list_named_saves(dir: &Path) -> Vec<Value> {
    let mut out: Vec<(u64, Value)> = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") || is_autosave_file(&path) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let plan = v.get("plan").cloned().unwrap_or(Value::Null);
        let saved_at = v.get("savedAt").and_then(|s| s.as_u64()).unwrap_or(0);
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("build")
            .trim_end_matches(".overture.json")
            .to_string();
        out.push((
            saved_at,
            json!({
                "name": name,
                "path": path.to_string_lossy(),
                "savedAt": saved_at,
                "race": plan.get("race").and_then(|r| r.as_str()).unwrap_or(""),
                "dpTarget": plan.get("dpTarget").and_then(|d| d.as_i64()).unwrap_or(0),
            }),
        ));
    }
    out.sort_by(|a, b| b.0.cmp(&a.0));
    out.into_iter().map(|(_, v)| v).collect()
}

/// Write a rolling autosave into `dir`, then prune to the newest `keep` files.
fn write_autosave(dir: &Path, plan: &Value, stamp: u64, keep: usize) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(format!("autosave-{stamp:013}.overture.json"));
    std::fs::write(
        &path,
        serde_json::to_vec(&save_payload(plan, stamp)).unwrap_or_default(),
    )?;
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| is_autosave_file(p))
                .collect()
        })
        .unwrap_or_default();
    files.sort(); // zero-padded stamp ⇒ lexicographic == chronological
    if files.len() > keep {
        for old in &files[..files.len() - keep] {
            let _ = std::fs::remove_file(old);
        }
    }
    Ok(path)
}

/// The most-recent autosave's payload ({overture, savedAt, plan}), or null if none.
fn read_latest_autosave(dir: &Path) -> Value {
    let mut files: Vec<PathBuf> = match std::fs::read_dir(dir) {
        Ok(rd) => rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| is_autosave_file(p))
            .collect(),
        Err(_) => return Value::Null,
    };
    files.sort();
    let Some(latest) = files.last() else {
        return Value::Null;
    };
    std::fs::read_to_string(latest)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .unwrap_or(Value::Null)
}

/// `<Documents>/OVERTURE` — the user-visible storage root (auto-created on first write).
fn overture_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let docs = app
        .path()
        .document_dir()
        .map_err(|e| format!("could not resolve the Documents directory: {e}"))?;
    Ok(docs.join("OVERTURE"))
}

#[tauri::command]
fn save_build(app: tauri::AppHandle, name: String, plan: Value) -> Result<String, String> {
    let dir = overture_root(&app)?.join("saves");
    write_named_save(&dir, &name, &plan, now_millis())
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| format!("save failed: {e}"))
}

#[tauri::command]
fn list_saves(app: tauri::AppHandle) -> Result<Value, String> {
    let dir = overture_root(&app)?.join("saves");
    Ok(Value::Array(list_named_saves(&dir)))
}

/// Resolve a save NAME to its file strictly under `<root>/saves`. `safe_stem` neutralizes
/// path separators and `..`, so a hostile name can never escape the saves directory — the
/// commands take a name, not a caller-supplied path.
fn save_path_for(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(overture_root(app)?
        .join("saves")
        .join(format!("{}.overture.json", safe_stem(name))))
}

#[tauri::command]
fn load_build(app: tauri::AppHandle, name: String) -> Result<Value, String> {
    let path = save_path_for(&app, &name)?;
    let text = std::fs::read_to_string(&path).map_err(|e| format!("read failed: {e}"))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("parse failed: {e}"))?;
    // the app applies a PLAN, not the {overture,savedAt,plan} wrapper — unwrap it.
    Ok(v.get("plan").cloned().unwrap_or(v))
}

#[tauri::command]
fn delete_save(app: tauri::AppHandle, name: String) -> Result<(), String> {
    // Resolve the name under OVERTURE/saves (never an arbitrary path) and delete it.
    // Missing file ⇒ already gone, treat as success (idempotent).
    let path = save_path_for(&app, &name)?;
    if !path.exists() {
        return Ok(());
    }
    std::fs::remove_file(&path).map_err(|e| format!("delete failed: {e}"))
}

#[tauri::command]
fn autosave(app: tauri::AppHandle, plan: Value) -> Result<(), String> {
    let dir = overture_root(&app)?.join("autosaves");
    write_autosave(&dir, &plan, now_millis(), 12)
        .map(|_| ())
        .map_err(|e| format!("autosave failed: {e}"))
}

#[tauri::command]
fn latest_autosave(app: tauri::AppHandle) -> Result<Value, String> {
    let dir = overture_root(&app)?.join("autosaves");
    Ok(read_latest_autosave(&dir))
}

/// Which optional features this build includes. The open-source build ships the
/// simulator only, so this always reports `swarm: false` — a stable probe the frontend
/// can read without invoking a command that isn't registered.
#[tauri::command]
fn capabilities() -> Value {
    // Wry calls WKWebView.setPageZoom directly. Older Intel Macs lack that selector.
    #[cfg(target_os = "macos")]
    let native_zoom = objc2::available!(macos = 11.0);
    #[cfg(not(target_os = "macos"))]
    let native_zoom = true;
    json!({ "swarm": false, "ruleset": ruleset_json(), "nativeZoom": native_zoom })
}

fn write_new_excel_export(
    dir: &Path,
    filename_stem: &str,
    bytes: &[u8],
    stamp: u64,
) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    for collision in 0..100u8 {
        let suffix = if collision == 0 {
            String::new()
        } else {
            format!("-{collision}")
        };
        let path = dir.join(format!("{filename_stem}-{stamp}{suffix}.xlsm"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                file.write_all(bytes)?;
                file.sync_all()?;
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "could not allocate a unique Excel export filename",
    ))
}

/// Create a macro-enabled copy of the community Round 51 workbook with the
/// current OVERTURE plan written into its existing orange input cells.  The
/// template itself is embedded read-only; exports land beside user saves under
/// `<Documents>/OVERTURE/exports`.
#[tauri::command]
fn export_excel(app: tauri::AppHandle, plan: Value) -> Result<Value, String> {
    let rendered = excel_export::render_overture_plan(&plan)?;
    let dir = overture_root(&app)?.join("exports");
    let race = safe_stem(&rendered.race_name)
        .replace(' ', "-")
        .to_ascii_lowercase();
    let target = plan
        .get("dpTarget")
        .and_then(Value::as_f64)
        .unwrap_or(0.0)
        .round() as i64;
    let filename_stem = format!("overture-{race}-{target}dp");
    let path = write_new_excel_export(&dir, &filename_stem, &rendered.bytes, now_millis())
        .map_err(|error| format!("Excel export failed: {error}"))?;
    Ok(json!({
        "path": path.to_string_lossy(),
        "warnings": rendered.warnings,
    }))
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            simulate,
            preview_event,
            invasion_land_gain,
            races,
            meta,
            capabilities,
            save_build,
            list_saves,
            load_build,
            delete_save,
            autosave,
            latest_autosave,
            export_excel
        ])
        .run(tauri::generate_context!())
        .expect("error while running OVERTURE");
}

#[cfg(test)]
mod round_perk_tests {
    use super::*;

    #[test]
    fn spell_receipts_include_refused_recasts_and_oop_actions_in_order() {
        let mut hours = vec![json!([]); 49];
        let cast = json!({"type":"spell", "spell":"midas_touch"});
        hours[0] = json!([cast]);
        hours[19] = json!([cast, cast]);
        hours[48] = json!([cast]);
        let out = simulate(json!({
            "race":"human", "opening":{"tower":120, "home":230},
            "hours":hours, "oopActions":[cast]
        }))
        .unwrap();
        let rows = &out["rows"];
        assert_eq!(rows[1]["spellCasts"][0]["charged"], 0);
        for hour in [20, 49] {
            let casts = rows[hour]["spellCasts"].as_array().unwrap();
            assert_eq!(casts.len(), 2);
            assert_eq!(casts[0]["charged"], 875);
            assert_eq!(casts[1]["charged"], 0);
            assert!(casts[1]["mana"].as_i64().unwrap() >= 875);
        }
    }

    #[test]
    fn pirates_default_applies_to_fresh_plans_and_shows_earning_boats() {
        let mut plan = json!({
            "race": "human",
            "opening": {"dock": 20, "factory": 20, "farm": 85},
            "hours": vec![json!([]); 100]
        });
        let trace = simulate(plan.clone()).unwrap();
        let rows = &trace["rows"];
        let picker = rows[0]["constructibleBuildings"].as_array().unwrap();
        assert!(!picker.contains(&json!("gryphon_nest")));
        assert!(!picker.contains(&json!("forest_haven")));
        let mut invalid = plan.clone();
        invalid["roundPerks"] = json!([{"key":"enable_building","value":"forest_haven"}]);
        assert!(simulate(invalid).unwrap_err().contains("unavailable"));
        assert!(picker.contains(&json!("shipyard")));
        assert_eq!(rows[0]["caps"]["shipyard"]["capCount"], 70);
        assert_eq!(rows[49]["treasureShips"], 20.0);
        assert_eq!(rows[96]["smugglingIncome"], 0.0);
        assert_eq!(rows[97]["boats"], 96.0);
        assert_eq!(rows[97]["unprotectedBoats"], 48.0);
        assert_eq!(rows[97]["smugglingIncome"], 144.0);
        let income = |r: &Value| r["platPerHr"].as_i64().unwrap();
        let wallet = |r: &Value| r["platinum"].as_i64().unwrap();
        assert_eq!(wallet(&rows[98]) - wallet(&rows[97]), income(&rows[97]));

        plan["guardFromHour"] = json!(97);
        let guarded = simulate(plan.clone()).unwrap();
        let g = &guarded["rows"];
        assert_eq!(g[96]["inRoyalOrEliteGuard"], false);
        assert_eq!(g[97]["inRoyalOrEliteGuard"], true);
        assert_eq!(g[97]["smugglingIncome"], 0.0);
        assert!(income(&g[97]) < income(&rows[97]) - 144);
        assert_eq!(wallet(&g[98]) - wallet(&g[97]), income(&g[97]));

        plan["opening"]["gryphon_nest"] = json!(10);
        assert!(simulate(plan.clone()).unwrap_err().contains("gryphon_nest"));
        plan["roundPerks"] = json!([]);
        let legacy = simulate(plan).unwrap();
        assert_eq!(legacy["rows"][1]["buildings"]["gryphon_nest"], 10);
        assert_eq!(legacy["rows"][49]["treasureShips"], 0.0);
    }

    #[test]
    fn hourly_income_uses_docks_on_their_completion_tick() {
        let mut plan = json!({
            "race": "human", "opening": {"farm": 120, "dock": 20},
            "hours": vec![json!([]); 112]
        });
        plan["hours"][96] = json!([{"type":"construct","building":"dock","n":10}]);
        let trace = simulate(plan).unwrap();
        let rows = &trace["rows"];
        assert_eq!(rows[107]["boatsPerHr"], 1.0);
        assert_eq!(rows[108]["boatsPerHr"], 1.5);
        assert_eq!(rows[108]["boatsProtected"], 72);
        assert_eq!(
            rows[109]["platinum"].as_i64().unwrap() - rows[108]["platinum"].as_i64().unwrap(),
            rows[108]["platPerHr"].as_i64().unwrap()
        );
    }

    #[test]
    fn pirate_picker_replays_water_housing_and_captain_training() {
        assert!(races().iter().any(|race| race == "pirate"));
        let pirate = meta("pirate".into(), None);
        assert_eq!(pirate["homeLand"], "water");
        assert_eq!(pirate["units"][3]["name"], "Captain");
        assert_eq!(pirate["units"][3]["needBoat"], false);

        // The pirate_housing oracle opening leaves 122 of 172 water acres barren.
        let plan = json!({
            "race": "pirate",
            "opening": {"dock": 40, "farm": 28, "alchemy": 150, "shrine": 10},
            "hours": [[], [{"type": "train", "slot": 4, "n": 2}], [], []]
        });
        let rows = simulate(plan).unwrap()["rows"].clone();
        let opening = &rows[0];
        let picker = opening["constructibleBuildings"].as_array().unwrap();
        assert!(picker.contains(&json!("shipyard")));
        assert!(!picker.contains(&json!("home")));
        assert!(!picker.contains(&json!("barracks")));
        assert_eq!(opening["freeLandByType"]["water"], 122);
        assert_eq!(opening["peasants"], 6957);
        assert_eq!(opening["boatsPerHr"], 4.0);
        assert_eq!(opening["boatsProtected"], 46);
        assert_eq!(opening["costs"]["train"]["4"]["boats"], 1);
        assert_eq!(rows[2]["boats"], 2.0);
        assert_eq!(rows[3]["boats"], 6.0);
    }

    #[test]
    fn seasonal_buildings_share_terrain_and_production_with_replay() {
        let defaults = meta("merfolk".into(), None);
        assert_eq!(defaults["buildingLand"]["shrine"], "water");
        assert_eq!(defaults["buildingLand"]["shipyard"], "water");
        let mut plan = json!({
            "race": "merfolk",
            "opening": {"shrine": 15, "factory": 20, "shipyard": 5},
            "hours": [[{"type":"construct","building":"shipyard","n":3}], []]
        });
        plan["roundPerks"] = json!([]);
        assert!(simulate(plan.clone()).unwrap_err().contains("shipyard"));
        plan.as_object_mut().unwrap().remove("roundPerks");
        let rows = simulate(plan).unwrap()["rows"].clone();
        assert!(rows[0]["constructibleBuildings"]
            .as_array()
            .unwrap()
            .contains(&json!("shipyard")));
        assert_eq!(rows[0]["buildings"]["home"], 0);
        assert_eq!(rows[0]["freeLandByType"]["water"], 310);
        assert_eq!(rows[1]["freeLandByType"]["water"], 307);
        assert_eq!(rows[1]["buildings"]["shipyard"], 5);
        assert_eq!(rows[2]["warships"], 0.2);
        assert_eq!(rows[2]["treasureShips"], 0.5);
    }

    #[test]
    fn building_picker_tracks_replay_across_perk_boundaries() {
        let mut plan = json!({
            "race": "merfolk",
            "opening": {"farm": 100},
            "roundPerks": [
                {"key":"enable_building","value":"shipyard","fromDay":3,"untilDay":3},
                {"key":"disable_building","value":"dock","fromDay":3,"untilDay":3}
            ],
            "hours": vec![json!([]); 133]
        });
        let order = json!([{"type":"construct","building":"shipyard","n":3}]);
        plan["hours"][119] = order.clone();
        let rows = simulate(plan.clone()).unwrap()["rows"].clone();
        for (hour, available) in [
            (0, false),
            (96, false),
            (97, true),
            (120, true),
            (121, false),
        ] {
            let buildings = rows[hour]["constructibleBuildings"].as_array().unwrap();
            assert_eq!(
                buildings.contains(&json!("shipyard")),
                available,
                "hour {hour}"
            );
            assert_eq!(
                buildings.contains(&json!("dock")),
                !available,
                "hour {hour}"
            );
        }
        assert_eq!(rows[121]["freeLandByType"]["water"], 247);
        assert_eq!(rows[132]["buildings"]["shipyard"], 3);
        assert_eq!(rows[132]["freeLandByType"]["water"], 247);
        plan["hours"][120] = order;
        assert!(simulate(plan).unwrap_err().contains("shipyard on day 4"));
    }

    #[test]
    fn blank_draft_and_negative_terrain_are_visible() {
        let blank = simulate(json!({"race":"human","opening":{},"hours":[[]]})).unwrap();
        assert_eq!(blank["final"]["draftOpening"], true);
        assert_eq!(blank["final"]["feasible"], false);
        let out = simulate(json!({
            "race":"human", "opening":{"farm":350},
            "hours":[[{"type":"construct","building":"shrine","n":3}]]
        }))
        .unwrap();
        assert_eq!(out["rows"][1]["freeLandByType"]["plain"], -3);
        assert_eq!(out["rows"][1]["freeLandByType"]["hill"], 0);
    }

    #[test]
    fn hero_editor_offers_only_eligible_actions_at_the_selected_hour() {
        let out = simulate(json!({
            "race":"human", "opening":{"farm":50},
            "hours":[
                [{"type":"create_hero","class":"vanguard"}],
                [{"type":"hero_class","class":"champion"},{"type":"set_hero_xp","xp":500}],
                [{"type":"hero_skill","key":"architect"}, {"type":"hero_upgrade","upgrade":"spyglass"}]
            ]
        }))
        .unwrap();
        assert!(out["rows"][0]["hero"].is_null());
        assert_eq!(out["rows"][1]["hero"]["class"], "vanguard");
        assert_eq!(out["rows"][1]["hero"]["skills"], json!({}));
        let rows = &out["rows"];
        assert!(rows[0]["heroOptions"]["classes"]["vanguard"].is_array());
        assert!(rows[0]["heroOptions"]["classes"]["scion"].is_null());
        assert_eq!(rows[1]["heroOptions"]["skills"], json!([]));
        assert_eq!(rows[2]["heroOptions"]["class"], "champion");
        assert!(rows[2]["heroOptions"]["skills"]
            .as_array()
            .unwrap()
            .contains(&json!("architect")));
        assert!(rows[2]["heroOptions"]["upgrades"]
            .as_array()
            .unwrap()
            .contains(&json!("spyglass")));
        assert_eq!(rows[3]["hero"]["skills"]["architect"], 1);
        assert_eq!(rows[3]["hero"]["upgrades"], json!(["spyglass"]));
        assert_eq!(rows[3]["heroOptions"]["upgrades"], json!([]));
    }

    #[test]
    fn treasure_hunt_uses_the_departure_estimate_and_blocks_overlapping_hunts() {
        let mut hours = vec![json!([]); 141];
        let mut plan = json!({
            "race":"human", "opening":{"farm":150, "factory":20},
            "roundPerks":[{"key":"treasure_hunts","value":1}],
            "hours":hours
        });
        let preview = simulate(plan.clone()).unwrap();
        assert_eq!(preview["rows"][49]["treasureHunt"]["canSend"], false);
        assert_eq!(preview["rows"][120]["treasureHunt"]["canSend"], false);
        let hunt = &preview["rows"][121]["treasureHunt"];
        assert_eq!(hunt["day"], 4);
        assert_eq!(hunt["canSend"], true);
        assert_eq!(hunt["estimate"]["ships"], 20);
        assert!(hunt["estimate"]["value"].as_i64().unwrap() > 0);
        hours[120] = json!([{"type":"treasure_hunt"}]);
        plan["hours"] = json!(hours);
        let out = simulate(plan.clone()).unwrap();
        let rows = &out["rows"];
        assert_eq!(rows[121]["treasureShips"], 0.0);
        assert_eq!(rows[121]["treasureHunt"]["estimate"], hunt["estimate"]);
        assert_eq!(rows[122]["treasureHunt"]["returnHour"], 133);
        assert_eq!(rows[132]["treasureHunt"]["canSend"], false);
        assert_eq!(rows[133]["treasureHunt"]["canSend"], true);
        plan["hours"][131] = json!([{"type":"treasure_hunt"}]);
        assert!(simulate(plan).unwrap_err().contains("treasure hunt"));
    }

    #[test]
    fn late_start_rows_and_investments_follow_round_perk_day_boundaries() {
        let mut hours = vec![json!([]); 48];
        hours[25] = json!([
            { "type": "improve", "resource": "platinum", "data": { "keep": 100 } }
        ]);
        let out = simulate(json!({
            "race": "human",
            "daysLate": 17,
            "roundPerks": [
                {"key":"invest_bonus","value":10,"alignment":"good","untilDay":18},
                {"key":"invest_bonus","value":5,"alignment":"good","fromDay":19,"untilDay":33}
            ],
            "opening": { "home": 200, "farm": 150 },
            "hours": hours
        }))
        .expect("late-start simulation");
        let rows = &out["rows"];
        assert_eq!(rows[24]["roundDay"], 18);
        assert_eq!(rows[25]["roundDay"], 19);
        assert_eq!(
            rows[24]["improvements"]["keep"]["multipliers"]["platinum"],
            1.1
        );
        assert_eq!(
            rows[25]["improvements"]["keep"]["multipliers"]["platinum"],
            1.05
        );
        assert_eq!(rows[25]["improvements"]["keep"]["points"], 0);
        assert_eq!(rows[26]["improvements"]["keep"]["points"], 105);
        assert_eq!(rows[27]["improvements"]["keep"]["points"], 105);
    }

    #[test]
    fn normal_protection_uses_pirates_rules_without_investment_bonus() {
        let out = simulate(json!({
            "race": "human",
            "opening": { "home": 200, "farm": 150 },
            "hours": vec![json!([]); 48]
        }))
        .expect("normal protection simulation");
        assert_eq!(
            out["rows"][1]["improvements"]["keep"]["multipliers"]["platinum"],
            1.0
        );
        assert_eq!(out["ruleset"]["round"], 53);
        assert_eq!(out["ruleset"]["sourceTag"], "1.53.0");
        assert_eq!(out["ruleset"]["roundPerks"].as_array().unwrap().len(), 4);
    }
}

#[cfg(test)]
mod dp_exclude_strike_tests {
    use super::*;

    // The attacker "DP excl. sent units" setting drops the strike army from trained DP:
    // Lizardfolk sends 6/2 Lizardmen and keeps the 4/4 hybrid Chameleon; Goblin has no
    // defensive elite (5/3 Hobgoblin and 6/2 Wolf Rider both sent); Troll sends the 7/7
    // offensive-elite Basher and keeps the 7/7 hybrid Smasher.
    #[test]
    fn dp_exclude_strike_drops_sent_units() {
        let army = |race: &str| {
            let mut s = config::start_state("advanced", 0, race);
            s.military_draftees = 0;
            s.military_unit1 = 0;
            s.military_unit2 = 100;
            s.military_unit3 = 10;
            s.military_unit4 = 10;
            s
        };
        let liz = army("lizardfolk");
        assert_eq!(trained_raw(&liz, false), 300.0 + 40.0 + 20.0);
        assert_eq!(trained_raw(&liz, true), 300.0 + 40.0);
        let gob = army("goblin");
        assert_eq!(trained_raw(&gob, false), 300.0 + 30.0 + 20.0);
        assert_eq!(trained_raw(&gob, true), 300.0);
        let troll = army("troll");
        assert_eq!(trained_raw(&troll, false), 300.0 + 70.0 + 70.0);
        assert_eq!(trained_raw(&troll, true), 300.0 + 70.0);

        let row = row_json(&gob, 49, json!([]), true);
        assert_eq!(row["unitStrike"], json!([true, false, true, true]));
        assert_eq!(row["trainedRaw"], json!(300.0));
    }
}

#[cfg(test)]
mod event_tests {
    use super::*;

    #[test]
    fn invasion_land_gain_uses_live_piecewise_formula() {
        let result = invasion_land_gain(1_000, 800).expect("legal invasion range");
        assert_eq!(result["conquered"], 41);
        assert_eq!(result["generated"], 41);
        assert_eq!(result["gained"], 82);
        assert_eq!(result["rangePct"], 80.0);

        assert!(invasion_land_gain(1_000, 399)
            .unwrap_err()
            .contains("outside the legal"));
    }

    #[test]
    fn invasion_event_is_isolated_and_returns_land_and_survivors_on_schedule() {
        let mut hours: Vec<Value> = (0..48).map(|_| json!([])).collect();
        // Scalar targets are floored at the live minimum defense (max(10·land − 3250, 750)),
        // so a 300-acre target defends with 750 effective DP no matter the declared 100. The
        // send must field > 750 OP (125 Cavalry · 6 OP · 1.025 prestige = 768.75) while the
        // Archers + regrown draftees hold the 40% and 5:4 rules at home. Ore is banked up
        // front; the Cavalry train in two batches so the draftee pool never goes negative.
        hours[0] = json!([
            { "type": "bank", "source": "resource_platinum", "target": "resource_ore", "amount": 35_000 },
            { "type": "train", "slot": 2, "n": 200 }
        ]);
        hours[12] = json!([{ "type": "train", "slot": 4, "n": 100 }]);
        hours[30] = json!([{ "type": "train", "slot": 4, "n": 25 }]);
        let plan = json!({
            "race": "human",
            "dpTarget": 0,
            "opening": { "home": 100, "alchemy": 100, "farm": 120, "dock": 30 },
            "hours": hours,
            "oopActions": [],
            "events": [{
                "type": "invasion", "id": "oop-hit", "hour": 49,
                "targetLand": 300, "targetDp": 100,
                "sent": [0, 0, 0, 125],
                "landByType": {
                    "plain": 2, "swamp": 2, "hill": 2, "mountain": 2,
                    "forest": 2, "cavern": 2, "water": 2
                },
                "prestige": 10
            }]
        });
        let out = simulate(plan.clone()).expect("event simulation");
        let rows = out["rows"].as_array().unwrap();
        // Training is a soft action (the engine lets a short pool go negative rather than
        // reject) — prove the batching really was draftee-funded.
        for h in [12, 30] {
            assert!(
                rows[h]["draftees"].as_i64().unwrap() >= 0,
                "draftee pool stayed funded at h{h}"
            );
        }
        let hit = &rows[49];
        let event = &hit["events"][0];
        assert_eq!(event["id"], "oop-hit");
        assert_eq!(event["targetDp"], 750.0);
        let mut undersent = plan.clone();
        undersent["events"][0]["sent"][3] = json!(50);
        assert!(simulate(undersent).unwrap_err().contains("750 target DP"));
        assert_eq!(event["returnHours"][3], 9);
        assert_eq!(event["landReturnHour"], 61);
        assert!(event["populationFreed"].as_i64().unwrap() > 0);
        assert_eq!(
            hit["military"]["u4"], 0,
            "sent troops leave home immediately"
        );
        assert!(
            hit["away"]["u4"].as_i64().unwrap() > 0,
            "survivors remain in population while away"
        );
        assert_eq!(rows[58]["away"]["u4"], 0, "9h Cavalry have returned by H58");
        assert_eq!(
            rows[61]["land"].as_i64().unwrap(),
            364,
            "all seven land types arrive at +12h"
        );
        for land in plan::KNOWN_LAND {
            assert!(
                rows[61]["landBy"][land].as_i64().unwrap() >= 2,
                "{land} land returned"
            );
        }
        // The OOP headline remains the pre-event launchpad; scenario events never
        // rewrite the protection result or its feasibility verdict.
        assert_eq!(out["final"]["land"], 350);
        assert_eq!(out["final"]["military"]["u4"], 125);

        // The editor sends a replacement draft for an existing event. Only
        // the temporary row should spend the warships and gain their offense.
        let mut seasonal = plan;
        seasonal["roundPerks"] = json!([{"key":"enable_building", "value":"shipyard"}]);
        seasonal["opening"]["farm"] = json!(115);
        seasonal["opening"]["shipyard"] = json!(5);
        let mut draft = seasonal["events"][0].clone();
        draft["warships"] = json!(5);
        let preview = preview_event(seasonal, draft).unwrap();
        assert_eq!(preview["outcome"]["warshipsSent"], 5);
        assert!(preview["outcome"]["op"].as_f64().unwrap() > event["op"].as_f64().unwrap());
        assert_eq!(preview["row"]["warships"], 0.0);
    }

    #[test]
    fn invasion_event_rejects_live_safety_violations_without_state_change() {
        let event = scenario_event::ScenarioEvent::Invasion {
            id: "unsafe-hit".to_string(),
            hour: 49,
            target_land: 500,
            target_dp: 100.0,
            sent: [1_000, 0, 0, 0],
            warships: 0,
            land_by_type: HashMap::new(),
            prestige: 0,
            casualties_override: None,
        };
        let mut state = DominionState {
            race: "human".to_string(),
            land_plain: 1_000,
            military_unit1: 1_000,
            military_unit4: 300,
            resource_boats: 100.0,
            morale: 100,
            ..DominionState::default()
        };
        let before = state.clone();
        assert!(scenario_event::apply_event(&mut state, &event)
            .unwrap_err()
            .contains("5:4 rule"));
        assert_eq!(state, before);

        state.morale = 79;
        let before = state.clone();
        assert!(scenario_event::apply_event(&mut state, &event)
            .unwrap_err()
            .contains("80 morale"));
        assert_eq!(state, before);
    }
}

#[cfg(test)]
mod save_tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("overture-savetest-{}-{}", tag, now_millis()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn save_sanitizes_name_and_round_trips() {
        let dir = tmp("saves");
        let plan = json!({ "race": "human", "dpTarget": 6000, "hours": [[]] });
        let p = write_named_save(&dir, "My Build! / r50", &plan, 1000).unwrap();
        assert!(p.exists());
        // path separators + punctuation collapse to underscores; stays a single file
        assert_eq!(
            p.file_name().unwrap().to_str().unwrap(),
            "My Build_ _ r50.overture.json"
        );
        let saves = list_named_saves(&dir);
        assert_eq!(saves.len(), 1);
        assert_eq!(saves[0]["race"], "human");
        assert_eq!(saves[0]["dpTarget"], 6000);
        assert_eq!(saves[0]["savedAt"], 1000);
        // re-saving the same name overwrites in place (no duplicate)
        write_named_save(&dir, "My Build! / r50", &plan, 2000).unwrap();
        assert_eq!(list_named_saves(&dir).len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn autosave_keeps_only_newest_and_reads_latest() {
        let dir = tmp("autosaves");
        let plan = json!({ "race": "merfolk", "hours": [] });
        for stamp in 1..=20u64 {
            write_autosave(&dir, &plan, stamp, 5).unwrap();
        }
        let count = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|e| e.is_ok())
            .count();
        assert_eq!(count, 5, "ring buffer should keep exactly the newest 5");
        let latest = read_latest_autosave(&dir);
        assert_eq!(latest["savedAt"], 20);
        assert_eq!(latest["plan"]["race"], "merfolk");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn latest_autosave_is_null_when_empty() {
        assert!(read_latest_autosave(&tmp("none")).is_null());
    }

    #[test]
    fn list_saves_ignores_autosave_files() {
        let dir = tmp("mixed");
        write_named_save(&dir, "real", &json!({"race":"orc"}), 5).unwrap();
        write_autosave(&dir, &json!({"race":"orc"}), 6, 12).unwrap(); // same dir, should be skipped
        let saves = list_named_saves(&dir);
        assert_eq!(saves.len(), 1);
        assert_eq!(saves[0]["name"], "real");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn safe_stem_neutralizes_path_traversal() {
        // load_build/delete_save resolve `<root>/saves/{safe_stem(name)}.overture.json`, so the
        // ONLY thing standing between a caller-supplied name and an arbitrary file is safe_stem:
        // no separator or parent-dir token may survive — the stem is always one filename segment.
        for hostile in [
            "../../etc/passwd",
            "..",
            "/etc/shadow",
            "a/b/c",
            "..\\..\\win",
            "....",
        ] {
            let s = safe_stem(hostile);
            assert!(
                !s.contains('/'),
                "{hostile:?} -> {s:?} leaked a forward slash"
            );
            assert!(!s.contains('\\'), "{hostile:?} -> {s:?} leaked a backslash");
            assert_ne!(s, "..", "{hostile:?} produced a parent-dir token");
            assert!(!s.is_empty());
        }
        assert_eq!(safe_stem(""), "build");
        assert_eq!(safe_stem("   "), "build");
        // a normal name round-trips unchanged (so list→load by name is stable)
        assert_eq!(safe_stem("human build 1"), "human build 1");
    }
}
