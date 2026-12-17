// Display preferences belong to the device, never to a saved plan.
const KEY = "overture.appearance.v1";
const SIZES = ["compact", "standard", "large", "extra-large"];
const ZOOM = [90, 100, 110, 125, 150, 175, 200];

export function preferences(value) {
  return {
    size: SIZES.includes(value?.size) ? value.size : "standard",
    zoom: ZOOM.includes(value?.zoom) ? value.zoom : 100,
  };
}

export function zoomShortcut(event, current) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing) return null;
  if (event.key === "0") return 100;
  if (event.key === "+" || event.key === "=") return ZOOM[ZOOM.indexOf(current) + 1] ?? current;
  if (event.key === "-") return ZOOM[ZOOM.indexOf(current) - 1] ?? current;
  return null;
}

export function initAppearance({ nativeZoom = false }) {
  const root = document.documentElement;
  const dialog = document.getElementById("appearance");
  const trigger = document.getElementById("appearanceBtn");
  const size = dialog.querySelector("#textSize");
  const zoom = dialog.querySelector("#interfaceZoom");
  const minus = dialog.querySelector("#zoomOut");
  const plus = dialog.querySelector("#zoomIn");
  const status = dialog.querySelector("#appearanceStatus");
  for (const percent of ZOOM) zoom.add(new Option(percent + "%", percent));

  let state = preferences();
  try { state = preferences(JSON.parse(localStorage.getItem(KEY))); } catch { /* unavailable or malformed storage */ }

  function render() {
    root.dataset.textSize = size.value = state.size;
    zoom.value = String(state.zoom);
    minus.disabled = state.zoom === ZOOM[0];
    plus.disabled = state.zoom === ZOOM[ZOOM.length - 1];
    trigger.title = "Appearance · " + size.selectedOptions[0].text + " · " + zoom.value + "%";
  }

  // Serialize native changes so rapid shortcuts cannot restore an older level.
  let pending = Promise.resolve();
  let appliedZoom = 100;
  function apply(next) {
    state = next;
    render();
    pending = pending.then(async () => {
      if (state !== next) return;
      status.textContent = "";
      try {
        if (nativeZoom) {
          if (appliedZoom !== next.zoom) {
            await window.__TAURI__.webview.getCurrentWebview().setZoom(next.zoom / 100);
            appliedZoom = next.zoom;
          }
        } else {
          // Browser preview and Macs without WKWebView page zoom.
          root.style.zoom = String(next.zoom / 100);
          root.style.setProperty("--viewport-height", (10000 / next.zoom) + "vh");
        }
        if (state !== next) return;
      } catch {
        if (state !== next) return;
        state = { ...next, zoom: appliedZoom };
        render();
        status.textContent = "Could not change interface zoom.";
      }
      try { localStorage.setItem(KEY, JSON.stringify(state)); }
      catch { status.textContent = "Display settings will last for this session only."; }
    });
  }

  const done = dialog.querySelector("#appearanceDone");
  if (typeof dialog.showModal === "function") {
    trigger.addEventListener("click", () => dialog.showModal());
    done.addEventListener("click", () => dialog.close());
  } else {
    // Before Safari 15.4, present the same controls as a nonmodal panel.
    dialog.classList.add("appearance-panel");
    dialog.setAttribute("role", "dialog");
    const close = () => {
      dialog.removeAttribute("open");
      trigger.focus();
    };
    trigger.addEventListener("click", () => {
      dialog.setAttribute("open", "");
      size.focus();
    });
    done.addEventListener("click", close);
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") close();
    });
  }
  dialog.querySelector("#appearanceReset").addEventListener("click", () => apply(preferences()));
  size.addEventListener("change", () => apply({ ...state, size: size.value }));
  zoom.addEventListener("change", () => apply({ ...state, zoom: Number(zoom.value) }));
  minus.addEventListener("click", () => apply({ ...state, zoom: ZOOM[zoom.selectedIndex - 1] }));
  plus.addEventListener("click", () => apply({ ...state, zoom: ZOOM[zoom.selectedIndex + 1] }));
  document.addEventListener("keydown", (event) => {
    const level = zoomShortcut(event, state.zoom);
    if (level === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (level !== state.zoom) apply({ ...state, zoom: level });
  }, true);
  apply(state);
}
