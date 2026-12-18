// Flyhistorikk (opptil 24–30 t bakover) fra proxyens /api/history, lagret av innsamleren (proxy/api/collect.js).
// Henter én time om gangen rundt valgt tidspunkt og interpolerer mellom øyeblikksbildene (normalt hvert minutt).
import { ADSB_PROXY, HISTORY_HOURS } from "./config";

/** [hex, dt, lat, lon, alt_ft|null, gs, trk, vr, kildekode] – se proxy/lib/history.js */
type Row = [string, number, number, number, number | null, number | null, number | null, number | null, string];
/** [kallesignal, reg, type, beskrivelse, operatør, kategori, militær] */
export type HistInfo = [string, string, string, string, string, string, number];
interface HourResp { h: number; complete: boolean; snaps: { t: number; ac: Row[] }[]; info: Record<string, HistInfo> }
interface Hour { data: HourResp; loadedAt: number }

/** ts (s), lat, lon, alt_ft, gs, trk, vr, kilde */
export type HSample = [number, number, number, number | null, number | null, number | null, number | null, string];

const SRC: Record<string, string> = { a: "adsb_icao", r: "adsr_icao", t: "tisb_icao", m: "mlat", s: "mode_s", o: "opensky" };
/** Lengste hull mellom to målinger vi interpolerer over (s). */
const MAX_GAP = 300;
/** Hvor lenge etter siste måling vi dødregner (s). */
const MAX_EXTRAP = 90;
const RADIUS_NM = 280;
const MAX_HOURS_KEPT = 8;

const hours = new Map<number, Hour>();
const pending = new Set<number>();
let center = "";
let dirty = false;
let failUntil = 0;

export const histTracks = new Map<string, HSample[]>();
export const histInfo = new Map<string, HistInfo>();
export const histStatus = {
  /** idle | loading | ok | not_configured | error */
  state: "idle" as "idle" | "loading" | "ok" | "not_configured" | "error",
  error: "",
  /** antall øyeblikksbilder i timene rundt valgt tid */
  snaps: 0,
};

const hourOf = (tSec: number) => Math.floor(tSec / 3600);

/** Sant hvis tidspunktet (ms) er innenfor perioden historikken dekker. */
export function historyCovers(tMs: number, nowMs = Date.now()): boolean {
  return tMs <= nowMs && tMs >= nowMs - HISTORY_HOURS * 3600e3;
}

function load(h: number, lat: number, lon: number): void {
  pending.add(h);
  histStatus.state = "loading";
  const url = `${ADSB_PROXY.replace(/\/$/, "")}/api/history?h=${h}&lat=${lat}&lon=${lon}&r=${RADIUS_NM}`;
  const myCenter = center;
  fetch(url)
    .then(async (r) => {
      if (r.status === 503) {
        const js = await r.json().catch(() => ({}));
        if (js.error === "not_configured") { histStatus.state = "not_configured"; failUntil = Date.now() + 300e3; return; }
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = (await r.json()) as HourResp;
      if (myCenter !== center) return; // flyttet seg mens vi lastet
      hours.set(h, { data, loadedAt: Date.now() });
      dirty = true;
      histStatus.state = "ok";
      histStatus.error = "";
    })
    .catch((e) => {
      histStatus.state = "error";
      histStatus.error = `Flyhistorikk utilgjengelig (${(e as Error).message})`;
      failUntil = Date.now() + 20e3;
    })
    .finally(() => pending.delete(h));
}

/** Kalles hver frame når tidslinjen ikke står på «Nå». tMs = valgt tid. */
export function ensureHistory(lat: number, lon: number, tMs: number): void {
  const now = Date.now();
  if (now < failUntil) return;
  // Avrund posisjonen så svarene kan mellomlagres i CDN-et og deles mellom brukere.
  const qLat = (Math.round(lat * 2) / 2).toFixed(1), qLon = Math.round(lon).toFixed(0);
  const c = `${qLat},${qLon}`;
  if (c !== center) {
    center = c;
    hours.clear();
    histTracks.clear();
    histInfo.clear();
    dirty = false;
  }
  const tSec = tMs / 1000;
  const nowH = hourOf(now / 1000);
  const want = new Set<number>();
  for (const dt of [-MAX_EXTRAP - 60, 0, 600]) {
    const h = hourOf(tSec + dt);
    if (h <= nowH && h >= nowH - HISTORY_HOURS - 1) want.add(h);
  }
  for (const h of want) {
    if (pending.has(h)) continue;
    const have = hours.get(h);
    const stale = have && !have.data.complete && now - have.loadedAt > 60e3;
    if (!have || stale) load(h, Number(qLat), Number(qLon));
  }
  // Kast timer langt unna valgt tid
  if (hours.size > MAX_HOURS_KEPT) {
    const hNow = hourOf(tSec);
    for (const h of [...hours.keys()].sort((a, b) => Math.abs(b - hNow) - Math.abs(a - hNow))) {
      if (hours.size <= MAX_HOURS_KEPT) break;
      if (!want.has(h)) { hours.delete(h); dirty = true; }
    }
  }
  if (dirty) rebuild();
  histStatus.snaps = [...want].reduce((n, h) => n + (hours.get(h)?.data.snaps.length ?? 0), 0);
}

function rebuild(): void {
  dirty = false;
  histTracks.clear();
  histInfo.clear();
  for (const h of [...hours.keys()].sort((a, b) => a - b)) {
    const d = hours.get(h)!.data;
    for (const [hex, inf] of Object.entries(d.info)) histInfo.set(hex, inf);
    for (const s of d.snaps) {
      for (const r of s.ac) {
        const ts = s.t + r[1];
        let arr = histTracks.get(r[0]);
        if (!arr) histTracks.set(r[0], (arr = []));
        arr.push([ts, r[2], r[3], r[4], r[5], r[6], r[7], SRC[r[8]] ?? ""]);
      }
    }
  }
  for (const arr of histTracks.values()) {
    arr.sort((a, b) => a[0] - b[0]);
    // fjern doble målinger (samme posisjon lagret i flere bilder)
    for (let i = arr.length - 1; i > 0; i--) if (arr[i][0] === arr[i - 1][0]) arr.splice(i, 1);
  }
}

export interface HistState {
  hex: string; lat: number; lon: number; altFt: number | null; gs: number | null; trk: number | null;
  vr: number | null; flight: string | null; src: string | null; age: number; extrapolated: boolean; gap: number;
}

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
function lerpAngle(a: number, b: number, f: number): number {
  const d = ((b - a + 540) % 360) - 180;
  return (a + d * f + 360) % 360;
}
const lerpN = (a: number | null, b: number | null, f: number) => (a == null || b == null ? (f < 0.5 ? a : b) : lerp(a, b, f));

/** Siste indeks med ts <= t, eller -1. */
function bisect(arr: HSample[], t: number): number {
  let lo = 0, hi = arr.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid][0] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Interpolert posisjon for ett spor ved tSec, eller null. Eksportert for testing. */
export function stateFromTrack(hex: string, arr: HSample[], tSec: number, flight: string | null = null): HistState | null {
  const i = bisect(arr, tSec);
  const a = i >= 0 ? arr[i] : null;
  const b = i + 1 < arr.length ? arr[i + 1] : null;
  if (a && b && b[0] - a[0] <= MAX_GAP) {
    const f = (tSec - a[0]) / (b[0] - a[0]);
    // Tar av eller lander mellom målingene: bruk nærmeste måling for høyden
    const altFt = a[3] == null || b[3] == null ? (f < 0.5 ? a[3] : b[3]) : lerp(a[3], b[3], f);
    const trk = a[5] != null && b[5] != null ? lerpAngle(a[5], b[5], f) : a[5] ?? b[5];
    return {
      hex, lat: lerp(a[1], b[1], f), lon: lerp(a[2], b[2], f), altFt, gs: lerpN(a[4], b[4], f), trk,
      vr: lerpN(a[6], b[6], f), flight, src: a[7], age: Math.min(tSec - a[0], b[0] - tSec), extrapolated: false, gap: b[0] - a[0],
    };
  }
  if (a && tSec - a[0] <= MAX_EXTRAP) {
    const dt = tSec - a[0];
    let lat = a[1], lon = a[2];
    if (a[4] != null && a[5] != null && a[3] != null) {
      const d = a[4] * 0.514444 * Math.min(dt, 60);
      const br = (a[5] * Math.PI) / 180;
      lat += (d * Math.cos(br)) / 111320;
      lon += (d * Math.sin(br)) / (111320 * Math.cos((lat * Math.PI) / 180));
    }
    return { hex, lat, lon, altFt: a[3], gs: a[4], trk: a[5], vr: a[6], flight, src: a[7], age: dt, extrapolated: dt > 5, gap: 0 };
  }
  if (!a && b && b[0] - tSec <= 10) {
    return { hex, lat: b[1], lon: b[2], altFt: b[3], gs: b[4], trk: b[5], vr: b[6], flight, src: b[7], age: b[0] - tSec, extrapolated: false, gap: 0 };
  }
  return null;
}

/** Alle fly ved tidspunkt tSec (sekunder) fra historikken. */
export function historyStatesAt(tSec: number): HistState[] {
  const out: HistState[] = [];
  for (const [hex, arr] of histTracks) {
    const s = stateFromTrack(hex, arr, tSec, histInfo.get(hex)?.[0] || null);
    if (s) out.push(s);
  }
  return out;
}

/** Punktene i sporet de siste `windowS` sekundene før tSec. */
export function historyTrail(hex: string, tSec: number, windowS = 180): HSample[] {
  const arr = histTracks.get(hex);
  if (!arr) return [];
  const i = bisect(arr, tSec);
  const out: HSample[] = [];
  for (let k = i; k >= 0 && arr[k][0] >= tSec - windowS; k--) out.unshift(arr[k]);
  return out;
}
