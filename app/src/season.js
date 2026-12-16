// New plans inherit the desktop rules. An explicit perk list is a saved override.
export const disablesNests = (p) => p.key === "disable_building" && p.value === "gryphon_nest";
export function usesNests(plan) {
  return plan.opening?.gryphon_nest > 0 ||
    [...plan.hours, plan.oopActions || []].some((actions) =>
      actions?.some((a) => a?.building === "gryphon_nest" && a.n > 0));
}

export function prepareSeason(plan, defaults) {
  // The native importer also accepts database column names in older opening maps.
  for (const [key, count] of Object.entries(plan.opening || {})) {
    if (!/^building_[a-z][a-z_]*$/.test(key) || !Number.isSafeInteger(count) || count < 0) continue;
    const building = key.slice("building_".length);
    const previous = plan.opening[building] ?? 0;
    if (!Number.isSafeInteger(previous) || previous < 0) continue;
    plan.opening[building] = previous + count;
    delete plan.opening[key];
  }
  // Preserve legal orders in older builds without silently replacing one building with another.
  if (!Array.isArray(plan.roundPerks) && defaults.some(disablesNests) && usesNests(plan)) {
    plan.roundPerks = defaults.filter((p) => !disablesNests(p));
    return "Gryphon Nests kept under custom rules. Remove them to switch to the Pirates Test Round.";
  }
  if (Array.isArray(plan.roundPerks)) {
    return "This plan uses custom rules. Review them in Opening Build before using it for the Pirates Test Round.";
  }
  return "";
}

// Checkbox order must not decide whether a plan uses the default profile.
export function samePerks(a, b) {
  const signature = (perks) => perks.map((p) => JSON.stringify(p, Object.keys(p).sort())).sort();
  return JSON.stringify(signature(a)) === JSON.stringify(signature(b));
}
