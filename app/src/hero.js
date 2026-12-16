// The backend has already checked every choice against the current action queue.
export function renderHero(body, heroes, options, commit) {
  body.replaceChildren();
  if (!heroes || !options) {
    body.textContent = "Open the desktop app to create a hero and manage skills.";
    return;
  }
  function add(parent, tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text != null) el.textContent = text;
    parent.append(el);
    return el;
  }
  function choice(label, items, verb, action) {
    if (!items.length) return;
    const grid = add(body, "div", "ed-grid2");
    const field = add(grid, "label", "ed-field");
    add(field, "span", "", label);
    const select = add(field, "select", "");
    for (const [i, item] of items.entries()) select.add(new Option(item.label, String(i)));
    const button = add(grid, "button", "ed-add", verb);
    button.type = "button";
    button.onclick = () => {
      body.querySelectorAll("button").forEach((b) => b.disabled = true);
      commit(action(items[select.selectedIndex]));
    };
  }
  const note = (text) => add(body, "div", "ed-note", text);
  const classes = Object.entries(options.classes).flatMap(([key, extras]) => [
    { key, label: heroes.classes[key] },
    ...extras.map((extra) => ({ key, extra, label: heroes.classes[key] + " + " + heroes.upgrades[extra].name })),
  ]);
  if (!options.class) {
    note("Choose a starting class. Vanguard earns more XP from land gains, Shadow from operations and Champion from hero battles.");
    choice("Class", classes, "create hero", ({ key }) => ({ type: "create_hero", class: key }));
    return;
  }
  const points = options.availableRenown / heroes.rankCost;
  const summary = add(body, "div", "event-preview");
  add(summary, "b", "", [heroes.classes[options.class], "Level " + options.level, options.experience.toLocaleString() + " XP"].join(" · "));
  add(summary, "div", "event-return", points.toLocaleString() + " skill points available · " + options.availableRenown.toLocaleString() + " renown");
  const ranks = Object.entries(options.ranks).map(([key, rank]) => heroes.skills[key].name + " " + rank);
  const picks = options.owned.map((key) => heroes.upgrades[key]?.name || key);
  if (ranks.length || picks.length) add(summary, "div", "event-return", [...ranks, ...picks].join(" · "));
  if (options.skills.length) {
    const skills = options.skills.map((key) => {
      const { name, perk, coefficient } = heroes.skills[key];
      const effect = (coefficient > 0 ? "+" : "") + coefficient + "% " + perk.replace(/_/g, " ");
      return { key, label: name + " " + ((options.ranks[key] || 0) + 1) + " · " + effect };
    });
    choice("Next rank · base bonus", skills, "spend one skill point", ({ key }) => ({ type: "hero_skill", key }));
  } else {
    note("Level up to gain skill points. Each rank costs one point. Ranks are limited by hero level and cap at " + heroes.maxRank + ".");
  }
  const upgrades = options.upgrades.map((key) => {
    const { level, name } = heroes.upgrades[key];
    return { key, label: "Level " + level + " · " + name };
  });
  choice("Upgrade", upgrades, "unlock upgrade", ({ key }) => ({ type: "hero_upgrade", upgrade: key }));
  if (classes.length) {
    note(options.live
      ? "You can change class once. This resets skill ranks, removes " + Math.round(100 * heroes.changeLoss) + "% of renown and resets progress toward the next level. You keep upgrades."
      : "Before the round starts, you can switch between basic classes for free.");
    choice("New class", classes, "change class", ({ key, extra }) => ({
      type: "hero_class", class: key, ...(extra ? { upgrades: [extra] } : {}),
    }));
  }
}
