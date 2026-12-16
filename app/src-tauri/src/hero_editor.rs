//! Hero choices for the next action in this hour, before any scenario events.
use engine::{calc, data, hero, state::DominionState};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn metadata() -> Value {
    let heroes = &data::get().heroes;
    let classes: BTreeMap<_, _> = heroes
        .classes
        .iter()
        .filter(|(_, c)| c.enabled)
        .map(|(k, c)| (k, &c.name))
        .collect();
    let skills: BTreeMap<_, _> = heroes
        .skills
        .iter()
        .filter(|(_, skill)| skill.enabled)
        .map(|(k, skill)| {
            (
                k,
                json!({"name":skill.name, "perk":skill.perk_type, "coefficient":skill.coefficient}),
            )
        })
        .collect();
    let upgrades: BTreeMap<_, _> = heroes
        .upgrades
        .iter()
        .filter(|(_, u)| u.active)
        .map(|(k, u)| (k, json!({"name":u.name, "level":u.level})))
        .collect();
    json!({
        "classes":classes, "skills":skills, "upgrades":upgrades,
        "rankCost":heroes.constants.renown_per_rank,
        "maxRank":heroes.constants.max_skill_rank,
        "changeLoss":heroes.constants.class_change_renown_loss
    })
}

pub fn options(s: &DominionState) -> Value {
    let heroes = &data::get().heroes;
    let live = s.round_started || s.protection_finished;
    let new = s.hero_class.is_empty();
    let mut classes = BTreeMap::new();
    for key in heroes.classes.keys() {
        let eligible = if new {
            hero::create_hero(&mut s.clone(), key)
        } else if live {
            hero::can_change_class(s, key, s.round_day)
        } else {
            hero::change_class_pre_round(&mut s.clone(), key)
        };
        if !eligible {
            continue;
        }
        let mut choices = Vec::new();
        if live && !new {
            for (name, u) in &heroes.upgrades {
                if u.level == 0
                    && hero::change_class_with_upgrades(
                        &mut s.clone(),
                        key,
                        std::slice::from_ref(name),
                    )
                {
                    choices.push(name);
                }
            }
            choices.sort();
        }
        classes.insert(key, choices);
    }
    if new {
        return json!({"classes":classes});
    }
    let mut skills: Vec<_> = heroes
        .skills
        .keys()
        .filter(|key| hero::rank_up_skill(&mut s.clone(), key))
        .collect();
    skills.sort();
    let mut upgrades: Vec<_> = heroes
        .upgrades
        .keys()
        .filter(|key| hero::unlock_upgrade(&mut s.clone(), key))
        .collect();
    upgrades.sort();
    json!({
        "classes":classes, "live":live, "skills":skills, "upgrades":upgrades,
        "class":s.hero_class, "experience":s.hero_experience, "level":calc::hero_level(s),
        "availableRenown":hero::available_renown(s), "ranks":s.hero_skills, "owned":s.hero_upgrades,
    })
}
