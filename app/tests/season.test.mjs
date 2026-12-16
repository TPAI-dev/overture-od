import assert from "node:assert/strict";
import test from "node:test";
import { prepareSeason, samePerks } from "../src/season.js";
import { PREVIEW_RULESET, simulate } from "../src/mock.js";

const defaults = PREVIEW_RULESET.roundPerks;

test("old openings retain nests and later orders under explicit custom rules", () => {
  for (const opening of [{ gryphon_nest: 15 }, { building_gryphon_nest: 10, gryphon_nest: 5 }]) {
    const plan = { race: "human", opening, hours: [[]] };
    assert.match(prepareSeason(plan, defaults), /Gryphon Nests/);
    assert.equal(simulate(plan).rows[0].buildings.gryphon_nest, 15);
    assert.ok(!samePerks(plan.roundPerks, defaults));
  }
  const later = { opening: { farm: 150 }, hours: [[{ type: "construct", building: "gryphon_nest", n: 5 }]] };
  prepareSeason(later, defaults);
  assert.ok(simulate(later).rows[1].constructibleBuildings.includes("gryphon_nest"));
});

test("fresh plans inherit the profile but deliberate saved overrides remain explicit", () => {
  const fresh = { hours: [[]] };
  assert.equal(prepareSeason(fresh, defaults), "");
  assert.equal(fresh.roundPerks, undefined);
  const custom = { hours: [[]], roundPerks: [] };
  assert.match(prepareSeason(custom, defaults), /custom rules/);
  assert.deepEqual(custom.roundPerks, []);
  assert.ok(samePerks([...defaults].reverse(), defaults));
  assert.ok(!samePerks([...defaults, defaults[0]], defaults));
});

test("imported API smuggling respects both inclusive day bounds", () => {
  const { rows } = simulate({ race: "human", opening: { dock: 20, farm: 125 },
    roundPerks: [{ key: "unprotected_boat_platinum_production", value: "3", from_day: 3, until_day: 3 }],
    hours: Array.from({ length: 122 }, () => []) });
  assert.deepEqual([96, 97, 121].map(h => rows[h].smugglingIncome), [0, 144, 0]);
});

test("the Round 53 editor never offers retired buildings", () => {
  const plan = { race: "human", hours: [[]] };
  assert.ok(!simulate(plan).rows[0].constructibleBuildings.includes("forest_haven"));
  plan.roundPerks = [{ key: "enable_building", value: "forest_haven" }];
  assert.throws(() => simulate(plan), /unavailable/);
});
