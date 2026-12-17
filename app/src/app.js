import { initAppearance } from "./appearance.js";
import { prepareSeason, samePerks } from "./season.js";
import { engine } from "./bridge.js";
import { previewRaceChange } from "./race.js";
import { Spine } from "./spine.js";
import { Charts } from "./charts.js";
import { createEditor, scanFeasibility, platinumFlow, syncMaintainedSpells, syncAutoInvest } from "./editor.js";
import { createSaves } from "./saves.js";
import { buildLog, downloadLog } from "./log.js";

/* ───────── domain vocab ───────── */
const LANDS = ["plain", "swamp", "hill", "mountain", "forest", "cavern", "water"];

// Timeline horizon. Protection is hours 1..48; hour 49 is OUT OF PROTECTION (the headline);
// hours 50.. are the optional post-OOP planning window. The plan
// stores `hours` of length = protection + post-OOP. BY DEFAULT there's NO post-OOP window
// (DEFAULT_POST_OOP_HOURS = 0) — the timeline runs through hour 49 (49 ticks incl. OOP) and stops;
// the OOP row always shows because the adapter surfaces the OOP state whether or not a post-OOP
// window exists. The topbar `#postOopInput` is opt-in "extend up to X", from 0 to MAX_POST_OOP_HOURS
// (480 ≈ 20 days). Explicit invasions/prestige changes live in `plan.events`; event return queues
// automatically extend the replay far enough to show their arrivals. Nothing in calc/tick reads protection_ticks_remaining
// (which marches negative post-OOP), the daily-bonus reset keeps firing every 24h via
// `remaining % 24 == 0`, and the spine/charts/ledger are data-driven off rows.length. Ordinary
// post-OOP economy remains a deterministic continuation; explicit scenario events add the modeled
// invasion/prestige mutations without changing protection behavior.
const PROTECTION_HOURS = 48;
const OOP_HOUR = PROTECTION_HOURS + 1; // 49 — the out-of-protection moment
const MAX_POST_OOP_HOURS = 480;        // topbar cap: extend up to 480h (~20 days) past OOP
const DEFAULT_POST_OOP_HOURS = 0;      // a fresh plan stops at OOP (hour 49); extend via the input
const DEFAULT_HOURS = PROTECTION_HOURS + DEFAULT_POST_OOP_HOURS; // 48 — protection only, through OOP

const escapeText = (value) => {
  const span = document.createElement("span");
  span.textContent = value;
  return span.innerHTML;
};
const int = (n) => Math.round(n || 0).toLocaleString("en-US");
const col = {
  land: "#cf8a63", peasant: "#b7b0a0", draftee: "#6aa8d8", plat: "#d9b25a",
  food: "#7ec27a", lumber: "#b88a5e", ore: "#c2705a", mana: "#7e86d6",
  gems: "#c77ec2", dp: "#d8d2c2", op: "#d6856a", dim: "#9aa0ab",
  prestige: "#e2c16f",
};

const COLUMNS = [
  // land shows on-hand land, with the committed total (incl. incoming exploration/invasions) in
  // parens when something's inbound, e.g. "500 (550)".
  {
    key: "land", label: "land", c: col.land, get: (r) => r.land + (r.incoming || 0),
    disp: (r) => ((r.incoming || 0) > 0 ? `${int(r.land)} <span class="paren">(${int(r.land + r.incoming)})</span>` : int(r.land)),
  },
  { key: "peasants", label: "peas", c: col.peasant, get: (r) => r.peasants },
  { key: "draftees", label: "draft", c: col.draftee, get: (r) => r.draftees },
  { key: "spies", label: "spy", c: col.dim, dim: true, get: (r) => (r.military && r.military.spies) || 0 },
  { key: "wizards", label: "wiz", c: col.mana, dim: true, get: (r) => (r.military && r.military.wizards) || 0 },
  { key: "platinum", label: "plat", c: col.plat, get: (r) => r.platinum },
  { key: "platPerHr", label: "p/hr", c: col.plat, dim: true, get: (r) => r.platPerHr },
  { key: "lumber", label: "lmbr", c: col.lumber, get: (r) => r.lumber },
  { key: "food", label: "food", c: col.food, get: (r) => r.food },
  { key: "ore", label: "ore", c: col.ore, get: (r) => r.ore },
  { key: "mana", label: "mana", c: col.mana, get: (r) => r.mana },
  { key: "gems", label: "gems", c: col.gems, get: (r) => r.gems },
  { key: "prestige", label: "prest", c: col.prestige, dim: true, get: (r) => r.prestige || 0 },
  { key: "research", label: "rsch", c: col.dim, dim: true, get: (r) => r.tech || 0 },
  // trained DP (draftees excluded), shown both as raw and after the global modifier
  // (guard towers / walls / Ares / morale). They coincide when no modifier is active.
  { key: "dpRaw", label: "DP raw", c: col.dp, dim: true, get: (r) => Math.round(r.trainedRaw) },
  { key: "dpMod", label: "DP mod", c: col.dp, get: (r) => Math.round(r.trainedModded) },
  // modded offensive power (target-less base) — relevant once the build attacks at OOP
  { key: "opMod", label: "OP mod", c: col.op, get: (r) => Math.round(r.trainedOpModded || 0) },
];

/* ───────── default = a blank canvas. You start where the real game does: 350 barren
   plain acres, nothing built, no actions queued. Open `00 OPENING` to place your free
   starting build, then design hour by hour (every edit re-simulates live). ───────── */
function defaultPlan() {
  return { race: "human", dpTarget: 6000, opening: {}, hours: Array.from({ length: DEFAULT_HOURS }, () => []), oopActions: [], events: [] };
}

function syncDpExcludeStrike() {
  const on = !!plan.dpExcludeStrike;
  $("#dpExcludeStrike").checked = on;
  $("#dpNote").textContent = on ? "home units only · sent units + draftees excluded" : "trained only · draftees excluded";
}

/* ───────── state ───────── */
let plan = defaultPlan();
let trace = null, prev = null, playhead = 0, tab = "state", playing = null, lastFeasible = null;
let meta = null, editor = null, infeasible = [];
const $ = (s) => document.querySelector(s);
let spine, charts;

/* ───────── history (undo / redo) ─────────
   `plan` is the single source of truth. Every mutation calls recordUndo(label) BEFORE it
   mutates `plan`, snapshotting the pre-mutation plan onto `past`. undo()/redo() swap whole-plan
   snapshots between the past/future stacks. Continuous-value edits (DP target, post-OOP length,
   opening-build counts) COALESCE: a run of the same label collapses to ONE undo step, so typing
   "6000" into the DP field is a single undo, not four. */
const HISTORY_CAP = 100;
const COALESCE_LABELS = new Set(["dp", "postoop", "opening"]);
let past = [], future = [], lastEditLabel = null;
const clonePlan = (p) => (typeof structuredClone === "function" ? structuredClone(p) : JSON.parse(JSON.stringify(p)));

// Snapshot the CURRENT plan as an undo point. Call this immediately before mutating `plan`.
function recordUndo(label) {
  const coalesce = COALESCE_LABELS.has(label) && label === lastEditLabel && past.length > 0;
  if (!coalesce) {
    past.push(clonePlan(plan));
    if (past.length > HISTORY_CAP) past.shift();
  }
  future = [];           // a fresh edit invalidates the redo stack
  lastEditLabel = label;
  updateHistoryButtons();
}
function updateHistoryButtons() {
  const u = $("#undoBtn"), r = $("#redoBtn");
  if (u) u.disabled = past.length === 0;
  if (r) r.disabled = future.length === 0;
}
async function undo() {
  if (!past.length) return;
  future.push(clonePlan(plan));
  plan = past.pop();
  await restoreFromHistory();
}
async function redo() {
  if (!future.length) return;
  past.push(clonePlan(plan));
  plan = future.pop();
  await restoreFromHistory();
}
// Re-seat the whole UI on the restored plan: resync the topbar inputs, refresh race and seasonal
// metadata, re-simulate (no wake-flash), reclamp the playhead, and refresh
// the editor popover in place if it's open.
async function restoreFromHistory() {
  lastEditLabel = null;
  if (!Array.isArray(plan.hours)) plan.hours = [];
  plan.opening = plan.opening || {};
  if (!Array.isArray(plan.oopActions)) plan.oopActions = [];
  if (!Array.isArray(plan.events)) plan.events = [];
  $("#raceSelect").value = plan.race;
  $("#dpInput").value = plan.dpTarget;
  syncDpExcludeStrike();
  $("#postOopInput").value = Math.max(0, plan.hours.length - PROTECTION_HOURS);
  await loadMeta(plan.race);
  prev = null;
  await recompute();
  setPlayhead(Math.min(playhead, lastRow()));
  if (editor && editor.isOpen()) editor.rerender();
  updateHistoryButtons();
}
async function loadMeta(race) {
  applyMeta(await engine.meta(race, plan.roundPerks));
}
function applyMeta(next) {
  meta = next;
  syncPlanRuleset();
  const badge = $("#rulesetBadge");
  if (badge && meta.ruleset) {
    badge.textContent = `R${meta.ruleset.round}${plan.roundPerks ? " *" : ""}`;
    const overrides = Object.values(meta.ruleset.productionOverrides || {});
    badge.title = `Ruleset ${meta.ruleset.id}${plan.roundPerks ? " · custom round perks" : " · Pirates Test Round"} · game source ${meta.ruleset.sourceTag} · ${meta.ruleset.sourceCommit}${overrides.length ? ` · live overrides: ${overrides.join("; ")}` : ""}`;
  }
}

function rulesetsMatch(a, b) {
  if (!a || !b) return false;
  const overrides = (value) => JSON.stringify(
    Object.entries(value.productionOverrides || {}).sort(([left], [right]) => left.localeCompare(right))
  );
  return a.id === b.id
    && a.round === b.round
    && a.sourceTag === b.sourceTag
    && a.sourceCommit === b.sourceCommit
    && overrides(a) === overrides(b)
    && JSON.stringify(a.roundPerks || []) === JSON.stringify(b.roundPerks || []);
}

// A loaded build is always replayed by the currently bundled engine. Keep the old ruleset only as
// provenance, then stamp the plan with the rules that actually produced the numbers now on screen.
function syncPlanRuleset() {
  if (!meta || !meta.ruleset) return;
  const current = clonePlan(meta.ruleset);
  if (plan.ruleset && !rulesetsMatch(plan.ruleset, current)) {
    plan.migratedFromRuleset = clonePlan(plan.ruleset);
    const oldRound = Number(plan.ruleset.round);
    const from = Number.isFinite(oldRound) ? `Round ${oldRound}` : "an older ruleset";
    toast(`⚠ <b>Ruleset updated.</b> This build was saved under ${from}; OVERTURE recalculated it with Round ${Number(current.round) || "current"} rules. The original ruleset was kept in the saved build for reference.`, "warn");
  }
  plan.ruleset = current;
}

// Highest ROW index in the current trace (data-driven: protection 0..48 + OOP 49 + post-OOP,
// plus the trailing post-OOP end row the engine adds). Falls back to the OOP hour pre-trace.
const lastRow = () => (trace && trace.rows && trace.rows.length ? trace.rows.length - 1 : OOP_HOUR);
// Editable hours = 1..plan.hours.length (the trailing end row is display-only).
const planHours = () => (plan.hours ? plan.hours.length : DEFAULT_HOURS);

// Every resource has a universal modeled use. In particular, ore can fund
// castle improvements even when this race has no ore-cost troops.
function showResource() { return true; }

const buildingLandOf = (b) => (meta && meta.buildingLand && meta.buildingLand[b]) || "plain";

async function init() {
  initAppearance(await engine.capabilities());
  document.body.dataset.reducedMotion = String(matchMedia("(prefers-reduced-motion: reduce)").matches);
  setModeBadge();

  const sel = $("#raceSelect");
  for (const r of await engine.races()) { const o = document.createElement("option"); o.value = r; o.textContent = r.replace("-", " "); sel.appendChild(o); }
  sel.value = plan.race;
  sel.addEventListener("change", async () => {
    const next = await previewRaceChange(sel, () => plan, (message) => toastText(message, "warn"));
    if (!next) return;
    recordUndo("race");
    plan.race = next.race;
    sel.value = next.race;
    applyMeta(next.meta);
    applyTrace(next.trace, 0);
    if (editor?.isOpen()) editor.rerender();
  });

  const dp = $("#dpInput");
  dp.value = plan.dpTarget;
  dp.addEventListener("input", () => { const nd = +dp.value || 0; if (nd !== plan.dpTarget) recordUndo("dp"); plan.dpTarget = nd; recompute(); });

  // attacker setting: trained DP counts only the units that stay home when the strike army is sent.
  $("#dpExcludeStrike").addEventListener("change", (e) => {
    recordUndo("dpexcl");
    plan.dpExcludeStrike = e.target.checked;
    syncDpExcludeStrike();
    recompute();
  });
  syncDpExcludeStrike();

  // post-OOP planning window: grows/shrinks plan.hours beyond the 48 protection hours.
  const postOop = $("#postOopInput");
  postOop.value = Math.max(0, planHours() - PROTECTION_HOURS);
  postOop.addEventListener("input", () => {
    const want = PROTECTION_HOURS + Math.max(0, Math.min(MAX_POST_OOP_HOURS, Math.floor(+postOop.value || 0)));
    if (want !== plan.hours.length) recordUndo("postoop");
    while (plan.hours.length < want) plan.hours.push([]);
    if (plan.hours.length > want) plan.hours.length = want;
    if (playhead > want + 1) setPlayhead(want + 1); // keep the playhead in range
    recompute();
  });

  spine = new Spine($("#spineCanvas"), (h) => setPlayhead(h));
  charts = new Charts($("#chartsGrid"), $("#chartsLegend"));

  document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => switchTab(t.dataset.tab)));

  await loadMeta(plan.race);
  editor = createEditor({
    getPlan: () => plan, getTrace: () => trace, getMeta: () => meta,
    async setRules(changes, label) {
      // Imported plans may rely on custom buildings, dates or ranges. Check the
      // replay before changing the current plan or its undo history.
      const original = plan;
      const proposed = { ...plan, ...changes };
      if (proposed.roundPerks && samePerks(proposed.roundPerks, meta.ruleset.roundPerks)) {
        delete proposed.roundPerks;
      }
      if (proposed.guardFromHour == null) {
        delete proposed.guardFromHour;
        delete proposed.guardType;
      }
      try {
        await engine.simulate(proposed);
      } catch (error) {
        toastText(`Rules unchanged. ${error.message || error}`, "warn");
        return;
      }
      if (plan !== original) return;
      recordUndo(label);
      plan = proposed;
      await loadMeta(plan.race);
      await recompute(0);
    },
    recompute, previewEvent: (event) => engine.previewEvent(plan, event),
    invasionLandGain: (attackerLand, targetLand) => engine.invasionLandGain(attackerLand, targetLand),
    recordUndo,
    onNav: (h) => setPlayhead(h),
  });
  createSaves({
    getPlan: () => plan,
    applyPlan,
    getStats: async (p) => { const t = await engine.simulate(p); return { committed: t.final.committed, dp: Math.round(t.final.trainedModded), feasible: t.final.feasible }; },
    getRuleset: () => (meta && meta.ruleset) || null,
    live: engine.live,
    saveBuild: (name, p) => engine.saveBuild(name, p),
    listSaves: () => engine.listSaves(),
    loadBuild: (path) => engine.loadBuild(path),
    deleteSave: (path) => engine.deleteSave(path),
  });

  // reset → blank canvas (keeps race + DP target). Two-click confirm so a build isn't lost by a stray click.
  const resetBtn = $("#resetBtn");
  let resetArmed = false, resetTimer = null;
  const disarmReset = () => { resetArmed = false; resetBtn.classList.remove("arm"); resetBtn.innerHTML = "↺&nbsp;reset"; };
  resetBtn.addEventListener("click", () => {
    if (!resetArmed) {
      resetArmed = true; resetBtn.classList.add("arm"); resetBtn.textContent = "↺ confirm?";
      clearTimeout(resetTimer); resetTimer = setTimeout(disarmReset, 2600);
      return;
    }
    clearTimeout(resetTimer); disarmReset();
    editor.close();
    applyPlan({ race: plan.race, dpTarget: plan.dpTarget, opening: {}, hours: Array.from({ length: DEFAULT_HOURS }, () => []), oopActions: [], events: [] });
  });

  // ⇩ log → export an importable protection log (.txt). The game's protection import
  // (LogParserService) replays these exact actions, so the file is formatted to that
  // parser's grammar. Built entirely from the bit-exact engine trace already on screen.
  $("#logBtn").addEventListener("click", () => {
    if (!trace || !$("#simError").hidden) return toastText("Resolve the simulation error before exporting.", "warn");
    if (trace.final.draftOpening) return toastText("Place at least one starting building before exporting.", "warn");
    const { text, warnings, hours } = buildLog(plan, trace, meta);
    const fname = `overture-protection-log-${plan.race}-${plan.dpTarget || 0}dp.txt`;
    downloadLog(fname, text);
    const warns = [...warnings];
    if (infeasible.length) {
      const f = infeasible[0];
      warns.push(`${infeasible.length} flagged ${infeasible.length === 1 ? "hour" : "hours"} (h${String(f.hour).padStart(2, "0")} ${f.reason}) — the in-game import may stop there.`);
    }
    if (warns.length) toastText(`⚠ exported ${fname} · ${warns.join(" · ")}`, "warn");
    else toastText(`⇩ exported ${fname} — ${hours} protection ${hours === 1 ? "hour" : "hours"}, ready to import`, "ok");
  });

  $("#excelBtn").addEventListener("click", async () => {
    const button = $("#excelBtn");
    button.disabled = true;
    const old = button.innerHTML;
    button.textContent = "… Excel";
    try {
      const result = await engine.exportExcel(plan);
      const filename = String(result.path || "export.xlsm").split(/[\\/]/).pop();
      const notes = (result.warnings || []).map(String);
      const detail = notes.length ? ` · ${notes.join(" · ")}` : "";
      toastText(`⇩ exported ${filename} to Documents/OVERTURE/exports${detail}`, notes.length ? "warn" : "ok");
    } catch (error) {
      toastText(`⚠ Excel export failed · ${String(error)}`, "warn");
    } finally {
      button.disabled = false;
      button.innerHTML = old;
    }
  });

  if (!engine.live) $("#excelBtn").hidden = true;
  $("#undoBtn").addEventListener("click", () => undo());
  $("#redoBtn").addEventListener("click", () => redo());
  updateHistoryButtons();

  document.addEventListener("keydown", onKey);
  function refitLedger() {
    fitLedger();
    revealActiveHour();
  }
  new ResizeObserver(refitLedger).observe($("#ledgerScroll"));
  $("#textSize").addEventListener("change", refitLedger);
  $("#appearanceReset").addEventListener("click", refitLedger);
  document.fonts.ready.then(refitLedger);

  // Per-hour overspend tooltip — delegated on the (persistent) ledger body so it survives re-renders;
  // shows instantly on hover/focus of a ⚠ marker, hides on leave or when the ledger scrolls.
  const lb = $("#ledgerBody");
  lb.addEventListener("mouseover", (e) => { const w = e.target.closest(".k-warn"); if (w) showHourTip(w); });
  lb.addEventListener("mouseout", (e) => { if (e.target.closest(".k-warn")) hideHourTip(); });
  lb.addEventListener("focusin", (e) => { const w = e.target.closest(".k-warn"); if (w) showHourTip(w); });
  lb.addEventListener("focusout", hideHourTip);
  const ls = $("#ledgerScroll"); if (ls) ls.addEventListener("scroll", hideHourTip, { passive: true });

  await recompute(0);
  spine.cv.focus();

  // periodic safety autosave (the debounced one covers active editing; this catches idle drift)
  setInterval(() => { if (engine.live && planHasContent()) engine.autosave(plan); }, 90000);
  // launch: offer to restore the most recent autosaved session (read BEFORE any new autosave)
  offerRestore();
}

function onKey(e) {
  if ($("#appearance").contains(e.target) || (e.target.id === "appearanceBtn" && e.key === " ")) return;
  // Undo / redo work globally — even while a topbar/editor input is focused — since the app's
  // plan history is the meaningful one here (our inputs are number/select, not rich text).
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; } // Windows redo
  if (/INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  // While the editor popout is open, arrow keys navigate ITS hour (not the timeline behind it), and
  // other main-screen nav keys are swallowed so the instrument doesn't move under the modal. (When a
  // grid cell is focused the input early-return above already routed the event to the window itself.)
  if (editor && editor.isOpen()) {
    if (e.key === "ArrowLeft") { e.preventDefault(); editor.stepHour(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); editor.stepHour(1); }
    return;
  }
  if (e.key === "ArrowRight") { setPlayhead(playhead + (e.shiftKey ? 6 : 1)); e.preventDefault(); }
  else if (e.key === "ArrowLeft") { setPlayhead(playhead - (e.shiftKey ? 6 : 1)); e.preventDefault(); }
  else if (e.key === "Home") setPlayhead(0);
  else if (e.key === "End") setPlayhead(lastRow());
  else if (e.key.toLowerCase() === "e") editor.open(playhead); // hour 0 → opening build
  else if (e.key === " ") { e.preventDefault(); togglePlay(); }
  else if (e.key === "1") switchTab("state");
  else if (e.key === "2") switchTab("oop");
}
function togglePlay() {
  if (playing) { clearInterval(playing); playing = null; return; }
  playing = setInterval(() => { if (playhead >= lastRow()) { clearInterval(playing); playing = null; } else setPlayhead(playhead + 1); }, 110);
}

async function recompute(editHour = null) {
  // The engine can reject a plan outright (a HARD sim error — distinct from the soft
  // overspend flag, which comes from a sim that *succeeded*). Catch it so the rejection
  // never escapes as an unhandled promise: keep the last good trace on screen, raise a
  // persistent banner, and still RESOLVE so callers' `.then(render)` runs and the UI stays
  // live. The next successful sim calls clearSimError(), so correcting the offending action
  // makes the error disappear on its own — no stale error left frozen on screen.
  syncMaintainedSpells(plan); // re-derive "keep up" spell casts to the current plan length (auto-extends when hours are added)
  syncAutoInvest(plan); // re-derive auto-invest rule actions (manual overrides + skip hours respected)
  let next;
  try {
    next = await engine.simulate(plan);
  } catch (e) {
    showSimError(e);
    return;
  }
  applyTrace(next, editHour);
}
function applyTrace(next, editHour) {
  prev = trace;
  trace = next;
  clearSimError();
  renderAll(editHour);
  autosaveSoon();
}

/* ───────── autosave (desktop) — a rolling backup of the working build, offered back on launch.
   FS-backed and desktop-only; a BLANK canvas never autosaves, so the previous session's autosave
   survives until you actually start building (and the launch "restore" can recover it). ───────── */
let autosaveTimer = null;
function planHasContent() {
  if (plan.opening && Object.values(plan.opening).some((n) => (n || 0) > 0)) return true;
  return (plan.hours || []).some((h) => h && h.length) || (plan.events || []).length > 0;
}
function autosaveSoon() {
  if (!engine.live || !planHasContent()) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => { if (planHasContent()) engine.autosave(plan); }, 4000);
}
async function offerRestore() {
  if (!engine.live || !engine.latestAutosave) return;
  let auto = null;
  try { auto = await engine.latestAutosave(); } catch (_) { return; }
  if (!auto || !auto.plan || !Array.isArray(auto.plan.hours)) return;
  toast(`↻ <b>restore last session?</b> <button class="toast-act" id="restoreBtn">restore</button>`, "warn");
  const b = document.getElementById("restoreBtn");
  if (b) b.onclick = () => { const t = document.getElementById("toast"); if (t) t.classList.remove("show"); applyPlan(auto.plan); };
}

// Load a saved/imported build: swap the plan, resync the topbar inputs + race meta,
// and re-simulate from a clean playhead (editHour=null → no wake flash).
async function applyPlan(p, opts = {}) {
  if (!Array.isArray(p.hours)) p.hours = [];
  while (p.hours.length < DEFAULT_HOURS) p.hours.push([]); // extend to the post-OOP horizon
  p.opening = p.opening || {};
  if (!Array.isArray(p.oopActions)) p.oopActions = [];
  if (!Array.isArray(p.events)) p.events = [];
  const seasonNotice = prepareSeason(p, meta.ruleset.roundPerks);
  try {
    await engine.simulate(p);
  } catch (error) {
    toastText(`Could not open build. ${error.message || error}`, "warn");
    return;
  }
  if (opts.history !== false) recordUndo("replace"); // snapshot the outgoing build so a load/reset/import is undoable
  plan = p;
  $("#raceSelect").value = plan.race;
  $("#dpInput").value = plan.dpTarget;
  syncDpExcludeStrike();
  $("#postOopInput").value = Math.max(0, plan.hours.length - PROTECTION_HOURS);
  await loadMeta(plan.race);
  playhead = 0;
  prev = null;
  await recompute();
  if (seasonNotice) toastText(seasonNotice, "warn");
  setPlayhead(0);
}

function setPlayhead(h) {
  playhead = Math.max(0, Math.min(lastRow(), h));
  $("#playheadHour").textContent = String(playhead).padStart(2, "0");
  $("#playheadRem").textContent = playhead < OOP_HOUR ? `/ ${OOP_HOUR - playhead} to OOP`
    : (playhead === OOP_HOUR ? "/ ✦ OOP" : `/ +${playhead - OOP_HOUR} post-OOP`);
  $("#tabStateHour").textContent = "@" + String(playhead).padStart(2, "0");
  spine && spine.setPlayhead(playhead);
  charts && charts.setPlayhead(playhead);
  markActiveRow();
  if (tab === "state") renderState();
}

/* ───────── render ───────── */
function renderAll(editHour) {
  const f = trace.final;
  infeasible = scanFeasibility(trace); // reads the engine's honest per-row negatives directly
  augmentFlow(trace); // derive cumulative produced/spent + sink totals onto the rows
  renderScore(f);
  spine.setData(trace.rows, markers());
  spine.setPlayhead(playhead);
  charts.setData(trace.rows, { dpTarget: plan.dpTarget || 0 });
  charts.setPlayhead(playhead);
  renderLedger(editHour);
  renderInspector();
}

// Per-hour platinum produced/spent for the flow chart + OOP ledger. Rows are now POST-action
// (A_H), so hour h's production is exactly that row's platPerHr — the engine applies production
// at the post-action state and it lands in row h+1 — read directly, no forward delta. Hour 0
// (the opening / building phase) produces nothing. Spends come from editor.platinumFlow (priced
// at the row's own post-action costs). Writes cumProduced / cumSpent onto each row (the PLATINUM
// FLOW chart reads them) and stashes whole-build totals on trace.flowTotals (the ledger reads them).
function augmentFlow(trace) {
  const flow = platinumFlow(trace);
  const rows = trace.rows, final = trace.final;
  const totals = { produced: 0, claim: 0, bankNet: 0, spent: { explore: 0, construct: 0, rezone: 0, train: 0, improve: 0 } };
  let cp = 0, cs = 0;
  for (let h = 0; h < rows.length; h++) {
    const r = rows[h], fl = flow[h] || { sinks: {}, claim: 0, bankIn: 0, bankOut: 0 };
    const sinks = fl.sinks || {};
    const spentH = (sinks.explore || 0) + (sinks.construct || 0) + (sinks.rezone || 0) + (sinks.train || 0) + (sinks.improve || 0);
    // Hour h's production lands in row h+1; it's exactly this (post-action) row's platPerHr.
    const producedH = h >= 1 ? (r.platPerHr || 0) : 0;
    cp += producedH; cs += spentH;
    r.cumProduced = cp; r.cumSpent = cs;
    totals.produced += producedH; totals.claim += fl.claim || 0; totals.bankNet += (fl.bankIn || 0) - (fl.bankOut || 0);
    for (const k in totals.spent) totals.spent[k] += sinks[k] || 0;
  }
  totals.spentTotal = Object.values(totals.spent).reduce((a, b) => a + b, 0);
  totals.idleFinal = (final && final.platinum != null) ? final.platinum : (rows.length ? rows[rows.length - 1].platinum : 0);
  trace.flowTotals = totals;
}

// One-time mode badge: the desktop app runs the real bit-exact engine; the browser
// falls back to an APPROXIMATE mock that is NOT game-accurate — make that unmistakable.
function setModeBadge() {
  const b = $("#modeBadge");
  if (!b) return;
  if (engine.live) {
    b.className = "mode-badge engine";
    b.textContent = "● BIT-EXACT ENGINE";
    b.title = "Running the simulation engine with the pinned ruleset shown in the toolbar.";
  } else {
    b.className = "mode-badge mock";
    b.textContent = "⚠ MOCK PREVIEW — NOT GAME-ACCURATE";
    b.title = "This is an approximate preview for design only. Numbers are NOT the real game's. Run the desktop app (the bit-exact engine) for true values.";
  }
}

// Transient bottom-center notice (export confirmations / warnings). Self-creates its
// node; warnings linger longer than confirmations.
let toastTimer = null;
function toastText(message, kind = "ok") {
  toast(escapeText(message), kind);
}
function toast(html, kind = "ok") {
  let t = document.getElementById("toast");
  if (!t) { t = document.createElement("div"); t.id = "toast"; document.body.appendChild(t); }
  t.className = `toast ${kind} show`;
  t.innerHTML = html;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), kind === "warn" ? 8000 : 4200);
}

// Hard simulation failure (the engine rejected the plan). Unlike the per-hour overspend
// warnings (ledger ⚠ tooltips), which come from a *successful* sim and refresh every render, a hard
// error means we have NO fresh trace — so we keep the last valid view and raise this
// persistent banner. It is cleared by clearSimError() on the very next successful sim,
// so fixing the offending action makes it vanish without any manual reset. Built with
// textContent (not innerHTML) so an engine message can never inject markup.
function showSimError(e) {
  const bar = $("#simError");
  if (!bar) return;
  bar.replaceChildren();
  const tag = document.createElement("span"); tag.className = "sim-error-tag"; tag.textContent = "SIM ERROR";
  const msg = document.createElement("span"); msg.className = "sim-error-msg"; msg.textContent = String(e && e.message ? e.message : e);
  const hint = document.createElement("span"); hint.className = "sim-error-hint"; hint.textContent = "showing last valid result — undo the latest action to recover";
  bar.append(tag, msg, hint);
  bar.hidden = false;
}
function clearSimError() {
  const bar = $("#simError");
  if (bar) bar.hidden = true;
}

function markers() {
  const m = [];
  // self-spells now render as duration bars in the spine's spell band (see spine.js), not point flags.
  const exp = trace.rows.find((r) => (r.actions || []).some((action) => action.type === "explore"));
  if (exp) m.push({ hour: exp.hour, label: "explore", color: "#6aa8d8" });
  const def = trace.rows.find((r) => r.military.u2 + r.military.u3 > 0); if (def) m.push({ hour: def.hour, label: "defense", color: "#d8d2c2" });
  for (const row of trace.rows.filter((r) => (r.events || []).length)) {
    const invasions = row.events.filter((event) => event.type === "invasion").length;
    const prestige = row.events.filter((event) => event.type === "prestige").length;
    m.push({ hour: row.hour, label: invasions ? "invasion" : (prestige ? "prestige" : "event"), color: invasions ? col.op : col.prestige });
  }
  // OUT OF PROTECTION — hour 49, the headline. `oop: true` makes the spine render it as a
  // bold, unmistakable divider (not a small flag).
  m.push({ hour: OOP_HOUR, label: trace.final.feasible ? "OOP ✓" : "OOP", color: trace.final.feasible ? "#5fd08a" : "#e3a93f", oop: true });
  return m;
}

function renderScore(f) {
  $("#oopLand").textContent = int(f.committed);
  const gate = $("#gate"), gl = $("#gateLabel"), gd = $("#gateDetail");
  const ok = f.feasible;
  const short = f.targetShort;
  gate.dataset.state = ok ? "cleared" : "short";
  gl.textContent = f.draftOpening ? "DRAFT" : ok ? "CLEARED" : "SHORT";
  gd.textContent = f.draftOpening ? "place a building" : ok ? `${int(f.trainedModded)} ≥ ${int(f.dpTarget)}` : `−${int(short)} DP`;
  if (lastFeasible !== null && lastFeasible !== ok && ok && document.body.dataset.reducedMotion !== "true") {
    gate.classList.remove("latch"); void gate.offsetWidth; gate.classList.add("latch");
  }
  lastFeasible = ok;
  // Overspend warnings are surfaced PER HOUR as a ⚠ marker + hover tooltip on each affected ledger
  // row (see renderLedger) — there is no topbar summary box anymore (it crowded the score bar).
}

// Prices, incoming land and long plans can change the number of digits in a
// column. Measure the actual table before trading a single row for extra lines.
function fitLedger() {
  const frame = $("#ledgerScroll");
  const table = $("#ledger");
  table.classList.remove("tight", "wrapped");
  if (frame.scrollWidth <= frame.clientWidth) return;
  table.classList.add("tight");
  if (frame.scrollWidth > frame.clientWidth) table.classList.add("wrapped");
}

function renderLedger(editHour = null) {
  const head = $("#ledgerHead"), body = $("#ledgerBody");
  const cols = COLUMNS.filter((c) => showResource(c.key)); // per-race column visibility (ore/gems)
  head.innerHTML = "<tr>" + `<th><span class="col-key">H</span></th>` +
    cols.map((c) => `<th><span class="col-key" style="--col:${c.c}">${c.label}</span></th>`).join("") + "</tr>";
  const badReason = new Map(infeasible.map((b) => [b.hour, b.reason])); // hour → overspend reason (per-row tooltip)
  let html = "";
  for (const r of trace.rows) {
    // Prominent OUT OF PROTECTION divider right before hour 49 (the headline boundary).
    if (r.hour === OOP_HOUR) {
      html += `<tr class="ledger-oop-sep" aria-hidden="true"><td colspan="${cols.length + 1}"><span>◆ OUT OF PROTECTION · hour 49 ◆</span></td></tr>`;
    }
    const day = r.hour > 0 && r.hour % 24 === 0;
    const hasAct = (r.actions || []).length > 0 || (r.events || []).length > 0;
    const reason = badReason.get(r.hour);    // overspend reason for this hour, if any
    const bad = reason != null;
    const warnMsg = reason ? String(reason).replace(/"/g, "&quot;") : ""; // custom-tooltip text (reason is self-describing)
    const postoop = r.hour >= OOP_HOUR;     // hour 49+ = out of protection
    const oop = r.hour === OOP_HOUR;        // the OOP row itself (the headline)
    // L/P daily-bonus markers — a quiet at-a-glance cue for hours that claim the land or platinum bonus.
    const claimL = (r.actions || []).some((a) => a.type === "claim_land");
    const claimP = (r.actions || []).some((a) => a.type === "claim_platinum");
    const claimMarks = `${claimL ? `<span class="k-claim k-claim-l" title="claims +20 land this hour">L</span>` : ""}${claimP ? `<span class="k-claim k-claim-p" title="claims the platinum bonus this hour">P</span>` : ""}`;
    html += `<tr data-h="${r.hour}" class="${day ? "is-day" : ""} ${r.hour === playhead ? "is-active" : ""} ${bad ? "is-infeas" : ""} ${r.hour === 0 ? "is-opening" : ""} ${postoop ? "is-postoop" : ""} ${oop ? "is-oop" : ""}">`;
    const eventMark = (r.events || []).length ? `<span class="k-event" title="${r.events.length} scenario event${r.events.length === 1 ? "" : "s"}">◆</span>` : "";
    html += `<td class="k-hour ${hasAct ? "has-action" : ""}"><span class="k-hour-n">${String(r.hour).padStart(2, "0")}</span>${claimMarks}${eventMark}${reason ? `<span class="k-warn" tabindex="0" role="img" aria-label="${warnMsg}" data-warn="${warnMsg}">⚠</span>` : ""}</td>`;
    for (const c of cols) {
      const v = c.get(r);
      const neg = v < 0;
      const changed = editHour != null && prev && prev.rows[r.hour] && c.get(prev.rows[r.hour]) !== v && r.hour >= editHour;
      const delay = changed ? Math.min(360, (r.hour - editHour) * 10) : 0;
      html += `<td data-label="${c.label}" class="col-c ${neg ? "neg" : ""} ${changed ? "wake" : ""}" style="--col:${c.dim ? "var(--text-faint)" : c.c}${changed ? `;animation-delay:${delay}ms` : ""}">${c.disp ? c.disp(r) : int(v)}</td>`;
    }
    html += "</tr>";
  }
  body.innerHTML = html;
  fitLedger();
  body.querySelectorAll("tr[data-h]").forEach((tr) => {
    tr.addEventListener("click", () => { const h = +tr.dataset.h; setPlayhead(h); editor.open(h); }); // h=0 → opening build
  });
}
/* Snappy per-hour warning tooltip — instant show/hide on the ⚠ marker (no native-title lag).
   One shared element, positioned beside the hovered marker and clamped to the viewport. */
let hourTip = null;
function showHourTip(el) {
  if (!hourTip) {
    hourTip = document.createElement("div");
    hourTip.className = "hour-tip";
    hourTip.hidden = true;
    document.body.appendChild(hourTip);
  }
  hourTip.textContent = "⚠ " + (el.dataset.warn || "overspent this hour");
  hourTip.hidden = false;
  const r = el.getBoundingClientRect();
  const scale = Number(document.documentElement.style.zoom) || 1;
  let left = r.right / scale + 8, top = r.top / scale - 4;
  if (left + hourTip.offsetWidth > window.innerWidth / scale - 8) left = r.left / scale - hourTip.offsetWidth - 8;
  top = Math.min(top, window.innerHeight / scale - hourTip.offsetHeight - 8);
  hourTip.style.left = Math.max(8, left) + "px";
  hourTip.style.top = Math.max(8, top) + "px";
}
function hideHourTip() { if (hourTip) hourTip.hidden = true; }

function markActiveRow() {
  document.querySelectorAll("#ledgerBody tr").forEach((tr) => tr.classList.toggle("is-active", +tr.dataset.h === playhead));
  revealActiveHour();
}

function revealActiveHour() {
  const active = document.querySelector("#ledgerBody tr.is-active");
  if (!active) return;
  // Scrubbing must never scroll the timeline out from under the pointer.
  const frame = $("#ledgerScroll");
  const bounds = frame.getBoundingClientRect();
  const row = active.getBoundingClientRect();
  const scale = bounds.width / frame.offsetWidth;
  const top = bounds.top + ($("#ledger").classList.contains("wrapped") ? 0 : $("#ledgerHead").getBoundingClientRect().height);
  if (row.top < top || row.height > bounds.bottom - top) frame.scrollTop += (row.top - top) / scale;
  else if (row.bottom > bounds.bottom) frame.scrollTop += (row.bottom - bounds.bottom) / scale;
}

/* ───────── inspector ───────── */
function switchTab(t) {
  tab = t;
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("is-active", el.dataset.tab === t));
  document.querySelectorAll(".tabpane").forEach((el) => el.classList.toggle("is-active", el.dataset.pane === t));
  renderInspector();
}
function renderInspector() {
  if (tab === "oop") renderOop();
  else renderState();
}

function group(title, rows) {
  return `<div class="stat-group"><h3>${title}</h3>${rows.map(([l, v, d]) => `<div class="stat-row"><span class="lab">${l}</span><span class="val ${d ? "dim" : ""}">${v}</span></div>`).join("")}</div>`;
}
function stateBlock(r, isFinal) {
  const m = r.military;
  const bchips = Object.entries(r.buildings).filter(([, n]) => n > 0).map(([k, n]) => `<span class="bchip"><b>${n}</b> ${k}</span>`).join("");
  const land = `${int(r.land + (r.incoming || 0))} (${int(r.land)} + ${int(r.incoming)} incoming)`;
  let html = "";
  if (isFinal) {
    const slack = Math.round(r.trainedModded - r.dpTarget);
    html += group("verdict", [
      ["committed land", int(r.committed)],
      ["trained DP target", int(r.dpTarget)],
      ["status", r.draftOpening ? "place a starting building" : r.feasible ? "✓ feasible" : `short −${int(r.targetShort)}`],
      ["DP slack", slack >= 0 ? `<span style="color:var(--green)">+${int(slack)} over target</span>` : `<span style="color:var(--amber)">−${int(-slack)} short</span>`, true],
    ]);
  }
  // barren = land − built − ALL construction (the game's getTotalBarrenLand; acres queued
  // for construction this tick are already excluded). Goes negative if over-built — shown
  // in red rather than clamped, so a flagged over-construction reads honestly.
  const barren = r.barren ?? 0;
  const barrenVal = barren < 0 ? `<span style="color:var(--red)">${int(barren)}</span>` : int(barren);
  const incomingTypes = r.incomingByType || {};
  html += group("land", [
    ["committed", land], ["barren", barrenVal],
    ...((r.discountedLand || 0) > 0 ? [["discounted build acres", int(r.discountedLand), true]] : []),
    ...LANDS.filter((l) => r.landBy[l] || incomingTypes[l]).map((l) => [l, `${int(r.landBy[l] || 0)}${incomingTypes[l] ? ` <span class="dim">(+${int(incomingTypes[l])})</span>` : ""}`, true]),
  ]);
  html += group(r.dpExcludeStrike || plan.dpExcludeStrike ? "defense (home units — sent units + draftees excluded)" : "defense (trained — draftees excluded)", [
    ["raw", int(r.trainedRaw)], ["modded", int(r.trainedModded)], ["multiplier", "×" + r.mult.toFixed(3), true],
  ]);
  html += group("offense (trained — base, no target)", [
    ["raw", int(r.trainedOpRaw || 0)], ["modded", int(r.trainedOpModded || 0)], ["multiplier", "×" + (r.opMult || 1).toFixed(3), true],
  ]);
  html += `<div class="stat-group"><h3>buildings</h3><div class="chip-row">${bchips || '<span class="empty">none</span>'}</div></div>`;
  html += capsBlock(r);
  html += militaryBlock(r);
  const away = r.away || { total: 0, returns: [] };
  html += group("population", [
    ["total", `${int(r.population || ((r.peasants || 0) + (r.populationMilitary || 0)))} <span class="dim">/ ${int(r.maxPop)}</span>`],
    ["free space", int(Math.max(0, (r.maxPop || 0) - (r.population || 0))), true],
    ["peasants", int(r.peasants)], ["military", int(r.populationMilitary || 0), true],
    ["morale", int(r.morale), true], ["prestige", int(r.prestige || 0), true],
  ]);
  if (away.total > 0) {
    const returnText = (away.returns || []).map((q) => `${int(q.amount)} ${((meta.units || []).find((u) => u.slot === q.slot) || {}).name || `slot ${q.slot}`} · ${q.hours}h`).join("<br>");
    html += group("army away", [["total", int(away.total)], ["returns", returnText, true]]);
  }
  if (r.hero) {
    const hero = r.hero;
    html += group("hero", [
      ["class", escapeText(hero.class)], ["level", int(hero.level)], ["experience", int(hero.experience)],
      ["available renown", int(hero.availableRenown)],
      ...(hero.upgrades || []).map((key) => ["upgrade", escapeText(meta.heroes?.upgrades[key]?.name || key), true]),
      ...Object.entries(hero.skills).map(([key, rank]) => [escapeText(key.replace(/_/g, " ")), `rank ${int(rank)}`, true]),
    ]);
  }
  html += employmentBlock(r);
  const fleets = [
    ["boats", r.boats, r.boatsPerHr],
    ["warships", r.warships, r.warshipsPerHr],
    ["treasure ships", r.treasureShips, r.treasureShipsPerHr],
  ].filter(([, count, rate]) => count || rate);
  const shipCount = (n) => (n || 0).toLocaleString("en-US", { maximumFractionDigits: 3 });
  html += group("production / hr", [
    ["platinum", int(r.platPerHr)],
    ...(r.inRoyalOrEliteGuard ? [[plan.guardType === "elite" ? "Elite Guard" : "Royal Guard", "active", true]] : []),
    ...(r.smugglingIncome > 0 ? [["smuggling (base)", "+" + shipCount(r.smugglingIncome), true]] : []),
    ["food net", int(r.foodNet)],
    ["lumber", int(r.lumberPerHr), true],
    ...(showResource("ore") ? [["ore", int(r.orePerHr), true]] : []),
    ["mana", int(r.manaPerHr), true], ["gems", int(r.gemPerHr || 0), true],
    ["research", int(r.techPerHr || 0), true],
    ...fleets.map(([name, , rate]) => [name, shipCount(rate), true]),
  ]);
  html += group("resources", [
    ["platinum", int(r.platinum)], ["food", int(r.food)], ["lumber", int(r.lumber)],
    ...(showResource("ore") ? [["ore", int(r.ore)]] : []),
    ["mana", int(r.mana)], ["gems", int(r.gems)],
    ["research", int(r.tech || 0)],
    ["prestige", int(r.prestige || 0), true],
    ...fleets.map(([name, count]) => [name, shipCount(count), true]),
    ...(r.boats || r.unprotectedBoats ? [
      ["dock protection", shipCount(r.boatsProtected), true],
      ["unprotected incl. away", shipCount(r.unprotectedBoats), true],
    ] : []),
    ...(r.treasureHunt?.returnHour ? [["treasure hunt", `returns H${int(r.treasureHunt.returnHour)}`, true]] : []),
  ]);
  if (r.spells.length) html += `<div class="stat-group"><h3>active spells</h3><div class="spellbar">${r.spells.map((s) => `<span class="spell"><span class="dot" style="background:${col.mana}"></span>${s.key.replace("_", " ")} ${s.dur}h</span>`).join("")}</div></div>`;
  if ((r.events || []).length) html += `<div class="stat-group"><h3>scenario events</h3><div class="event-readout">${r.events.map((event) => event.type === "invasion"
    ? `<div><b>invasion</b> · ${int(event.landTotal)} acres${event.warshipsSent ? ` · ${int(event.warshipsSent)} warships` : ""} · ${int((event.casualties || []).reduce((a, n) => a + n, 0))} casualties${event.landReturnHour ? ` · land H${event.landReturnHour}` : ""}${event.researchPoints ? ` · ${int(event.researchPoints)} research H${int(event.researchReturnHour)}` : ""}</div>`
    : `<div><b>prestige</b> · ${event.prestige >= 0 ? "+" : ""}${int(event.prestige)}</div>`).join("")}</div></div>`;
  return html;
}
function renderState() { $("#paneState").innerHTML = stateBlock(trace.rows[playhead], false); }
function renderOop() { $("#paneOop").innerHTML = stateBlock(trace.final, true) + flowSummary(trace.flowTotals); }

// Whole-build platinum accounting (#1): produced vs spent-by-sink + idle reserve.
// Reads the totals augmentFlow stashed on the trace.
function flowSummary(t) {
  if (!t) return "";
  const pct = (v) => (t.spentTotal > 0 ? ` <span class="dim">${Math.round((v / t.spentTotal) * 100)}%</span>` : "");
  const sink = (lab, v) => (v > 0 ? [lab, int(v) + pct(v), true] : null);
  const rows = [
    ["produced", int(t.produced)],
    ["spent", int(t.spentTotal)],
    sink("· explore", t.spent.explore), sink("· construct", t.spent.construct),
    sink("· rezone", t.spent.rezone), sink("· train", t.spent.train), sink("· improve", t.spent.improve),
  ].filter(Boolean);
  if (t.claim) rows.push(["daily claims", "+" + int(t.claim), true]);
  if (t.bankNet) rows.push(["banked net", (t.bankNet >= 0 ? "+" : "−") + int(Math.abs(t.bankNet)), true]);
  rows.push(["idle at OOP", int(t.idleFinal)]);
  return group("platinum ledger · 0 → OOP", rows);
}

// Employment as a balance, not a bare ratio (#8): is the bottleneck workers (too many
// peasants for the jobs → add job buildings) or housing (jobs the current cap can never
// staff → add homes / re-house troops with barracks)? Engine-sourced constants. The
// prescription renders as a full-width callout (not a label/value row) so it can't crowd.
function employmentBlock(r) {
  const e = r.employment;
  if (!e) return ""; // engine field absent (older mock) → omit gracefully
  const jpb = e.jobsPerBuilding || 20, hph = e.housingPerHome || 30;
  const open = e.jobs - e.employed;
  const structuralUnfilled = Math.max(0, e.jobs - e.maxPeasantPop);
  let kind, head, detail;
  if (e.peasants > e.jobs) {
    const need = Math.ceil((e.peasants - e.jobs) / jpb);
    kind = "warn"; head = `${int(e.peasants - e.jobs)} surplus workers`;
    detail = `+${need} job building${need === 1 ? "" : "s"} would employ them`;
  } else if (structuralUnfilled > 0) {
    const homes = Math.ceil(structuralUnfilled / hph);
    kind = "warn"; head = `${int(structuralUnfilled)} jobs unstaffable`;
    detail = r.constructibleBuildings.includes("home")
      ? `+${homes} home${homes === 1 ? "" : "s"} raises the cap`
      : "Keep more home terrain barren to make room for peasants.";
  } else if (open > 0) {
    kind = "info"; head = `${int(open)} open jobs`;
    detail = `peasants still growing into them`;
  } else {
    kind = "ok"; head = `fully employed`;
    detail = "";
  }
  const rows = [
    ["employed", `${int(e.employed)} <span class="dim">/ ${int(e.jobs)} jobs</span>`],
    ["peasant housing", `${int(e.peasants)} <span class="dim">/ ${int(e.maxPeasantPop)}</span>`, true],
  ].map(([l, v, d]) => `<div class="stat-row"><span class="lab">${l}</span><span class="val ${d ? "dim" : ""}">${v}</span></div>`).join("");
  const callout = `<div class="emp-balance emp-${kind}"><b>${head}</b>${detail ? `<span>${detail}</span>` : ""}</div>`;
  return `<div class="stat-group"><h3>employment</h3>${rows}${callout}</div>`;
}

// "N buildings from cap" for the ratio-of-land capped buildings (#new). Only buildings
// you've actually invested in are shown — cap headroom is meaningless at zero.
const CAP_LABELS = { guard_tower: "guard tower", shipyard: "shipyard (incl. queued)", gryphon_nest: "gryphon nest", smithy: "smithy", factory: "factory", school: "school" };
// Caps are framed the way players think of them: a building's share of land (GT caps at
// 20% of land, smithy 18%, factory 10%, school 50%) — i.e. "now% / cap%", not the bonus %.
function capsBlock(r) {
  const caps = r.caps;
  if (!caps) return "";
  const land = r.land || 1;
  const rows = [];
  for (const [k, lbl] of Object.entries(CAP_LABELS)) {
    const c = caps[k];
    if (!c || c.count <= 0) continue;
    const curPct = Math.round((c.count / land) * 100);
    const capPct = Math.round((c.capCount / land) * 100);
    const toCap = c.capCount - c.count;
    let status;
    if (toCap > 0) status = `<span class="dim">${int(toCap)} to go</span>`;
    else if (toCap === 0) status = `<span style="color:var(--green)">at cap</span>`;
    else status = `<span style="color:var(--amber)">${int(-toCap)} over</span>`;
    rows.push([lbl, `${int(c.count)} · ${curPct}% / ${capPct}% cap · ${status}`, false]);
  }
  if (!rows.length) return "";
  return group("capped buildings", rows);
}

// Full military readout — every race unit slot (with offense/defense), plus the
// espionage/magic units when present. Reflects all unit types the game tracks, not
// just the two defensive slots the studio used to surface.
function militaryBlock(r) {
  const m = r.military || {};
  const units = (meta && meta.units && meta.units.length)
    ? meta.units
    : [1, 2, 3, 4].map((s) => ({ slot: s, name: "slot " + s, offense: 0, defense: 0 }));
  const strike = r.unitStrike || [];
  const rows = units.map((u) => [
    `${u.name} <span class="dim">${u.offense || 0}o/${u.defense || 0}d${plan.dpExcludeStrike ? (strike[u.slot - 1] ? " · sent" : " · home") : ""}</span>`,
    int(m["u" + u.slot] || 0),
  ]);
  for (const [k, lbl] of [["spies", "spies"], ["assassins", "assassins"], ["wizards", "wizards"], ["archmages", "archmages"]]) {
    if ((m[k] || 0) > 0) rows.push([lbl, int(m[k]), true]);
  }
  rows.push(["draftees", int(m.draftees || 0), true]);
  return group("military", rows);
}

init();
