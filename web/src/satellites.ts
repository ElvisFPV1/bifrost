// Satellitter: banedata (OMM fra CelesTrak via egen server) + SGP4 i nettleseren.
import {
  ecfToEci, ecfToLookAngles, eciToEcf, eciToGeodetic, geodeticToEcf, gstime, jday, json2satrec, propagate, shadowFraction, sunPos,
} from "satellite.js";
import type { SatRec } from "satellite.js";
const sat = { ecfToEci, ecfToLookAngles, eciToEcf, eciToGeodetic, geodeticToEcf, gstime, jday, json2satrec, propagate, shadowFraction, sunPos };
import { DEG, RAD, fmtDist } from "./geo";
import { CELESTRAK_URL, TLE_GROUPS, TLE_MAX_AGE_MS } from "./config";
import type { Observer } from "./geo";
import type { SkyObject } from "./state";

interface SatEntry {
  rec: SatRec;
  name: string;
  norad: number;
  groups: string[];
  stdMag: number;
  epoch: string;
}

let sats: SatEntry[] = [];
let candidates: number[] = [];
let lastCoarse = { t: 0, lat: 999, lon: 999 };
export const satStatus = { loaded: 0, error: "" as string, updated: 0 };

function stdMagFor(name: string, groups: string[]): number {
  const n = name.toUpperCase();
  if (n.startsWith("ISS (ZARYA)")) return -1.3;
  if (n.includes("CSS (TIANHE)") || n.startsWith("TIANHE")) return 0.5;
  if (n.includes("HST")) return 2.2;
  if (groups.includes("starlink")) return 4.7;
  if (groups.includes("oneweb")) return 7.0;
  if (groups.includes("visual")) return 3.5;
  return 5.5;
}

/** Henter én CelesTrak-gruppe, med mellomlagring i nettleseren (Cache API) i TLE_MAX_AGE_MS. */
async function fetchGroup(group: string): Promise<Record<string, unknown>[]> {
  const url = `${CELESTRAK_URL}?GROUP=${group}&FORMAT=json`;
  let cache: Cache | null = null;
  try { cache = await caches.open("bifrost-tle"); } catch { /* ikke tilgjengelig (f.eks. http) */ }
  const cached = cache ? await cache.match(url) : undefined;
  const fetchedAt = Number(cached?.headers.get("x-fetched-at") ?? 0);
  if (cached && Date.now() - fetchedAt < TLE_MAX_AGE_MS) return cached.json();
  try {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (!text.trim().startsWith("[")) throw new Error(text.slice(0, 80));
    if (cache) {
      await cache.put(url, new Response(text, { headers: { "content-type": "application/json", "x-fetched-at": String(Date.now()) } }));
    }
    return JSON.parse(text);
  } catch (e) {
    if (cached) return cached.json(); // gammel kopi er bedre enn ingenting
    throw e;
  }
}

export async function loadSatellites(): Promise<void> {
  const byId = new Map<number, Record<string, unknown>>();
  const errors: string[] = [];
  for (const g of TLE_GROUPS) {
    try {
      for (const o of await fetchGroup(g)) {
        const id = Number(o.NORAD_CAT_ID);
        const prev = byId.get(id);
        if (prev) (prev.GROUPS as string[]).push(g);
        else byId.set(id, { ...o, GROUPS: [g] });
      }
    } catch (e) { errors.push(`${g}: ${(e as Error).message}`); }
  }
  const out: SatEntry[] = [];
  for (const o of byId.values()) {
    try {
      const rec = sat.json2satrec(o as unknown as Parameters<typeof sat.json2satrec>[0]);
      const name = String(o.OBJECT_NAME ?? "?");
      const groups = (o.GROUPS as string[]) ?? [];
      out.push({ rec, name, norad: Number(o.NORAD_CAT_ID), groups, stdMag: stdMagFor(name, groups), epoch: String(o.EPOCH ?? "") });
    } catch { /* hopp over ugyldige baner */ }
  }
  if (out.length) {
    sats = out;
    satStatus.loaded = out.length;
    satStatus.updated = Date.now();
    lastCoarse = { t: 0, lat: 999, lon: 999 };
  }
  satStatus.error = out.length ? "" : `Satellittdata utilgjengelig (${errors.join("; ")})`;
}

interface Look { az: number; alt: number; range: number; heightKm: number; sunlit: boolean; mag: number; eci: [number, number, number] }

function lookAt(s: SatEntry, date: Date, obsGd: { latitude: number; longitude: number; height: number },
  obsEci: [number, number, number], sunKm: [number, number, number], sunAu: { x: number; y: number; z: number }, gmst: number): Look | null {
  const pv = sat.propagate(s.rec, date);
  if (!pv || !pv.position || typeof pv.position === "boolean") return null;
  const p = pv.position;
  const ecf = sat.eciToEcf(p, gmst);
  const la = sat.ecfToLookAngles(obsGd as never, ecf);
  const gd = sat.eciToGeodetic(p, gmst);
  const shadow = sat.shadowFraction(sunAu as never, p);
  const sunlit = shadow < 0.5;
  // fasevinkel sol–satellitt–observatør
  const so: [number, number, number] = [obsEci[0] - p.x, obsEci[1] - p.y, obsEci[2] - p.z];
  const ss: [number, number, number] = [sunKm[0] - p.x, sunKm[1] - p.y, sunKm[2] - p.z];
  const dot = so[0] * ss[0] + so[1] * ss[1] + so[2] * ss[2];
  const phi = Math.acos(Math.max(-1, Math.min(1, dot / (Math.hypot(...so) * Math.hypot(...ss)))));
  const fphase = (Math.sin(phi) + (Math.PI - phi) * Math.cos(phi)) / Math.PI;
  const rangeKm = la.rangeSat;
  const mag = s.stdMag + 5 * Math.log10(rangeKm / 1000) - 2.5 * Math.log10(Math.max(fphase, 1e-3) / 0.5) ;
  let az = la.azimuth * RAD;
  if (az < 0) az += 360;
  return { az, alt: la.elevation * RAD, range: rangeKm * 1000, heightKm: gd.height, sunlit, mag, eci: [p.x, p.y, p.z] };
}

/**
 * Beregner satellitter over horisonten. En grov gjennomgang av alle (hvert 20. sekund i modelltid)
 * plukker ut kandidater; fine posisjoner regnes bare for dem.
 */
export function computeSatellites(date: Date, obs: Observer, sunAlt: number, showAll: boolean): SkyObject[] {
  if (!sats.length) return [];
  const gmst = sat.gstime(date);
  const obsGd = { latitude: obs.lat * DEG, longitude: obs.lon * DEG, height: obs.h / 1000 };
  const oe = sat.ecfToEci(sat.geodeticToEcf(obsGd as never), gmst);
  const obsEci: [number, number, number] = [oe.x, oe.y, oe.z];
  const sunAu = sat.sunPos(sat.jday(date)).rsun;
  const AU = 149597870.7;
  const sunKm: [number, number, number] = [sunAu.x * AU, sunAu.y * AU, sunAu.z * AU];

  const t = date.getTime();
  const moved = Math.abs(obs.lat - lastCoarse.lat) + Math.abs(obs.lon - lastCoarse.lon) > 0.2;
  if (moved || Math.abs(t - lastCoarse.t) > 20000) {
    candidates = [];
    for (let i = 0; i < sats.length; i++) {
      const pv = sat.propagate(sats[i].rec, date);
      if (!pv || !pv.position || typeof pv.position === "boolean") continue;
      const la = sat.ecfToLookAngles(obsGd as never, sat.eciToEcf(pv.position, gmst));
      if (la.elevation * RAD > -12) candidates.push(i);
    }
    lastCoarse = { t, lat: obs.lat, lon: obs.lon };
  }

  const darkEnough = sunAlt < -4;
  const out: SkyObject[] = [];
  const past = new Date(t - 30000);
  const gmstPast = sat.gstime(past);
  for (const i of candidates) {
    const s = sats[i];
    const l = lookAt(s, date, obsGd, obsEci, sunKm, sunAu, gmst);
    if (!l || l.alt < -1) continue;
    const visible = l.sunlit && darkEnough && l.mag < 6.5;
    if (!showAll && !visible) continue;
    // kort sti (30 s tilbake) for å vise bevegelsesretning
    const lp = lookAt(s, past, obsGd, obsEci, sunKm, sunAu, gmstPast);
    const trail: [number, number][] = lp ? [[lp.az, lp.alt], [l.az, l.alt]] : [];
    const major = l.mag < 1.5 || s.stdMag < 1;
    out.push({
      kind: "sat", id: `sat-${s.norad}`, name: s.name, az: l.az, alt: l.alt,
      mag: visible ? l.mag : undefined, color: visible ? "#aef0ff" : "#5d7f8a",
      trail, label: major ? s.name : undefined,
      info: [
        ["Type", s.groups.includes("starlink") ? "Satellitt (Starlink)" : s.groups.includes("stations") ? "Romstasjon/satellitt" : "Satellitt"],
        ["NORAD-nr.", String(s.norad)],
        ["Høyde over jorda", `${Math.round(l.heightKm)} km`],
        ["Avstand", fmtDist(l.range)],
        ["Høyde over horisont", `${l.alt.toFixed(1)}°`],
        ["Retning", `${l.az.toFixed(0)}°`],
        ["Solbelyst", l.sunlit ? "Ja" : "Nei (i jordskyggen)"],
        ["Synlig med øyet", visible ? `Sannsynlig (ca. ${l.mag.toFixed(1)} mag)` : darkEnough ? "Nei" : "Nei – for lyst på himmelen"],
        ["Baneelementer fra", s.epoch.slice(0, 16).replace("T", " ")],
        ["Merk", "Satellitter beveger seg jevnt og rett over himmelen uten blinkende lys, og kan forsvinne midt på himmelen når de går inn i jordskyggen."],
      ],
      link: ["Mer på N2YO", `https://www.n2yo.com/satellite/?s=${s.norad}`],
    });
  }
  satStatus.updated = Date.now();
  return out;
}
