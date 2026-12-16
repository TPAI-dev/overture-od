import { engine } from "./bridge.js";

// Replay first so an incompatible opening, order or event never enters history.
export async function previewRaceChange(select, getPlan, warn) {
  const original = getPlan();
  const race = select.value;
  const snapshot = JSON.stringify(original);
  select.value = original.race;
  select.disabled = true;
  try {
    const [trace, meta] = await Promise.all([
      engine.simulate({ ...original, race }),
      engine.meta(race, original.roundPerks),
    ]);
    // A load, undo or in-place edit may have intervened during the desktop call.
    if (getPlan() !== original || JSON.stringify(original) !== snapshot) {
      warn("The plan changed. Select the race again to retry.");
      return;
    }
    return { race, trace, meta };
  } catch (error) {
    warn(`Could not switch to ${race}. ${error.message || error}`);
  } finally {
    select.disabled = false;
  }
}
