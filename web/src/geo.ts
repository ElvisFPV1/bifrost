// Geodesi: WGS84, ENU-vektorer og asimut/høyde fra observatør til et punkt.

export const DEG = Math.PI / 180;
export const RAD = 180 / Math.PI;
export const EARTH_R = 6371008.8;
const A = 6378137.0;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
export const FT = 0.3048;

export interface Observer {
  lat: number;
  lon: number;
  /** høyde over havet i meter (bakke + øyehøyde) */
  h: number;
}

export interface LookAngle {
  az: number; // grader, 0 = nord, med klokka
  alt: number; // grader over (geometrisk) horisont
  range: number; // meter
}

export function ecef(lat: number, lon: number, h: number): [number, number, number] {
  const sl = Math.sin(lat * DEG), cl = Math.cos(lat * DEG);
  const so = Math.sin(lon * DEG), co = Math.cos(lon * DEG);
  const n = A / Math.sqrt(1 - E2 * sl * sl);
  return [(n + h) * cl * co, (n + h) * cl * so, (n * (1 - E2) + h) * sl];
}

/** Forhåndsberegnet transform for én observatør, så vi kan regne mange punkter raskt. */
export class Topocentric {
  readonly o: [number, number, number];
  readonly obs: Observer;
  private sl: number; private cl: number; private so: number; private co: number;
  constructor(obs: Observer) {
    this.obs = obs;
    this.o = ecef(obs.lat, obs.lon, obs.h);
    this.sl = Math.sin(obs.lat * DEG); this.cl = Math.cos(obs.lat * DEG);
    this.so = Math.sin(obs.lon * DEG); this.co = Math.cos(obs.lon * DEG);
  }
  enuFromEcef(x: number, y: number, z: number): [number, number, number] {
    const dx = x - this.o[0], dy = y - this.o[1], dz = z - this.o[2];
    const e = -this.so * dx + this.co * dy;
    const n = -this.sl * this.co * dx - this.sl * this.so * dy + this.cl * dz;
    const u = this.cl * this.co * dx + this.cl * this.so * dy + this.sl * dz;
    return [e, n, u];
  }
  look(lat: number, lon: number, h: number): LookAngle {
    const p = ecef(lat, lon, h);
    return enuToLook(this.enuFromEcef(p[0], p[1], p[2]));
  }
}

export function enuToLook([e, n, u]: [number, number, number]): LookAngle {
  const range = Math.hypot(e, n, u);
  let az = Math.atan2(e, n) * RAD;
  if (az < 0) az += 360;
  return { az, alt: Math.asin(u / Math.max(range, 1e-9)) * RAD, range };
}

export function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const p1 = lat1 * DEG, p2 = lat2 * DEG;
  const dp = p2 - p1, dl = (lon2 - lon1) * DEG;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Punkt i gitt avstand (m) og retning (grader) fra start, på kule. */
export function destination(lat: number, lon: number, bearing: number, dist: number): [number, number] {
  const d = dist / EARTH_R, b = bearing * DEG, p1 = lat * DEG, l1 = lon * DEG;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(b));
  const l2 = l1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return [p2 * RAD, ((l2 * RAD + 540) % 360) - 180];
}

/** Normal atmosfærisk refraksjon (Bennett), grader å legge til sann høyde. */
export function refraction(altDeg: number): number {
  if (altDeg < -2) return 0;
  const h = altDeg + 10.3 / (altDeg + 5.11);
  return 1.02 / Math.tan(h * DEG) / 60;
}

const DIRS = ["N", "NNØ", "NØ", "ØNØ", "Ø", "ØSØ", "SØ", "SSØ", "S", "SSV", "SV", "VSV", "V", "VNV", "NV", "NNV"];
export function compassName(az: number): string {
  return DIRS[Math.round((((az % 360) + 360) % 360) / 22.5) % 16];
}

export function angularDistance(az1: number, alt1: number, az2: number, alt2: number): number {
  const a1 = alt1 * DEG, a2 = alt2 * DEG;
  const c = Math.sin(a1) * Math.sin(a2) + Math.cos(a1) * Math.cos(a2) * Math.cos((az1 - az2) * DEG);
  return Math.acos(Math.max(-1, Math.min(1, c))) * RAD;
}

export function fmtDist(m: number): string {
  return m < 10000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`;
}
