// Fly: sanntid fra ADS-B (readsb v2-format) via proxyen, og historikk (history.ts) når tidslinjen er flyttet bakover.
import { ADSB_POLL_MS, ADSB_PROXY, ADSB_RADIUS_NM } from "./config";
import { FT, Topocentric, fmtDist, haversine } from "./geo";
import type { Observer } from "./geo";
import type { SkyObject } from "./state";
import { histInfo, historyStatesAt, historyTrail } from "./history";

type Sample = [number, number, number, number | null, number | null, number | null, number | null, string | null, string | null];
// ts (s), lat, lon, alt_ft, gs, trk, vr, flight, src

interface AcInfo { reg?: string; type?: string; desc?: string; owner?: string; cat?: string; mil?: boolean }

const tracks = new Map<string, Sample[]>();
const info = new Map<string, AcInfo>();
let lastFetch = 0;
let lastCenter: [number, number] | null = null;
let inflight = false;
export const acStatus = { error: "", count: 0, lastFetch: 0, upstream: "" };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function ingest(js: Record<string, unknown>): void {
  let now = Number(js.now ?? Date.now());
  if (now > 1e11) now /= 1000;
  if (Math.abs(now - Date.now() / 1000) > 300) now = Date.now() / 1000;
  const list = (js.ac ?? js.aircraft ?? []) as Record<string, unknown>[];
  for (const a of list) {
    const hex = String(a.hex ?? "").toLowerCase();
    const lat = num(a.lat), lon = num(a.lon);
    if (!hex || lat === null || lon === null) continue;
    const seenPos = num(a.seen_pos) ?? num(a.seen) ?? 0;
    if (seenPos > 60) continue;
    const ts = Math.round((now - seenPos) * 10) / 10;
    const ground = a.alt_baro === "ground";
    const alt = ground ? null : num(a.alt_geom) ?? num(a.alt_baro);
    const s: Sample = [ts, lat, lon, alt, num(a.gs), num(a.track) ?? num(a.true_heading), num(a.baro_rate) ?? num(a.geom_rate),
      typeof a.flight === "string" ? a.flight.trim() || null : null, typeof a.type === "string" ? a.type : null];
    let arr = tracks.get(hex);
    if (!arr) tracks.set(hex, (arr = []));
    if (!arr.length || arr[arr.length - 1][0] < ts) arr.push(s);
    const flags = num(a.dbFlags) ?? 0;
    const prev = info.get(hex) ?? {};
    info.set(hex, {
      reg: (a.r as string) ?? prev.reg, type: (a.t as string) ?? prev.type, desc: (a.desc as string) ?? prev.desc,
      owner: (a.ownOp as string) ?? prev.owner, cat: (a.category as string) ?? prev.cat, mil: prev.mil || (flags & 1) === 1,
    });
  }
  // hold bare de siste 3 minuttene
  const cutoff = Date.now() / 1000 - 180;
  for (const [hex, arr] of tracks) {
    while (arr.length && arr[0][0] < cutoff) arr.shift();
    if (!arr.length) { tracks.delete(hex); info.delete(hex); }
  }
}

/** Kalles hver frame; henter nye data hvert ADSB_POLL_MS ms. */
export function ensureLive(lat: number, lon: number): void {
  const now = Date.now();
  const moved = !lastCenter || haversine(lat, lon, lastCenter[0], lastCenter[1]) > 40000;
  if (inflight || (!moved && now - lastFetch < ADSB_POLL_MS)) return;
  if (!moved && acStatus.error && now - lastFetch < 20000) return; // vent litt etter feil
  inflight = true;
  lastFetch = now;
  if (moved) { tracks.clear(); info.clear(); }
  lastCenter = [lat, lon];
  const url = `${ADSB_PROXY.replace(/\/$/, "")}/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${ADSB_RADIUS_NM}`;
  fetch(url)
    .then(async (r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      acStatus.upstream = r.headers.get("x-bifrost-upstream") ?? "";
      ingest(await r.json());
      acStatus.error = "";
      acStatus.lastFetch = Date.now();
    })
    .catch((e) => { acStatus.error = `Flydata utilgjengelig (${(e as Error).message})`; })
    .finally(() => { inflight = false; });
}

export interface AcState {
  hex: string; lat: number; lon: number; altFt: number | null; gs: number | null; trk: number | null;
  vr: number | null; flight: string | null; src: string | null; age: number; extrapolated: boolean; gap?: number;
}

/** Info om et fly: fra sanntid, ellers fra historikken. */
function infoFor(hex: string): AcInfo {
  const i = info.get(hex);
  if (i) return i;
  const h = histInfo.get(hex);
  if (!h) return {};
  const [, reg, type, desc, owner, cat, mil] = h;
  return { reg: reg || undefined, type: type || undefined, desc: desc || undefined, owner: owner || undefined, cat: cat || undefined, mil: mil === 1 };
}

/** Posisjon for alle fly ved tidspunkt t (sekunder). Sanntid: siste måling + dødregning. Historikk: interpolert. */
export function statesAt(tSec: number, live = true): AcState[] {
  if (!live) {
    const hs = historyStatesAt(tSec);
    acStatus.count = hs.length;
    return hs;
  }
  const out: AcState[] = [];
  for (const [hex, arr] of tracks) {
    const a = arr[arr.length - 1];
    if (!a) continue;
    const dt = tSec - a[0];
    if (dt > 60) continue;
    let lat = a[1], lon = a[2];
    const alt = a[3], gs = a[4], trk = a[5];
    let extrapolated = false;
    if (dt > 0 && gs != null && trk != null && alt != null) {
      const d = gs * 0.514444 * Math.min(dt, 30);
      const br = (trk * Math.PI) / 180;
      lat += (d * Math.cos(br)) / 111320;
      lon += (d * Math.sin(br)) / (111320 * Math.cos((lat * Math.PI) / 180));
      extrapolated = dt > 2;
    }
    out.push({ hex, lat, lon, altFt: alt, gs, trk, vr: a[6], flight: a[7], src: a[8], age: dt, extrapolated });
  }
  acStatus.count = out.length;
  return out;
}

function trailFor(hex: string, tSec: number, topo: Topocentric, live: boolean): [number, number][] {
  const arr = live ? tracks.get(hex) : historyTrail(hex, tSec);
  if (!arr) return [];
  const pts: [number, number][] = [];
  for (const s of arr) {
    if (s[0] < tSec - 120 || s[3] == null) continue;
    const l = topo.look(s[1], s[2], s[3] * FT);
    pts.push([l.az, l.alt]);
  }
  return pts;
}

const CAT: Record<string, string> = {
  A1: "Lett fly", A2: "Lite fly", A3: "Stort fly", A4: "Stort fly (B757)", A5: "Tungt fly", A6: "Høyytelsesfly",
  A7: "Helikopter", B1: "Seilfly", B2: "Ballong", B4: "Ultralett", B6: "Drone (UAV)", C1: "Kjøretøy (bakke)",
};
const SRC: Record<string, string> = {
  adsb_icao: "ADS-B", adsb_icao_nt: "ADS-B", adsr_icao: "ADS-R", tisb_icao: "TIS-B", mlat: "MLAT (beregnet)", mode_s: "Mode S (uten posisjon)",
};

export function aircraftObjects(tSec: number, obs: Observer, live = true): SkyObject[] {
  const topo = new Topocentric(obs);
  const out: SkyObject[] = [];
  for (const s of statesAt(tSec, live)) {
    const i = infoFor(s.hex);
    const onGround = s.altFt == null;
    const hM = onGround ? 0 : s.altFt! * FT;
    const l = topo.look(s.lat, s.lon, hM);
    if (l.alt < -3) continue;
    const callsign = s.flight || i.reg || s.hex.toUpperCase();
    const heli = i.cat === "A7";
    out.push({
      kind: "aircraft", id: `ac-${s.hex}`, name: callsign, az: l.az, alt: l.alt,
      color: i.mil ? "#ffb347" : heli ? "#9fff9f" : "#ffd75e",
      trail: [...trailFor(s.hex, tSec, topo, live)],
      label: `${callsign}${onGround ? "" : " " + Math.round((s.altFt ?? 0) / 100) * 100 + " ft"}`,
      heading: s.trk ?? undefined,
      info: [
        ["Type", heli ? "Helikopter" : i.mil ? "Fly (militært)" : CAT[i.cat ?? ""] ?? "Fly"],
        ["Kallesignal", s.flight ?? "–"],
        ["Registrering", i.reg ?? "–"],
        ["Flytype", [i.type, i.desc].filter(Boolean).join(" – ") || "–"],
        ["Operatør", i.owner ?? "–"],
        ["Høyde", onGround ? "På bakken" : `${Math.round(s.altFt!).toLocaleString("nb-NO")} ft (${Math.round(hM).toLocaleString("nb-NO")} m)`],
        ["Fart", s.gs != null ? `${Math.round(s.gs)} kn (${Math.round(s.gs * 1.852)} km/t)` : "–"],
        ["Kurs", s.trk != null ? `${Math.round(s.trk)}°` : "–"],
        ["Avstand fra deg", fmtDist(l.range)],
        ["Høyde over horisont", `${l.alt.toFixed(1)}°`],
        ["Retning", `${l.az.toFixed(0)}°`],
        ["Kilde", (SRC[s.src ?? ""] ?? (s.src || "ukjent")) + sourceNote(s, live)],
        ["ICAO-hex", s.hex.toUpperCase()],
      ],
      link: live
        ? ["Se på adsb.lol", `https://adsb.lol/?icao=${s.hex}`]
        : ["Se sporet på adsb.lol", `https://adsb.lol/?icao=${s.hex}&showTrace=${new Date(tSec * 1000).toISOString().slice(0, 10)}`],
    });
  }
  return out;
}

function sourceNote(s: AcState, live: boolean): string {
  if (s.extrapolated) return ` (beregnet fra måling ${Math.round(s.age)} s før)`;
  if (!live && s.gap && s.gap > 0) return ` (historikk, interpolert mellom målinger ${Math.round(s.gap)} s fra hverandre)`;
  return live ? "" : " (historikk)";
}

/** GeoJSON for kartet. */
export function aircraftGeoJSON(tSec: number, live = true): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: statesAt(tSec, live).map((s) => {
      const i = infoFor(s.hex);
      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [s.lon, s.lat] },
        properties: { hex: s.hex, label: s.flight || i.reg || s.hex.toUpperCase(), trk: s.trk ?? 0, alt: s.altFt ?? 0, heli: i.cat === "A7", mil: !!i.mil },
      };
    }),
  };
}
