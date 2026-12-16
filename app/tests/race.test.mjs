import assert from "node:assert/strict";
import test from "node:test";
import { previewRaceChange } from "../src/race.js";

test("switching to Pirate preserves incompatible openings and later orders", async () => {
  for (const [opening, orders, reason, oopActions = []] of [
    [{ home: 20 }, [], /home/i],
    [{ farm: 10 }, [{ type: "construct", building: "barracks", n: 2 }], /barracks/i],
    [{ dock: 10 }, [], /home/i, [{ type: "construct", building: "home", n: 1 }]],
  ]) {
    const plan = { race: "human", opening, hours: [[], orders], oopActions };
    const before = structuredClone(plan);
    const select = { value: "pirate" };
    const warnings = [];
    const next = await previewRaceChange(select, () => plan, (message) => warnings.push(message));
    assert.equal(next, undefined);
    assert.deepEqual(plan, before);
    assert.deepEqual(select, { value: "human", disabled: false });
    assert.match(warnings[0], /pirate/i);
    assert.match(warnings[0], reason);
  }
});

test("a compatible switch returns the new race's metadata and matching replay", async () => {
  const plan = { race: "human", opening: { dock: 10 }, hours: [[]] };
  const next = await previewRaceChange({ value: "pirate" }, () => plan, assert.fail);
  assert.equal(next.race, "pirate");
  assert.equal(next.meta.homeLand, "water");
  assert.equal(next.trace.rows[0].buildings.dock, 10);
  assert.ok(!next.trace.rows[0].constructibleBuildings.includes("home"));
});

test("a pending race change cannot replace an intervening edit", async () => {
  const plan = { race: "human", opening: {}, hours: [[]] };
  const select = { value: "pirate" };
  const warnings = [];
  const pending = previewRaceChange(select, () => plan, (message) => warnings.push(message));
  plan.opening.home = 20;
  assert.equal(await pending, undefined);
  assert.equal(select.value, "human");
  assert.match(warnings[0], /plan changed/i);
});
