import "./style.css";
import { computeSolarSystem, computeStars, loadCatalog } from "./astro";
import type { StarField, SunInfo } from "./astro";
import { acStatus, aircraftGeoJSON, aircraftObjects, ensureLive } from "./aircraft";
import { ensureHistory, historyCovers, histStatus } from "./history";
import { arActive, arPose, arState, arSupported, calibrate, resetCalibration, setFov, startAr, stopAr } from "./ar";
import { compassActive, compassSupported, startCompass, stopCompass } from "./compass";
import { compassName, fmtDist, haversine } from "./geo";
import { coordText, placeName } from "./place";
import type { Observer } from "./geo";
import { BASEMAPS, MapView } from "./mapview";
import type { Basemap } from "./mapview";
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
  if (arActive()) {
    const pose = arPose(sky.canvas.clientWidth, sky.canvas.clientHeight);
    if (pose) sky.setAr(pose);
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
    // Sanntid fra proxyen, eller historikk (siste 7 døgn) når tidslinjen er flyttet bakover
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
  $("info-title").textContent = o.name;
  $("info").dataset.kind = o.kind;
  $("info-kind").textContent = `${KIND_NAME[o.kind] ?? ""}, ${o.alt.toFixed(0)}° over horisonten i retning ${compassName(o.az)}${o.hidden ? ". Skjult bak terrenget" : ""}`;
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
    li.className = "empty";
    li.textContent = "Ingenting kjent nær trådkorset. Snu deg til trådkorset peker der du så lyset, og prøv igjen. Er det fortsatt tomt, kan det være et fly uten transponder, en drone eller noe på bakken.";
    ul.append(li);
  }
  for (const o of list.slice(0, 25)) {
    const li = document.createElement("li");
    li.dataset.kind = o.kind;
    const sw = document.createElement("span");
    sw.className = "sw";
    const a = document.createElement("span");
    a.className = "nm";
    a.textContent = o.name;
    const b = document.createElement("span");
    b.className = "k";
    b.textContent = `${KIND_NAME[o.kind]}, ${o.alt.toFixed(0)}° opp${o.mag !== undefined ? `, lysstyrke ${o.mag.toFixed(1)}` : ""}`;
    li.append(sw, a, b);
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
// ---------- karttype ----------
const basemapSel = $("basemap") as HTMLSelectElement;
const map3dBtn = $("map-3d") as HTMLButtonElement;
for (const [v, label] of BASEMAPS) { const o = document.createElement("option"); o.value = v; o.textContent = label; basemapSel.append(o); }
let basemap: Basemap = "topo";
let map3d = false;
try {
  const b = localStorage.getItem("bifrost-basemap") as Basemap | null;
  if (b && BASEMAPS.some(([v]) => v === b)) basemap = b;
  map3d = localStorage.getItem("bifrost-3d") === "1";
} catch { /* privat modus */ }
basemapSel.value = basemap;
map3dBtn.setAttribute("aria-pressed", String(map3d));
basemapSel.addEventListener("change", () => {
  basemap = basemapSel.value as Basemap;
  map?.setBasemap(basemap);
  try { localStorage.setItem("bifrost-basemap", basemap); } catch { /* privat modus */ }
});
map3dBtn.addEventListener("click", () => {
  map3d = !map3d;
  map3dBtn.setAttribute("aria-pressed", String(map3d));
  map?.set3d(map3d);
  try { localStorage.setItem("bifrost-3d", map3d ? "1" : "0"); } catch { /* privat modus */ }
});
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
  $("btn-view").dataset.view = v;
  if (v === "map") {
    const s = store.get();
    if (!map) {
      map = new MapView($("map"), s.lat, s.lon, {
        onPick: (lat, lon, opts) => {
          pointName = opts?.name ?? null;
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
      map.setBasemap(basemap);
      if (map3d) map.set3d(true);
    } else map.resize();
    map.setView(s.lat, s.lon, s.cam.az, s.cam.fov);
    last.map = 0;
  } else {
    sky.invalidate();
  }
}
$("btn-view").addEventListener("click", () => setView(store.get().view === "sky" ? "map" : "sky"));

$("btn-loc").addEventListener("click", () => useMyLocation());
function useMyLocation(): void {
  if (!navigator.geolocation) return;
  setStatusExtra("Henter posisjon …");
  navigator.geolocation.getCurrentPosition(
    (p) => {
      pointName = null;
      store.set({ lat: p.coords.latitude, lon: p.coords.longitude, groundElev: null });
      map?.setObserver(p.coords.latitude, p.coords.longitude, true);
      refreshHorizon();
      $("hint").hidden = true;
    },
    (e) => setStatusExtra(`Fikk ikke posisjonen (${e.message}). Velg hvor du står i kartet.`),
    { enableHighAccuracy: true, timeout: 15000 },
  );
}

const compassBtn = $("btn-compass") as HTMLButtonElement;
compassBtn.hidden = !compassSupported();
$("compass-row").hidden = !compassSupported();
$("btn-compass-alt").addEventListener("click", () => { $("layers").hidden = true; compassBtn.click(); });
compassBtn.addEventListener("click", async () => {
  const alt = $("btn-compass-alt");
  if (compassActive()) { stopCompass(); compassBtn.classList.remove("on"); alt.textContent = "Styr med kompasset, uten kamera"; return; }
  const ok = await startCompass((az, alt) => sky.setCamera({ ...sky.cam, az, alt }, true));
  if (ok) { compassBtn.classList.add("on"); alt.textContent = "Slå av kompasstyring"; }
  else setStatusExtra("Fikk ikke tilgang til kompass og gyro. Tillat bevegelse og retning for nettsiden.");
});

// ---------- kameravisning ----------
const arBtn = $("btn-ar");
arBtn.hidden = !arSupported();
let calibrating = false;

function arMessage(text: string | null, actions = false): void {
  $("ar-msg").hidden = !text;
  $("ar-msg-text").textContent = text ?? "";
  $("ar-msg-actions").hidden = !actions;
}

// Navnet på punktet man står på (f.eks. en innretning), hvis kjent. Ellers slås det opp hos Kartverket.
let pointName: string | null = null;
type ArWhere = "gps" | "map";
let arWhere: ArWhere | null = null;
/** Punktet som var valgt i kartet da kameravisningen startet. */
let mapPoint: { lat: number; lon: number; name: string | null } | null = null;
let gpsWatch: number | null = null;
let gpsFix = false;

function rememberMapPoint(): void {
  const s = store.get();
  mapPoint = { lat: s.lat, lon: s.lon, name: pointName };
}

/** Viser navnet på kartpunktet (og slår det opp hvis det ikke er kjent). */
function withPointName(cb: (text: string) => void): void {
  const mp = mapPoint;
  if (!mp) return;
  const coords = coordText(mp.lat, mp.lon);
  if (mp.name) { cb(mp.name); return; }
  cb(coords);
  placeName(mp.lat, mp.lon).then((n) => { if (n && mapPoint === mp) { mp.name = n; cb(n); } });
}

function setArPos(text: string, warn = false): void {
  const b = $("ar-pos");
  b.textContent = text;
  b.classList.toggle("warn", warn);
}

/** Valget mellom GPS og kartpunkt. Kameraet startes først når brukeren har valgt. */
function showWhere(): void {
  $("ar-offer").hidden = true;
  $("hint").hidden = true;
  if (arWhere !== "gps") rememberMapPoint();
  withPointName((t) => ($("ar-where-map-name").textContent = `${t}. Velg dette hvis du står der, eller ser på en observasjon fra det stedet.`));
  $("ar-where").hidden = false;
  if (!navigator.geolocation) ($("ar-where-gps") as HTMLButtonElement).disabled = true;
}

function stopGps(): void {
  if (gpsWatch !== null) navigator.geolocation.clearWatch(gpsWatch);
  gpsWatch = null;
}

function useGps(): void {
  arWhere = "gps";
  gpsFix = false;
  stopGps();
  setArPos("Venter på GPS …", true);
  if (!navigator.geolocation) { useMapPoint("Telefonen gir ikke posisjon."); return; }
  gpsWatch = navigator.geolocation.watchPosition(
    (p) => {
      if (arWhere !== "gps") return;
      const { latitude: lat, longitude: lon, accuracy } = p.coords;
      const s = store.get();
      const moved = haversine(s.lat, s.lon, lat, lon);
      const first = !gpsFix;
      gpsFix = true;
      if (first || moved > 50) {
        pointName = null;
        store.set({ lat, lon, groundElev: first ? null : s.groundElev });
        map?.setObserver(lat, lon);
        if (first || moved > 300) refreshHorizon();
      }
      const acc = Math.round(accuracy);
      setArPos(`Din posisjon, GPS ±${acc < 1000 ? `${acc} m` : fmtDist(acc)}`, acc > 500);
      if (first && mapPoint) {
        const d = haversine(mapPoint.lat, mapPoint.lon, lat, lon);
        if (d > 2000) {
          withPointName((t) => arMessage(`GPS-posisjonen din er ${fmtDist(d)} fra punktet du hadde valgt i kartet (${t}). Himmelen vises nå for der du står.`));
          setTimeout(() => { if (!calibrating) arMessage(null); }, 9000);
        }
      }
    },
    (e) => {
      if (arWhere !== "gps") return;
      if (gpsFix) { setArPos("GPS borte, bruker siste posisjon", true); return; }
      useMapPoint(e.code === e.PERMISSION_DENIED ? "Fikk ikke lov til å bruke posisjonen." : "Fant ikke GPS-posisjonen.");
    },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
  );
}

/** Bruker punktet i kartet. `why` er satt når GPS ikke virket. */
function useMapPoint(why?: string): void {
  arWhere = "map";
  stopGps();
  const mp = mapPoint;
  const s = store.get();
  if (mp && (Math.abs(mp.lat - s.lat) > 1e-6 || Math.abs(mp.lon - s.lon) > 1e-6)) {
    pointName = mp.name;
    store.set({ lat: mp.lat, lon: mp.lon, groundElev: null });
    map?.setObserver(mp.lat, mp.lon);
    refreshHorizon();
  }
  withPointName((t) => {
    setArPos(`Kartpunkt: ${t}`, !!why);
    arMessage(why
      ? `${why} Viser himmelen for punktet i kartet: ${t}. Står du et annet sted, blir fly og satellitter feil. Trykk på posisjonen øverst for å prøve GPS igjen.`
      : `Viser himmelen for punktet i kartet: ${t}. Står du et annet sted, blir fly og satellitter feil.`);
  });
  setTimeout(() => { if (!calibrating) arMessage(null); }, why ? 12000 : 7000);
}

async function enterAr(where: ArWhere): Promise<void> {
  $("ar-where").hidden = true;
  try { localStorage.setItem("bifrost-ar-offer", "1"); } catch { /* privat modus */ }
  // Kalles direkte fra trykket: startAr ber om kompass/gyro og kamera, og GPS spørres i samme trykk.
  const started = startAr($("sky-wrap"));
  if (where === "gps") useGps();
  const res = await started;
  if (!res.ok) {
    stopGps(); arWhere = null;
    setStatusExtra(res.message ?? "Kameravisningen kunne ikke startes.");
    return;
  }
  if (compassActive()) { stopCompass(); compassBtn.classList.remove("on"); }
  setStatusExtra("");
  setView("sky");
  speedSel.value = "0";
  store.set({ time: null, playSpeed: 0, selected: null });
  ["info", "what", "layers"].forEach((id) => ($(id).hidden = true));
  document.body.classList.add("ar");
  $("ar-bar").hidden = false;
  if (where === "map") useMapPoint();
  else if (arWhere === "gps" && $("ar-msg").hidden) {
    arMessage("Hold telefonen mot himmelen. Stemmer ikke merkene med det du ser, trykk Kalibrer.");
    setTimeout(() => { if (!calibrating && gpsFix) arMessage(null); }, 6000);
  }
  forceRecompute();
}

function chooseWhere(where: ArWhere): void {
  $("ar-where").hidden = true;
  if (!arActive()) { void enterAr(where); return; }
  if (where === "gps") useGps(); else useMapPoint();
}
$("ar-where-gps").addEventListener("click", () => chooseWhere("gps"));
$("ar-where-map").addEventListener("click", () => chooseWhere("map"));
$("ar-where-cancel").addEventListener("click", () => ($("ar-where").hidden = true));
$("ar-pos").addEventListener("click", showWhere);

function exitAr(): void {
  stopAr();
  stopGps();
  arWhere = null;
  calibrating = false;
  $("ar-cal").classList.remove("on");
  document.body.classList.remove("ar");
  $("ar-bar").hidden = true;
  arMessage(null);
  const cam = { ...sky.cam, fov: Math.max(40, Math.min(120, sky.cam.fov)) };
  sky.setAr(null);
  sky.setCamera(cam, true);
}

arBtn.addEventListener("click", () => (arActive() ? exitAr() : showWhere()));
$("ar-offer-start").addEventListener("click", showWhere);
$("ar-offer-skip").addEventListener("click", () => {
  $("ar-offer").hidden = true;
  try { localStorage.setItem("bifrost-ar-offer", "1"); } catch { /* privat modus */ }
});
$("ar-exit").addEventListener("click", exitAr);
$("ar-cal").addEventListener("click", () => {
  calibrating = !calibrating;
  $("ar-cal").classList.toggle("on", calibrating);
  arMessage(calibrating ? "Trykk der du ser månen, en planet, en lys stjerne eller et fly i kamerabildet." : null, calibrating);
});
$("ar-cal-cancel").addEventListener("click", () => { calibrating = false; $("ar-cal").classList.remove("on"); arMessage(null); });
$("ar-cal-reset").addEventListener("click", () => {
  resetCalibration();
  calibrating = false; $("ar-cal").classList.remove("on");
  arMessage("Kalibreringen er nullstilt. Merkene følger nå bare kompasset.");
  setTimeout(() => arMessage(null), 4000);
});
sky.onArPinch = (factor) => setFov(arState.fovLong / factor);
sky.onArTap = (x, y) => {
  if (!calibrating) return false;
  const dir = sky.arDirAt(x, y);
  if (!dir) return true;
  // Kandidater: måne, planeter, lyse stjerner og fly. Nærmeste innen 25° vinner.
  const cands: SkyObject[] = [...bodies.filter((b) => b.kind !== "sun" && (b.kind === "moon" || (b.mag ?? 9) < 2.5)), ...aircraft];
  if (stars) {
    const n = stars.pos.length / 4;
    for (let i = 0; i < n; i++) if (stars.pos[i * 4 + 2] < 1.5 && stars.pos[i * 4 + 1] > 0) cands.push(stars.objects(i));
  }
  const D = Math.PI / 180;
  const ang = (a: SkyObject) => Math.acos(Math.max(-1, Math.min(1,
    Math.sin(a.alt * D) * Math.sin(dir.alt * D) + Math.cos(a.alt * D) * Math.cos(dir.alt * D) * Math.cos((a.az - dir.az) * D)))) / D;
  let best: SkyObject | null = null, bestA = 25;
  for (const o of cands) { if (sky.farBelow(o.az, o.alt)) continue; const a = ang(o); if (a < bestA) { bestA = a; best = o; } }
  if (!best) {
    arMessage("Fant ingen måne, planet, lys stjerne eller fly nær der du trykket. Prøv igjen.", true);
    return true;
  }
  const err = calibrate(best.az, dir.az);
  calibrating = false;
  $("ar-cal").classList.remove("on");
  arMessage(`Rettet inn mot ${best.name} (${err > 0 ? "+" : ""}${err.toFixed(0)}°). Gjenta med et annet objekt om merkene fortsatt bommer.`);
  setTimeout(() => { if (!calibrating) arMessage(null); }, 5000);
  return true;
};
if (arSupported()) {
  let asked = false;
  try { asked = localStorage.getItem("bifrost-ar-offer") === "1"; } catch { /* privat modus */ }
  if (!asked) { $("ar-offer").hidden = false; $("hint").hidden = true; }
}

// ---------- nattsyn ----------
const nightBtn = $("btn-night");
function setNight(on: boolean): void {
  document.body.classList.toggle("night", on);
  nightBtn.classList.toggle("on", on);
  nightBtn.setAttribute("aria-pressed", String(on));
  try { localStorage.setItem("bifrost-night", on ? "1" : "0"); } catch { /* privat modus */ }
}
nightBtn.addEventListener("click", () => setNight(!document.body.classList.contains("night")));
try { if (localStorage.getItem("bifrost-night") === "1") setNight(true); } catch { /* privat modus */ }

// ---------- tid ----------
const slider = $("t-slider") as HTMLInputElement;
const tInput = $("t-input") as HTMLInputElement;
const speedSel = $("t-speed") as HTMLSelectElement;
const rangeSel = $("t-range") as HTMLSelectElement;
const FUTURE_S = 12 * 3600;

/** Setter tidslinjens lengde bakover (1 eller 7 døgn) og tegner skalaen på nytt. */
function setRange(days: number): void {
  const back = days * 86400;
  const total = back + FUTURE_S;
  slider.min = String(-back);
  slider.step = days > 1 ? "60" : "10";
  slider.setAttribute("aria-label", `Tidspunkt, fra ${days > 1 ? `${days} døgn` : "24 timer"} siden til 12 timer fram`);
  rangeSel.value = String(days);
  const marks: [number, string, boolean][] = days > 1
    ? [...Array.from({ length: days }, (_, i): [number, string, boolean] => [-(days - i) * 86400, i === 0 ? `−${days} d` : `−${days - i}`, false]), [0, "nå", true]]
    : [[-86400, "−24 t", false], [-64800, "−18", false], [-43200, "−12", false], [-21600, "−6", false], [0, "nå", true], [21600, "+6", false], [43200, "+12 t", false]];
  const ticks = document.querySelector(".ticks")!;
  ticks.replaceChildren(...marks.map(([s, label, now]) => {
    const sp = document.createElement("span");
    sp.style.setProperty("--p", String((s + back) / total));
    if (now) sp.className = "now";
    sp.textContent = label;
    return sp;
  }));
}
rangeSel.addEventListener("change", () => { setRange(Number(rangeSel.value)); updateTimeUi(true); });
setRange(1);

function setTime(ms: number | null): void {
  if (ms !== null && Math.abs(ms - Date.now()) < 3000) ms = null;
  if (ms !== null && ms < Date.now() - 86400e3 && rangeSel.value === "1") setRange(7);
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
  const past = s.time !== null;
  $("t-live").classList.toggle("on", !past);
  $("t-live").querySelector(".t-live-label")!.textContent = past ? "Gå til nå" : "Sanntid";
  document.querySelector(".timebar")!.classList.toggle("past", past);
  if (document.activeElement !== slider || force) slider.value = String(Math.round((t - Date.now()) / 1000));
  if (document.activeElement !== tInput || force) tInput.value = toLocalInput(t);
  if (s.playSpeed === 0 && speedSel.value !== "0") speedSel.value = "0";
}

// ---------- statuslinjer ----------
let statusExtra = "";
function setStatusExtra(s: string): void { statusExtra = s; updateStatus(); }

function legendItem(cls: string, main: string, sub = ""): HTMLElement {
  const sp = document.createElement("span");
  sp.className = `k ${cls}`;
  sp.append(document.createElement("i"), document.createTextNode(main));
  if (sub) { const e = document.createElement("span"); e.className = "sub"; e.textContent = sub; sp.append(e); }
  return sp;
}

function sunText(alt: number): string {
  if (alt > 0) return `Sola er ${alt.toFixed(0)}° over horisonten`;
  if (alt > -6) return "Skumring";
  if (alt > -12) return "Nautisk skumring";
  if (alt > -18) return "Astronomisk skumring";
  return "Mørkt";
}

function updateStatus(): void {
  const s = store.get();
  const legend = document.createElement("div");
  legend.className = "legend";
  const errs: string[] = [];
  if (s.layers.aircraft) {
    if (s.time === null) {
      legend.append(legendItem("ac", `${aircraft.length} fly`));
      if (acStatus.error) errs.push(acStatus.error);
    } else if (s.time > Date.now()) legend.append(legendItem("ac", "Fly", "vises ikke fram i tid"));
    else if (!historyCovers(s.time)) legend.append(legendItem("ac", "Fly", `bare de siste ${HISTORY_HOURS / 24} døgnene`));
    else if (histStatus.state === "not_configured") legend.append(legendItem("ac", "Fly", "bare i sanntid, historikk er ikke satt opp"));
    else if (histStatus.state === "loading" && !histStatus.snaps) legend.append(legendItem("ac", "Fly", "henter historikk …"));
    else if (histStatus.state === "error") errs.push(histStatus.error);
    else if (!histStatus.snaps) legend.append(legendItem("ac", "Fly", "ingen lagrede data for dette tidspunktet"));
    else legend.append(legendItem("ac", `${aircraft.length} fly`, "fra historikken"));
  }
  if (s.layers.satellites) {
    legend.append(legendItem("sat", `${sats.length} satellitter`, s.layers.satAll ? "" : "synlige"));
    if (satStatus.error) errs.push(satStatus.error);
  }
  legend.append(legendItem("sun", sunText(sun.alt)));
  if (arActive() && arState.error) errs.push(arState.error);
  const el = $("status");
  el.replaceChildren(legend);
  for (const e of [...errs, statusExtra].filter(Boolean)) {
    const d = document.createElement("div");
    d.className = "err";
    d.textContent = e;
    el.append(d);
  }
}

function updateReadout(): void {
  const c = sky.cam;
  const s = store.get();
  const t = new Date(store.now());
  const el = $("readout");
  const hdg = document.createElement("span"); hdg.className = "hdg"; hdg.textContent = `${compassName(c.az)} ${c.az.toFixed(0)}°`;
  const elv = document.createElement("span"); elv.className = "el"; elv.textContent = `${c.alt.toFixed(0)}° opp`;
  const when = document.createElement("span"); when.className = "when";
  when.textContent = s.time === null ? "nå" : t.toLocaleString("nb-NO", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  el.replaceChildren(hdg, elv, when);
  el.classList.toggle("past", s.time !== null);
}

function updateLocLabel(): void {
  const s = store.get();
  const ns = s.lat >= 0 ? "N" : "S", ew = s.lon >= 0 ? "Ø" : "V";
  const nf = (v: number, d: number) => v.toLocaleString("nb-NO", { minimumFractionDigits: d, maximumFractionDigits: d });
  const pos = document.createElement("b");
  pos.textContent = `${nf(Math.abs(s.lat), 3)}° ${ns} ${nf(Math.abs(s.lon), 3)}° ${ew}`;
  const g = s.groundElev !== null ? `, bakken ${Math.round(s.groundElev)} moh.` : "";
  $("loc-label").replaceChildren(pos, document.createTextNode(`${g}, øyne ${nf(s.eyeHeight, s.eyeHeight % 1 ? 1 : 0)} m over`));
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

// Bare under utvikling: gjør tilstanden tilgjengelig for automatiske tester.
if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__bifrost = { sky, store };
