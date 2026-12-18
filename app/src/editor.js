import { disablesNests, usesNests } from "./season.js";
// editor.js — the action console. A tabbed modal exposing every legal action for a
// given hour, with EXACT resource-constraint enforcement.
//
// Enforcement model: the engine renders each row as the POST-instant-action state A_H
// (the entering wallet with that hour's instant actions already replayed on top — spell
// mana spent, dailies claimed, rezones moved, queued-build/explore/train PAYMENTS made,
// and the land-scaled costs re-priced after any same-tick claim_land). So row[hour] IS
// the wallet remaining after everything queued this hour, and `row.costs` already prices
// the NEXT action at the post-claim land size. The editor therefore reads the wallet
// straight off the row — no JS replay of the committed actions (which is what used to
// drift / overstate) — and only previews the ONE uncommitted action on top of it. The
// engine never clamps the soft actions under protection (it lets the spend go negative),
// so the row carries honest negatives and feasibility is read directly off them.

import { renderTechTree } from "./techtree.js";
import { renderHero } from "./hero.js";
import { listOpenings, saveOpening, deleteOpening, openingAcres } from "./openings.js";
import { mountHourGrid } from "./hourgrid.js";
import { makeFloating } from "./floatwin.js";

const RES = [
  ["platinum", "--c-plat"], ["lumber", "--c-lumber"], ["ore", "--c-ore"],
  ["mana", "--c-mana"], ["gems", "--c-gems"], ["draftees", "--c-draftee"], ["tech", "--text-dim"],
];
const LAND_TYPES = ["plain", "swamp", "hill", "mountain", "forest", "cavern", "water"];
// Actions the engine NEVER clamps to affordability under protection — it executes them
// and lets the spent resource / barren land go negative (ConstructActionService et al.
// only gate outside protection; the protection importer replays the queue as-is). The
// editor mirrors that exactly: it shows the resulting negative budget and FLAGS the hour,
// but never blocks the edit — a later adjustment may fund it. The engine-gated actions
// (spell/bank/improve/research) and the physical ones (destroy/release/daily) are NOT here.
const SOFT_OVERSPEND = new Set(["construct", "rezone", "explore", "train"]);
// Timeline: protection is hours 1..48; hour 49 = OUT OF PROTECTION; 50.. = post-OOP window.
const PROTECTION_HOURS = 48, OOP_HOUR = 49, MAX_EVENT_HOUR = 528, MAX_TRACE_HOUR = 540;
// Self-spells are now data-driven per race (meta().spells) — see the Magic tab.
const BANKABLE = ["platinum", "lumber", "ore", "gems"];
// Bank exchange (BankingCalculator; bonus = 1 in protection): received = floor(amt·sell·buy).
const BANK_SELL = { platinum: 0.5, lumber: 0.5, ore: 0.5, gems: 2.0, food: 0.0 };
const BANK_BUY = { platinum: 1.0, lumber: 1.0, ore: 1.0, gems: 0.0, food: 0.5 };
const IMPROVEMENT_RESOURCES = [
  { key: "gems", color: "--c-gems", worth: 12 },
  { key: "lumber", color: "--c-lumber", worth: 2 },
  { key: "ore", color: "--c-ore", worth: 2 },
  { key: "platinum", color: "--c-plat", worth: 1 },
];
const IMPROVEMENTS = [
  { key: "science", label: "Science", effect: "platinum production" },
  { key: "keep", label: "Keep", effect: "maximum population" },
  { key: "forges", label: "Forges", effect: "offensive power" },
  { key: "walls", label: "Walls", effect: "defensive power" },
  { key: "spires", label: "Spires", effect: "wizard power and mana production" },
  { key: "harbor", label: "Harbor", effect: "food and boat production" },
];

const TABS = [
  ["build", "Build"], ["rezone", "Rezone"], ["explore", "Explore"], ["train", "Train"],
  ["imps", "Imps"], ["events", "Events"], ["magic", "Magic"], ["bank", "Bank"], ["daily", "Daily"], ["manage", "Manage"], ["techs", "Techs"],
];

const int = (n) => Math.round(n || 0).toLocaleString("en-US");
const improveTotal = (a) => Object.values((a && a.data) || {}).reduce((sum, n) => sum + Math.max(0, Math.floor(+n || 0)), 0);
const improveTargets = (a) => Object.entries((a && a.data) || {}).filter(([, n]) => (+n || 0) > 0).map(([key, n]) => `${key} ${int(n)}`).join(", ");
const rceil = (n) => Math.ceil(Math.round(n * 1e10) / 1e10);
export function constructionCost(costs, discountedLand, count, resource) {
  const n = Math.max(0, Math.trunc(count || 0));
  const per = resource === "lumber" ? costs.constructLumber : costs.constructPlat;
  const discounted = Math.min(n, Math.max(0, Math.trunc(discountedLand || 0)));
  const multiplier = Number.isFinite(+costs.constructDiscountMultiplier) ? +costs.constructDiscountMultiplier : 1;
  return per * n - (discounted > 0 ? rceil(per * discounted * (1 - multiplier)) : 0);
}
function maxAffordableConstruction(available, costs, discountedLand, resource, limit) {
  let low = 0, high = Math.max(0, Math.trunc(limit || 0));
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (constructionCost(costs, discountedLand, mid, resource) <= available) low = mid;
    else high = mid - 1;
  }
  return low;
}
// HTML-escape any plan-derived string before it lands in innerHTML. Plan fields can come from a
// hand-edited or imported *.overture.json, so they're untrusted. The CSP already blocks inline
// script, so this is defense-in-depth — but it also keeps a stray "<" or "&" in a label from
// silently corrupting the queue markup.
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const el = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };

export function createEditor(deps) {
  // deps: { getPlan(), getTrace(), getMeta(), recompute(editHour), previewEvent(event),
  //         invasionLandGain(attackerLand, targetLand), recordUndo(label) }
  // recordUndo(label) snapshots the plan for undo/redo BEFORE a mutation (see app.js history).
  const scrim = document.getElementById("editorScrim");
  const root = document.getElementById("editor");
  // Drag by the header, resize from the edges; double-click the header to re-centre.
  const floating = makeFloating(root, { handle: ".ed-head", storageKey: "overture.editorWindow", scrim });
  let hour = 1, tab = "build", manageKind = "draft_rate", buildSel = "home", buildDir = "build", trainDir = "train";
  let exploreSel = "plain", trainSel = 1; // the FOCUSED lane in the Build / Explore / Train windows
  // Lanes pinned visible beside the focused one (per tab, session-local). Lanes with queued
  // counts in the visible window always appear on their own (auto-lanes).
  const buildPins = new Set(), explorePins = new Set(), trainPins = new Set();
  let improveResource = "gems", improveTarget = "keep";
  let eventKind = "invasion", editingEventId = null, previewSerial = 0;

  const plan = () => deps.getPlan();
  const meta = () => deps.getMeta() || { units: [], techs: [], buildingLand: {} };
  const buildingLand = (b) => (meta().buildingLand || {})[b] || "plain";
  const homeLand = () => meta().homeLand || "plain";

  // Lane-aware live "consequence" columns for the embedded ±6h entry window (mirrors the ledger): the
  // 3rd column tracks what the lane spends — lumber for Build, draftees for Explore/Train.
  const SC = {
    land: { key: "land", label: "land", c: "--c-land", get: (r) => (r.land || 0) + (r.incoming || 0) },
    plat: { key: "plat", label: "plat", c: "--c-plat", get: (r) => r.platinum },
    draft: { key: "draft", label: "draft", c: "--c-draftee", get: (r) => r.draftees },
    lumber: { key: "lumber", label: "lmbr", c: "--c-lumber", get: (r) => r.lumber },
    ore: { key: "ore", label: "ore", c: "--c-ore", get: (r) => r.ore },
    mana: { key: "mana", label: "mana", c: "--c-mana", get: (r) => r.mana },
    boats: { key: "boats", label: "boats", c: "--text-dim", get: (r) => Math.floor(r.boats || 0) },
    gems: { key: "gems", label: "gems", c: "--c-gems", get: (r) => r.gems },
    spies: { key: "spies", label: "spies", c: "--text-dim", get: (r) => (r.military || {}).spies || 0 },
    wizards: { key: "wizards", label: "wiz", c: "--text-dim", get: (r) => (r.military || {}).wizards || 0 },
    dp: { key: "dp", label: "DP", c: "--c-dp", get: (r) => Math.round(r.trainedModded || 0) },
  };
  // Consequence columns per tab: each lane's ACTUAL spends. DP belongs to the Train tab only.
  const buildStateCols = [SC.land, SC.plat, SC.lumber];
  const spendStateCols = [SC.land, SC.plat, SC.draft];
  // Read/upsert one lane's quantity in a given hour's action list (match recognizes the lane's actions,
  // make(n) builds a fresh one) — the embedded window's cell read/write.
  const laneRead = (h, match) => (plan().hours[h - 1] || []).filter(match).reduce((s, a) => s + (a.n | 0), 0);
  function laneWrite(h, match, make, value) {
    const list = plan().hours[h - 1] || (plan().hours[h - 1] = []);
    const keep = []; let done = false;
    for (const a of list) { if (match(a)) { if (!done && value > 0) { a.n = value; keep.push(a); done = true; } } else keep.push(a); }
    if (!done && value > 0) keep.push(make(value));
    plan().hours[h - 1] = keep;
  }
  const rowAt = (h) => { const rows = deps.getTrace().rows; return rows[Math.min(rows.length - 1, h)]; };
  const matchOf = (type, key) => {
    if (type === "construct") return (a) => a.type === "construct" && a.building === key;
    if (type === "explore") return (a) => a.type === "explore" && (a.land || "plain") === key;
    return (a) => a.type === "train" && String(a.slot) === String(key);
  };
  // Max legal count for a lane at hour h: the hour's wallet with this lane's CURRENT spend added back
  // (so the figure is the cell's total capacity, correct even when it's currently overspent), fed to
  // the same maxDetailed() the old per-action "max legal" button used. Returns { n, why }.
  //
  // The added-back spend MUST be sourced from the same trace row as the wallet (rows[h].actions), NOT
  // the live plan (laneRead): the wallet's draftees/platinum reflect the LAST recompute, but the live
  // plan updates synchronously on write(). A max-click fired during an in-flight async recompute (e.g.
  // a quick double-click) would otherwise add a not-yet-applied spend back onto a stale wallet and
  // DOUBLE the figure — filling more than is possible (656 → 1312).
  const laneSpentInRow = (row, match) => ((row && row.actions) || []).filter(match).reduce((s, a) => s + (a.n | 0), 0);
  function maxLaneAt(h, type, key) {
    const row = rowAt(h);
    if (!row || !row.costs) return { n: 0, why: "" };
    const w = freshWallet(row), c = row.costs, cur = laneSpentInRow(row, matchOf(type, key));
    if (type === "construct") {
      const lt = buildingLand(key);
      const total = (row.actions || []).filter((a) => a.type === "construct").reduce((sum, a) => sum + (a.n | 0), 0);
      const without = Math.max(0, total - cur);
      const enteringDiscounted = Math.max(0, Math.trunc(((row.enter || {}).discountedLand ?? row.discountedLand ?? 0)));
      w.platinum += constructionCost(c, enteringDiscounted, total, "platinum") - constructionCost(c, enteringDiscounted, without, "platinum");
      w.lumber += constructionCost(c, enteringDiscounted, total, "lumber") - constructionCost(c, enteringDiscounted, without, "lumber");
      w.discountedLand = Math.max(0, enteringDiscounted - without);
      w.free[lt] = (w.free[lt] || 0) + cur;
      return maxDetailed(w, { type, building: key, n: 0 });
    }
    if (type === "explore") {
      w.platinum += cur * c.explorePlat; w.draftees += cur * c.exploreDraftee;
      return maxDetailed(w, { type, land: key, n: 0 });
    }
    const t = c.train[key] || {};
    for (const [res, per] of Object.entries(t)) w[res] = (w[res] || 0) + cur * per;
    return maxDetailed(w, { type, slot: key, n: 0 });
  }
  // The window's hour span (mirrors mountHourGrid's own lo/hi) — used to detect which lanes
  // have queued counts in view (auto-lanes).
  const windowRange = () => {
    const c = Math.max(1, Math.min(plan().hours.length, hour));
    return [Math.max(1, c - 6), Math.min(plan().hours.length, c + 6)];
  };
  const laneHasCounts = (match, wlo, whi) => { for (let h = wlo; h <= whi; h++) if (laneRead(h, match) > 0) return true; return false; };
  // Visible lanes for a tab: the focused lane, pinned lanes, and any lane with queued counts
  // in the window — in the universe's own stable order.
  const visibleLaneKeys = (universe, focused, pins, type) => {
    const [wlo, whi] = windowRange();
    return universe.filter((k) => k === focused || pins.has(k) || laneHasCounts(matchOf(type, k), wlo, whi));
  };
  // Retype: move a span's per-hour counts from one lane to another (summing into any counts the
  // target already has). One undo step; the window remounts focused on the target with the span
  // still selected.
  const moveSpan = (type, makeFor, refocus) => (fromKey, toKey, sLo, sHi) => {
    if (fromKey === toKey) return;
    deps.recordUndo("edit");
    for (let h = sLo; h <= sHi; h++) {
      const n = laneRead(h, matchOf(type, fromKey));
      if (n <= 0) continue;
      laneWrite(h, matchOf(type, fromKey), null, 0);
      const have = laneRead(h, matchOf(type, toKey));
      laneWrite(h, matchOf(type, toKey), () => makeFor(toKey, have + n), have + n);
    }
    deps.recompute(sLo).then(() => { refocus(toKey, { lo: sLo, hi: sHi }); renderChrome(); });
  };
  // Shared opts for every embedded window: centered on the current editor hour, refreshing the
  // budget strip + queue (not the form) after each commit so the window keeps focus.
  const windowOpts = (extra) => Object.assign({
    center: hour, radius: 6, maxHour: plan().hours.length, oopHour: OOP_HOUR,
    rowAt, recordUndo: deps.recordUndo, recompute: deps.recompute, afterCommit: () => renderChrome(),
    // Step the focal hour from the cell the cursor is ON (never the stale mount center — the
    // "arrow keys skip hours" bug). Re-centering remounts ONLY the grid, in place: a full
    // render() would rebuild the whole form and reset its scroll — the jarring view shift.
    onStepHour: (d, fromH) => { recenterWindow((fromH == null ? hour : fromH) + d); deps.onNav && deps.onNav(hour); },
    // The focal hour FOLLOWS the cursor: walking rows (Enter/↑↓/click) retargets the header,
    // budget strip, and queued list to the hour under the cursor — in place, no grid remount.
    onCursor: (h) => { if (h === hour) return; hour = h; syncHourHead(); renderChrome(); },
  }, extra);
  // The active tab's grid remount (registered by each grid tab's mountSel; null on form-only
  // views). recenterWindow slides the ±6h window to a new focal hour IN PLACE: header + budget +
  // queue patch, grid remounts centered — the rest of the form (chips, scroll position) stays put.
  let remountWindow = null;
  function recenterWindow(h) {
    if (!remountWindow || h < 1 || h > plan().hours.length) { open(h); return; } // past the action horizon → the full events/horizon view
    hour = h;
    syncHourHead();
    renderChrome();
    remountWindow();
  }
  // Retarget the focal hour when the cursor crosses lanes (click or ←/→). The window re-centers
  // on the hour the cursor came FROM, so the cell you land on is the one you pointed at.
  function focusLaneAt(h) {
    if (h == null || h === hour || h < 1 || h > plan().hours.length) return;
    hour = h;
    syncHourHead();
    renderChrome();
  }
  // Patch the header's hour + countdown in place as the grid cursor walks rows (a full render()
  // would remount the grid mid-keystroke and drop focus).
  function syncHourHead() {
    const num = root.querySelector(".ed-hour strong");
    if (num) num.textContent = String(hour).padStart(2, "0");
    const sub = root.querySelector(".ed-hour .ed-sub");
    if (sub) {
      const n = acts().length + eventsAt().length;
      sub.textContent = `${n ? `${n} queued · ` : ""}${hour < OOP_HOUR ? `${OOP_HOUR - hour}h to OOP` : (hour === OOP_HOUR ? "✦ out of protection" : `+${hour - OOP_HOUR}h post-OOP`)}`;
    }
  }

  /* ───────── wallet (read straight off the post-instant-action row) ───────── */
  // Row H is the POST-instant-action state A_H (the engine replays hour H's instant actions
  // onto the entering wallet, re-pricing land-scaled costs after any same-tick claim_land). So
  // row[hour] already IS the wallet remaining after everything queued this hour, and its costs
  // price the NEXT action at the post-claim land size — no JS replay needed.
  function entryRow() {
    const rows = deps.getTrace().rows;
    return rows[Math.min(rows.length - 1, hour)];
  }
  function freshWallet(row) {
    const m = row.military || {};
    return {
      platinum: row.platinum, lumber: row.lumber, ore: row.ore, mana: row.mana,
      boats: row.boats || 0, gems: row.gems, tech: row.tech || 0, draftees: row.draftees, peasants: row.peasants || 0,
      spies: m.spies || 0, assassins: m.assassins || 0,
      wizards: m.wizards || 0, archmages: m.archmages || 0,
      free: { ...row.freeLandByType },
      buildings: { ...row.buildings },
      units: {
        u1: m.u1 || 0, u2: m.u2 || 0, u3: m.u3 || 0, u4: m.u4 || 0,
        draftees: row.draftees, spies: m.spies || 0, assassins: m.assassins || 0,
        wizards: m.wizards || 0, archmages: m.archmages || 0,
      },
      dailyPlatinum: row.dailyPlatinum, dailyLand: row.dailyLand,
      discountedLand: row.discountedLand || 0,
      techs: [...(row.techs || [])],
      costs: row.costs,
    };
  }
  // Apply one action to a wallet. Returns null if affordable, or a string reason if it
  // overspends. `dry` probes for the reason WITHOUT mutating. When NOT dry, the actions
  // the engine never clamps (SOFT_OVERSPEND: construct/rezone/explore/train) ALWAYS apply
  // their resource/land deltas — even into the negative — so the wallet mirrors the
  // lenient engine and the "remaining this hour" budget shows the true (possibly negative)
  // figure instead of silently skipping an unaffordable queued action (which overstated
  // the budget). Engine-gated/clamped actions (spell/bank/improve/research) and physical
  // ones (destroy/release/daily) still only apply when valid.
  function applyOne(w, a, dry) {
    const c = w.costs, n = a.n | 0;
    const need = (res, amt) => amt > w[res] ? `${res} short by ${int(amt - w[res])}` : null;
    let r = null;
    switch (a.type) {
      case "construct": {
        const lt = buildingLand(a.building);
        const platCost = constructionCost(c, w.discountedLand, n, "platinum");
        const lumberCost = constructionCost(c, w.discountedLand, n, "lumber");
        if (n > w.free[lt]) r = `only ${int(w.free[lt])} free ${lt} land`;
        else r = need("platinum", platCost) || need("lumber", lumberCost);
        if (!dry) {
          w.platinum -= platCost; w.lumber -= lumberCost; w.free[lt] -= n;
          w.discountedLand = Math.max(0, w.discountedLand - n);
        }
        break;
      }
      case "rezone": {
        if (n > w.free[a.from]) r = `only ${int(w.free[a.from])} barren ${a.from} land`;
        else r = need("platinum", n * c.rezonePlat);
        if (!dry) { w.platinum -= n * c.rezonePlat; w.free[a.from] -= n; w.free[a.to] += n; }
        break;
      }
      case "explore": {
        r = need("platinum", n * c.explorePlat) || need("draftees", n * c.exploreDraftee);
        if (!dry) { w.platinum -= n * c.explorePlat; w.draftees -= n * c.exploreDraftee; w.units.draftees -= n * c.exploreDraftee; }
        break;
      }
      case "train": {
        const t = c.train[a.slot] || {}; // {wallet/military pool: per-unit cost}
        for (const [res, per] of Object.entries(t)) if (!r) r = need(res, n * per);
        if (!dry) {
          for (const [res, per] of Object.entries(t)) {
            w[res] = (w[res] || 0) - n * per;
            if (w.units[res] != null) w.units[res] -= n * per;
          }
        }
        break;
      }
      case "spell": {
        // self-spells are gated: if mana is short the cast is simply skipped (a
        // no-op, never a negative balance), so this is informational, not a block.
        const cost = (c.spell || {})[a.spell] || 0;
        if (!dry && cost <= w.mana) w.mana -= cost;
        break;
      }
      case "bank": {
        const src = (a.source || "").replace("resource_", ""), tgt = (a.target || "").replace("resource_", "");
        const amt = a.amount | 0;
        if (amt > (w[src] ?? 0)) r = `${src} short by ${int(amt - (w[src] ?? 0))}`;
        // Credit the target same-hour (the engine applies it immediately), so a later
        // bank→train/build in the same hour isn't falsely blocked.
        if (!r && !dry) { w[src] -= amt; w[tgt] = (w[tgt] ?? 0) + Math.floor(amt * (BANK_SELL[src] || 0) * (BANK_BUY[tgt] || 0)); }
        break;
      }
      case "improve": {
        const amount = improveTotal(a);
        if (amount > (w[a.resource] ?? 0)) r = `${a.resource} short by ${int(amount - (w[a.resource] ?? 0))}`;
        if (!r && !dry) w[a.resource] -= amount;
        break;
      }
      case "research": {
        if (w.techs.includes(a.tech)) r = "already researched";
        else if (c.techCost > w.tech) r = `tech short by ${int(c.techCost - w.tech)}`;
        if (!r && !dry) { w.tech -= c.techCost; w.techs.push(a.tech); }
        break;
      }
      case "destroy": {
        if (n > (w.buildings[a.building] || 0)) r = `only ${int(w.buildings[a.building] || 0)} ${a.building}`;
        // Razed buildings free their land as barren (same-hour), so destroy→build/rezone
        // on the freed land isn't falsely blocked.
        if (!r && !dry) { w.buildings[a.building] -= n; const lt = buildingLand(a.building); w.free[lt] = (w.free[lt] || 0) + n; }
        break;
      }
      case "release": {
        const src = a.unit === "draftees" ? "draftees" : "u" + a.slot;
        if (n > (w.units[src] || 0)) r = `only ${int(w.units[src] || 0)} available`;
        if (!r && !dry) { w.units[src] -= n; if (src === "draftees") {} else { w.units.draftees += n; w.draftees += n; } }
        break;
      }
      case "claim_platinum": { if (w.dailyPlatinum) r = "already claimed today"; if (!r && !dry) { w.dailyPlatinum = true; w.platinum += (w.peasants || 0) * 4; w.tech += 350; } break; }
      case "claim_land": { if (w.dailyLand) r = "already claimed today"; if (!r && !dry) { w.dailyLand = true; const h = homeLand(); w.free[h] = (w.free[h] || 0) + 20; } break; }
      case "draft_rate": break;
    }
    return r;
  }
  // Wallet remaining after the hour's already-queued actions (the budget a NEW action draws
  // from). Row H = A_H already has every committed action of this hour applied by the engine,
  // so this is just the row's wallet — replaying the actions here would double-count them.
  function remainingWallet() {
    return freshWallet(entryRow());
  }
  // Largest LEGAL n for a quantity action, plus which constraint binds (a resource
  // shortfall or a physical limit like barren acres / building count). Every candidate
  // ceiling is computed from the same exact within-hour cost table the gate uses.
  function maxDetailed(w, a) {
    const c = w.costs, f = (x) => Math.max(0, Math.floor(x));
    let cands;
    switch (a.type) {
      case "construct": { const lt = buildingLand(a.building), limit = Math.max(0, w.free[lt] | 0); cands = [
        { n: limit, why: `free ${lt} land` },
        { n: maxAffordableConstruction(w.platinum, c, w.discountedLand, "platinum", limit), why: "platinum" },
        { n: maxAffordableConstruction(w.lumber, c, w.discountedLand, "lumber", limit), why: "lumber" }]; break; }
      case "rezone": cands = [
        { n: w.free[a.from], why: `barren ${a.from} land` },
        { n: f(w.platinum / Math.max(1, c.rezonePlat)), why: "platinum" }]; break;
      case "explore": cands = [
        { n: f(w.platinum / Math.max(1, c.explorePlat)), why: "platinum" },
        { n: f(w.draftees / Math.max(1, c.exploreDraftee)), why: "draftees" }]; break;
      case "train": { const t = c.train[a.slot] || {}; cands = [];
        for (const [res, per] of Object.entries(t)) cands.push({ n: f(w[res] / Math.max(1, per)), why: res }); break; }
      case "bank": { const s = (a.source || "").replace("resource_", ""); cands = [{ n: w[s] ?? 0, why: s }]; break; }
      case "improve": cands = [{ n: w[a.resource] ?? 0, why: a.resource }]; break;
      case "destroy": cands = [{ n: w.buildings[a.building] || 0, why: (a.building || "").replace(/_/g, " ") }]; break;
      case "release": cands = [{ n: a.unit === "draftees" ? w.units.draftees : (w.units["u" + a.slot] || 0), why: "available" }]; break;
      default: return { n: 0, why: "" };
    }
    cands = cands.map((x) => ({ n: Math.max(0, x.n | 0), why: x.why }));
    return cands.reduce((m, x) => (x.n < m.n ? x : m), cands[0]);
  }

  /* ───────── plan access ───────── */
  const acts = () => (hour >= 1 && hour <= plan().hours.length ? (plan().hours[hour - 1] || []) : []);
  const mutableActs = () => {
    while (plan().hours.length < hour) plan().hours.push([]);
    return plan().hours[hour - 1] || (plan().hours[hour - 1] = []);
  };
  const eventsAt = () => (plan().events || []).filter((event) => (event.hour | 0) === hour);
  function commit(a) {
    deps.recordUndo("edit");
    mutableActs().push(a);
    deps.recompute(hour).then(render);
  }
  function removeAt(i) {
    const a = acts()[i];
    deps.recordUndo("edit");
    if (a && a.type === "improve" && a.auto) {
      // a rule-derived invest would return next recompute — removing it means "skip this hour"
      const target = Object.keys(a.data || {})[0];
      const rule = (plan().autoInvest || []).find((r) => r.resource === a.resource && r.target === target && (r.from | 0) <= hour && hour <= (r.until | 0));
      if (rule) { rule.skip = rule.skip || []; if (!rule.skip.includes(hour)) rule.skip.push(hour); }
      else mutableActs().splice(i, 1);
    } else mutableActs().splice(i, 1);
    deps.recompute(hour).then(render);
  }
  // Inline-edit a queued action's quantity straight from the QUEUED list — same commit path as
  // adding (snapshot for undo → mutate → re-simulate → re-render). Seamless: no delete-and-re-add.
  function editQty(i, key, raw) {
    const list = mutableActs();
    if (!list[i]) return;
    deps.recordUndo("edit");
    const n = Math.max(0, Math.floor(+raw || 0));
    list[i][key] = key === "rate" ? Math.min(100, n) : n;
    deps.recompute(hour).then(render);
  }
  const newEventId = () => (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function")
    ? globalThis.crypto.randomUUID()
    : `event-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  function commitEvent(event) {
    deps.recordUndo("event");
    const p = plan(); p.events = p.events || [];
    const existingIndex = p.events.findIndex((existing) => existing.id === event.id);
    if (existingIndex >= 0) p.events[existingIndex] = event;
    else p.events.push(event);
    p.events.sort((a, b) => (a.hour | 0) - (b.hour | 0));
    editingEventId = null;
    deps.recompute(hour).then(render);
  }
  function removeEvent(id) {
    deps.recordUndo("event");
    plan().events = (plan().events || []).filter((event) => event.id !== id);
    if (editingEventId === id) editingEventId = null;
    deps.recompute(hour).then(render);
  }
  function editEvent(id) {
    const event = (plan().events || []).find((item) => item.id === id);
    if (!event) return;
    editingEventId = id;
    eventKind = event.type === "prestige" ? "prestige" : "invasion";
    tab = "events";
    render();
  }
  // Label + the one inline-editable numeric field (if any) + a colour `kind`, for a queued action.
  function describeAct(a) {
    const bld = (b) => (b || "").replace(/_/g, " ");
    switch (a.type) {
      case "construct": return { desc: `build ${bld(a.building)}`, edit: { key: "n", val: a.n }, kind: "k-build" };
      case "destroy": return { desc: `destroy ${bld(a.building)}`, edit: { key: "n", val: a.n }, kind: "k-danger" };
      case "rezone": return { desc: `rezone ${a.from}→${a.to}`, edit: { key: "n", val: a.n } };
      case "explore": return { desc: `explore${a.land ? " " + a.land : ""}`, edit: { key: "n", val: a.n } };
      case "train": return { desc: `train ${typeof a.slot === "string" ? a.slot : "slot " + a.slot}`, edit: { key: "n", val: a.n }, kind: "k-build" };
      case "release": return { desc: `release ${a.unit === "draftees" ? "draftees" : "slot " + a.slot}`, edit: { key: "n", val: a.n }, kind: "k-demob" };
      case "bank": return { desc: `bank ${(a.source || "").replace("resource_", "")}→${(a.target || "").replace("resource_", "")}`, edit: { key: "amount", val: a.amount } };
      case "improve": return a.auto
        ? { desc: `⚡ invest all ${a.resource} → ${Object.keys(a.data || {})[0] || "?"}`, edit: null }
        : { desc: `invest ${a.resource} → ${improveTargets(a) || "castle improvements"}`, edit: null };
      case "draft_rate": return { desc: "draft rate", edit: { key: "rate", val: a.rate, unit: "%" } };
      case "spell": return { desc: `cast ${bld(a.spell)}`, edit: null };
      case "research": { const t = (meta().techs || []).find((x) => x.key === a.tech); return { desc: `research ${t ? t.name : bld(a.tech)}`, edit: null }; }
      case "claim_platinum": return { desc: "claim platinum", edit: null };
      case "claim_land": return { desc: "claim land", edit: null };
      case "treasure_hunt": return { desc: "treasure hunt", edit: null };
      case "create_hero": case "hero_class": case "hero_skill": case "hero_upgrade":
        return { desc: `${bld(a.type)} · ${bld(a.class || a.key || a.upgrade)}`, edit: null };
      default: return { desc: a.type, edit: null };
    }
  }

  /* ───────── render ───────── */
  function open(h) {
    if (root.hidden) { buildDir = "build"; trainDir = "train"; } // a FRESH open always defaults to producing, never destroy/release
    const traceMax = Math.min(MAX_TRACE_HOUR, Math.max(0, ((deps.getTrace() || {}).rows || []).length - 1));
    const maxHour = Math.max(plan().hours.length, OOP_HOUR, traceMax);
    hour = Math.max(0, Math.min(maxHour, h)); // events can extend the trace past the action horizon
    if (hour > plan().hours.length) tab = "events";
    root.hidden = false; scrim.hidden = false;
    scrim.onclick = close;
    render();
    floating.place();
  }
  function close() { root.hidden = true; scrim.hidden = true; }
  // Re-render the open popover in place (e.g. after an external undo/redo changed this hour's
  // queued actions). Clamps the hour in case post-OOP hours were removed by the undo.
  function rerender() {
    if (root.hidden) return;
    const traceMax = Math.min(MAX_TRACE_HOUR, Math.max(0, ((deps.getTrace() || {}).rows || []).length - 1));
    hour = Math.max(0, Math.min(Math.max(plan().hours.length, OOP_HOUR, traceMax), hour));
    render();
  }

  // Ore is universal too: every race may invest it into castle improvements.
  function showRes() { return true; }
  function budgetStrip(w) {
    const chip = ([k, v]) => `<span class="bud-chip ${w[k] < 0 ? "neg" : ""}" style="--c:var(${v})"><i></i><b>${int(w[k])}</b><span>${k}</span></span>`;
    return `<div class="ed-budget"><span class="ed-budget-cap">remaining this hour</span><div class="bud-row">${RES.filter(([k]) => showRes(k)).map(chip).join("")}</div></div>`;
  }

  // Hour 0 is the free + instant opening build: fill your 350 starting acres with
  // buildings available to this race. Unused acres stay barren. This is the only
  // free build; everything after costs platinum/lumber + 12h via the hour tabs.
  const BLD_FX = {
    home: "+30 housing", alchemy: "+45 plat/hr", farm: "+80 food/hr", smithy: "cheaper training", masonry: "+improvements",
    tower: "+25 mana/hr", temple: "+pop growth", wizard_guild: "+5 mana/hr · wizards",
    ore_mine: "+60 ore/hr", gryphon_nest: "+offense",
    guard_tower: "+defense", factory: "cheaper build/rezone", shrine: "skill bonuses and points per level", barracks: "military housing",
    lumberyard: "+50 lumber/hr",
    shipyard: "readies 0.025 warships/hr even while building · 20% land cap",
    diamond_mine: "+15 gems/hr", school: "+research points", dock: "+food · boats",
  };
  function renderOpening() {
    const pln = plan();
    pln.opening = pln.opening || {};
    const perks = pln.roundPerks || meta().ruleset?.roundPerks || [];
    const defaults = meta().ruleset.roundPerks;
    const smuggling = (p) => p.key === "unprotected_boat_platinum_production";
    const income = perks.find(smuggling) || defaults.find(smuggling);
    const shipyards = (p) => p.key === "enable_building" && p.value === "shipyard";
    const hunts = (p) => p.key === "treasure_hunts";
    const huntOrders = pln.hours.some((acts) => acts?.some((a) => a.type === "treasure_hunt"));
    const shipyardsDisabled = perks.some((p) => p.key === "disable_building" && p.value === "shipyard");
    const shipOrders = [...pln.hours, pln.oopActions || []].some((acts) => acts?.some((a) => a.building === "shipyard" && a.n > 0))
      || (pln.events || []).some((e) => e.warships > 0);
    const allB = entryRow().constructibleBuildings;
    const groups = LAND_TYPES.map((t) => [t, allB.filter((b) => buildingLand(b) === t)]).filter(([, bs]) => bs.length);
    const cur = (b) => Number(pln.opening[b]) || 0;
    const total = () => allB.reduce((s, b) => s + cur(b), 0);
    const typeAcres = (t) => allB.filter((b) => buildingLand(b) === t).reduce((s, b) => s + cur(b), 0);
    root.innerHTML = `
      <div class="ed-head">
        <div class="ed-hour"><span>OPENING BUILD</span><span class="ed-sub">350 free starting acres · auto-zoned</span></div>
        <button class="ed-x" aria-label="close">✕</button>
      </div>
      <div class="ed-budget"><span class="ed-budget-cap">acres placed (free · instant)</span>
        <div class="bud-row">
          <span class="bud-chip" id="chipPlaced" style="--c:var(--c-land)"><i></i><b>0</b><span>/ 350 placed</span></span>
          <span class="bud-chip" id="chipBarren" style="--c:var(--text-dim)"><i></i><b>0</b><span>barren ${homeLand()}</span></span>
        </div>
      </div>
      <div class="ed-form">
        <div class="ed-open-note">Place 1 to 350 free buildings on their required terrain. Shrines use your home terrain. Unused acres stay <b>barren ${homeLand()}</b>. Later construction costs platinum and lumber and takes 12 hours.</div>
        <div class="ed-season">
          <span class="ed-tpl-cap">${pln.roundPerks ? "Custom rules" : "Pirates Test Round"}</span>
          ${pln.roundPerks ? '<button type="button" class="ed-tpl-btn" id="seasonReset">Use Pirates defaults</button>' : ""}
          <label><input type="checkbox" id="seasonNests" ${perks.some(disablesNests) ? "" : "checked"}> Gryphon Nests</label>
          <label><input type="checkbox" id="seasonShipyards" ${perks.some(shipyards) ? "checked" : ""} > Shipyards</label>
          <label><input type="checkbox" id="seasonTreasure" ${perks.some(hunts) ? "checked" : ""}> Treasure hunts</label>
          <label><input type="checkbox" id="seasonSmuggling" ${perks.some(smuggling) ? "checked" : ""}> Smuggling · ${esc(String(income.value))} platinum per unprotected boat from day ${int(income.fromDay ?? income.from_day ?? 1)}</label>
        </div>
        <div class="ed-open-note" id="nestNote" hidden>Remove Gryphon Nests and their orders before switching to Pirates rules.</div>
        <div class="ed-season">
          <label>Guard <select class="ed-guard-choice" id="guardType">
            <option value="royal" ${pln.guardType !== "elite" ? "selected" : ""}>Royal · 60%</option>
            <option value="elite" ${pln.guardType === "elite" ? "selected" : ""}>Elite · 75%</option>
          </select></label>
          <label>Active from hour <input id="guardFromHour" class="ed-guard-hour" type="number" min="49" step="1" placeholder="off" value="${esc(String(pln.guardFromHour ?? ""))}"></label>
          <span class="ed-tpl-cap">H49 or later · 2% base tax · no smuggling</span>
        </div>
        ${huntOrders ? '<div class="ed-open-note">Remove treasure hunts before disabling them.</div>' : ''}
        <div class="ed-open-note" id="shipNote" hidden>${shipyardsDisabled ? "This plan disables shipyards." : "Remove shipyards and warship orders before turning off shipyards."}</div>
        <div class="ed-tpl">
          <div class="ed-tpl-head">
            <span class="ed-tpl-cap">opening templates</span>
            <div class="ed-tpl-save"><input id="tplName" class="ed-tpl-name" placeholder="name this opening…" autocomplete="off"><button class="ed-tpl-btn" id="tplSave" type="button">save</button></div>
          </div>
          <div class="ed-tpl-list" id="tplList"></div>
        </div>
        ${groups.map(([t, bs]) => `
          <div class="ed-open-group">
            <div class="ed-open-gh"><span>${t}</span><span class="ed-open-ga" data-acres="${t}">0 acres</span></div>
            ${bs.map((b) => `<label class="ed-open-row"><span class="ed-open-name">${b.replace(/_/g, " ")}</span><input type="number" min="0" inputmode="numeric" data-b="${b}" value="${esc(cur(b))}"><span class="ed-open-desc">${BLD_FX[b] || ""}</span></label>`).join("")}
          </div>`).join("")}
        <div class="ed-feedback" id="opFb"></div>
        <button class="ed-add" id="edToFirst">go to hour 01 ▸</button>
      </div>`;
    const guard = root.querySelector("#guardFromHour");
    const guardType = root.querySelector("#guardType");
    const updateRules = async (changes, label) => {
      root.querySelectorAll(".ed-season input, .ed-season button, .ed-season select")
        .forEach((control) => control.disabled = true);
      await deps.setRules(changes, label);
      if (hour === 0 && !root.hidden) renderOpening();
    };
    guard.onchange = async () => {
      if (!guard.reportValidity()) return;
      await updateRules({ guardFromHour: guard.value ? guard.valueAsNumber : null, guardType: guardType.value }, "guard");
    };
    guardType.onchange = () => {
      if (guard.value) guard.onchange();
      else guard.focus();
    };
    const resetSeason = root.querySelector("#seasonReset");
    if (resetSeason) resetSeason.onclick = () => updateRules({ roundPerks: defaults }, "roundPerks");
    const toggle = (selector, matches, inverted = false) => {
      root.querySelector(selector).onchange = (event) => {
        const next = perks.filter((p) => !matches(p));
        if (event.target.checked !== inverted) next.push(defaults.find(matches));
        return updateRules({ roundPerks: next }, "roundPerks");
      };
    };
    toggle("#seasonShipyards", shipyards);
    toggle("#seasonTreasure", hunts);
    toggle("#seasonNests", disablesNests, true);
    toggle("#seasonSmuggling", smuggling);
    root.querySelector("#seasonTreasure").disabled = perks.some(hunts) && huntOrders;
    const sync = () => {
      const t = total(), barren = 350 - t;
      const nests = usesNests(pln);
      root.querySelector("#seasonNests").disabled = nests;
      root.querySelector("#nestNote").hidden = !nests;
      if (resetSeason) resetSeason.disabled = nests;
      const locked = shipyardsDisabled || (perks.some(shipyards) && (cur("shipyard") > 0 || shipOrders));
      root.querySelector("#seasonShipyards").disabled = locked;
      root.querySelector("#shipNote").hidden = !locked;
      const cp = root.querySelector("#chipPlaced"), cb = root.querySelector("#chipBarren"), fb = root.querySelector("#opFb");
      cp.querySelector("b").textContent = int(t); cp.classList.toggle("neg", t > 350);
      cb.querySelector("b").textContent = int(barren); cb.classList.toggle("neg", barren < 0);
      root.querySelectorAll("[data-acres]").forEach((e) => { e.textContent = int(typeAcres(e.dataset.acres)) + " acres"; });
      fb.innerHTML = t > 350
        ? `<span class="fb-bad">✕ ${int(t - 350)} over the 350-acre cap</span>`
        : t === 0 ? '<span class="fb-bad">Place at least one starting building.</span>'
        : `<span class="fb-ok">✓ ${int(barren)} barren ${homeLand()} ${barren === 1 ? "acre" : "acres"}</span>`;
    };
    root.querySelector(".ed-x").onclick = close;
    root.querySelector("#edToFirst").onclick = () => { open(1); deps.onNav && deps.onNav(1); };
    // opening templates: save the current placement under a name, or stamp a saved one in. Lives
    // inline here (the opening editor) — the most seamless place to reuse a starting build.
    const tplName = root.querySelector("#tplName");
    const defaultTplName = () => `${plan().race} opening ${listOpenings().filter((t) => t.race === plan().race).length + 1}`;
    function renderTplList() {
      const host = root.querySelector("#tplList"); if (!host) return;
      const tpls = listOpenings(), race = plan().race;
      host.innerHTML = tpls.length
        ? tpls.map((t) => `<span class="ed-tpl-chip ${t.race && t.race !== race ? "alt" : ""}"><button class="ed-tpl-apply" data-apply="${t.id}" title="apply ${esc(t.name)}${t.race ? " (" + esc(t.race) + ")" : ""}">${esc(t.name)} <i>${int(t.acres || openingAcres(t.opening))}ac</i></button><button class="ed-tpl-del" data-del="${t.id}" title="delete">✕</button></span>`).join("")
        : `<span class="ed-tpl-empty">no templates yet — place buildings below, then “save”</span>`;
      host.querySelectorAll("[data-apply]").forEach((b) => (b.onclick = () => {
        const t = listOpenings().find((x) => x.id === b.dataset.apply); if (!t) return;
        const unavailable = Object.keys(t.opening || {}).filter((key) => !allB.includes(key));
        if (unavailable.length) {
          root.querySelector("#opFb").textContent = `Template requires unavailable buildings: ${unavailable.join(", ")}.`;
          return;
        }
        deps.recordUndo("opening");
        pln.opening = JSON.parse(JSON.stringify(t.opening || {}));
        deps.recompute(0); renderOpening();
      }));
      host.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => { deleteOpening(b.dataset.del); renderTplList(); }));
    }
    root.querySelector("#tplSave").onclick = () => {
      const nm = (tplName.value || "").trim() || defaultTplName();
      saveOpening(nm, plan().race, pln.opening); tplName.value = ""; renderTplList();
    };
    tplName.onkeydown = (e) => { if (e.key === "Enter") root.querySelector("#tplSave").click(); };
    renderTplList();
    root.querySelectorAll("input[data-b]").forEach((inp) => {
      inp.oninput = () => {
        const b = inp.dataset.b;
        let val = Math.max(0, parseInt(inp.value || "0", 10) || 0);
        const others = total() - cur(b);
        if (others + val > 350) { val = Math.max(0, 350 - others); inp.value = String(val); } // keep ≤ 350
        deps.recordUndo("opening");
        if (val) pln.opening[b] = val;
        else delete pln.opening[b];
        deps.recompute(0);  // live: the whole instrument reflows off the new opening
        sync();             // update the editor's own chips in place (keeps input focus)
      };
    });
    sync();
  }

  function render() {
    if (hour === 0) return renderOpening();
    const w = remainingWallet();
    const nActs = acts().length, nEvents = eventsAt().length;
    root.innerHTML = `
      <div class="ed-head">
        <div class="ed-hour">
          <button class="ed-step" data-step="-1" aria-label="previous hour">◀</button>
          <span>HOUR <strong>${String(hour).padStart(2, "0")}</strong></span>
          <button class="ed-step" data-step="1" aria-label="next hour">▶</button>
          <span class="ed-sub">${nActs || nEvents ? `${nActs + nEvents} queued · ` : ""}${hour < OOP_HOUR ? `${OOP_HOUR - hour}h to OOP` : (hour === OOP_HOUR ? "✦ out of protection" : `+${hour - OOP_HOUR}h post-OOP`)}</span>
        </div>
        <button class="ed-x" aria-label="close">✕</button>
      </div>
      <div id="edBudget"></div>
      <div class="ed-main">
        <nav class="ed-rail" role="tablist">${TABS.map(([k, l]) => `<button class="ed-tab ${k === tab ? "on" : ""}" data-tab="${k}" role="tab">${l}</button>`).join("")}</nav>
        <div class="ed-form" id="edForm"></div>
        <div class="ed-queue" id="edQueue"></div>
      </div>`;
    root.querySelector(".ed-x").onclick = close;
    root.querySelectorAll(".ed-step").forEach((b) => (b.onclick = () => { open(hour + (+b.dataset.step)); deps.onNav && deps.onNav(hour); })); // sync the main-window playhead
    root.querySelectorAll(".ed-tab").forEach((b) => (b.onclick = () => { tab = b.dataset.tab; render(); }));
    renderChrome();
    renderForm(w);
  }
  // The QUEUED-this-hour list (every action type for the current hour, inline-editable).
  function queueListHtml() {
    const a = acts(), evs = eventsAt(), nQueued = a.length + evs.length;
    const actionLines = a.map((x, i) => {
        const d = describeAct(x); const desc = esc(d.desc); // plan-derived — escape before innerHTML
        return `<div class="q-line ${d.kind || ""}"><span class="q-desc">${desc}</span>${d.edit ? `<input class="q-num" type="number" inputmode="numeric" data-i="${i}" data-k="${esc(d.edit.key)}" value="${esc(d.edit.val)}" aria-label="${desc} amount">${d.edit.unit ? `<span class="q-unit">${esc(d.edit.unit)}</span>` : ""}` : ""}<button class="q-x" data-i="${i}" aria-label="remove">✕</button></div>`;
      }).join("");
    const eventLines = evs.map((event) => {
      const label = event.type === "invasion"
        ? `invasion · ${Object.values(event.landByType || {}).reduce((sum, n) => sum + (n | 0), 0)} acres${event.warships ? ` · ${int(event.warships)} warships` : ""}`
        : `prestige · ${(event.amount | 0) >= 0 ? "+" : ""}${event.amount | 0}`;
      return `<div class="q-line k-event"><span class="q-glyph">◆</span><span class="q-desc">${esc(label)}</span><button class="q-edit" data-eid="${esc(event.id || "")}" aria-label="edit event">edit</button><button class="q-x q-event-x" data-eid="${esc(event.id || "")}" aria-label="remove event">✕</button></div>`;
    }).join("");
    return `<div class="ed-queue-cap">QUEUED @ HOUR ${String(hour).padStart(2, "0")}</div>
      <div class="ed-queue-list">${nQueued ? actionLines + eventLines : '<div class="ed-empty">no actions or events yet — pick a tab and add one</div>'}</div>`;
  }
  // Re-render the budget strip + queue in place (after an embedded-window edit) WITHOUT rebuilding the
  // form, so the window keeps its focus/selection. Re-prices off the freshly recomputed trace.
  function renderChrome() {
    const w = remainingWallet();
    const b = document.getElementById("edBudget"); if (b) b.innerHTML = budgetStrip(w);
    const q = document.getElementById("edQueue"); if (q) q.innerHTML = queueListHtml();
    root.querySelectorAll(".q-x:not(.q-event-x)").forEach((x) => (x.onclick = () => removeAt(+x.dataset.i)));
    root.querySelectorAll(".q-event-x").forEach((x) => (x.onclick = () => removeEvent(x.dataset.eid)));
    root.querySelectorAll(".q-edit").forEach((x) => (x.onclick = () => editEvent(x.dataset.eid)));
    root.querySelectorAll(".q-num").forEach((inp) => (inp.onchange = () => editQty(+inp.dataset.i, inp.dataset.k, inp.value)));
  }

  // A reusable add-form: builds the action from inputs, shows the max legal amount,
  // live-validates, commits. opts.qtyField = the input id holding the quantity → a
  // "max legal: N · limited by X" affordance (click N to fill it in).
  function mountForm(bodyHtml, collect, opts = {}) {
    const form = document.getElementById("edForm");
    form.innerHTML = `${bodyHtml}
      ${opts.qtyField ? `<div class="ed-maxrow">max legal <button class="ed-maxbtn" id="edMax" type="button">—</button><span class="ed-maxwhy" id="edMaxWhy"></span></div>` : ""}
      <div class="ed-feedback" id="edFb"></div>
      <button class="ed-add ${opts.variant || ""}" id="edAdd">${opts.verb || "add action"}</button>`;
    const fb = form.querySelector("#edFb"), add = form.querySelector("#edAdd");
    const refresh = () => {
      const a = collect();
      if (!a) { add.disabled = true; fb.innerHTML = ""; return; }
      if (opts.qtyField) {
        const m = maxDetailed(remainingWallet(), a);
        const mb = form.querySelector("#edMax"), mw = form.querySelector("#edMaxWhy");
        mb.textContent = int(m.n);
        mw.textContent = m.why ? `· limited by ${m.why}` : "";
        mb.onclick = () => { const fld = document.getElementById(opts.qtyField); if (fld) { fld.value = String(m.n); refresh(); } };
      }
      const reason = applyOne(remainingWallet(), a, true);
      const soft = SOFT_OVERSPEND.has(a.type);
      if (reason && !soft) {
        // engine-gated / physical limit — genuinely can't queue this (e.g. bank more than held)
        add.disabled = true;
        let hint = "";
        if (a.n != null) { const m = maxDetailed(remainingWallet(), a); if (m.n > 0) hint = ` · max ${int(m.n)}`; }
        fb.innerHTML = `<span class="fb-bad">✕ ${reason}${hint}</span>`;
      } else if (reason && soft) {
        // an overspend the engine still executes (resources/land go negative). Allow the
        // edit — a later adjustment may fund it — and flag the hour instead of blocking it.
        add.disabled = false;
        let hint = "";
        if (a.n != null) { const m = maxDetailed(remainingWallet(), a); if (m.n > 0) hint = ` · max ${int(m.n)} now`; }
        fb.innerHTML = `<span class="fb-warn">⚠ ${reason}${hint} · queues anyway — hour flagged until funded</span>`;
      } else {
        add.disabled = false;
        fb.innerHTML = `<span class="fb-ok">✓ ${opts.note ? opts.note(a) : "affordable"}</span>`;
      }
    };
    form.querySelectorAll("input,select").forEach((i) => { i.oninput = refresh; i.onchange = refresh; });
    add.onclick = () => { const a = collect(); if (!a) return; if (applyOne(remainingWallet(), a, true) && !SOFT_OVERSPEND.has(a.type)) return; commit(a); };
    refresh();
    return refresh;
  }

  // A lane chip: the label button focuses the lane, the ⊞ button pins it visible beside the
  // focused one. Two SIBLINGS, never nested (nested buttons are invalid HTML and unreachable by
  // keyboard) — so the pin is tab-focusable and reports its state via aria-pressed.
  const laneChip = (key, label, attr) =>
    `<span class="bld-chipwrap"><button type="button" class="bld-chip" ${attr}="${esc(key)}">${esc(label)}</button>` +
    `<button type="button" class="chip-pin" data-pin="${esc(key)}" aria-pressed="false" aria-label="pin ${esc(label)} lane" title="pin ${esc(label)} — keep this lane visible beside the focused one">⊞</button></span>`;
  // Wire a tab's chips: label → focus that lane, ⊞ → toggle its pin. Both remount the window.
  const wireLaneChips = (host, pins, onFocus, sync) => {
    host.querySelectorAll(".bld-chip").forEach((ch) => (ch.onclick = () => { onFocus(ch); sync(); }));
    host.querySelectorAll(".chip-pin").forEach((p) => (p.onclick = () => {
      const k = p.dataset.pin;
      pins.has(k) ? pins.delete(k) : pins.add(k);
      sync();
    }));
  };
  // Reflect focus (.on) + pin (.pinned / aria-pressed) state onto a tab's chips.
  const syncLaneChips = (host, isFocused, pins) => {
    host.querySelectorAll(".bld-chip").forEach((x) => x.classList.toggle("on", isFocused(x)));
    host.querySelectorAll(".chip-pin").forEach((p) => {
      const on = pins.has(p.dataset.pin);
      p.setAttribute("aria-pressed", on ? "true" : "false");
      const wrap = p.closest(".bld-chipwrap");
      if (wrap) wrap.classList.toggle("pinned", on);
    });
  };
  const numField = (id, label, val, color) => `<label class="ed-field"><span>${label}</span><input id="${id}" type="number" inputmode="numeric" value="${val}" ${color ? `style="--c:var(${color})"` : ""}></label>`;
  const selField = (id, label, opts) => `<label class="ed-field"><span>${label}</span><select id="${id}">${opts}</select></label>`;
  const v = (id) => { const e = document.getElementById(id); return e ? e.value : null; };
  const vn = (id) => Math.max(0, parseInt(v(id) || "0", 10) || 0);

  // Segmented direction switch (Build|Destroy, Train|Release). The reverse side carries a colour
  // variant (danger/demob) so the flipped mode is unmistakable; wire the buttons with wireDirSwitch.
  const dirSwitch = (current, opts) =>
    `<div class="ed-switch" role="tablist">${opts.map(([k, label, vr]) =>
      `<button type="button" class="ed-sw ${k === current ? `on ${vr || ""}` : ""}" data-dir="${k}" role="tab">${label}</button>`).join("")}</div>`;
  const wireDirSwitch = (cb) => document.querySelectorAll("#edForm .ed-switch .ed-sw").forEach((b) => (b.onclick = () => cb(b.dataset.dir)));

  function renderForm(w) {
    const c = entryRow().costs;
    const free = entryRow().freeLandByType;
    remountWindow = null; // grid tabs re-register their mount below; form-only views recenter via open()
    // Reset the reverse-mode tint each render; the destroy/release branches re-apply it.
    const edFormEl = document.getElementById("edForm");
    edFormEl.classList.remove("mode-danger", "mode-demob", "mode-event");
    if (tab === "events") {
      edFormEl.classList.add("mode-event");
      renderEvents();
      return;
    }
    if (hour > plan().hours.length) {
      edFormEl.innerHTML = `<div class="ed-empty"><b>Action horizon ends at hour ${String(plan().hours.length).padStart(2, "0")}</b><br>Use the <b>Events</b> tab here, or extend post-OOP hours from the top bar to schedule economy actions.</div>`;
      return;
    }
    if (tab === "build") {
      // Build|Destroy directional switch — both directions share the building axis; destroy is
      // the inverse of construct (raze → barren), one flip away instead of buried in Manage.
      const sw = dirSwitch(buildDir, [["build", "Build", ""], ["destroy", "Destroy", "danger"]]);
      if (buildDir === "build") {
        const host = document.getElementById("edForm");
        host.innerHTML = `${sw}<div class="bld-picker"></div><div class="ed-note" id="buildNote"></div><div class="ed-hg" id="edHg"></div>`;
        // The focused hour can change without remounting the grid (click or shift-selection).
        let buildings = [];
        const syncPicker = () => {
          const available = entryRow().constructibleBuildings;
          if (buildings.join() === available.join()) return;
          buildings = available;
          if (!buildings.includes(buildSel)) buildSel = buildings[0];
          const groups = LAND_TYPES.map((t) => [t, buildings.filter((b) => buildingLand(b) === t)]).filter(([, bs]) => bs.length);
          host.querySelector(".bld-picker").innerHTML = groups.map(([t, bs]) => `
            <div class="bld-group"><span class="bld-gh">${t}<i class="bld-gh-n" data-bt="${t}"></i></span><div class="bld-chips">${bs.map((b) => laneChip(b, b.replace(/_/g, " "), "data-b")).join("")}</div></div>`).join("");
          wireLaneChips(host, buildPins, (ch) => { buildSel = ch.dataset.b; }, mountSel);
        };
        const syncChips = () => syncLaneChips(host, (x) => x.dataset.b === buildSel, buildPins);
        // Barren acres of each type remaining THIS hour (after its queued actions), beside the
        // group word — negative means the hour overspends that land, shown red not hidden.
        const syncBarren = () => {
          const free = (entryRow() || {}).freeLandByType || {};
          host.querySelectorAll(".bld-gh-n").forEach((e) => {
            const n = Math.floor(free[e.dataset.bt] || 0);
            e.textContent = n !== 0 ? `${int(n)} barren` : "";
            e.classList.toggle("neg", n < 0);
          });
        };
        const laneOf = (b) => ({
          key: b, label: b.replace(/_/g, " "), color: "--c-land",
          read: (h) => laneRead(h, matchOf("construct", b)),
          write: (h, val) => laneWrite(h, matchOf("construct", b), () => ({ type: "construct", building: b, n: val }), val),
          maxAt: (h) => maxLaneAt(h, "construct", b),
        });
        const mountSel = (initialSel) => {
          remountWindow = () => mountSel();
          syncPicker();
          syncChips();
          syncBarren();
          if (!buildings.length) {
            host.querySelector("#buildNote").textContent = "No buildings available this hour.";
            host.querySelector("#edHg").replaceChildren();
            return;
          }
          const n = document.getElementById("buildNote");
          const discounted = entryRow().discountedLand || 0;
          const discountNote = discounted > 0 ? ` · next ${int(discounted)} acres cost ${Math.round((c.constructDiscountMultiplier || 1) * 100)}%` : "";
          if (n) n.textContent = `${int(c.constructPlat)} plat + ${int(c.constructLumber)} lumber normal cost${discountNote} · sits on ${buildingLand(buildSel)} land · 12h to build · type a count down the hours`;
          const vis = visibleLaneKeys(buildings, buildSel, buildPins, "construct");
          mountHourGrid(document.getElementById("edHg"), windowOpts({
            lanes: vis.map(laneOf), focusLane: buildSel,
            // The grid reports WHICH HOUR the cursor crossed from — recenter there, or a click on
            // another lane's hour 28 would drop the cursor back on the old focal hour and edit it.
            onFocusLane: (key, h) => { buildSel = key; focusLaneAt(h); mountSel(); },
            onCursor: (h) => { focusLaneAt(h); syncPicker(); syncChips(); syncBarren(); },
            availableAt: (key, h) => rowAt(h).constructibleBuildings.includes(key),
            moveTargets: Object.keys(meta().buildingLand).map((b) => ({ key: b, label: b.replace(/_/g, " ") })),
            onMoveSpan: moveSpan("construct", (b, n) => ({ type: "construct", building: b, n }),
              (b, sel) => { buildSel = b; syncChips(); mountSel(sel); }),
            stateCols: buildStateCols,
            afterCommit: () => { renderChrome(); syncBarren(); },
            initialSel,
          }));
        };
        mountSel();
      } else {
        // DESTROY — raze owned buildings to barren land (instant, free, undo-able).
        edFormEl.classList.add("mode-danger");
        const owned = Object.entries(entryRow().buildings).filter(([, n]) => n > 0);
        mountForm(
          `${sw}<div class="ed-grid2">${selField("p1", "building", owned.map(([b, n]) => `<option value="${b}">${b.replace(/_/g, " ")} (${int(n)})</option>`).join("") || `<option value="">none built</option>`)}${numField("p2", "count", 1, "--red")}</div>
           <div class="ed-note">razes buildings → barren land · instant, free · undo-able</div>`,
          () => ({ type: "destroy", building: v("p1"), n: vn("p2") }),
          { verb: "raze buildings", qtyField: "p2", variant: "danger", note: (a) => `raze ${int(a.n)} ${(a.building || "").replace(/_/g, " ")} → +${int(a.n)} barren` }
        );
      }
      wireDirSwitch((d) => { buildDir = d; renderForm(w); });
    } else if (tab === "rezone") {
      renderRezoneTable(c);
    } else if (tab === "explore") {
      // Every land type is legally explorable in the game: LandHelper::getLandTypes()
      // returns all 7 and ExploreActionService accepts land_<type> for any of them (cost is
      // land-total-based, not type-based). Don't pre-restrict the option set — offer all 7.
      const host = document.getElementById("edForm");
      const chips = LAND_TYPES.map((t) => laneChip(t, t, "data-t")).join("");
      host.innerHTML = `<div class="bld-group"><span class="bld-gh">explore — pick a land type</span><div class="bld-chips ed-terrain">${chips}</div></div><div class="ed-note" id="expNote"></div><div class="ed-hg" id="edHg"></div>`;
      const syncChips = () => syncLaneChips(host, (x) => x.dataset.t === exploreSel, explorePins);
      const laneOf = (t) => ({
        key: t, label: t, color: "--c-draftee",
        read: (h) => laneRead(h, matchOf("explore", t)),
        write: (h, val) => laneWrite(h, matchOf("explore", t), () => ({ type: "explore", land: t, n: val }), val),
        maxAt: (h) => maxLaneAt(h, "explore", t),
      });
      const mountSel = (initialSel) => {
        remountWindow = () => mountSel();
        const n = document.getElementById("expNote");
        if (n) n.textContent = `${int(c.explorePlat)} plat + ${int(c.exploreDraftee)} draftees per acre · arrives in 12h as ${exploreSel} (skips a rezone) · costs morale · type acres down the hours`;
        const vis = visibleLaneKeys(LAND_TYPES, exploreSel, explorePins, "explore");
        mountHourGrid(document.getElementById("edHg"), windowOpts({
          lanes: vis.map(laneOf), focusLane: exploreSel,
          onFocusLane: (key, h) => { exploreSel = key; focusLaneAt(h); syncChips(); mountSel(); },
          moveTargets: LAND_TYPES.map((t) => ({ key: t, label: t })),
          onMoveSpan: moveSpan("explore", (t, n) => ({ type: "explore", land: t, n }),
            (t, sel) => { exploreSel = t; syncChips(); mountSel(sel); }),
          stateCols: spendStateCols,
          initialSel,
        }));
      };
      wireLaneChips(host, explorePins, (ch) => { exploreSel = ch.dataset.t; }, () => { syncChips(); mountSel(); });
      syncChips(); mountSel();
    } else if (tab === "train") {
      // Train|Release directional switch — release is the inverse of train (units → draftees →
      // peasants), one flip away instead of buried in Manage.
      const sw = dirSwitch(trainDir, [["train", "Train", ""], ["release", "Release", "demob"]]);
      if (trainDir === "train") {
        // Exclude not_trainable units (e.g. Planewalker's summoned slots) — the game can't train them.
        const units = (meta().units || []).filter((u) => u.trainable !== false).map((u) => ({ slot: u.slot, name: u.name }));
        // Common covert/magic units use the same exact engine cost table. This
        // includes source-unit upgrades and Arcane Infusion's Archmage override.
        for (const [slot, name] of [
          ["spies", "Spy"], ["assassins", "Assassin"],
          ["wizards", "Wizard"], ["archmages", "Archmage"],
        ]) if (c.train && c.train[slot]) units.push({ slot, name });
        if (!units.some((u) => String(u.slot) === String(trainSel))) trainSel = units[0] ? units[0].slot : 1;
        const slotOf = (key) => (/^\d+$/.test(key) ? +key : key);
        const nameOf = (key) => (units.find((u) => String(u.slot) === String(key)) || {}).name || ("slot " + key);
        const chips = units.map((u) => laneChip(String(u.slot), u.name, "data-s")).join("");
        const host = document.getElementById("edForm");
        host.innerHTML = `${sw}<div class="bld-group"><span class="bld-gh">train — pick a unit</span><div class="bld-chips ed-terrain">${chips}</div></div><div class="ed-note" id="trainNote"></div><div class="ed-hg" id="edHg"></div>`;
        const syncChips = () => syncLaneChips(host, (x) => String(x.dataset.s) === String(trainSel), trainPins);
        const laneOf = (key) => ({
          key: String(key), label: nameOf(key), color: "--c-dp",
          read: (h) => laneRead(h, matchOf("train", key)),
          write: (h, val) => laneWrite(h, matchOf("train", key), () => ({ type: "train", slot: slotOf(String(key)), n: val }), val),
          maxAt: (h) => maxLaneAt(h, "train", key),
        });
        const mountSel = (initialSel) => {
          remountWindow = () => mountSel();
          const t = c.train[trainSel] || {};
          const n = document.getElementById("trainNote");
          if (n) n.textContent = `${Object.entries(t).map(([res, per]) => `${int(per)} ${res}`).join(" + ") || "—"} each · covert/magic units and draftees are NOT counted toward the DP target · type counts down the hours`;
          // State columns track what the FOCUSED unit actually spends: platinum, its secondary cost
          // resource (ore / lumber / mana / gems — whichever this race's unit costs, if any), then
          // draftees + DP.
          const sc = [SC.plat];
          for (const res of ["ore", "lumber", "mana", "gems", "boats"]) if ((t[res] || 0) > 0) sc.push(SC[res]);
          if ((t.draftees || 0) > 0) sc.push(SC.draft);
          if ((t.spies || 0) > 0) sc.push(SC.spies);
          if ((t.wizards || 0) > 0) sc.push(SC.wizards);
          sc.push(SC.dp);
          const uniKeys = units.map((u) => String(u.slot));
          const vis = visibleLaneKeys(uniKeys, String(trainSel), trainPins, "train");
          mountHourGrid(document.getElementById("edHg"), windowOpts({
            lanes: vis.map(laneOf), focusLane: String(trainSel),
            onFocusLane: (key, h) => { trainSel = slotOf(key); focusLaneAt(h); syncChips(); mountSel(); },
            moveTargets: units.map((u) => ({ key: String(u.slot), label: u.name })),
            onMoveSpan: moveSpan("train", (key, n) => ({ type: "train", slot: slotOf(String(key)), n }),
              (key, sel) => { trainSel = slotOf(key); syncChips(); mountSel(sel); }),
            stateCols: vis.length >= 4 ? [SC.plat, SC.draft, SC.dp] : sc,
            initialSel,
          }));
        };
        wireLaneChips(host, trainPins, (ch) => { trainSel = slotOf(ch.dataset.s); }, () => { syncChips(); mountSel(); });
        syncChips(); mountSel();
      } else {
        // RELEASE — disband units → draftees, draftees → peasants (instant, free, undo-able).
        edFormEl.classList.add("mode-demob");
        const r = entryRow(), m = r.military || {};
        const units = [["draftees", `draftees (${int(r.draftees)})`], ["1", `slot 1 (${int(m.u1 || 0)})`], ["2", `slot 2 (${int(m.u2 || 0)})`], ["3", `slot 3 (${int(m.u3 || 0)})`], ["4", `slot 4 (${int(m.u4 || 0)})`]];
        // The count defaults to EVERYTHING the selected pool holds this hour ("release all" is
        // the common move); picking a different pool re-defaults to its own total.
        const releasable = { draftees: Math.max(0, r.draftees | 0), 1: Math.max(0, m.u1 | 0), 2: Math.max(0, m.u2 | 0), 3: Math.max(0, m.u3 | 0), 4: Math.max(0, m.u4 | 0) };
        const refreshRelease = mountForm(
          `${sw}<div class="ed-grid2">${selField("p1", "release", units.map(([k, l]) => `<option value="${k}">${l}</option>`).join(""))}${numField("p2", "count", releasable.draftees, "--c-draftee")}</div>
           <div class="ed-note">units → draftees, draftees → peasants · instant, free · undo-able</div>`,
          () => { const u = v("p1"); return u === "draftees" ? { type: "release", unit: "draftees", n: vn("p2") } : { type: "release", slot: +u, n: vn("p2") }; },
          { verb: "release troops", qtyField: "p2", variant: "demob", note: (a) => `release ${int(a.n)} ${a.unit === "draftees" ? "draftees → peasants" : "slot " + a.slot + " → draftees"}` }
        );
        const relSel = document.getElementById("p1");
        if (relSel) relSel.onchange = () => { const f = document.getElementById("p2"); if (f) f.value = String(releasable[relSel.value] ?? 0); refreshRelease(); };
      }
      wireDirSwitch((d) => { trainDir = d; renderForm(w); });
    } else if (tab === "imps") {
      renderImprovements();
    } else if (tab === "magic") {
      renderMagic();
    } else if (tab === "bank") {
      const so = BANKABLE.filter(showRes).map((s) => `<option value="resource_${s}">${s}</option>`).join("");
      const toRes = ["ore", "lumber", "platinum", "food"].filter(showRes);
      const toDefault = toRes.includes("ore") ? "ore" : (toRes[0] || "lumber");
      const to = toRes.map((s) => `<option value="resource_${s}" ${s === toDefault ? "selected" : ""}>${s}</option>`).join("");
      mountForm(
        `<div class="ed-grid3">${selField("p1", "from", so)}${selField("p2", "to", to)}${numField("p3", "amount", 5000)}</div>
         <div class="ed-note">exchange at the realm rate (≈2:1 most pairs) · instant</div>`,
        () => ({ type: "bank", source: v("p1"), target: v("p2"), amount: vn("p3") }),
        { verb: "bank resources", qtyField: "p3", note: (a) => `spend ${int(a.amount)} ${a.source.replace("resource_", "")}` }
      );
    } else if (tab === "daily") {
      const r = entryRow();
      document.getElementById("edForm").innerHTML = `
        <div class="ed-daily">
          <button class="ed-daily-btn" data-claim="claim_platinum" ${r.dailyPlatinum ? "disabled" : ""}>
            <b>Claim platinum bonus</b><span>${r.dailyPlatinum ? "already claimed this day" : `+${int(r.peasants * 4)} platinum (peasants × 4) +350 tech`}</span></button>
          <button class="ed-daily-btn" data-claim="claim_land" ${r.dailyLand ? "disabled" : ""}>
            <b>Claim land bonus</b><span>${r.dailyLand ? "already claimed this day" : `+20 ${homeLand()} land (instant)`}</span></button>
        </div>
        <div class="ed-note">daily bonuses reset every 24 hours</div>`;
      document.querySelectorAll(".ed-daily-btn").forEach((b) => (b.onclick = () => { if (!b.disabled) commit({ type: b.dataset.claim }); }));
    } else if (tab === "manage") {
      const sub = `<div class="ed-grid1">${selField("mk", "action", [["draft_rate", "Set draft rate"], ["hero", "Hero"], ["research", "Research tech"]].map(([k, l]) => `<option value="${k}" ${k === manageKind ? "selected" : ""}>${l}</option>`).join(""))}</div>`;
      const host = el(`<div>${sub}<div id="manageBody"></div></div>`);
      document.getElementById("edForm").innerHTML = "";
      document.getElementById("edForm").appendChild(host);
      document.getElementById("mk").onchange = (e) => { manageKind = e.target.value; renderForm(w); };
      renderManage(c);
    } else if (tab === "techs") {
      // The tech-tree replica, scoped to THIS hour: research lands as a per-hour action committed
      // through the same path as every other editor action (commit → recordUndo → re-sim → render).
      const r = entryRow();
      renderTechTree(document.getElementById("edForm"), {
        techs: meta().techs || [],
        researched: new Set(r.techs || []),
        points: r.tech || 0,
        cost: c.techCost || 0,
        targetHour: hour,
        onResearch: (key) => commit({ type: "research", tech: key }),
        width: 680,
      });
    }
  }

  function tabFreeLandHint() {
    const free = remainingWallet().free; // barren land left AFTER this hour's queued rezones/builds
    const host = document.getElementById("edForm");
    const hint = el(`<div class="ed-landbar">${LAND_TYPES.map((l) => `<span class="lb ${free[l] < 0 ? "neg" : ""}"><b>${int(free[l])}</b> ${l}</span>`).join("")}</div>`);
    host.insertBefore(hint, host.querySelector(".ed-feedback"));
  }

  // Game-style rezone (mirrors the in-game Re-zone Land page): one row per land type with Owned %,
  // Barren, and remove/add inputs — all 7 types visible at once, no dropdowns. The remove/add
  // distribution (which must balance) is decomposed into the engine's {from,to,n} rezone actions for
  // this hour, replacing any rezones already queued here.
  function renderRezoneTable(c) {
    const host = document.getElementById("edForm");
    const r = entryRow();
    const free = r.freeLandByType || {};
    const landBy = r.landBy || {};
    const total = r.land || 1;
    const removes = {}, adds = {};
    for (const a of acts()) if (a.type === "rezone") { removes[a.from] = (removes[a.from] || 0) + (a.n | 0); adds[a.to] = (adds[a.to] || 0) + (a.n | 0); }
    const rows = LAND_TYPES.map((t) => {
      const pct = total ? Math.round((landBy[t] || 0) / total * 100) : 0;
      const home = t === homeLand() ? `<span class="rz-home">home</span>` : "";
      return `<tr>
        <td class="rz-type">${t}${home}</td>
        <td class="rz-num">${int(landBy[t] || 0)} <span class="rz-pct">${pct}%</span></td>
        <td class="rz-num">${int(free[t] || 0)}</td>
        <td class="rz-cell"><input class="rz-remove" type="text" inputmode="numeric" autocomplete="off" data-t="${t}" value="${removes[t] || ""}" placeholder="0" aria-label="remove barren ${t}"></td>
        <td class="rz-arrow">→</td>
        <td class="rz-cell"><input class="rz-add" type="text" inputmode="numeric" autocomplete="off" data-t="${t}" value="${adds[t] || ""}" placeholder="0" aria-label="add ${t}"></td>
      </tr>`;
    }).join("");
    host.innerHTML = `
      <table class="rz-table">
        <thead><tr><th>land type</th><th>owned</th><th>barren</th><th>remove</th><th></th><th>add to</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="rz-balance" id="rzBalance"></div>
      <div class="ed-note">${int(c.rezonePlat)} plat per barren acre · instant · the amount you remove must equal the amount you add</div>`;
    const gather = (cls) => { let s = 0; const m = {}; host.querySelectorAll(cls).forEach((i) => { const x = Math.max(0, Math.floor(+i.value || 0)); if (x > 0) m[i.dataset.t] = x; s += x; }); return { s, m }; };
    const balance = () => {
      const rem = gather(".rz-remove"), add = gather(".rz-add");
      const bal = document.getElementById("rzBalance");
      if (bal) {
        const cost = int(Math.max(rem.s, add.s) * c.rezonePlat);
        bal.innerHTML = rem.s === add.s
          ? (add.s > 0 ? `<span class="fb-ok">✓ ${int(add.s)} acres rezoned · ${cost} plat</span>` : `<span class="rz-dim">enter acres — barren of one type converts into another</span>`)
          : `<span class="fb-warn">⚠ removing ${int(rem.s)} ≠ adding ${int(add.s)} · balance them (${int(Math.abs(rem.s - add.s))} off)</span>`;
      }
      return { rem, add };
    };
    const apply = () => {
      const { rem, add } = balance();
      const rl = Object.entries(rem.m).map(([t, q]) => ({ t, q })), al = Object.entries(add.m).map(([t, q]) => ({ t, q }));
      const out = []; let i = 0, j = 0;
      while (i < rl.length && j < al.length) { // greedy-pair removes→adds into from→to conversions
        const n = Math.min(rl[i].q, al[j].q);
        if (n > 0 && rl[i].t !== al[j].t) out.push({ type: "rezone", from: rl[i].t, to: al[j].t, n });
        rl[i].q -= n; al[j].q -= n; if (rl[i].q === 0) i++; if (al[j].q === 0) j++;
      }
      deps.recordUndo("edit");
      plan().hours[hour - 1] = acts().filter((a) => a.type !== "rezone").concat(out);
      deps.recompute(hour).then(renderChrome);
    };
    host.querySelectorAll(".rz-remove,.rz-add").forEach((i) => {
      i.oninput = () => { const cl = i.value.replace(/[^0-9]/g, ""); if (cl !== i.value) i.value = cl; balance(); };
      i.onchange = apply;
    });
    balance();
  }

  // ───────── Castle improvements ("Imps") — one resource × improvement lane over the hour
  // window, plus standing auto-invest rules ("all gems → keep, h24–h49") that syncAutoInvest
  // expands into exact per-hour invest actions. The row contract carries exact race + tech
  // multipliers from Rust; mana is hero-gated and omitted. ─────────
  const impRuleAt = (h) => (plan().autoInvest || []).find((r) =>
    r.resource === improveResource && r.target === improveTarget && (r.from | 0) <= h && h <= (r.until | 0));
  // A new rule's end hour, RESOLVED at creation against the current action horizon. Storing a bare
  // OOP_HOUR (49) on a default 48-hour plan would sit outside the horizon: syncAutoInvest clamps to
  // the plan length, so the rule bar would advertise an hour it never reaches — and later extending
  // the post-OOP window would silently switch that hour on. Resolving now keeps the stored end hour
  // and the actual behavior identical, whatever happens to the horizon afterwards.
  const autoInvestUntil = () => Math.min(OOP_HOUR, plan().hours.length);
  function renderImprovements() {
    const host = document.getElementById("edForm");
    const wallet = remainingWallet();
    const resource = IMPROVEMENT_RESOURCES.find((item) => item.key === improveResource) || IMPROVEMENT_RESOURCES[0];
    improveResource = resource.key;
    if (!IMPROVEMENTS.some((i) => i.key === improveTarget)) improveTarget = "keep";
    const rules = plan().autoInvest || [];
    const hh = String(hour).padStart(2, "0");
    const resChips = IMPROVEMENT_RESOURCES.map((item) =>
      `<button type="button" class="bld-chip ${item.key === improveResource ? "on" : ""}" data-res="${item.key}">${item.key} <i class="chip-sub">${int(wallet[item.key] || 0)}</i></button>`).join("");
    const impChips = IMPROVEMENTS.map((imp) =>
      `<button type="button" class="bld-chip ${imp.key === improveTarget ? "on" : ""}" data-imp="${imp.key}" title="${esc(imp.effect)}">${imp.label}</button>`).join("");
    const ruleBars = rules.map((r, i) => `<div class="iv-rule">
        <span class="iv-bolt">⚡</span><span class="iv-cap">auto-invest all</span>
        <b class="iv-res">${esc(r.resource)}</b><span class="iv-arrow">→</span><b class="iv-tgt">${esc(r.target)}</b>
        <label class="iv-l">from h<input class="iv-h" type="text" inputmode="numeric" data-i="${i}" data-k="from" value="${r.from | 0}"></label>
        <label class="iv-l">until h<input class="iv-h" type="text" inputmode="numeric" data-i="${i}" data-k="until" value="${r.until | 0}"></label>
        ${(r.skip || []).length ? `<span class="iv-skip">${(r.skip || []).length} hr override</span>` : ""}
        <button type="button" class="iv-x" data-i="${i}" aria-label="remove rule">✕</button>
      </div>`).join("");
    // "Invest ALL of a resource" is exclusive: two rules on the same resource would both claim the
    // whole stock, the first consuming it and the rest silently investing nothing. So there is at
    // most ONE rule per resource — picking a different improvement RETARGETS it rather than
    // stacking a dead second rule.
    const resourceRule = rules.find((r) => r.resource === improveResource);
    const hasRule = !!resourceRule && resourceRule.target === improveTarget;
    const retarget = !!resourceRule && resourceRule.target !== improveTarget;
    const addLabel = retarget
      ? `⚡ retarget ${esc(improveResource)} → ${esc(improveTarget)} (replaces ${esc(resourceRule.target)})`
      : `⚡ auto-invest all ${esc(improveResource)} → ${esc(improveTarget)} from h${hh} until h${String(autoInvestUntil()).padStart(2, "0")}`;
    host.innerHTML = `
      <div class="bld-picker">
        <div class="bld-group"><span class="bld-gh">invest — pick a resource</span><div class="bld-chips ed-terrain">${resChips}</div></div>
        <div class="bld-group"><span class="bld-gh">into an improvement</span><div class="bld-chips ed-terrain">${impChips}</div></div>
      </div>
      <div class="iv-rules">${ruleBars}${hasRule ? "" : `<button type="button" class="iv-add" id="ivAdd">${addLabel}</button>`}</div>
      <div class="ed-hg" id="edHg"></div>`;
    const impMatch = (a) => a.type === "improve" && !a.auto && a.resource === improveResource;
    const manualAt = (h) => (plan().hours[h - 1] || []).filter(impMatch).reduce((s, a) => s + (((a.data || {})[improveTarget]) | 0), 0);
    function impWrite(h, v, raw) {
      const list = plan().hours[h - 1] || (plan().hours[h - 1] = []);
      const rule = impRuleAt(h);
      const cleared = raw == null || String(raw).trim() === "";
      // Strip this lane's key from EVERY matching action, not just the first: the cell's displayed
      // value sums them all (an imported or hand-edited plan may hold several same-resource invests
      // in one hour), so clearing only the first would leave a remainder and the write would read
      // back as an addition instead of a replacement.
      for (const a of list.filter(impMatch)) {
        const d = a.data || (a.data = {});
        delete d[improveTarget];
        a.amount = improveTotal(a);
      }
      for (let ix = list.length - 1; ix >= 0; ix--) if (impMatch(list[ix]) && improveTotal(list[ix]) <= 0) list.splice(ix, 1);
      if (rule) {
        rule.skip = (rule.skip || []).filter((x) => x !== h);
        if (v === 0 && !cleared) rule.skip.push(h); // typed 0 = override this hour; cleared = restore the rule
      }
      if (v > 0) {
        const again = list.find(impMatch);
        if (again) { again.data[improveTarget] = v; again.amount = improveTotal(again); }
        else list.push({ type: "improve", resource: improveResource, data: { [improveTarget]: v }, amount: v });
      }
    }
    const impLane = {
      key: `${improveResource}:${improveTarget}`, label: `${improveResource} → ${improveTarget}`, color: resource.color,
      read: manualAt,
      write: impWrite,
      autoAt: (h) => {
        const r = rowAt(h);
        const act = ((r && r.actions) || []).find((a) => a.type === "improve" && a.auto && a.all && a.resource === improveResource && (a.data || {})[improveTarget] != null);
        return act ? ((act.data || {})[improveTarget] | 0) : null;
      },
      zeroAt: (h) => { const r = impRuleAt(h); return !!(r && (r.skip || []).includes(h)); },
      maxAt: (h) => {
        const r = rowAt(h); if (!r || !r.costs) return { n: 0, why: "" };
        const spent = ((r.actions) || []).filter((a) => a.type === "improve" && a.resource === improveResource).reduce((s, a) => s + improveTotal(a), 0);
        return { n: Math.max(0, Math.floor(freshWallet(r)[improveResource] || 0) + spent), why: improveResource };
      },
    };
    const impStateCols = [
      SC[{ platinum: "plat", lumber: "lumber", ore: "ore", gems: "gems" }[improveResource]],
      { key: "pts", label: `${improveTarget} pts`, c: "--c-dp", get: (r) => (((r.improvements || {})[improveTarget]) || {}).points || 0 },
      { key: "pct", label: "bonus", c: "--c-dp", get: (r) => (((r.improvements || {})[improveTarget]) || {}).bonusPct || 0, fmt: (v) => `${(+v).toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}%` },
    ];
    const mountGrid = () => {
      remountWindow = () => mountGrid();
      mountHourGrid(document.getElementById("edHg"), windowOpts({
        lanes: [impLane], focusLane: impLane.key, stateCols: impStateCols,
      }));
    };
    mountGrid();
    host.querySelectorAll("[data-res]").forEach((b) => (b.onclick = () => { improveResource = b.dataset.res; renderImprovements(); }));
    host.querySelectorAll("[data-imp]").forEach((b) => (b.onclick = () => { improveTarget = b.dataset.imp; renderImprovements(); }));
    const add = host.querySelector("#ivAdd");
    if (add) add.onclick = () => {
      deps.recordUndo("edit");
      const p = plan(); p.autoInvest = p.autoInvest || [];
      if (retarget) { resourceRule.target = improveTarget; resourceRule.skip = []; } // one rule per resource
      else p.autoInvest.push({ resource: improveResource, target: improveTarget, from: hour, until: autoInvestUntil(), skip: [] });
      deps.recompute(hour).then(render);
    };
    host.querySelectorAll(".iv-x").forEach((b) => (b.onclick = () => {
      deps.recordUndo("edit");
      plan().autoInvest.splice(+b.dataset.i, 1);
      deps.recompute(hour).then(render);
    }));
    host.querySelectorAll(".iv-h").forEach((inp) => (inp.onchange = () => {
      deps.recordUndo("edit");
      const r = plan().autoInvest[+inp.dataset.i]; if (!r) return;
      r[inp.dataset.k] = Math.max(1, Math.floor(+inp.value || 0));
      deps.recompute(hour).then(render);
    }));
  }

  // ───────── Magic — one card per self-spell, no dropdown. "keep up" maintains the spell from this
  // hour through the plan (one cast + a recast every 12h on expiry); "cast once" is a single cast. ─────────
  function setKeepUp(key, on) {
    deps.recordUndo("edit");
    const p = plan();
    p.maintain = p.maintain || {};
    if (on) {
      p.maintain[key] = hour; // store intent only; recompute()'s syncMaintainedSpells derives + maintains the casts (and auto-extends if hours are later added)
    } else {
      delete p.maintain[key];
      const N = p.hours.length;
      for (let h = 1; h <= N; h++) { const l = p.hours[h - 1]; if (l && l.length) p.hours[h - 1] = l.filter((a) => !(a.type === "spell" && a.spell === key)); }
    }
    deps.recompute(hour).then(() => { renderChrome(); renderMagic(); });
  }
  function castSpellOnce(key) {
    deps.recordUndo("edit");
    (plan().hours[hour - 1] || (plan().hours[hour - 1] = [])).push({ type: "spell", spell: key });
    deps.recompute(hour).then(() => { renderChrome(); renderMagic(); });
  }
  function renderMagic() {
    const host = document.getElementById("edForm");
    const row = entryRow();
    const costs = (row.costs && row.costs.spell) || {};
    const active = new Map((row.spells || []).map((s) => [s.key, s.dur])); // active at THIS hour
    const have = remainingWallet().mana;
    const spells = (meta().spells || []).filter((sp) => costs[sp.key] != null); // protection-aware (OOP-only racials absent in protection)
    if (!spells.length) { host.innerHTML = `<div class="ed-empty">no self-spells castable ${hour < OOP_HOUR ? "in protection" : "here"}</div>`; return; }
    const hh = String(hour).padStart(2, "0");
    host.innerHTML = `<div class="sp-list">${spells.map((sp) => {
      const cost = costs[sp.key] || 0, up = active.has(sp.key), dur = active.get(sp.key) || 0;
      const kept = !!(plan().maintain && plan().maintain[sp.key]), afford = have >= cost;
      return `<div class="sp-card ${up ? "up" : ""}">
        <div class="sp-info">
          <div class="sp-name"><b>${esc(sp.name)}</b>${sp.invalidProtection ? ` <span class="sp-oop">✦ OOP</span>` : ""}${sp.desc ? ` <span class="sp-eff">${esc(sp.desc)}</span>` : ""}</div>
          <div class="sp-meta"><span class="sp-cost ${afford ? "" : "short"}">${int(cost)} mana</span><span class="sp-dot">·</span><span class="sp-status ${up ? "up" : ""}">${up ? `active ${dur}h` : "not active"}</span></div>
        </div>
        <div class="sp-actions">
          <button class="sp-keep ${kept ? "on" : ""}" data-k="${esc(sp.key)}" title="${kept ? "stop maintaining" : "maintain from hour " + hh + " through the plan"}">${kept ? "✓ keeping up" : "keep up"}</button>
          <button class="sp-once" data-k="${esc(sp.key)}">cast once @ ${hh}</button>
        </div>
      </div>`;
    }).join("")}</div>
    <div class="ed-note"><b>keep up</b> maintains the spell from hour ${hh} through the plan — a cast now plus a recast every 12h on expiry (no dropdown, no hand-recasting). <b>cast once</b> casts a single time. Mana cost scales with land; a cast that can't afford its mana is flagged on its hour.</div>`;
    host.querySelectorAll(".sp-keep").forEach((b) => (b.onclick = () => setKeepUp(b.dataset.k, !b.classList.contains("on"))));
    host.querySelectorAll(".sp-once").forEach((b) => (b.onclick = () => castSpellOnce(b.dataset.k)));
  }

  // ───────── Scenario events — isolated, post-OOP state mutations. An invasion
  // previews against the exact row after same-hour actions/spells, then queues
  // survivors, land, boats, and prestige through the engine's return system. ─────────
  function renderEvents() {
    const host = document.getElementById("edForm");
    if (hour < OOP_HOUR) {
      host.innerHTML = `<div class="event-lock"><span>◆</span><div><b>Events begin out of protection</b><p>Move to hour 49 or later to simulate an invasion or adjust prestige. Protection actions remain isolated and unchanged.</p><button type="button" id="eventToOop">go to hour 49 ▸</button></div></div>`;
      host.querySelector("#eventToOop").onclick = () => { open(OOP_HOUR); deps.onNav && deps.onNav(OOP_HOUR); };
      return;
    }
    if (hour > MAX_EVENT_HOUR) {
      host.innerHTML = `<div class="event-lock"><span>◆</span><div><b>Return timeline</b><p>New events can be scheduled through hour ${MAX_EVENT_HOUR}. These later rows are retained so you can inspect the final 12-hour land and army returns.</p><button type="button" id="eventToLast">go to hour ${MAX_EVENT_HOUR} ▸</button></div></div>`;
      host.querySelector("#eventToLast").onclick = () => { open(MAX_EVENT_HOUR); deps.onNav && deps.onNav(MAX_EVENT_HOUR); };
      return;
    }

    const row = entryRow();
    const current = editingEventId ? (plan().events || []).find((event) => event.id === editingEventId) : null;
    if (current) eventKind = current.type === "prestige" ? "prestige" : "invasion";
    const choices = [["invasion", "Invasion", "event"], ["prestige", "Prestige", "event"]];
    if (row.treasureHunt) choices.push(["treasure_hunt", "Treasure hunt", "event"]);
    else if (eventKind === "treasure_hunt") eventKind = "invasion";
    const switcher = dirSwitch(eventKind, choices);
    const editBar = current ? `<div class="event-editbar"><span>editing saved event</span><button type="button" id="eventCancelEdit">cancel</button></div>` : "";

    if (eventKind === "treasure_hunt") {
      const { canSend, day, estimate, returnHour } = row.treasureHunt;
      const departed = acts().some((a) => a.type === "treasure_hunt");
      const finds = (items) => Object.entries(items).map(([rarity, count]) => `${int(count)} ${esc(rarity)}`).join(", ") || "none";
      const status = returnHour ? `At sea until hour ${int(returnHour)}.`
        : day < 4 ? `Today is day ${int(day)}. Hunts start on day 4.`
        : !canSend ? "A hunt needs at least one whole treasure ship." : `Returns at hour ${hour + 12}.`;
      host.innerHTML = `${switcher}
        <div class="event-hero"><span class="event-glyph">◇</span><div><b>Treasure hunt</b><p>Send all whole treasure ships on one 12-hour expedition. Factories can ready more while the fleet is away.</p></div></div>
        <div class="event-preview">
          <b>${status}</b>
          <div class="event-return">${int(estimate.ships)} ships ${departed ? "sent" : "ready"}</div>
          ${(canSend || departed) && estimate.value != null ? `
          <div class="event-return">Base value · ${int(estimate.value)} platinum</div>
          <div class="event-return">Maps · ${finds(estimate.maps)} &nbsp; Relics · ${finds(estimate.relics)}</div>
          <div class="event-return">Remaining value for resources · ${int(estimate.leftover)}</div>` : ""}
        </div>
        <button class="ed-add event-add" id="huntAdd" type="button" ${canSend ? "" : "disabled"}>send treasure hunt</button>
        <div class="ed-note event-scope">${estimate.value == null ? "Open the desktop app to preview the haul. " : ""}The estimate excludes random upgrades. The simulation credits no random loot.</div>`;
      wireEventSwitch();
      const add = host.querySelector("#huntAdd");
      add.onclick = () => { add.disabled = true; commit({ type: "treasure_hunt" }); };
      return;
    }

    if (eventKind === "prestige") {
      const amount = current && current.type === "prestige" ? (current.amount | 0) : 0;
      host.innerHTML = `${switcher}${editBar}
        <div class="event-hero"><span class="event-glyph">◇</span><div><b>Prestige adjustment</b><p>Add or remove prestige immediately at hour ${String(hour).padStart(2, "0")}.</p></div></div>
        <div class="ed-grid1"><label class="ed-field"><span>prestige change (+ / −)</span><input id="evPrestigeAmount" type="number" inputmode="numeric" value="${amount}"></label></div>
        <div class="event-preview" id="eventPreview"><span class="event-muted">Enter a non-zero amount.</span></div>
        <button class="ed-add event-add" id="eventAdd" disabled>${current ? "save prestige event" : "add prestige event"}</button>
        <div class="ed-note event-scope">Scenario-only and undoable. This does not alter protection actions or charge any resource.</div>`;
      wireEventSwitch(); wireEventCancel();
      const input = host.querySelector("#evPrestigeAmount"), add = host.querySelector("#eventAdd"), preview = host.querySelector("#eventPreview");
      let valid = false, serial = 0;
      const refresh = async () => {
        const amount = Math.trunc(+input.value || 0); valid = false; add.disabled = true;
        if (!amount) { preview.innerHTML = `<span class="event-muted">Enter a non-zero amount.</span>`; return; }
        const draft = { type: "prestige", id: (current && current.id) || newEventId(), hour, amount };
        const mine = ++serial;
        preview.innerHTML = `<span class="event-loading">checking hour ${String(hour).padStart(2, "0")}…</span>`;
        try {
          const result = await deps.previewEvent(draft);
          if (mine !== serial) return;
          const next = (result.row && result.row.prestige) ?? ((row.prestige || 0) + amount);
          preview.innerHTML = `<span class="fb-ok">✓ ${int(row.prestige || 0)} → <b>${int(next)} prestige</b> · immediate</span>`;
          valid = true; add.disabled = false; add.onclick = () => valid && commitEvent(draft);
        } catch (error) {
          if (mine !== serial) return;
          preview.innerHTML = `<span class="fb-bad">✕ ${esc(error && error.message ? error.message : error)}</span>`;
        }
      };
      input.oninput = refresh; refresh();
      return;
    }

    const inv = current && current.type === "invasion" ? current : null;
    const targetLand = inv ? inv.targetLand : Math.max(1, Math.round((row.land || 1) * 0.75));
    const targetDp = inv ? inv.targetDp : Math.max(0, Math.round((row.trainedOpModded || 0) * 0.72));
    const sent = inv && Array.isArray(inv.sent) ? inv.sent : [0, 0, 0, 0];
    const landBy = inv && inv.landByType ? inv.landByType : balancedLand(0);
    const landTotal = LAND_TYPES.reduce((sum, land) => sum + (landBy[land] | 0), 0);
    const overrideOn = !!(inv && Array.isArray(inv.casualtiesOverride));
    const override = overrideOn ? inv.casualtiesOverride : [0, 0, 0, 0];
    const units = (meta().units || []).slice(0, 4).map((unit, idx) => ({
      ...unit,
      offense: (row.unitOffense || [])[idx] ?? unit.offense,
      needBoat: (row.unitNeedBoat || [])[idx] ?? unit.needBoat,
      returnHours: (row.unitReturnHours || [])[idx] ?? unit.returnHours,
    }));
    const military = row.military || {};
    const boatCapacity = row.boatCapacity ?? meta().boatCapacity ?? 30;
    const needsBoat = (unit, idx) => {
      const live = Array.isArray(row.unitNeedsBoat) ? row.unitNeedsBoat[idx] : undefined;
      return typeof live === "boolean" ? live : unit.needBoat !== false;
    };
    const showWarships = row.constructibleBuildings.includes("shipyard") || row.warships > 0 || inv?.warships;
    const readyWarships = Math.floor(Math.round((row.warships || 0) * 1e10) / 1e10) + (inv?.warships || 0);
    const activeSpells = (row.spells || []).map((spell) => (meta().spells || []).find((item) => item.key === spell.key)?.name || spell.key.replace(/_/g, " "));

    host.innerHTML = `${switcher}${editBar}
      <div class="event-hero"><span class="event-glyph">◆</span><div><b>Simulate invasion</b><p>The preview uses the army, spells and techs available at this hour.</p></div></div>
      <div class="event-section">
        <div class="event-section-head"><span>1 · target & army</span><span>${int(Math.floor(row.boats || 0))} boats · ${int(boatCapacity)} capacity</span></div>
        <div class="ed-grid2">
          ${numField("evTargetLand", "target land", targetLand, "--c-land")}
          ${numField("evTargetDp", "target DP", targetDp, "--c-dp")}
        </div>
        ${showWarships ? `<div class="ed-grid1">${numField("evWarships", `warships · ${int(readyWarships)} ready · +2% OP per 1% of land, up to 40%`, inv?.warships || 0, "--c-land")}</div>` : ""}
        <div class="event-units">${units.map((unit, idx) => `<label class="event-unit">
          <span><b>${esc(unit.name)}</b><small>${unit.offense || 0}o/${unit.defense || 0}d · ${unit.returnHours || 12}h return${needsBoat(unit, idx) ? "" : " · no boat"}</small></span>
          <input class="ev-sent" id="evSent${idx + 1}" type="number" min="0" inputmode="numeric" value="${sent[idx] | 0}" aria-label="${esc(unit.name)} sent">
          <em>${int(military["u" + (idx + 1)] || 0)} home</em>
        </label>`).join("")}</div>
        <button class="event-fill" id="eventFillArmy" type="button">fill strongest boat-capped offense</button>
        <div class="ed-note">Requires 80 morale, minimum home defense on day 1, 40% at home and a 5:4 OP ceiling. Research assumes a fresh target.</div>
      </div>

      <div class="event-section">
        <div class="event-section-head"><span>2 · conquered land</span><div class="event-land-actions"><button class="event-balance" id="eventFormula" type="button">use invasion formula</button><button class="event-balance" id="eventBalance" type="button">balance all 7</button></div></div>
        <div class="ed-grid2 event-land-total">${numField("evLandTotal", "acres gained", landTotal, "--c-land")}${numField("evInvPrestige", "prestige gained", inv ? inv.prestige || 0 : 0, "--c-plat")}</div>
        <div class="event-land-grid">${LAND_TYPES.map((land) => `<label><span>${land}</span><input class="ev-land" data-land="${land}" type="number" min="0" inputmode="numeric" value="${landBy[land] | 0}"></label>`).join("")}</div>
        <div class="ed-note" id="eventLandNote">${inv ? "Saved land mix shown. Use the invasion formula to recalculate it from the current sizes." : "Calculating the default gain from the current dominion and target sizes…"} Land costs no exploration resources and always arrives at <b>H${hour + 12}</b>.</div>
      </div>

      <div class="event-section casualty-section">
        <div class="event-section-head"><span>3 · casualties</span><label class="event-check"><input id="evOverrideOn" type="checkbox" ${overrideOn ? "checked" : ""}> manually override</label></div>
        <div class="casualty-grid">${units.map((unit, idx) => `<div class="casualty-cell"><span>${esc(unit.name)}</span><b id="evCalc${idx + 1}">—</b><input class="ev-casualty" id="evCas${idx + 1}" type="number" min="0" inputmode="numeric" value="${override[idx] | 0}" aria-label="${esc(unit.name)} casualty override" ${overrideOn ? "" : "hidden"}></div>`).join("")}</div>
        <div class="ed-note">Deaths are permanent and do <b>not</b> become draftees. They free total-pop space immediately; converted troops occupy population, and all returners stay in population and food use while away.</div>
      </div>

      <div class="event-preview" id="eventPreview"><span class="event-muted">Enter an army to calculate the hit.</span></div>
      <button class="ed-add event-add" id="eventAdd" disabled>${inv ? "save invasion event" : "add invasion event"}</button>
      <div class="ed-note event-scope">Active now: ${activeSpells.length ? activeSpells.map(esc).join(" · ") : "no spells"} · researched tech modifiers apply automatically.</div>`;

    wireEventSwitch(); wireEventCancel();
    const balanceButton = host.querySelector("#eventBalance"), formulaButton = host.querySelector("#eventFormula");
    const totalInput = host.querySelector("#evLandTotal"), targetInput = host.querySelector("#evTargetLand");
    const landNote = host.querySelector("#eventLandNote");
    const landInputs = [...host.querySelectorAll(".ev-land")];
    let landAuto = !inv, landFormulaSerial = 0;
    const distribute = () => {
      const split = balancedLand(Math.max(0, Math.trunc(+totalInput.value || 0)));
      for (const input of landInputs) input.value = split[input.dataset.land];
    };
    const sumLand = () => LAND_TYPES.reduce((sum, land) => sum + Math.max(0, Math.trunc(+(host.querySelector(`[data-land="${land}"]`).value) || 0)), 0);
    balanceButton.onclick = () => { distribute(); schedulePreview(); };
    totalInput.oninput = () => {
      landAuto = false; distribute();
      landNote.innerHTML = `Manual land override. Use the invasion formula to restore the size-based default. Land arrives at <b>H${hour + 12}</b>.`;
      schedulePreview();
    };
    for (const input of landInputs) input.oninput = () => {
      landAuto = false; totalInput.value = String(sumLand());
      landNote.innerHTML = `Manual land mix. Use the invasion formula to restore the size-based default. Land arrives at <b>H${hour + 12}</b>.`;
      schedulePreview();
    };
    async function recalculateLand() {
      const target = Math.max(0, Math.trunc(+targetInput.value || 0));
      const mine = ++landFormulaSerial;
      formulaButton.disabled = true;
      landNote.textContent = `Calculating the invasion gain for ${int(row.land)} acres against ${int(target)} acres…`;
      try {
        const result = await deps.invasionLandGain(Math.max(1, Math.trunc(row.land || 0)), target);
        if (mine !== landFormulaSerial || !totalInput.isConnected) return;
        totalInput.value = String(result.gained);
        distribute(); landAuto = true;
        landNote.innerHTML = `<b>${int(result.gained)} gained</b> at ${Number(result.rangePct).toFixed(1)}% range: ${int(result.conquered)} conquered + ${int(result.generated)} generated. Balanced across all seven types by default; edit any value to override. Land arrives at <b>H${hour + 12}</b>.`;
        schedulePreview();
      } catch (error) {
        if (mine !== landFormulaSerial || !totalInput.isConnected) return;
        landNote.innerHTML = `<span class="fb-bad">${esc(error && error.message ? error.message : error)}</span> Land arrives at <b>H${hour + 12}</b>.`;
        schedulePreview();
      } finally {
        if (mine === landFormulaSerial && formulaButton.isConnected) formulaButton.disabled = false;
      }
    }
    formulaButton.onclick = () => { landAuto = true; recalculateLand(); };
    targetInput.oninput = () => { if (landAuto) recalculateLand(); else schedulePreview(); };

    const overrideToggle = host.querySelector("#evOverrideOn");
    const casualtyInputs = [...host.querySelectorAll(".ev-casualty")];
    const syncOverride = () => casualtyInputs.forEach((input) => { input.hidden = !overrideToggle.checked; });
    overrideToggle.onchange = () => {
      syncOverride();
      if (overrideToggle.checked) casualtyInputs.forEach((input, idx) => { if (!(+input.value > 0)) input.value = host.querySelector(`#evCalc${idx + 1}`).dataset.raw || "0"; });
      schedulePreview();
    };
    syncOverride();

    host.querySelector("#eventFillArmy").onclick = () => {
      let seats = Math.floor(row.boats || 0) * boatCapacity;
      const ranked = units.map((unit, idx) => ({ unit, idx })).sort((a, b) => (b.unit.offense || 0) - (a.unit.offense || 0));
      for (const { unit, idx } of ranked) {
        const available = military["u" + (idx + 1)] || 0;
        const boatRequired = needsBoat(unit, idx);
        const take = (unit.offense || 0) <= 0 ? 0 : (boatRequired ? Math.min(available, seats) : available);
        host.querySelector(`#evSent${idx + 1}`).value = String(take);
        if (boatRequired) seats -= take;
      }
      schedulePreview();
    };

    let timer = null, lastDraft = null;
    const collect = () => {
      const draft = {
        type: "invasion", id: (inv && inv.id) || newEventId(), hour,
        targetLand: Math.max(0, Math.trunc(+(host.querySelector("#evTargetLand").value) || 0)),
        targetDp: Math.max(0, +(host.querySelector("#evTargetDp").value) || 0),
        warships: Math.max(0, Math.trunc(+host.querySelector("#evWarships")?.value || 0)),
        sent: [1, 2, 3, 4].map((slot) => Math.max(0, Math.trunc(+(host.querySelector(`#evSent${slot}`).value) || 0))),
        landByType: Object.fromEntries(LAND_TYPES.map((land) => [land, Math.max(0, Math.trunc(+(host.querySelector(`[data-land="${land}"]`).value) || 0))])),
        prestige: Math.max(0, Math.trunc(+(host.querySelector("#evInvPrestige").value) || 0)),
      };
      if (overrideToggle.checked) draft.casualtiesOverride = [1, 2, 3, 4].map((slot) => Math.max(0, Math.trunc(+(host.querySelector(`#evCas${slot}`).value) || 0)));
      return draft;
    };
    const add = host.querySelector("#eventAdd"), preview = host.querySelector("#eventPreview");
    async function runPreview() {
      const draft = collect(), mine = ++previewSerial;
      lastDraft = null; add.disabled = true;
      if (!draft.sent.some((count) => count > 0)) { preview.innerHTML = `<span class="event-muted">Enter an army to calculate the hit.</span>`; return; }
      preview.innerHTML = `<span class="event-loading">calculating casualties from the exact hour-${String(hour).padStart(2, "0")} state…</span>`;
      try {
        const result = await deps.previewEvent(draft);
        if (mine !== previewSerial) return;
        const out = result.outcome;
        (out.calculatedCasualties || []).forEach((count, idx) => {
          const cell = host.querySelector(`#evCalc${idx + 1}`); if (!cell) return;
          cell.textContent = int(count); cell.dataset.raw = String(count);
        });
        const casualtyTotal = (out.casualties || []).reduce((sum, count) => sum + count, 0);
        const convertedTotal = (out.converted || []).reduce((sum, count) => sum + count, 0);
        const returnGroups = new Map();
        (out.survivors || []).forEach((count, idx) => {
          const returning = count + ((out.converted || [])[idx] || 0);
          if (returning > 0) { const ret = out.returnHours[idx]; returnGroups.set(ret, (returnGroups.get(ret) || 0) + returning); }
        });
        const returns = [...returnGroups.entries()].sort((a, b) => a[0] - b[0]).map(([ret, count]) => `${int(count)} troops H${hour + ret}`).join(" · ");
        const landArrival = out.landReturnHour ? `${int(out.landTotal)} acres at H${out.landReturnHour}` : `${int(out.landTotal)} acres`;
        const popText = out.populationFreed >= 0
          ? `${int(out.populationFreed)} net pop space freed now`
          : `${int(-out.populationFreed)} net pop added now`;
        const effects = (out.appliedEffects || []).map((key) => (meta().spells || []).find((spell) => spell.key === key)?.name || key.replace(/_/g, " "));
        preview.innerHTML = `<div class="event-ok-head"><span>✓ successful simulation</span><b>${int(out.op)} OP &gt; ${int(out.targetDp)} DP</b></div>
          <div class="event-metrics"><span><b>${int(casualtyTotal)}</b> casualties</span><span><b>${popText}</b></span><span><b>${landArrival}</b></span></div>
          <div class="event-return">${out.warshipsSent ? `${int(out.warshipsSent)} warships · ` : ""}${convertedTotal > 0 ? `${int(convertedTotal)} converted · ` : ""}${returns || "no troop survivors"}${out.researchPoints ? ` · ${int(out.researchPoints)} research H${int(out.researchReturnHour)}` : ""}${out.prestigeReturnHour ? ` · ${int(out.prestige)} prestige H${out.prestigeReturnHour}` : ""}${effects.length ? ` · applies ${effects.map(esc).join(", ")}` : ""}</div>`;
        lastDraft = draft; add.disabled = false; add.onclick = () => lastDraft && commitEvent(lastDraft);
      } catch (error) {
        if (mine !== previewSerial) return;
        preview.innerHTML = `<span class="fb-bad">✕ ${esc(error && error.message ? error.message : error)}</span>`;
      }
    }
    function schedulePreview() { clearTimeout(timer); timer = setTimeout(runPreview, 120); }
    host.querySelectorAll("input").forEach((input) => {
      if (!input.classList.contains("ev-land") && input !== totalInput && input !== targetInput && input !== overrideToggle) input.oninput = schedulePreview;
    });
    if (inv) runPreview(); else recalculateLand();
  }

  function balancedLand(total) {
    const amount = Math.max(0, Math.trunc(total || 0));
    const base = Math.floor(amount / LAND_TYPES.length), remainder = amount % LAND_TYPES.length;
    return Object.fromEntries(LAND_TYPES.map((land, index) => [land, base + (index < remainder ? 1 : 0)]));
  }
  function wireEventSwitch() {
    document.querySelectorAll("#edForm .ed-switch .ed-sw").forEach((button) => {
      button.onclick = () => {
        eventKind = button.dataset.dir;
        if (editingEventId) editingEventId = null;
        renderForm(remainingWallet());
      };
    });
  }
  function wireEventCancel() {
    const button = document.getElementById("eventCancelEdit");
    if (button) button.onclick = () => { editingEventId = null; renderForm(remainingWallet()); };
  }

  function renderManage(c) {
    const body = document.getElementById("manageBody");
    const r = entryRow();
    if (manageKind === "draft_rate") {
      body.innerHTML = `<div class="ed-grid1">${numField("p1", "draft rate %", r.draftRate || 90)}</div><div class="ed-note">draftees grow 1%/hr of peasants while military %% &lt; draft rate</div><div class="ed-feedback" id="edFb"></div><button class="ed-add" id="edAdd">set draft rate</button>`;
      wireManageAdd(() => ({ type: "draft_rate", rate: Math.max(0, Math.min(100, vn("p1"))) }));
    } else if (manageKind === "hero") {
      renderHero(body, meta().heroes, r.heroOptions, commit);
    } else if (manageKind === "research") {
      const techs = (meta().techs || []).filter((t) => !(r.techs || []).includes(t.key));
      body.innerHTML = techs.length
        ? `<div class="ed-grid1">${selField("p1", "tech", techs.map((t) => `<option value="${t.key}">${t.name || t.key}</option>`).join(""))}</div><div class="ed-note">costs ${int(c.techCost)} tech points · prerequisites enforced by the engine</div><div class="ed-feedback" id="edFb"></div><button class="ed-add" id="edAdd">research</button>`
        : `<div class="ed-empty">no techs available here${(meta().techs || []).length ? " (all researched)" : " — research is modeled by the engine backend, not the preview"}</div>`;
      if (techs.length) wireManageAdd(() => ({ type: "research", tech: v("p1") }));
    }
  }
  function wireManageAdd(collect, qtyField, noteFn) {
    const fb = document.getElementById("edFb"), add = document.getElementById("edAdd");
    if (!add) return;
    const refresh = () => {
      const a = collect(); if (!a) { add.disabled = true; return; }
      if (qtyField) {
        const m = maxDetailed(remainingWallet(), a);
        const mb = document.getElementById("edMax"), mw = document.getElementById("edMaxWhy");
        if (mb) { mb.textContent = int(m.n); mw.textContent = m.why ? `· limited by ${m.why}` : ""; mb.onclick = () => { const f = document.getElementById(qtyField); if (f) { f.value = String(m.n); refresh(); } }; }
      }
      const reason = applyOne(remainingWallet(), a, true);
      add.disabled = !!reason;
      let hint = ""; if (qtyField && reason) { const m = maxDetailed(remainingWallet(), a); if (m.n > 0) hint = ` · max ${int(m.n)}`; }
      fb.innerHTML = reason ? `<span class="fb-bad">✕ ${reason}${hint}</span>` : `<span class="fb-ok">✓ ${noteFn ? noteFn(a) : "ok"}</span>`;
    };
    document.querySelectorAll("#manageBody input,#manageBody select").forEach((i) => { i.oninput = refresh; i.onchange = refresh; });
    add.onclick = () => { const a = collect(); if (a && !applyOne(remainingWallet(), a, true)) commit(a); };
    refresh();
  }

  return { open, close, rerender, isOpen: () => !root.hidden, get hour() { return hour; }, stepHour: (d) => { if (root.hidden) return; open(hour + d); deps.onNav && deps.onNav(hour); } };
}

export function actLabel(a, meta) {
  if (a.type === "construct") return `build <b>${int(a.n)}</b> ${a.building.replace(/_/g, " ")}`;
  if (a.type === "rezone") return `rezone <b>${int(a.n)}</b> ${a.from}→${a.to}`;
  if (a.type === "explore") return `explore <b>${int(a.n)}</b>${a.land ? " " + a.land : ""}`;
  if (a.type === "train") return `train <b>${int(a.n)}</b> ${typeof a.slot === "string" ? a.slot : "slot " + a.slot}`;
  if (a.type === "spell") return `cast <b>${(a.spell || "").replace(/_/g, " ")}</b>`;
  if (a.type === "bank") return `bank <b>${int(a.amount)}</b> ${(a.source || "").replace("resource_", "")}→${(a.target || "").replace("resource_", "")}`;
  if (a.type === "destroy") return `destroy <b>${int(a.n)}</b> ${a.building.replace(/_/g, " ")}`;
  if (a.type === "release") return `release <b>${int(a.n)}</b> ${a.unit === "draftees" ? "draftees" : "slot " + a.slot}`;
  if (a.type === "draft_rate") return `draft rate → <b>${a.rate}%</b>`;
  if (a.type === "improve") return `invest <b>${int(improveTotal(a))}</b> ${a.resource} → ${improveTargets(a) || "castle improvements"}`;
  if (a.type === "research") {
    const t = meta && (meta.techs || []).find((x) => x.key === a.tech);
    return `research <b>${t ? t.name : (a.tech || "").replace(/_/g, " ")}</b>`;
  }
  if (a.type === "claim_platinum") return "claim platinum bonus";
  if (a.type === "claim_land") return "claim land bonus";
  if (a.type === "treasure_hunt") return "treasure hunt";
  return a.type;
}

// Per-hour platinum SPEND breakdown, reusing the row's own cost table. Row H = A_H, so out[H]
// is hour H's spends priced at this row's (post-instant-action) costs. Returns, per hour h:
//   sinks: platinum consumed by each true sink (explore/construct/rezone/train/improve)
//   claim: daily-platinum bonus inflow (peasants×4)
//   bankIn/bankOut: platinum gained from / spent on bank exchanges
// Production is NOT recovered here anymore: rows are post-action, so hour h's production is
// simply r.platPerHr (the engine applies production at the post-action state, landing in row
// h+1) — app.js reads it directly. This function feeds only the spend/claim/bank breakdown for
// the platinum-ledger summary + the cumulative-spent curve.
export function platinumFlow(trace) {
  const rows = trace.rows || [];
  const zero = () => ({ sinks: { explore: 0, construct: 0, rezone: 0, train: 0, improve: 0 }, claim: 0, bankIn: 0, bankOut: 0 });
  const out = [];
  for (let h = 0; h < rows.length; h++) {
    const f = zero();
    const acts = (rows[h] && rows[h].actions) || []; // hour h's actions ride on row h
    const c = rows[h] && rows[h].costs;
    // daily-platinum claim pays peasants×4 at the ENTERING peasant count (enter.peasants),
    // which the engine stamps on the row; fall back to the displayed (post-action) peasants.
    const peas = (rows[h] && ((rows[h].enter && rows[h].enter.peasants) ?? rows[h].peasants)) || 0;
    if (c) {
      const constructCount = acts.filter((a) => a.type === "construct").reduce((sum, a) => sum + (a.n | 0), 0);
      const enteringDiscounted = ((rows[h].enter || {}).discountedLand ?? rows[h].discountedLand ?? 0);
      f.sinks.construct = constructionCost(c, enteringDiscounted, constructCount, "platinum");
    }
    if (c) for (const a of acts) {
      const n = a.n | 0;
      switch (a.type) {
        case "explore": f.sinks.explore += n * c.explorePlat; break;
        case "construct": break;
        case "rezone": f.sinks.rezone += n * c.rezonePlat; break;
        case "train": { const t = c.train[a.slot] || {}; f.sinks.train += n * (t.platinum || 0); break; }
        case "improve": if (a.resource === "platinum") f.sinks.improve += improveTotal(a); break;
        case "bank": {
          const src = (a.source || "").replace("resource_", ""), tgt = (a.target || "").replace("resource_", ""), amt = a.amount | 0;
          if (src === "platinum") f.bankOut += amt;
          if (tgt === "platinum") f.bankIn += Math.floor(amt * (BANK_SELL[src] || 0) * (BANK_BUY[tgt] || 0));
          break;
        }
        case "claim_platinum": f.claim += peas * 4; break;
      }
    }
    out.push(f);
  }
  return out;
}

// Scan the trace for hours that OVERSPEND. Each row is the POST-instant-action state A_H, and
// the engine never clamps the soft actions under protection — it lets the spend ride into the
// negative — so an overspent hour is simply one whose A_H drives a spendable resource or a
// barren-land type negative. We read that straight off the engine row (the single source of
// truth) instead of re-deriving it in JS: A_H = (entering wallet) − (this hour's spends), so
// a negative means you spent more this tick than you had ENTERING it (this hour's production
// only lands next tick, so it can't fund this hour's actions). The row's own red figures show
// the detail; this just collects the hour + the first offending resource for the top-bar flag.
// (Extra args are ignored — kept so older call sites don't break.)
export function scanFeasibility(trace) {
  const bad = [];
  const rows = (trace && trace.rows) || [];
  for (let h = 1; h < rows.length; h++) {
    const r = rows[h];
    if (!r) continue;
    const reason = rowOverspend(r) || spellShortfall(r);
    if (reason) bad.push({ hour: r.hour, reason });
  }
  return bad;
}
// Desktop traces include the actual charge, even for spells at the OOP boundary.
function spellShortfall(r) {
  if (r.spellCasts) {
    const failed = r.spellCasts.find((cast) => !cast.charged);
    if (!failed) return null;
    const name = failed.spell.replace(/_/g, " ");
    return failed.mana < failed.cost
      ? `${name} won't cast — needs ${int(failed.cost)} mana, have ${int(failed.mana)}`
      : `${name} didn't cast. Check active spells, wizard strength and spell availability.`;
  }
  // Browser preview and older traces carry only the entering balance.
  const acts = r.actions || [];
  if (!acts.some((a) => a.type === "spell")) return null;
  const costs = (r.costs && r.costs.spell) || {};
  let mana = (r.enter && r.enter.mana != null) ? r.enter.mana : (r.mana || 0);
  for (const a of acts) {
    if (a.type !== "spell") continue;
    const cost = costs[a.spell] || 0;
    if (mana < cost) return `${(a.spell || "").replace(/_/g, " ")} won't cast — needs ${int(cost)} mana, have ${int(mana)}`;
    mana -= cost;
  }
  return null;
}

// Maintained self-spells ("keep up"): plan.maintain maps spellKey → the hour the user started keeping
// it up. The casts are DERIVED here (every recompute, before simulate) so they always cover the
// CURRENT plan length — extend the sim and the recast pattern re-derives into the new hours instead of
// the spell silently dropping off; shrink it and the surplus casts fall away. Spells NOT in maintain
// (one-off "cast once", or older saved builds) are left untouched.
export function syncMaintainedSpells(plan) {
  const m = plan && plan.maintain;
  if (!m || !Array.isArray(plan.hours)) return;
  const N = plan.hours.length;
  for (const key of Object.keys(m)) {
    const from = m[key] | 0;
    for (let h = 1; h <= N; h++) { const l = plan.hours[h - 1]; if (l && l.length) plan.hours[h - 1] = l.filter((a) => !(a.type === "spell" && a.spell === key)); }
    if (from >= 1) for (let h = from; h <= N; h += 12) (plan.hours[h - 1] || (plan.hours[h - 1] = [])).push({ type: "spell", spell: key });
  }
}

// Auto-invest rules: plan.autoInvest = [{resource, target, from, until, skip:[hours]}] — a standing
// "invest the resource's whole remaining stock into one improvement" policy. Like maintained spells,
// the per-hour actions are DERIVED here on every recompute: stripped and re-laid so they always
// track the current rules, plan length, and manual overrides. A manual improve action of the same
// resource wins its hour; hours in `skip` are explicit zero overrides. The derived action carries
// all:true — the engine resolves the exact invested amount from the live stock at execution, and
// the row echo reports it — and auto:true so this sync owns it. Derived invests are appended LAST
// in the hour, after the user's own actions, so banking/spending that hour is respected.
export function syncAutoInvest(plan) {
  if (!plan || !Array.isArray(plan.hours)) return;
  const N = plan.hours.length;
  for (let h = 1; h <= N; h++) { const l = plan.hours[h - 1]; if (l && l.length) plan.hours[h - 1] = l.filter((a) => !(a.type === "improve" && a.auto)); }
  for (const r of (Array.isArray(plan.autoInvest) ? plan.autoInvest : [])) {
    const from = Math.max(1, r.from | 0), until = Math.min(N, r.until | 0);
    const skip = new Set((r.skip || []).map(Number));
    for (let h = from; h <= until; h++) {
      if (skip.has(h)) continue;
      const list = plan.hours[h - 1] || (plan.hours[h - 1] = []);
      if (list.some((a) => a.type === "improve" && !a.auto && a.resource === r.resource)) continue;
      list.push({ type: "improve", resource: r.resource, data: { [r.target]: 0 }, amount: 0, all: true, auto: true });
    }
  }
}
// First spendable resource / barren land type the row drives negative, as a short label.
function rowOverspend(r) {
  for (const [name, v] of [["platinum", r.platinum], ["lumber", r.lumber], ["ore", r.ore], ["boats", r.boats], ["draftees", r.draftees]]) {
    if ((v ?? 0) < 0) return `overspent ${name} by ${int(-v)}`;
  }
  const free = r.freeLandByType || {};
  for (const lt of LAND_TYPES) if ((free[lt] ?? 0) < 0) return `overspent ${lt} land by ${int(-free[lt])}`;
  return null;
}
