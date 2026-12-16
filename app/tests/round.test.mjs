import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { scanFeasibility } from "../src/editor.js";
import { buildLog } from "../src/log.js";
import { PREVIEW_RACES, PREVIEW_RULESET, meta, simulate } from "../src/mock.js";

const data = new URL("../../data/", import.meta.url);
const read = (name) => JSON.parse(readFileSync(new URL(name, data), "utf8"));

test("preview follows the bundled ruleset, playable roster and home terrain", () => {
  const rules = read("ruleset.json");
  const { roundPerks, ...identity } = PREVIEW_RULESET;
  for (const [key, value] of Object.entries(identity)) assert.deepEqual(value, rules[key]);
  assert.deepEqual(roundPerks, rules.overtureRoundPerks);
  assert.deepEqual(meta("human", []).ruleset.roundPerks, rules.overtureRoundPerks);
  const races = readdirSync(new URL("races/", data))
    .filter((name) => name.endsWith(".json"))
    .map((name) => read("races/" + name))
    .filter((race) => race.playable !== false && !rules.disabledDespitePlayable.includes(race.key));
  assert.deepEqual([...PREVIEW_RACES].sort(), races.map((r) => r.key).sort());
  for (const race of races) {
    const { buildingLand } = meta(race.key);
    assert.equal(buildingLand.shrine, race.home_land_type);
    assert.equal(buildingLand.home, race.home_land_type);
    const roundPerks = [{ key: "enable_building", value: "shipyard", alignment: "good" }];
    const { rows } = simulate({ race: race.key, roundPerks, hours: [[]] });
    assert.equal(rows[0].constructibleBuildings.includes("shipyard"), race.alignment === "good", race.key);
  }
});

test("Pirates defaults run on a blank plan and a custom perk list replaces the defaults", () => {
  const plan = { race: "human", opening: { farm: 90, factory: 5 }, hours: [[]] };
  const defaultRow = simulate(plan).rows[2];
  assert.ok(defaultRow.constructibleBuildings.includes("shipyard"));
  assert.equal(defaultRow.treasureShips, 0.125);
  const legacy = { ...plan, opening: { gryphon_nest: 5 } };
  assert.throws(() => simulate(legacy), /gryphon_nest/);
  const custom = simulate({ ...legacy, roundPerks: [] });
  assert.equal(custom.rows[0].buildings.gryphon_nest, 5);
  assert.equal(custom.rows[0].constructibleBuildings.includes("shipyard"), false);
  assert.deepEqual(custom.ruleset.roundPerks, read("ruleset.json").overtureRoundPerks);
});

test("queued shipyards count immediately, completed docks and factories produce on arrival", () => {
  const plan = {
    race: "human", opening: { shipyard: 68, farm: 90 },
    hours: Array.from({ length: 40 }, () => []),
  };
  plan.hours[0].push(
    { type: "rezone", from: "plain", to: "water", n: 8 },
    { type: "rezone", from: "plain", to: "hill", n: 4 },
    ...["shipyard", "dock", "factory"].map((building) => ({ type: "construct", building, n: 4 })),
  );
  const { rows } = simulate(plan);
  assert.equal(rows[1].caps.shipyard.count, 72);
  assert.equal(rows[1].caps.shipyard.capCount, 70);
  assert.equal(rows[2].warships, 1.75);
  assert.equal(rows[11].treasureShipsPerHr, 0);
  assert.equal(rows[12].treasureShipsPerHr, 0.1);
  assert.equal(rows[12].boatsPerHr, 0.2);
  assert.equal(rows[13].treasureShips, 0.1);
  assert.equal(rows[13].boats, 0.2);
  assert.equal(rows[13].caps.shipyard.count, 72);
  assert.equal(rows[41].warships, 70);
  assert.equal(rows[41].warshipsPerHr, 0);
});

test("day 3 smuggling includes returning boats and stops on the first Guard hour", () => {
  const plan = {
    race: "human", guardFromHour: 99, opening: { dock: 20, farm: 85, ore_mine: 20 },
    hours: Array.from({ length: 100 }, () => []),
    events: [{ id: "hit", type: "invasion", hour: 97, sent: [270, 0, 0, 0], targetLand: 350, targetDp: 750 }],
  };
  plan.hours[10].push({ type: "train", slot: 1, n: 270 });
  const { rows } = simulate(plan);
  assert.equal(rows[96].smugglingIncome, 0);
  assert.equal(rows[97].roundDay, 3);
  assert.equal(rows[97].boats, 87);
  assert.equal(rows[97].boatsProtected, 48);
  assert.equal(rows[97].unprotectedBoats, 48);
  assert.equal(rows[97].smugglingIncome, 144);
  assert.equal(rows[97].platPerHr, Math.floor(rows[97].employed * 2.7 + 144));
  assert.equal(rows[98].platinum - rows[97].platinum, rows[97].platPerHr);
  assert.equal(rows[98].inRoyalOrEliteGuard, false);
  assert.equal(rows[99].inRoyalOrEliteGuard, true);
  assert.equal(rows[99].smugglingIncome, 0);
  assert.equal(rows[99].platPerHr, Math.floor(rows[99].employed * 2.7 * 0.98));
  assert.equal(rows[100].platinum - rows[99].platinum, rows[99].platPerHr);
  assert.equal(simulate({ ...plan, roundPerks: [] }).rows[97].smugglingIncome, 0);
  for (const guardFromHour of [48, 50.5]) assert.throws(() => simulate({ ...plan, guardFromHour }), /guardFromHour/);
});

test("a scheduled building uses its own terrain before and after construction closes", () => {
  const plan = {
    race: "merfolk", opening: { farm: 100 },
    roundPerks: [
      { key: "enable_building", value: "shipyard", fromDay: 3, untilDay: 3 },
      { key: "disable_building", value: "dock", fromDay: 3, untilDay: 3 },
    ],
    hours: Array.from({ length: 133 }, () => []),
  };
  const order = { type: "construct", building: "shipyard", n: 3 };
  plan.hours[119].push(order);
  const { rows } = simulate(plan);
  for (const h of [0, 96, 97, 120, 121]) {
    const open = h === 97 || h === 120;
    assert.equal(rows[h].constructibleBuildings.includes("shipyard"), open);
    assert.equal(rows[h].constructibleBuildings.includes("dock"), !open);
  }
  assert.equal(rows[121].freeLandByType.water, 247);
  assert.equal(rows[132].buildings.shipyard, 3);
  assert.equal(rows[132].freeLandByType.water, 247);
  assert.throws(() => simulate({ ...plan, opening: { shipyard: 3 } }), /shipyard/);
  const lateStart = { ...plan, daysLate: 2, opening: { shipyard: 3 } };
  assert.equal(simulate({ ...lateStart, hours: [[]] }).rows[0].buildings.shipyard, 3);
  assert.throws(() => simulate(lateStart), /shipyard at hour 120/);
  plan.hours[120].push(order);
  assert.throws(() => simulate(plan), /shipyard/);
});

test("protection log emits only placed buildings for a seasonal partial opening", () => {
  const plan = {
    race: "merfolk",
    opening: { shrine: 15, factory: 20, shipyard: 5 },
    roundPerks: [{ key: "enable_building", value: "shipyard" }],
    hours: [[{ type: "construct", building: "shipyard", n: 3 }]],
  };
  const trace = simulate(plan);
  assert.equal(trace.rows[0].freeLandByType.water, 310);
  assert.equal(trace.rows[1].freeLandByType.water, 307);
  const { text, warnings } = buildLog(plan, trace, meta(plan.race, plan.roundPerks));
  assert.doesNotMatch(text, /Homes/);
  assert.match(text, /15 Shrines/);
  assert.match(text, /5 Shipyards/);
  assert.match(text, /Construction of 3 Shipyards started/);
  assert.ok(warnings.some((message) => message.includes("round perks")));
});

test("treasure hunts commit only whole ships, block a second launch and stay out of protection logs", () => {
  const plan = {
    race: "human",
    opening: { farm: 150, factory: 19 },
    roundPerks: [{ key: "treasure_hunts", value: 1 }],
    hours: Array.from({ length: 141 }, () => []),
  };
  plan.hours[120].push({ type: "treasure_hunt" });
  const trace = simulate(plan);
  assert.equal(trace.rows[49].treasureHunt.canSend, false);
  assert.equal(trace.rows[120].treasureHunt.canSend, false);
  assert.equal(trace.rows[121].treasureHunt.estimate.ships, 19);
  assert.equal(trace.rows[121].treasureShips, 0);
  assert.equal(trace.rows[122].treasureHunt.returnHour, 133);
  assert.equal(trace.rows[132].treasureHunt.canSend, false);
  assert.equal(trace.rows[133].treasureHunt.canSend, true);
  const { text, warnings } = buildLog(plan, trace, meta(plan.race, plan.roundPerks));
  assert.doesNotMatch(text, /treasure hunt/i);
  assert.ok(warnings.some((message) => message.includes("Treasure hunts")));
  plan.hours[132].push({ type: "treasure_hunt" });
  const nextTrace = simulate(plan);
  assert.equal(nextTrace.rows[133].treasureHunt.estimate.ships, 5);
  assert.ok(Math.abs(nextTrace.rows[133].treasureShips - 0.7) < 1e-9);
});

test("late starts keep their starting day through hour 24 and apply scheduled perks on hour 25", () => {
  const { rows } = simulate({
    race: "human", daysLate: 17, opening: { farm: 80 },
    roundPerks: [{ key: "enable_building", value: "shipyard", fromDay: 19 }],
    hours: Array.from({ length: 48 }, () => []),
  });
  assert.equal(rows[24].roundDay, 18);
  assert.equal(rows[24].constructibleBuildings.includes("shipyard"), false);
  assert.equal(rows[25].roundDay, 19);
  assert.equal(rows[25].constructibleBuildings.includes("shipyard"), true);
  assert.equal(rows[49].roundDay, 20);
});

test("warships leave transport capacity to boats and return cargo at the final hour", () => {
  const plan = {
    race: "human", opening: { school: 175, dock: 4, shipyard: 10, farm: 70, ore_mine: 10 },
    roundPerks: [{ key: "enable_building", value: "shipyard" }],
    hours: Array.from({ length: 48 }, () => []),
    events: [{ id: "send", type: "invasion", hour: 49, sent: [280, 0, 0, 0], targetLand: 350, targetDp: 10, warships: 2 }],
  };
  plan.hours[5].push({ type: "train", slot: 1, n: 300 });
  plan.hours[47].push({ type: "research", tech: "tech_10_11" });
  const { rows } = simulate(plan);
  assert.equal(rows[49].boatCapacity, 33);
  assert.equal(rows[49].events[0].targetDp, 750);
  assert.equal(rows[49].events[0].boatsSent, 8);
  assert.equal(rows[49].events[0].warshipsSent, 2);
  assert.equal(rows[49].warships, 8);
  assert.equal(rows[61].gems - rows[60].gems, 120);
  plan.events[0].sent[0] = 298;
  assert.throws(() => simulate(plan), /not enough boats/);
});

test("treasure ship production and hunt availability respect alignment and the scheduled days", () => {
  const plan = {
    race: "human", opening: { factory: 20, farm: 70 },
    roundPerks: [{ key: "treasure_hunts", value: 1, alignment: "good", fromDay: 4, untilDay: 4 }],
    hours: Array.from({ length: 145 }, () => []),
  };
  const { rows } = simulate(plan);
  assert.equal(rows[120].treasureHunt, null);
  assert.equal(rows[121].treasureShips, 0);
  assert.equal(rows[123].treasureHunt.canSend, true);
  assert.equal(rows[145].treasureHunt, null);
  assert.equal(rows[145].treasureShipsPerHr, 0);
  const other = simulate({ ...plan, race: "orc" });
  assert.equal(other.rows[123].treasureHunt, null);
  assert.equal(other.rows[145].treasureShips, 0);
});

test("cast warnings and export follow actual charges, including the OOP cast", () => {
  const cast = { type: "spell", spell: "midas_touch" };
  const hours = Array.from({ length: 49 }, () => []);
  hours[48] = [cast];
  const plan = { opening: { tower: 120 }, hours, oopActions: [cast] };
  const rows = [];
  rows[49] = {
    hour: 49, actions: [cast], costs: { spell: { midas_touch: 875 } }, enter: { mana: 3000 },
    spellCasts: [
      { spell: cast.spell, mana: 4750, cost: 1750, charged: 1750 },
      { spell: cast.spell, mana: 3000, cost: 875, charged: 0 },
    ],
  };
  const { text, warnings } = buildLog(plan, { rows });
  assert.equal(text.match(/successfully cast/g)?.length, 1);
  assert.match(text, /1,?750 mana/);
  assert.ok(warnings.some((line) => line.includes("did not cast")));
  assert.match(scanFeasibility({ rows })[0].reason, /didn't cast/);
});
