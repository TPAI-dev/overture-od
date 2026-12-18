// floatwin.js — lets a fixed-position dialog be dragged by its header and resized from its
// edges. The dialog always stays inside the app window, and its placement is remembered across
// sessions. All listeners sit on the dialog root, so they survive the dialog re-rendering its
// own innerHTML. Double-clicking the header restores the default centred placement.

const EDGE = 6;     // px from an edge that starts a resize
const CORNER = 16;  // px from a corner that starts a two-axis resize
const CONTROLS = "button, input, select, textarea, a, label";
const INLINE = ["left", "top", "width", "height", "max-width", "max-height", "transform"];
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function makeFloating(root, { handle, storageKey, scrim = null, minWidth = 640, minHeight = 320 }) {
  // box: null while the dialog sits at its stylesheet default; otherwise { x, y, w, h } in px,
  // where w / h stay null until the user resizes that axis (so the default sizing still applies).
  let box = load();
  let drag = null;

  function load() {
    try {
      const b = JSON.parse(localStorage.getItem(storageKey));
      if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
        return { x: b.x, y: b.y, w: Number.isFinite(b.w) ? b.w : null, h: Number.isFinite(b.h) ? b.h : null };
      }
    } catch { /* unavailable or malformed storage */ }
    return null;
  }
  function save() {
    try {
      if (box) localStorage.setItem(storageKey, JSON.stringify(box));
      else localStorage.removeItem(storageKey);
    } catch { /* storage unavailable — placement lasts for this session only */ }
  }

  // Write `box` to the element, pulling it back inside the app window if needed.
  function place() {
    const s = root.style;
    root.classList.toggle("floated", !!box);
    if (scrim) scrim.classList.toggle("floated", !!box);
    if (!box) { INLINE.forEach((p) => s.removeProperty(p)); return; }
    const vw = window.innerWidth, vh = window.innerHeight;
    const minW = Math.min(minWidth, vw), minH = Math.min(minHeight, vh);
    if (box.w != null) box.w = clamp(box.w, minW, vw);
    if (box.h != null) box.h = clamp(box.h, minH, vh);
    s.transform = "none";
    s.maxWidth = vw + "px";
    s.width = box.w != null ? box.w + "px" : "";
    s.height = box.h != null ? box.h + "px" : "";
    box.x = clamp(box.x, 0, Math.max(0, vw - (box.w ?? root.offsetWidth)));
    box.y = clamp(box.y, 0, vh - (box.h ?? minH));
    s.left = box.x + "px";
    s.top = box.y + "px";
    s.maxHeight = vh - box.y + "px"; // an auto-height dialog scrolls inside rather than running off the bottom
  }

  // Which edges the pointer is on: { l, r, t, b }, or null when it is over the body.
  function edgesAt(e) {
    const r = root.getBoundingClientRect();
    const dl = e.clientX - r.left, dr = r.right - e.clientX, dt = e.clientY - r.top, db = r.bottom - e.clientY;
    let l = dl < EDGE, rr = dr < EDGE, t = dt < EDGE, b = db < EDGE;
    if (!(l || rr || t || b)) return null;
    if ((t || b) && dl < CORNER) l = true;
    if ((t || b) && dr < CORNER) rr = true;
    if ((l || rr) && dt < CORNER) t = true;
    if ((l || rr) && db < CORNER) b = true;
    return { l, r: rr, t, b };
  }
  function cursorFor(g) {
    if (!g) return "";
    if ((g.l && g.t) || (g.r && g.b)) return "nwse-resize";
    if ((g.r && g.t) || (g.l && g.b)) return "nesw-resize";
    return g.l || g.r ? "ew-resize" : "ns-resize";
  }

  // Capture phase: an edge press must win over whatever control sits under it.
  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const edges = edgesAt(e);
    const onHandle = !edges && e.target.closest(handle) && !e.target.closest(CONTROLS);
    if (!edges && !onHandle) return;
    e.preventDefault();
    e.stopPropagation();
    const r = root.getBoundingClientRect();
    drag = { edges, px: e.clientX, py: e.clientY, left: r.left, top: r.top, right: r.right, bottom: r.bottom, moved: false };
    root.setPointerCapture(e.pointerId);
  }, true);

  root.addEventListener("pointermove", (e) => {
    if (!drag) { root.style.cursor = cursorFor(edgesAt(e)); return; }
    const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
    if (!drag.moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return; // a click or double-click, not a drag
    drag.moved = true;
    const vw = window.innerWidth, vh = window.innerHeight;
    const g = drag.edges;
    if (!box) box = { x: drag.left, y: drag.top, w: null, h: null };
    if (!g) {
      box.x = drag.left + dx;
      box.y = drag.top + dy;
    } else {
      const minW = Math.min(minWidth, vw), minH = Math.min(minHeight, vh);
      if (g.l) { box.x = clamp(drag.left + dx, 0, drag.right - minW); box.w = drag.right - box.x; }
      else if (g.r) { box.x = drag.left; box.w = clamp(drag.right + dx, drag.left + minW, vw) - drag.left; }
      if (g.t) { box.y = clamp(drag.top + dy, 0, drag.bottom - minH); box.h = drag.bottom - box.y; }
      else if (g.b) { box.y = drag.top; box.h = clamp(drag.bottom + dy, drag.top + minH, vh) - drag.top; }
    }
    place();
  });

  const end = (e) => {
    if (!drag) return;
    if (root.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId);
    if (drag.moved) save();
    drag = null;
  };
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);

  root.addEventListener("dblclick", (e) => {
    if (!box || !e.target.closest(handle) || e.target.closest(CONTROLS)) return;
    box = null;
    save();
    place();
  });

  window.addEventListener("resize", () => { if (!root.hidden) place(); });

  return { place };
}
