import "./style.css";
import { computeSolarSystem, computeStars, loadCatalog } from "./astro";
import type { StarField, SunInfo } from "./astro";
import { acStatus, aircraftGeoJSON, aircraftObjects, ensureLive } from "./aircraft";
import { ensureHistory, historyCovers, histStatus } from "./history";
import { compassActive, compassSupported, startCompass, stopCompass } from "./compass";
import { compassName } from "./geo";
import type { Observer } from "./geo";
import { MapView } from "./mapview";
import { computeSatellites, loadSatellites, satStatus } from "./satellites";
import { SkyView } from "./skyview";
import { HISTORY_HOURS } from "./config";
import { shareUrl, store } from "./state";
import type { Layers, SkyObject } from "./state";
import { computeHorizon } from "./terrain";
import type { Horizon } from "./terrain";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ---------- visninger ----------
const sky = new SkyView($("sky-wrap"), store.get().cam);
sky.layers = store.get().layers;
let map: MapView | null = null;

sky.onCamera = (cam) => store.set({ cam });
sky.onSelect = (o) => selectObject(o);

// ---------- data ----------
let horizon: Horizon | null = null;
let stars: StarField | null = null;
let bodies: SkyObject[] = [];
let sun: SunInfo = { alt: -30, az: 0 };
let sats: SkyObject[] = [];
let aircraft: SkyObject[] = [];
const last = { stars: 0, starsObs: "", bodies: 0, sats: 0, satsReal: 0, ac: 0, map: 0, info: 0, ui: 0 };

function observer(): Observer {
  const s = store.get();
  return { lat: s.lat, lon: s.lon, h: (s.groundElev ?? 0) + s.eyeHeight };
}
const obsKey = () => { const o = observer(); return `${o.lat.toFixed(4)},${o.lon.toFixed(4)},${o.h.toFixed(0)}`; };

let horizonJob = 0;
async function refreshHorizon(): Promise<void> {
  const s = store.get();
  const job = ++horizonJob;
  horizon = null;
  setStatusExtra("Laster terreng …");
  const h = await computeHorizon(s.lat, s.lon, s.eyeHeight).catch(() => null);
  if (job !== horizonJob) return;
  horizon = h;
  setStatusExtra(h ? "" : "Terrengdata utilgjengelig – viser flat horisont");
  store.set({ groundElev: h ? h.groundElev : 0 });
  updateLocLabel();
  forceRecompute();
}

function forceRecompute(): void {
  last.stars = last.bodies = last.sats = last.ac = 0;
  last.starsObs = "";
}

// ---------- hovedløkke ----------
let prevFrame = performance.now();
function frame(nowPerf: number): void {
  const dtReal = (nowPerf - prevFrame) / 1000;
  prevFrame = nowPerf;
  const s = store.get();
  if (s.playSpeed && s.time !== null) {
    const next = s.time + dtReal * 1000 * s.playSpeed;
    if (next >= Date.now()) store.set({ time: null, playSpeed: 0 }); // tatt igjen sanntid
    else store.s = { ...store.s, time: next }; // stille oppdatering, ingen lyttere per frame
  }
  const t = store.now();
  const date = new Date(t);
  const obs = observer();
  const live = store.get().time === null;
  const realNow = Date.now();

  const okey = obsKey();
  if (Math.abs(t - last.stars) > 5000 || last.starsObs !== okey) {
    stars = computeStars(date, obs);
    last.stars = t; last.starsObs = okey;
  }
  if (Math.abs(t - last.bodies) > 2000) {
    const r = computeSolarSystem(date, obs);
    bodies = r.objects; sun = r.sun;
    last.bodies = t;
  }
  if (s.layers.satellites && (Math.abs(t - last.sats) > 250 || realNow - last.satsReal > 1000)) {
    if (realNow - last.satsReal > 200 || Math.abs(t - last.sats) > 250) {
      sats = computeSatellites(date, obs, sun.alt, s.layers.satAll);
      last.sats = t; last.satsReal = realNow;
    }
  }
  if (s.layers.aircraft) {
    // Sanntid fra proxyen, eller historikk (siste 24 t) når tidslinjen er flyttet bakover
    const tSec = t / 1000;
    const hist = !live && historyCovers(t, realNow);
    if (live) ensureLive(obs.lat, obs.lon);
    else if (hist) ensureHistory(obs.lat, obs.lon, t);
    const show = live || hist;
    if (realNow - last.ac > 100) { aircraft = show ? aircraftObjects(tSec, obs, live) : []; last.ac = realNow; }
    if (map && s.view === "map" && realNow - last.map > (s.playSpeed ? 250 : 1500)) {
      map.setAircraft(show ? aircraftGeoJSON(tSec, live) : { type: "FeatureCollection", features: [] });
      last.map = realNow;
    }
  } else aircraft = [];

  sky.data = { stars, bodies, sats, aircraft, sun, horizon, eyeHeight: s.eyeHeight };
  // følg valgt objekt
  const sel = store.get().selected;
  if (sel && (realNow - last.info > 1000 || followSel)) {
    const fresh = findObject(sel.id);
    if (fresh) {
      if (followSel) sky.setCamera({ ...sky.cam, az: fresh.az, alt: fresh.alt });
      if (realNow - last.info > 1000) { renderInfo(fresh); last.info = realNow; }
    }
  }
  sky.selectedId = sel?.id ?? null;
  sky.invalidate();
  if (s.view === "sky") sky.draw();
  if (realNow - last.ui > 500) { updateTimeUi(); updateStatus(); updateReadout(); last.ui = realNow; }
  requestAnimationFrame(frame);
}

function findObject(id: string): SkyObject | undefined {
  if (id.startsWith("star-") && stars) {
    const n = stars.pos.length / 4;
    for (let i = 0; i < n; i++) { const o = stars.objects(i); if (o.id === id) return o; }
    return undefined;
  }
  return [...bodies, ...sats, ...aircraft].find((o) => o.id === id);
}

// ---------- info ----------
let followSel = false;
function selectObject(o: SkyObject | null): void {
  store.set({ selected: o });
  followSel = false;
  ($("info-follow") as HTMLInputElement).checked = false;
  if (!o) { $("info").hidden = true; return; }
  $("what").hidden = true;
  $("layers").hidden = true;
  renderInfo(o);
  $("info").hidden = false;
}

function renderInfo(o: SkyObject): void {
  $("info-title").textContent = o.name + (o.hidden ? " (skjult bak terreng)" : "");
  const tb = $("info-table");
  tb.replaceChildren(...o.info.map(([k, v]) => {
    const tr = document.createElement("tr");
    const a = document.createElement("td"); a.textContent = k;
    const b = document.createElement("td"); b.textContent = v;
    if (k === "Merk") b.className = "note";
    tr.append(a, b);
    return tr;
  }));
  const link = $("info-link") as HTMLAnchorElement;
  if (o.link) { link.textContent = o.link[0]; link.href = o.link[1]; link.hidden = false; } else link.hidden = true;
}

$("info-center").addEventListener("click", () => {
  const sel = store.get().selected;
  const o = sel && findObject(sel.id);
  if (o) { sky.setCamera({ ...sky.cam, az: o.az, alt: o.alt }, true); }
});
$("info-follow").addEventListener("change", (e) => { followSel = (e.target as HTMLInputElement).checked; });
document.querySelectorAll<HTMLButtonElement>("[data-close]").forEach((b) =>
  b.addEventListener("click", () => {
    const id = b.dataset.close!;
    $(id).hidden = true;
    if (id === "info") { store.set({ selected: null }); followSel = false; }
  }));

// ---------- «Hva er her?» ----------
const KIND_NAME: Record<string, string> = { star: "Stjerne", planet: "Planet", sun: "Sol", moon: "Måne", sat: "Satellitt", aircraft: "Fly" };
$("btn-what").addEventListener("click", () => {
  if (store.get().view !== "sky") setView("sky");
  const list = sky.objectsNearCenter(Math.max(6, sky.cam.fov * 0.18));
  const ul = $("what-list");
  ul.replaceChildren();
  if (!list.length) {
    const li = document.createElement("li");
    li.textContent = "Ingen kjente objekter nær midten. Pek trådkorset mot det du så.";
    ul.append(li);
  }
  for (const o of list.slice(0, 25)) {
    const li = document.createElement("li");
    const a = document.createElement("span");
    a.textContent = o.name;
    const b = document.createElement("span");
    b.className = "k";
    b.textContent = `${KIND_NAME[o.kind]} · ${o.alt.toFixed(0)}° over horisont${o.mag !== undefined ? ` · ${o.mag.toFixed(1)} mag` : ""}`;
    li.append(a, b);
    li.addEventListener("click", () => selectObject(o));
    ul.append(li);
  }
  $("info").hidden = true; $("layers").hidden = true;
  $("what").hidden = false;
});

// ---------- lag ----------
const LAYER_NAMES: [keyof Layers, string][] = [
  ["aircraft", "Fly"], ["satellites", "Satellitter"], ["satAll", "Også usynlige satellitter"],
  ["planets", "Sol, måne, planeter"], ["stars", "Stjerner"], ["constellations", "Stjernebilder"],
  ["labels", "Navn"], ["grid", "Rutenett"], ["terrain", "Terreng-horisont"], ["realisticSky", "Realistisk lysstyrke"],
];
const checks = $("layer-checks");
for (const [k, label] of LAYER_NAMES) {
  const l = document.createElement("label");
  l.className = "chk";
  const i = document.createElement("input");
  i.type = "checkbox";
  i.checked = store.get().layers[k];
  i.addEventListener("change", () => {
    const layers = { ...store.get().layers, [k]: i.checked };
    store.set({ layers });
    sky.layers = layers;
    forceRecompute();
  });
  l.append(i, document.createTextNode(label));
  checks.append(l);
}
const eye = $("eye-height") as HTMLInputElement;
eye.value = String(store.get().eyeHeight);
eye.addEventListener("change", () => {
  const v = Math.max(0, Math.min(3000, Number(eye.value) || 0));
  store.set({ eyeHeight: v });
  refreshHorizon();
});
$("basemap").addEventListener("change", (e) => map?.setBasemap((e.target as HTMLSelectElement).value as "topo" | "osm"));
$("btn-layers").addEventListener("click", () => {
  const el = $("layers");
  el.hidden = !el.hidden;
  if (!el.hidden) { $("info").hidden = true; $("what").hidden = true; loadHealth(); }
});
$("btn-share").addEventListener("click", async () => {
  const url = shareUrl(store.get());
  try { await navigator.clipboard.writeText(url); ($("btn-share") as HTMLButtonElement).textContent = "Kopiert!"; }
  catch { prompt("Kopier lenken:", url); }
  setTimeout(() => (($("btn-share") as HTMLButtonElement).textContent = "Kopier delingslenke"), 2000);
});

function loadHealth(): void {
  const el = $("server-health");
  const ago = acStatus.lastFetch ? Math.round((Date.now() - acStatus.lastFetch) / 1000) : null;
  el.textContent = acStatus.error
    ? `Flydata: ${acStatus.error}`
    : ago === null ? "Flydata: venter på første svar …"
    : `Flydata: ${acStatus.count} fly innen 250 nm, oppdatert for ${ago} s siden${acStatus.upstream ? ` (kilde: ${acStatus.upstream})` : ""}. Satellitter lastet: ${satStatus.loaded}.`;
}

// ---------- visning / kart ----------
function setView(v: "sky" | "map"): void {
  store.set({ view: v });
  $("sky-wrap").hidden = v !== "sky";
  $("map-wrap").hidden = v !== "map";
  $("readout").hidden = v !== "sky";
  $("btn-view").textContent = v === "sky" ? "Kart" : "Himmel";
  if (v === "map") {
    const s = store.get();
    if (!map) {
      map = new MapView($("map"), s.lat, s.lon, {
        onPick: (lat, lon, opts) => {
          store.set({ lat, lon, eyeHeight: opts?.eyeHeight ?? store.get().eyeHeight, groundElev: null });
          eye.value = String(store.get().eyeHeight);
          map!.setObserver(lat, lon);
          refreshHorizon();
          $("hint").hidden = true;
        },
        onAircraft: (hex) => {
          setView("sky");
          const o = findObject(`ac-${hex}`);
          if (o) { selectObject(o); sky.setCamera({ ...sky.cam, az: o.az, alt: o.alt }, true); }
        },
      });
    } else map.resize();
    map.setView(s.lat, s.lon, s.cam.az, s.cam.fov);
    last.map = 0;
  } else {
    sky.invalidate();
  }
}
$("btn-view").addEventListener("click", () => setView(store.get().view === "sky" ? "map" : "sky"));

$("btn-loc").addEventListener("click", () => {
  if (!navigator.geolocation) return;
  setStatusExtra("Henter posisjon …");
  navigator.geolocation.getCurrentPosition(
    (p) => {
      store.set({ lat: p.coords.latitude, lon: p.coords.longitude, groundElev: null });
      map?.setObserver(p.coords.latitude, p.coords.longitude, true);
      refreshHorizon();
      $("hint").hidden = true;
    },
    (e) => setStatusExtra(`Fikk ikke posisjon: ${e.message}`),
    { enableHighAccuracy: true, timeout: 15000 },
  );
});

const compassBtn = $("btn-compass") as HTMLButtonElement;
compassBtn.hidden = !compassSupported();
compassBtn.addEventListener("click", async () => {
  if (compassActive()) { stopCompass(); compassBtn.classList.remove("on"); return; }
  const ok = await startCompass((az, alt) => sky.setCamera({ ...sky.cam, az, alt }, true));
  if (ok) compassBtn.classList.add("on"); else setStatusExtra("Fikk ikke tilgang til kompass/gyro");
});

// ---------- tid ----------
const slider = $("t-slider") as HTMLInputElement;
const tInput = $("t-input") as HTMLInputElement;
const speedSel = $("t-speed") as HTMLSelectElement;

function setTime(ms: number | null): void {
  if (ms !== null && Math.abs(ms - Date.now()) < 3000) ms = null;
  store.set({ time: ms, playSpeed: ms === null ? 0 : store.get().playSpeed });
  forceRecompute();
  updateTimeUi(true);
}
slider.addEventListener("input", () => setTime(Date.now() + Number(slider.value) * 1000));
$("t-live").addEventListener("click", () => { speedSel.value = "0"; setTime(null); });
$("t-back").addEventListener("click", () => setTime(store.now() - 600000));
$("t-fwd").addEventListener("click", () => setTime(store.now() + 600000));
speedSel.addEventListener("change", () => {
  const sp = Number(speedSel.value);
  if (store.get().time === null && sp) store.set({ time: Date.now() - 1000 });
  store.set({ playSpeed: sp });
});
tInput.addEventListener("change", () => {
  if (!tInput.value) return;
  const ms = new Date(tInput.value).getTime();
  if (Number.isFinite(ms)) setTime(ms);
});

const pad = (n: number) => String(n).padStart(2, "0");
function toLocalInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function updateTimeUi(force = false): void {
  const s = store.get();
  const t = store.now();
  $("t-live").classList.toggle("on", s.time === null);
  if (document.activeElement !== slider || force) slider.value = String(Math.round((t - Date.now()) / 1000));
  if (document.activeElement !== tInput || force) tInput.value = toLocalInput(t);
  if (s.playSpeed === 0 && speedSel.value !== "0") speedSel.value = "0";
}

// ---------- statuslinjer ----------
let statusExtra = "";
function setStatusExtra(s: string): void { statusExtra = s; updateStatus(); }

function updateStatus(): void {
  const s = store.get();
  const parts: string[] = [];
  const errs: string[] = [];
  if (s.layers.aircraft) {
    if (s.time === null) {
      parts.push(`Fly: ${aircraft.length}`);
      if (acStatus.error) errs.push(acStatus.error);
    } else if (s.time > Date.now()) parts.push("Fly: ikke for tid fram i tid");
    else if (!historyCovers(s.time)) parts.push(`Fly: historikk finnes bare for siste ${HISTORY_HOURS} t`);
    else if (histStatus.state === "not_configured") parts.push("Fly: historikk er ikke satt opp ennå (bare sanntid)");
    else if (histStatus.state === "loading" && !histStatus.snaps) parts.push("Fly: henter historikk …");
    else if (histStatus.state === "error") errs.push(histStatus.error);
    else if (!histStatus.snaps) parts.push("Fly: ingen lagrede flydata for dette tidspunktet");
    else parts.push(`Fly: ${aircraft.length} (historikk)`);
  }
  if (s.layers.satellites) {
    parts.push(`Satellitter: ${sats.length}${s.layers.satAll ? "" : " synlige"}`);
    if (satStatus.error) errs.push(satStatus.error);
  }
  parts.push(`Sol ${sun.alt.toFixed(0)}°`);
  const el = $("status");
  el.replaceChildren(document.createTextNode(parts.join(" · ")));
  for (const e of [...errs, statusExtra].filter(Boolean)) {
    const sp = document.createElement("span");
    sp.className = "err";
    sp.textContent = ` · ${e}`;
    el.append(sp);
  }
}

function updateReadout(): void {
  const c = sky.cam;
  const s = store.get();
  const t = new Date(store.now());
  const when = s.time === null ? "Sanntid" : t.toLocaleString("nb-NO", { dateStyle: "short", timeStyle: "medium" });
  $("readout").textContent = `${compassName(c.az)} ${c.az.toFixed(0)}° · ${c.alt.toFixed(0)}° opp · ${when}`;
}

function updateLocLabel(): void {
  const s = store.get();
  const ns = s.lat >= 0 ? "N" : "S", ew = s.lon >= 0 ? "Ø" : "V";
  const g = s.groundElev !== null ? ` · bakke ${Math.round(s.groundElev)} m` : "";
  $("loc-label").textContent = `${Math.abs(s.lat).toFixed(3)}° ${ns}, ${Math.abs(s.lon).toFixed(3)}° ${ew}${g} · øye ${s.eyeHeight} m`;
}

store.on((s, changed) => {
  if (changed.has("cam")) {
    if (s.view === "map") map?.setView(s.lat, s.lon, s.cam.az, s.cam.fov);
  }
  if (changed.has("lat") || changed.has("lon") || changed.has("eyeHeight")) { updateLocLabel(); forceRecompute(); }
});

// ---------- oppstart ----------
window.addEventListener("hashchange", () => location.reload());
if (location.hash || localStorage.getItem("bifrost")) $("hint").hidden = true;
setTimeout(() => ($("hint").hidden = true), 12000);
updateLocLabel();
loadCatalog().then(forceRecompute).catch(() => setStatusExtra("Klarte ikke laste stjernekatalogen"));
loadSatellites();
setInterval(loadSatellites, 6 * 3600 * 1000);
refreshHorizon();
requestAnimationFrame(frame);
