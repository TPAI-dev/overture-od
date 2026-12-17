import assert from "node:assert/strict";
import test from "node:test";
import { preferences, zoomShortcut } from "../src/appearance.js";

test("damaged display settings fall back independently and cannot inject arbitrary scales", () => {
  assert.deepEqual(preferences(null), { size: "standard", zoom: 100 });
  assert.deepEqual(preferences({ size: "giant", zoom: 150 }), { size: "standard", zoom: 150 });
  assert.deepEqual(preferences({ size: "large", zoom: 999 }), { size: "large", zoom: 100 });
});

test("zoom keys accept macOS and Windows shortcuts, stop at limits, and leave typing alone", () => {
  const zoom = (key, current, mods = { ctrlKey: true }) => zoomShortcut({ key, ...mods }, current);
  assert.equal(zoom("+", 110, { metaKey: true, shiftKey: true }), 125);
  assert.equal(zoom("=", 125), 150);
  assert.equal(zoom("-", 150), 125);
  assert.equal(zoom("0", 200), 100);
  assert.equal(zoom("-", 90), 90);
  assert.equal(zoom("+", 200), 200);
  assert.equal(zoom("0", 125, {}), null);
  assert.equal(zoom("=", 125, { ctrlKey: true, altKey: true }), null);
  assert.equal(zoom("z", 125), null);
});
