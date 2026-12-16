// mock.js — a reactive stand-in for the bit-exact Rust engine, used only when the
// Tauri bridge is absent (browser preview). It is intentionally NOT bit-exact, but
// it now MIRRORS THE ENGINE'S CONTRACT: it does not silently clamp spends, so an
// unaffordable action shows as a negative balance exactly as the engine would. It
// also emits the same per-hour cost table + budget fields the editor enforces on.
// The real backend (src-tauri) calls the untouched engine crate instead.

import { TECHS } from "./techdata.js"; // preview-only tech graph (real app gets it from the engine)
const TECH_BY_KEY = new Map(TECHS.map((tech) => [tech.key, tech]));

const HOUSING = { home: 30, nonHome: 15, constructing: 15, barren: 5 };
// canonical building → land-type map (matches the engine's building_land map)
const BUILDING_LAND = {
  alchemy: "plain", farm: "plain", smithy: "plain", masonry: "plain",
  tower: "swamp", wizard_guild: "swamp", temple: "swamp",
  ore_mine: "mountain", gryphon_nest: "mountain",
  guard_tower: "hill", factory: "hill", barracks: "hill",
  lumberyard: "forest",
  diamond_mine: "cavern", school: "cavern", dock: "water", shipyard: "water",
};
// Browser preview only. The desktop app reads this roster from engine::data.
const HOME_LAND = {
  "human": "plain",
  "dark-elf-rework": "cavern",
  "demon": "cavern",
  "dwarf": "mountain",
  "firewalker": "cavern",
  "gnome": "mountain",
  "goblin": "hill",
  "halfling": "hill",
  "icekin": "mountain",
  "kobold-rework": "hill",
  "lizardfolk": "water",
  "lycanthrope": "cavern",
  "merfolk": "water",
  "nomad-rework": "plain",
  "orc": "forest",
  "pirate": "water",
  "spirit-rework": "water",
  "sylvan": "forest",
  "troll": "plain",
  "undead-rework": "swamp",
  "vampire": "swamp",
  "wood-elf-rework": "forest",
};
export const PREVIEW_RACES = Object.keys(HOME_LAND);
const GOOD_RACES = new Set([
  "human", "dwarf", "firewalker", "gnome", "halfling", "kobold-rework",
  "merfolk", "spirit-rework", "sylvan", "wood-elf-rework",
]);
const LAND_TYPES = ["plain", "swamp", "hill", "mountain", "forest", "cavern", "water"];
const OOP_HOUR = 49; // hour 49 = out of protection; events begin here
export const PREVIEW_RULESET = {
  "id": "round53",
  "round": 53,
  "sourceTag": "1.53.0",
  "sourceCommit": "143f0b16b3724307b790796f732bd5093ce103d6",
  "productionOverrides": {},
  "roundPerks": [
    { key: "disable_building", value: "gryphon_nest" },
    { key: "enable_building", value: "shipyard" },
    { key: "unprotected_boat_platinum_production", value: 3, fromDay: 3 },
    { key: "treasure_hunts", value: 1 },
  ]
};
// Human units: preview-only stats plus exact invasion return hours.
const UNIT = {
  1: { off: 3, def: 0, plat: 315, ore: 25, h: 9, ret: 12, name: "Spearman", kind: "specialist" },
  2: { off: 0, def: 3, plat: 275, ore: 15, h: 9, ret: 12, name: "Archer", kind: "specialist" },
  3: { off: 2, def: 6, plat: 1040, ore: 75, h: 12, ret: 12, name: "Knight", kind: "elite" },
  4: { off: 6, def: 3, plat: 1280, ore: 100, h: 12, ret: 9, name: "Cavalry", kind: "elite" },
};
const SPELL_MANA = { midas_touch: 2.5, harmony: 2.5, ares_call: 2.5, gaias_watch: 2.0, mining_strength: 2.0 };
const IMPROVEMENT_KEYS = ["science", "keep", "forges", "walls", "spires", "harbor"];
const INVESTMENT_WORTH = { platinum: 1, lumber: 2, ore: 2, gems: 12 };
const r = (x) => Math.round(x);
const rceil = (x) => Math.ceil(x - 1e-9);

// Browser-preview counterpart to combat::land_gained. The desktop app always
// calls the Rust command; this keeps the non-bit-exact design preview usable.
export function invasionLandGain(attackerLand, targetLand) {
  const attacker = Math.trunc(attackerLand || 0), target = Math.trunc(targetLand || 0);
  if (attacker <= 0) throw new Error("attacker land must be positive");
  if (target <= 0) throw new Error("target land must be positive");
  const ratio = target / attacker;
  if (ratio < 0.4 || ratio > 2.5) throw new Error(`target at ${target} acres is outside the legal 40%-250% invasion range`);
  const base = ratio < 0.55
    ? 0.304 * ratio * ratio - 0.227 * ratio + 0.048
    : ratio < 0.75 ? 0.154 * ratio - 0.069 : 0.129 * ratio - 0.048;
  const conquered = Math.max(Math.floor(Math.round(base * 0.75 * attacker * 1e10) / 1e10), 10);
  return { attackerLand: attacker, targetLand: target, rangePct: ratio * 100, conquered, generated: conquered, gained: conquered * 2 };
}

// Static reference the editor uses for labels (Human stats; the real backend's `meta` command is
// data-driven for every race). Ore stays visible for every race because it can
// always be invested into castle improvements.
export function meta(race) {
  const homeLand = HOME_LAND[race] || "plain";
  const buildingLand = { ...BUILDING_LAND, home: homeLand, shrine: homeLand };
  return {
    units: [1, 2, 3, 4].map((s) => ({ slot: s, name: UNIT[s].name, defense: UNIT[s].def, offense: UNIT[s].off, plat: UNIT[s].plat, ore: UNIT[s].ore, kind: UNIT[s].kind, returnHours: UNIT[s].ret, needBoat: true, trainable: true })),
    techs: TECHS,
    buildingLand,
    resources: { ore: true },
    boatCapacity: 30,
    homeLand,
    ruleset: PREVIEW_RULESET,
    // Common self-spells (Human preview); the real backend adds each race's racial spells.
    spells: [
      { key: "harmony", name: "Harmony", costMana: 2.5, desc: "+50% population growth" },
      { key: "midas_touch", name: "Midas Touch", costMana: 2.5, desc: "+10% platinum" },
      { key: "ares_call", name: "Ares' Call", costMana: 2.5, desc: "+10% defense" },
      { key: "gaias_watch", name: "Gaia's Watch", costMana: 2.0, desc: "+10% food" },
      { key: "mining_strength", name: "Mining Strength", costMana: 2.0, desc: "+10% ore" },
    ],
  };
}

export function simulate(plan) {
  const { buildingLand, homeLand, boatCapacity: baseBoatCapacity } = meta(plan.race);
  const pirate = plan.race === "pirate";
  const perks = plan.roundPerks ?? PREVIEW_RULESET.roundPerks;
  if (perks.some((p) => p.key === "enable_building" && String(p.value).trim() === "forest_haven")) {
    throw new Error("Forest Havens are unavailable in Round 53");
  }
  if (plan.guardFromHour != null && (!Number.isSafeInteger(plan.guardFromHour) || plan.guardFromHour < OOP_HOUR)) {
    throw new Error("guardFromHour must be an integer starting at hour 49 or later");
  }
  const alignment = GOOD_RACES.has(plan.race || "human") ? "good" : "evil";
  // Late starts advance after each full day. On-time plans use the round clock.
  const daysLate = Math.max(0, plan.daysLate | 0);
  const roundDay = (hour) => daysLate
    ? daysLate + 1 + Math.floor((Math.max(1, hour) - 1) / 24)
    : 1 + Math.floor(Math.max(0, hour - OOP_HOUR) / 24);
  const activePerks = (hour) => {
    const day = roundDay(hour);
    return perks.filter((p) => (p.alignment == null || p.alignment === alignment)
      && (p.fromDay ?? p.from_day ?? 1) <= day && day <= (p.untilDay ?? p.until_day ?? Infinity));
  };
  const constructibleAt = (hour) => {
    const active = activePerks(hour);
    const has = (key, building) => active.some((p) => p.key === key && String(p.value).trim() === building);
    return Object.keys(buildingLand).filter((b) => !has("disable_building", b)
      && !(pirate && (b === "home" || b === "barracks"))
      && (b !== "shipyard" || has("enable_building", b)));
  };
  for (const action of plan.oopActions || []) {
    if (action.type === "construct" && action.n > 0 && !constructibleAt(OOP_HOUR).includes(action.building)) {
      throw new Error("Unavailable building at OOP: " + action.building);
    }
  }
  const land = Object.fromEntries(LAND_TYPES.map((t) => [t, t === homeLand ? 350 : 0]));
  const b = Object.fromEntries([...Object.keys(BUILDING_LAND), "home", "shrine"].map((k) => [k, 0]));
  const mil = { u1: 0, u2: 0, u3: 0, u4: 0, spies: 0, assassins: 0, wizards: 0, archmages: 0 };
  // opening build: place ANY building free + instant, auto-zoning its land
  // Leave any unused acres barren on the race’s home terrain.
  let placed = 0;
  const openingBuildings = constructibleAt(0);
  for (const [k, n] of Object.entries(plan.opening || {})) {
    if (n > 0 && !openingBuildings.includes(k)) throw new Error("Unavailable opening building: " + k);
    const v = Math.max(0, Math.min(n | 0, 350 - placed));
    if (v <= 0) continue;
    b[k] += v; placed += v;
    const lt = buildingLand[k];
    if (lt !== homeLand) { land[lt] += v; land[homeLand] -= v; }
  }
  let peasants = 1000, draftees = 300;
  let plat = 120000, food = 15000, lumber = 15000, ore = 0, mana = 0, gems = 0, tech = 0, boats = 0;
  let morale = 100, prestige = 250, draftRate = 90, discountedLand = 0;
  const techs = [];
  const improvements = Object.fromEntries(IMPROVEMENT_KEYS.map((key) => [key, 0]));
  let warships = 0, treasureShips = 0;
  const techPerk = (perk) => techs.reduce((sum, key) => sum + (TECH_BY_KEY.get(key)?.perks?.[perk] || 0), 0);
  const boatCapacity = () => baseBoatCapacity + techPerk("boat_capacity");
  const spells = {};            // key -> remaining hours
  const queue = [];             // {arrive, kind, ...}
  const rows = [];
  const eventsByHour = new Map();
  let dailyPlat = false, dailyLand = false;

  const totalLand = () => LAND_TYPES.reduce((a, t) => a + land[t], 0);
  const round4 = (value) => Math.round(value * 10000) / 10000;
  const improvementEfficiency = () => 1 + (b.masonry * 2.75) / Math.max(1, totalLand());
  const improvementBonus = (key, max, coeff) => improvements[key] <= 0 ? 0 : round4(max * (1 - Math.exp(-improvements[key] / (coeff * totalLand() + 15000))) * improvementEfficiency());
  const scienceBonus = () => improvementBonus("science", 0.20, 4000);
  const keepBonus = () => improvementBonus("keep", 0.25, 4000);
  const forgesBonus = () => improvementBonus("forges", 0.30, 7500);
  const wallsBonus = () => improvementBonus("walls", 0.30, 7500);
  const spiresBonus = () => improvementBonus("spires", 0.60, 5000);
  const harborBonus = () => improvementBonus("harbor", 0.60, 5000);
  const harborBoatBonus = () => improvements.harbor <= 0 ? 0 : round4(Math.min(0.50, 0.60 * (1 - Math.exp(-improvements.harbor / (5000 * totalLand() + 15000))) * 1.5));
  const investmentMultiplier = (resource, improvement) => (plan.race === "merfolk" ? 0.90 : 1)
    + (plan.race === "goblin" && resource === "gems" ? 0.15 : 0)
    + techs.reduce((sum, key) => sum + ((TECH_BY_KEY.get(key)?.perks?.[`invest_bonus_${improvement}`] || 0) / 100), 0);
  const totalB = () => Object.values(b).reduce((a, c) => a + c, 0);
  const builtOn = (lt) => Object.entries(b).filter(([k]) => buildingLand[k] === lt).reduce((a, [, n]) => a + n, 0);
  const constructingTotal = () => queue.filter((q) => q.kind === "build").reduce((a, q) => a + q.n, 0);
  const constructingOn = (lt) => queue.filter((q) => q.kind === "build" && buildingLand[q.building] === lt).reduce((a, q) => a + q.n, 0);
  const ready = (capacity, stock) => Math.max(0, Math.min(Math.floor(capacity) - stock, 0.025 * capacity));
  const producingShipyards = () => b.shipyard + queue.reduce(
    (n, q) => q.kind === "build" && q.building === "shipyard" ? n + q.n : n, 0);
  const shipyardLimit = () => totalLand() / 5;
  const huntsEnabled = (hour) => activePerks(hour).some((p) => p.key === "treasure_hunts");
  let huntReturn = 0, sentOnHunt = 0;
  const huntStatus = (hour) => {
    if (!huntsEnabled(hour) || hour < OOP_HOUR) return null;
    const day = roundDay(hour);
    return {
      day, canSend: day >= 4 && hour >= huntReturn && treasureShips >= 1,
      returnHour: huntReturn > hour ? huntReturn : null,
      estimate: { ships: hour + 12 === huntReturn ? sentOnHunt : Math.floor(treasureShips) },
    };
  };
  const barren = () => totalLand() - totalB() - constructingTotal();
  // NOTE: distinct from the module-level rceil (used by training/casualty rounding) — this is
  // the engine's exact discount rounding. Named apart so it cannot shadow that one.
  const rceilDiscount = (x) => Math.ceil(Math.round(x * 1e10) / 1e10);
  const discountedLandMultiplier = () => Math.round(Math.min(0.50, Math.max(0.35, 1 - (0.0075 * (roundDay(currentHour) + 42) - 0.0025))) * 10000) / 10000;
  // Conquered acres build cheaper — mirrors calc::construct_totals_with_discount.
  const constructionCostOf = (perAcre, count) => {
    const n = Math.max(0, count | 0), discounted = Math.min(n, Math.max(0, discountedLand | 0));
    return perAcre * n - (discounted > 0 ? rceilDiscount(perAcre * discounted * (1 - discountedLandMultiplier())) : 0);
  };
  const jobs = () => (totalB() - b.home - b.barracks) * 20;
  const maxPop = () => r((b.home * HOUSING.home + (totalB() - b.home) * HOUSING.nonHome + constructingTotal() * HOUSING.constructing + barren() * HOUSING.barren
    + (pirate ? 25 * (land.water - builtOn("water") - constructingOn("water")) : 0)) * (1 + prestige / 10000 + keepBonus()));
  const employed = () => Math.min(jobs(), peasants);
  const smithyMult = () => 1 - Math.min((b.smithy / Math.max(1, totalLand())) * 2, 0.36);
  const gtBonus = () => Math.min(1.6 * b.guard_tower / Math.max(1, totalLand()), 0.32);
  const moraleMult = () => Math.min(1, Math.max(0.9, 0.9 + morale / 1000));
  const mult = () => (1 + gtBonus() + wallsBonus() + (spells.ares_call > 0 ? 0.1 : 0)) * moraleMult();
  // preview partition mirrors calc::unit_is_strike_role: offense-dominant units are sent.
  const isStrike = (slot) => UNIT[slot].off > UNIT[slot].def;
  const trainedRaw = () => [1, 2, 3, 4].reduce((t, slot) => t + (plan.dpExcludeStrike && isStrike(slot) ? 0 : mil["u" + slot] * UNIT[slot].def), 0);
  const gryphonBonus = () => Math.min(1.6 * b.gryphon_nest / Math.max(1, totalLand()), 0.32);
  // preview OP multiplier: gryphon nests + Forges × morale (other race/prestige channels omitted).
  const opMult = () => (1 + gryphonBonus() + forgesBonus()) * moraleMult();
  const trainedOpRaw = () => mil.u1 * UNIT[1].off + mil.u2 * UNIT[2].off + mil.u3 * UNIT[3].off + mil.u4 * UNIT[4].off;
  const exploreDraftee = () => Math.floor(totalLand() / 150) + 3;
  const explorePlat = () => r(0.6 * Math.pow(totalLand(), 1.299) + (totalLand() < 1520 ? -0.001 * totalLand() ** 2 + 1.91 * totalLand() - 593 : 0));
  const constructPlat = () => r(850 + 1.25 * (totalLand() - 250));
  const constructLumber = () => r(87.5 + 0.285 * (totalLand() - 250));
  const rezonePlat = () => r(250 + 0.6 * (totalLand() - 250));
  const techCost = () => Math.max(3750, r(2.5 * totalLand() + 50 * techs.length));
  const incoming = () => queue.filter((q) => q.kind === "land").reduce((a, q) => a + q.n, 0);
  const incomingByType = () => Object.fromEntries(LAND_TYPES.map((t) => [t, queue.filter((q) => q.kind === "land" && (q.land || "plain") === t).reduce((a, q) => a + q.n, 0)]));
  const away = () => {
    const units = { u1: 0, u2: 0, u3: 0, u4: 0 };
    const returns = [];
    for (const q of queue.filter((q) => q.kind === "return")) {
      units["u" + q.slot] += q.n;
      returns.push({ slot: q.slot, hours: Math.max(0, q.arrive - currentHour), amount: q.n });
    }
    return { ...units, total: units.u1 + units.u2 + units.u3 + units.u4, returns };
  };
  let currentHour = 0;
  const techPerHr = () => { const s = b.school; if (s <= 0) return 0; const land = totalLand(); const pct = Math.min(s / land, 0.5); return Math.floor(Math.min(s, Math.floor(land * 0.5)) * (1 - pct)); };

  function costs() {
    const train = {};
    // Human-only preview: train cost keyed by wallet resource name (matches the engine's
    // data-driven shape so the shared editor/log code works in the browser too).
    for (const s of [1, 2, 3, 4]) {
      train[s] = { platinum: rceil(UNIT[s].plat * smithyMult()), draftees: 1 };
      if (UNIT[s].ore > 0) train[s].ore = rceil(UNIT[s].ore * smithyMult());
    }
    // Common-unit preview costs. The desktop backend supplies exact modifiers
    // and Arcane Infusion state; this keeps browser editing structurally faithful.
    train.spies = { platinum: 500, draftees: 1 };
    train.assassins = { platinum: 1000, spies: 1 };
    train.wizards = { platinum: 500, draftees: 1 };
    train.archmages = { platinum: 1000, wizards: 1 };
    const spell = {};
    for (const k in SPELL_MANA) spell[k] = r(SPELL_MANA[k] * totalLand());
    return { explorePlat: explorePlat(), exploreDraftee: exploreDraftee(), constructPlat: constructPlat(), constructLumber: constructLumber(), rezonePlat: rezonePlat(), techCost: techCost(), constructDiscountMultiplier: discountedLandMultiplier(), train, spell };
  }

  // Mock parity for the engine's caps/employment emits (approximate, preview-only).
  // capCount mirrors engine calc::cap_count — ceil(max/coef·land − ε) so the boundary
  // reads "at cap", not "1 over"; school uses floor(land·0.5).
  function capsOf() {
    const land = Math.max(1, totalLand());
    const capCount = (coef, max) => Math.ceil((max / coef) * land - 1e-6);
    const e = (count, cap, cur, max) => ({ count, capCount: cap, curPct: cur, maxPct: max });
    return {
      guard_tower: e(b.guard_tower, capCount(1.6, 0.32), Math.min((b.guard_tower / land) * 1.6, 0.32) * 100, 32),
      smithy: e(b.smithy, capCount(2, 0.36), Math.min((b.smithy / land) * 2, 0.36) * 100, 36),
      factory: e(b.factory, capCount(5, 0.5), Math.min((b.factory / land) * 5, 0.5) * 100, 50),
      school: e(b.school, Math.floor(0.5 * land), null, null),
      shipyard: e(producingShipyards(), Math.ceil(shipyardLimit()), null, null),
      gryphon_nest: e(b.gryphon_nest, capCount(1.6, 0.32), Math.min((b.gryphon_nest / land) * 1.6, 0.32) * 100, 32),
    };
  }
  function employmentOf() {
    const aw = away();
    const popMil = draftees + mil.u1 + mil.u2 + mil.u3 + mil.u4 + aw.total;
    return {
      jobs: jobs(), employed: employed(), peasants,
      maxPeasantPop: maxPop() - popMil, populationMilitary: popMil,
      jobsPerBuilding: 20, housingPerHome: 30, housingPerNonhome: 15, barracksMilitaryHousing: 36,
    };
  }
  function improvementsOf() {
    const bonusFor = (key) => ({
      science: scienceBonus, keep: keepBonus, forges: forgesBonus,
      walls: wallsBonus, spires: spiresBonus, harbor: harborBonus,
    })[key]();
    return Object.fromEntries(IMPROVEMENT_KEYS.map((key) => [key, {
      points: improvements[key],
      bonusPct: bonusFor(key) * 100,
      secondaryBonusPct: key === "harbor" ? harborBoatBonus() * 100 : null,
      multipliers: Object.fromEntries(Object.keys(INVESTMENT_WORTH).map((resource) => [resource, investmentMultiplier(resource, key)])),
    }]));
  }

  function snapshot(hour) {
    const unitNeedsBoat = [true, true, true, true];
    const aw = away();
    const popMil = draftees + mil.u1 + mil.u2 + mil.u3 + mil.u4 + aw.total;
    const population = peasants + popMil;
    const freeLandByType = Object.fromEntries(LAND_TYPES.map((t) => [t, land[t] - builtOn(t) - constructingOn(t)]));
    return {
      hour, roundDay: roundDay(hour), rem: 48 - hour,
      land: totalLand(), landBy: { ...land }, incoming: incoming(), incomingByType: incomingByType(), barren: barren(), freeLandByType,
      peasants, draftees, population, populationMilitary: popMil, maxPop: maxPop(), employed: employed(), jobs: jobs(),
      platinum: plat, food, lumber, ore, mana, gems, tech, boats, boatCapacity: boatCapacity(),
      treasureHunt: huntStatus(hour),
      warships, treasureShips,
      trainedRaw: trainedRaw(), trainedModded: trainedRaw() * mult(), mult: mult(),
      trainedOpRaw: trainedOpRaw(), trainedOpModded: trainedOpRaw() * opMult(), opMult: opMult(),
      unitStrike: [1, 2, 3, 4].map(isStrike),
      unitOffense: [1, 2, 3, 4].map((slot) => UNIT[slot].off),
      unitNeedsBoat, unitNeedBoat: unitNeedsBoat,
      unitReturnHours: [1, 2, 3, 4].map((slot) => UNIT[slot].ret),
      morale, prestige, draftRate, discountedLand,
      dailyPlatinum: dailyPlat, dailyLand: dailyLand, techs: [...techs],
      costs: costs(),
      caps: capsOf(), employment: employmentOf(), improvements: improvementsOf(),
      constructibleBuildings: constructibleAt(hour),
      buildings: { ...b }, military: { ...mil, draftees }, away: aw,
      spells: Object.entries(spells).filter(([, d]) => d > 0).map(([k, d]) => ({ key: k, dur: d })),
      actions: (plan.hours && plan.hours[hour - 1]) || [],
      events: eventsByHour.get(hour) || [],
    };
  }

  // Keep action balances on the displayed row. The tick resolves arrivals before
  // pricing production, including docks, factories and newly available land.
  function startTick(hour) {
    const row = snapshot(hour);
    if (hour > 0) applyArrivals(hour + 1);
    const inRoyalOrEliteGuard = plan.guardFromHour != null && hour >= plan.guardFromHour;
    const boatsProtected = rceil(b.dock * (2.25 + 0.05 * row.roundDay) * (1 + harborBoatBonus() - (pirate ? 0.5 : 0)));
    const returning = queue.reduce((sum, q) => q.kind === "boats" ? sum + q.n : sum, 0);
    const unprotectedBoats = round4(Math.max(0, boats + returning - boatsProtected));
    const rate = inRoyalOrEliteGuard || (!daysLate && hour < OOP_HOUR) ? 0 : activePerks(hour)
      .filter((p) => p.key === "unprotected_boat_platinum_production" && Number.isFinite(Number(p.value)))
      .reduce((sum, p) => sum + Number(p.value), 0);
    const smugglingIncome = unprotectedBoats * rate;
    const guardTax = inRoyalOrEliteGuard ? (2 + techPerk("guard_tax")) / 100 : 0;
    const raw = b.alchemy * 45 + employed() * 2.7 + smugglingIncome;
    const multiplier = 1 + scienceBonus() + (spells.midas_touch > 0 ? 0.1 : 0) + techPerk("platinum_production") / 100 - guardTax;
    const foodGross = r(b.farm * 80 * (1 + harborBonus() + (spells.gaias_watch > 0 ? 0.1 : 0)));
    const population = peasants + draftees + mil.u1 + mil.u2 + mil.u3 + mil.u4 + away().total;
    return {
      ...row, inRoyalOrEliteGuard, boatsProtected, unprotectedBoats, smugglingIncome,
      platPerHr: Math.floor(Math.round(raw * multiplier * 1e10) / 1e10),
      boatsPerHr: round4(b.dock / 20 * (1 + (pirate ? 1 : 0) + harborBoatBonus() + techPerk("boat_production") / 100)),
      warshipsPerHr: round4(ready(Math.min(shipyardLimit(), producingShipyards()), warships)),
      treasureShipsPerHr: huntsEnabled(hour) ? round4(ready(Math.min(totalLand() / 10, b.factory), treasureShips)) : 0,
      foodNet: foodGross - r(population * 0.25) - r(food * 0.01),
      lumberPerHr: b.lumberyard * 50,
      manaPerHr: r((b.tower * 25 + b.wizard_guild * 5) * (1 + spiresBonus())),
      orePerHr: r(b.ore_mine * 60 * (spells.mining_strength > 0 ? 1.1 : 1)),
      gemPerHr: b.diamond_mine * 15, techPerHr: techPerHr(),
    };
  }

  peasants = Math.max(0, maxPop() - draftees);
  { const r0 = startTick(0); r0.enter = { mana, dailyPlatinum: dailyPlat, dailyLand: dailyLand, peasants, discountedLand }; rows.push(r0); }

  function applyArrivals(h) {
    // Arrivals are part of the entering wallet for this hour.
    for (const q of queue.filter((q) => q.arrive === h)) {
      if (q.kind === "build") b[q.building] += q.n;
      else if (q.kind === "land") { land[q.land || "plain"] += q.n; if (q.discounted) discountedLand += q.n; }
      else if (q.kind === "unit") mil["u" + q.slot] += q.n;
      else if (q.kind === "return") mil["u" + q.slot] += q.n;
      else if (q.kind === "espionage") mil[q.unit] += q.n;
      else if (q.kind === "prestige") prestige += q.n;
      else if (q.kind === "boats") boats += q.n;
      else if (q.kind === "research") tech += q.n;
      else if (q.kind === "cargo") { ore += q.n * 30; lumber += q.n * 25; gems += q.n * 60; }
    }
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].arrive === h) queue.splice(i, 1);
  }
  const eventEnd = Math.max(0, ...(plan.events || []).map((e) => Math.min(528, Math.max(0, e.hour | 0)) + (e.type === "invasion" ? 11 : 0)));
  const HOURS = Math.max((plan.hours || []).length || 48, eventEnd); // includes the +12 arrival row
  for (let h = 1; h <= HOURS; h++) {
    currentHour = h;
    // Daily plat/land bonus resets every game-day (hours 1, 25, 49, 73, 97 …) — continues
    // past OOP, mirroring the engine's post_oop_tick (preview-approximate).
    if (h % 24 === 1) { dailyPlat = false; dailyLand = false; }
    const acts = (plan.hours && plan.hours[h - 1]) || [];
    // Capture the ENTERING wallet (E_H) the log exporter re-gates from, BEFORE this hour's
    // instant actions mutate the pools (mana / daily-claim flags / peasants).
    const enter = { mana, dailyPlatinum: dailyPlat, dailyLand: dailyLand, peasants, discountedLand };
    const resolvedAll = []; // per-hour resolved invest-all amounts, in action order (for the row echo)
    // Instant actions FIRST — they affect THIS tick's balances (spell mana spent from the
    // current pool, daily claims, rezones, queued-build/explore/train payments). costs() is
    // recomputed per action, so a same-tick claim_land escalates the rezone/build after it.
    for (const a of acts) {
      const c = costs();
      if (a.type === "claim_platinum") { if (!dailyPlat) { plat += peasants * 4; tech += 350; dailyPlat = true; } }
      else if (a.type === "claim_land") { if (!dailyLand) { land[homeLand] += 20; dailyLand = true; } }
      else if (a.type === "treasure_hunt") {
        if (!huntStatus(h)?.canSend) throw new Error("Treasure hunt unavailable at hour " + h);
        sentOnHunt = Math.floor(treasureShips);
        treasureShips -= sentOnHunt;
        huntReturn = h + 12;
      } else if (a.type === "rezone") {
        const n = a.n | 0;
        land[a.from] -= n; land[a.to] += n; plat -= c.rezonePlat * n;     // no clamp → can go negative
      } else if (a.type === "construct") {
        const n = a.n | 0;
        if (n > 0 && !constructibleAt(h).includes(a.building)) {
          throw new Error(`Cannot construct ${a.building} at hour ${h}`);
        }
        plat -= constructionCostOf(c.constructPlat, n); lumber -= constructionCostOf(c.constructLumber, n);
        discountedLand = Math.max(0, discountedLand - n);
        queue.push({ arrive: h + 12, kind: "build", building: a.building, n });
      } else if (a.type === "explore") {
        const n = a.n | 0, lt = LAND_TYPES.includes(a.land) ? a.land : "plain";
        plat -= c.explorePlat * n; draftees -= c.exploreDraftee * n;
        queue.push({ arrive: h + 12, kind: "land", land: lt, n });
        morale = Math.max(0, morale - Math.max(1, Math.floor((n + 2) / 3)));
      } else if (a.type === "train") {
        const n = a.n | 0, t = c.train[a.slot] || {};
        plat -= (t.platinum || 0) * n;
        ore -= (t.ore || 0) * n;
        mana -= (t.mana || 0) * n;
        lumber -= (t.lumber || 0) * n;
        gems -= (t.gems || 0) * n;
        draftees -= (t.draftees || 0) * n;
        mil.spies -= (t.spies || 0) * n;
        mil.wizards -= (t.wizards || 0) * n;
        if (typeof a.slot === "string") {
          queue.push({ arrive: h + 12, kind: "espionage", unit: a.slot, n });
        } else {
          const u = UNIT[a.slot]; if (!u) continue;
          queue.push({ arrive: h + u.h, kind: "unit", slot: a.slot, n });
        }
      } else if (a.type === "spell") {
        const cost = c.spell[a.spell] || 0;
        if (mana >= cost) { mana -= cost; spells[a.spell] = 12; }          // engine gates spells on mana
      } else if (a.type === "bank") {
        const src = (a.source || "").replace("resource_", ""), tgt = (a.target || "").replace("resource_", "");
        const pool = { platinum: plat, lumber, ore, gems, food, mana };
        const amt = Math.max(0, Math.min(a.amount | 0, pool[src] ?? 0));
        const sell = src === "gems" ? 2 : 0.5, buy = tgt === "food" ? 0.5 : 1;
        const gained = Math.floor(amt * sell * buy);
        if (src === "platinum") plat -= amt; else if (src === "lumber") lumber -= amt; else if (src === "ore") ore -= amt; else if (src === "gems") gems -= amt;
        if (tgt === "platinum") plat += gained; else if (tgt === "lumber") lumber += gained; else if (tgt === "ore") ore += gained; else if (tgt === "food") food += gained;
      } else if (a.type === "destroy") {
        if (b[a.building] != null) b[a.building] = Math.max(0, b[a.building] - (a.n | 0));
      } else if (a.type === "release") {
        const n = a.n | 0;
        if (a.unit === "draftees") { draftees -= n; peasants += n; }
        else if (mil["u" + a.slot] != null) { mil["u" + a.slot] -= n; draftees += n; }
      } else if (a.type === "draft_rate") {
        draftRate = a.rate | 0;
      } else if (a.type === "improve") {
        const res = a.resource, worth = INVESTMENT_WORTH[res];
        if (!worth) throw new Error("castle investments accept platinum, lumber, ore, or gems");
        const pool = { platinum: plat, lumber, ore, gems };
        if (a.all === true) {
          // invest-all (auto-invest rules): the entire current stock into one improvement,
          // resolved here at execution; the row echo below reports the resolved amount.
          const keys = Object.keys(a.data || {});
          if (keys.length !== 1 || !IMPROVEMENT_KEYS.includes(keys[0])) throw new Error("invest-all needs exactly one improvement");
          const amt = Math.max(0, Math.floor(pool[res] ?? 0));
          resolvedAll.push(amt);
          if (amt > 0) {
            improvements[keys[0]] += Math.floor(amt * worth * investmentMultiplier(res, keys[0]));
            if (res === "platinum") plat -= amt; else if (res === "lumber") lumber -= amt; else if (res === "ore") ore -= amt; else if (res === "gems") gems -= amt;
          }
          continue;
        }
        const entries = Object.entries(a.data || {});
        if (!entries.length || entries.some(([key, amount]) => !IMPROVEMENT_KEYS.includes(key) || !Number.isInteger(amount) || amount < 0)) {
          throw new Error("castle investment contains an invalid improvement allocation");
        }
        const amt = entries.reduce((sum, [, amount]) => sum + amount, 0);
        if (amt <= 0) throw new Error("castle investment must allocate a positive amount");
        if (a.amount != null && (a.amount | 0) !== amt) throw new Error("castle investment total does not match its allocations");
        if ((pool[res] ?? 0) >= amt && amt > 0) {
          for (const [key, amount] of entries) improvements[key] += Math.floor(amount * worth * investmentMultiplier(res, key));
          if (res === "platinum") plat -= amt; else if (res === "lumber") lumber -= amt; else if (res === "ore") ore -= amt; else if (res === "gems") gems -= amt;
        }
      } else if (a.type === "research") {
        if (!techs.includes(a.tech) && tech >= c.techCost) { tech -= c.techCost; techs.push(a.tech); }
      }
    }
    // Explicit scenario events are applied after same-hour actions/spells and
    // before the tick, matching the desktop engine ordering.
    const outcomes = [];
    for (const ev of (plan.events || []).filter((e) => (e.hour | 0) === h)) {
      if (h < OOP_HOUR) throw new Error("scenario events begin out of protection at hour 49");
      if (ev.type === "prestige") {
        const amount = ev.amount | 0;
        if (!amount) throw new Error("prestige event amount must be non-zero");
        if (prestige + amount < 0) throw new Error("prestige adjustment would reduce prestige below zero");
        prestige += amount;
        outcomes.push({ id: ev.id, type: "prestige", hour: h, prestige: amount });
        continue;
      }
      if (ev.type !== "invasion") throw new Error(`unknown scenario event: ${ev.type}`);
      const sent = [0, 1, 2, 3].map((i) => Math.max(0, (ev.sent && ev.sent[i]) | 0));
      for (let i = 0; i < 4; i++) if (sent[i] > (mil["u" + (i + 1)] || 0)) throw new Error(`only ${mil["u" + (i + 1)] || 0} slot ${i + 1} troops are home`);
      if (!sent.some((n) => n > 0)) throw new Error("invasion must send at least one troop");
      const targetLand = ev.targetLand | 0, targetDp = Math.max(750, 10 * targetLand - 3250, +ev.targetDp || 0);
      const ratio = targetLand / Math.max(1, totalLand());
      const guarded = plan.guardFromHour != null && h >= plan.guardFromHour;
      const minRange = guarded ? (plan.guardType === "elite" ? 0.75 : 0.60) : 0.4;
      if (ratio < minRange || ratio > 1 / minRange) throw new Error("target is outside the legal invasion range");
      const boatUnits = sent.reduce((a, n) => a + n, 0);
      if (boatUnits > Math.floor(boats) * boatCapacity()) throw new Error("not enough boats to carry the requested invasion army");
      if (morale < 80) throw new Error(`invasion requires at least 80 morale; the dominion has ${morale}`);
      const warshipsSent = ev.warships || 0;
      if (!Number.isInteger(warshipsSent) || warshipsSent < 0 || warshipsSent > Math.round(warships * 1e10) / 1e10) throw new Error("invalid warship count");
      if (warshipsSent) queue.push({ arrive: h + 12, kind: "cargo", n: warshipsSent });
      warships -= warshipsSent;
      const op = sent.reduce((sum, n, i) => sum + n * UNIT[i + 1].off, 0) * (opMult() + Math.min(0.4, 2 * warshipsSent / totalLand()));
      if (op <= targetDp) throw new Error(`invasion would fail: ${r(op)} OP does not beat ${r(targetDp)} target DP`);
      const defenseMult = mult();
      const sentDp = sent.reduce((sum, n, i) => sum + n * UNIT[i + 1].def, 0) * defenseMult;
      const currentHomeDp = (draftees + trainedRaw()) * defenseMult;
      if (roundDay(h) === 1 && sentDp > 0 && currentHomeDp - sentDp < Math.max(750, 10 * totalLand() - 3250)) {
        throw new Error("day 1 invasions must leave the minimum defense at home");
      }
      const returningDp = [1, 2, 3, 4].reduce((sum, slot) => sum + away()["u" + slot] * UNIT[slot].def, 0) * defenseMult;
      if (sentDp > 0 && currentHomeDp - sentDp < (currentHomeDp + returningDp) * 0.40) {
        throw new Error("invasion must leave enough defensive power at home (40% rule)");
      }
      const homeDp = (draftees + sent.reduce((sum, n, i) => sum + ((mil["u" + (i + 1)] || 0) - n) * UNIT[i + 1].def, 0)) * defenseMult;
      if (op > Math.ceil(homeDp * 1.25)) {
        throw new Error("invasion sends too much offense for the defensive power left home (5:4 rule)");
      }
      const totalSent = sent.reduce((a, n) => a + n, 0);
      const needed = Math.round(targetDp / Math.max(0.0001, op / totalSent));
      const calculated = sent.map((n) => n ? rceil(Math.round(needed * n / totalSent) * 0.085) : 0);
      const casualties = Array.isArray(ev.casualtiesOverride) ? ev.casualtiesOverride.map((n, i) => Math.max(0, Math.min(sent[i], n | 0))) : calculated;
      const survivors = sent.map((n, i) => n - casualties[i]);
      const returnHours = [1, 2, 3, 4].map((slot) => UNIT[slot].ret);
      for (let i = 0; i < 4; i++) {
        mil["u" + (i + 1)] -= sent[i];
        if (survivors[i] > 0) queue.push({ arrive: h + returnHours[i], kind: "return", slot: i + 1, n: survivors[i] });
      }
      for (const ret of [...new Set(returnHours)]) {
        const carried = sent.reduce((sum, n, i) => sum + (returnHours[i] === ret ? n : 0), 0);
        const sentBoats = Math.floor(carried / boatCapacity());
        if (sentBoats > 0) { boats -= sentBoats; queue.push({ arrive: h + ret, kind: "boats", n: sentBoats }); }
      }
      const byType = Object.fromEntries(LAND_TYPES.map((t) => [t, Math.max(0, (ev.landByType && ev.landByType[t]) | 0)]));
      const landTotal = Object.values(byType).reduce((a, n) => a + n, 0);
      const discounted = (targetLand / Math.max(1, totalLand())) >= 0.75; // conquered acres build cheaper at >=75% range
      for (const [lt, n] of Object.entries(byType)) if (n > 0) queue.push({ arrive: h + 12, kind: "land", land: lt, n, discounted });
      const conquered = invasionLandGain(totalLand(), targetLand).conquered;
      const researchPoints = Math.round(Math.max(250, 5 * conquered) * (ratio < 0.60 ? 0 : ratio < 0.75 ? 0.5 : 1));
      const researchReturnHour = researchPoints ? h + (Math.max(...survivors.map((n, i) => n > 0 ? returnHours[i] : 0)) || 12) : null;
      if (researchPoints) queue.push({ arrive: researchReturnHour, kind: "research", n: researchPoints });
      const slowest = Math.max(...sent.map((n, i) => n > 0 ? returnHours[i] : 0));
      if ((ev.prestige | 0) > 0) queue.push({ arrive: h + slowest, kind: "prestige", n: ev.prestige | 0 });
      const moraleDelta = -5; morale = Math.max(0, morale + moraleDelta);
      outcomes.push({
        id: ev.id, type: "invasion", hour: h, sent, calculatedCasualties: calculated,
        casualties, survivors, converted: [0, 0, 0, 0], returnHours, landByType: byType, landTotal,
        landReturnHour: landTotal > 0 ? h + 12 : null, prestige: ev.prestige | 0,
        prestigeReturnHour: (ev.prestige | 0) > 0 ? h + slowest : null,
        researchPoints, researchReturnHour, op, targetDp, rangePct: ratio * 100, moraleDelta,
        populationFreed: casualties.reduce((a, n) => a + n, 0),
        manualOverride: Array.isArray(ev.casualtiesOverride), warshipsSent, boatsSent: Math.floor(boatUnits / boatCapacity()),
        appliedEffects: [],
      });
    }
    if (outcomes.length) eventsByHour.set(h, outcomes);
    // Snapshot the POST-instant-action state (A_H): production has NOT landed yet, so it shows
    // in the NEXT row. Carries hour h's actions + the entering-wallet `enter` fields (for the log).
    const row = startTick(h);
    row.enter = enter;
    // Echo invest-all actions with their resolved amounts (a mapped copy — never mutate the plan).
    if (resolvedAll.length) {
      let k = 0;
      row.actions = row.actions.map((a) => {
        if (!(a.type === "improve" && a.all === true)) return a;
        const amt = resolvedAll[k++] ?? 0, key = Object.keys(a.data || {})[0];
        return { ...a, data: key ? { [key]: amt } : {}, amount: amt };
      });
    }
    rows.push(row);

    plat += row.platPerHr;
    lumber += row.lumberPerHr - r(lumber * 0.01);
    mana += row.manaPerHr - r(mana * 0.02);
    ore += row.orePerHr;
    gems += row.gemPerHr;
    tech += row.techPerHr;
    warships = round4(warships + row.warshipsPerHr);
    treasureShips = round4(treasureShips + row.treasureShipsPerHr);
    boats = round4(boats + row.boatsPerHr);
    food = Math.max(0, food + row.foodNet);

    // growth (temples drive births; draft-rate gates draftee growth)
    const totalPop = peasants + draftees + mil.u1 + mil.u2 + mil.u3 + mil.u4 + away().total;
    const milPct = totalPop > 0 ? ((draftees + mil.u1 + mil.u2 + mil.u3 + mil.u4 + away().total) / totalPop) * 100 : 0;
    const birthMult = food > 0 ? 1 + (b.temple / Math.max(1, totalLand())) * 6 + (spells.harmony > 0 ? 0.5 : 0) : 0;
    const dg = food > 0 && milPct < draftRate ? r(peasants * 0.01) : 0;
    const room = Math.max(0, maxPop() - totalPop - dg);
    const birth = food > 0 ? r((peasants - dg) * 0.03 * birthMult) : r(-0.05 * peasants);
    peasants += Math.max(-peasants, Math.min(room, birth - dg));
    draftees += dg;

    for (const k in spells) if (spells[k] > 0) spells[k]--;
    morale = Math.min(100, morale + (morale < 80 ? 6 : 3));
  }

  // Trailing post-OOP end row (entering hour HOURS+1 = end of hour HOURS), matching the engine.
  currentHour = HOURS + 1;
  { const endRow = startTick(currentHour); endRow.enter = { mana, dailyPlatinum: dailyPlat, dailyLand: dailyLand, peasants, discountedLand }; rows.push(endRow); }

  // `final` = the OOP headline = the entering-hour-49 row (NOT the post-OOP end). (The mock
  // doesn't model the OOP Ares boost, so OOP DP here is approximate — NOT game-accurate.)
  const oop = rows[OOP_HOUR] || rows[rows.length - 1];
  const committed = oop.land + oop.incoming;
  const feasible = placed > 0 && oop.trainedModded >= (plan.dpTarget || 0);
  const final = {
    ...oop, race: plan.race || "human", committed, feasible, draftOpening: placed === 0,
    dpTarget: plan.dpTarget || 0,
    targetShort: Math.max(0, (plan.dpTarget || 0) - oop.trainedModded),
  };
  return {
    ruleset: PREVIEW_RULESET,
    rows,
    final,
  };
}
