// Terreng: høyde ved observatøren og horisontprofil fra åpne høydefliser (Terrarium-format).
// Kilde: AWS Terrain Tiles (Mapzen/Tilezen), som bygger på bl.a. Kartverkets data for Norge.
import { EARTH_R, destination } from "./geo";

export const TERRAIN_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const STEPS = 720; // 0,5° oppløsning
const FAR_Z = 10, NEAR_Z = 12;
const FAR_KM = 45, NEAR_KM = 4;

export interface Horizon {
  lat: number;
  lon: number;
  groundElev: number;
  eyeHeight: number;
  /** høyde (grader) for terrenghorisonten, STEPS verdier fra asimut 0 */
  profile: Float32Array;
}

const tileCache = new Map<string, Promise<Float32Array | null>>();

function lon2x(lon: number, z: number) { return ((lon + 180) / 360) * 2 ** z; }
function lat2y(lat: number, z: number) {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
}

function loadTile(z: number, x: number, y: number): Promise<Float32Array | null> {
  const key = `${z}/${x}/${y}`;
  let p = tileCache.get(key);
  if (!p) {
    p = new Promise((resolve) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => {
        try {
          const c = document.createElement("canvas");
          c.width = c.height = 256;
          const ctx = c.getContext("2d", { willReadFrequently: true })!;
          ctx.drawImage(img, 0, 0);
          const d = ctx.getImageData(0, 0, 256, 256).data;
          const out = new Float32Array(256 * 256);
          for (let i = 0; i < out.length; i++) out[i] = d[i * 4] * 256 + d[i * 4 + 1] + d[i * 4 + 2] / 256 - 32768;
          resolve(out);
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = TERRAIN_URL.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
    });
    tileCache.set(key, p);
    if (tileCache.size > 400) tileCache.delete(tileCache.keys().next().value!);
  }
  return p;
}

class Dem {
  tiles = new Map<string, Float32Array | null>();
  readonly z: number;
  constructor(z: number) { this.z = z; }
  async load(lat: number, lon: number, radiusKm: number): Promise<number> {
    const dlat = radiusKm / 111, dlon = radiusKm / (111 * Math.cos((lat * Math.PI) / 180));
    const x0 = Math.floor(lon2x(lon - dlon, this.z)), x1 = Math.floor(lon2x(lon + dlon, this.z));
    const y0 = Math.floor(lat2y(lat + dlat, this.z)), y1 = Math.floor(lat2y(lat - dlat, this.z));
    const jobs: Promise<void>[] = [];
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      jobs.push(loadTile(this.z, x, y).then((t) => { this.tiles.set(`${x}/${y}`, t); }));
    }
    await Promise.all(jobs);
    return [...this.tiles.values()].filter(Boolean).length;
  }
  /** bilineær høyde, NaN hvis ukjent */
  at(lat: number, lon: number): number {
    const fx = lon2x(lon, this.z), fy = lat2y(lat, this.z);
    const tx = Math.floor(fx), ty = Math.floor(fy);
    const t = this.tiles.get(`${tx}/${ty}`);
    if (!t) return NaN;
    const px = (fx - tx) * 256 - 0.5, py = (fy - ty) * 256 - 0.5;
    const ix = Math.max(0, Math.min(254, Math.floor(px))), iy = Math.max(0, Math.min(254, Math.floor(py)));
    const ax = Math.max(0, Math.min(1, px - ix)), ay = Math.max(0, Math.min(1, py - iy));
    const v00 = t[iy * 256 + ix], v10 = t[iy * 256 + ix + 1], v01 = t[(iy + 1) * 256 + ix], v11 = t[(iy + 1) * 256 + ix + 1];
    return (v00 * (1 - ax) + v10 * ax) * (1 - ay) + (v01 * (1 - ax) + v11 * ax) * ay;
  }
}

export async function computeHorizon(lat: number, lon: number, eyeHeight: number): Promise<Horizon | null> {
  const far = new Dem(FAR_Z), near = new Dem(NEAR_Z);
  const [nf, nn] = await Promise.all([far.load(lat, lon, FAR_KM), near.load(lat, lon, NEAR_KM)]);
  if (!nf && !nn) return null;
  const elevAt = (la: number, lo: number, d: number) => {
    const v = d < NEAR_KM * 1000 ? near.at(la, lo) : NaN;
    return Number.isNaN(v) ? far.at(la, lo) : v;
  };
  let ground = elevAt(lat, lon, 0);
  if (!Number.isFinite(ground)) ground = 0;
  ground = Math.max(0, ground); // havoverflate
  const h0 = ground + eyeHeight;
  const profile = new Float32Array(STEPS);
  // avstander: tett nær observatøren, glissent langt unna
  const dists: number[] = [];
  for (let d = 25; d < FAR_KM * 1000; d *= 1.035) dists.push(d);
  const k = 0.13; // refraksjonskoeffisient
  for (let i = 0; i < STEPS; i++) {
    const az = (i * 360) / STEPS;
    let best = -90;
    for (const d of dists) {
      const [la, lo] = destination(lat, lon, az, d);
      const h = elevAt(la, lo, d);
      if (!Number.isFinite(h)) continue;
      const drop = ((d * d) / (2 * EARTH_R)) * (1 - k);
      const ang = (Math.atan2(Math.max(h, 0) - drop - h0, d) * 180) / Math.PI;
      if (ang > best) best = ang;
    }
    // geometrisk horisont (havet) som nedre grense
    const dip = -Math.acos(EARTH_R / (EARTH_R + h0)) * (180 / Math.PI) * Math.sqrt(1 - k);
    profile[i] = Math.max(best, dip);
  }
  return { lat, lon, groundElev: ground, eyeHeight, profile };
}

export function horizonAlt(h: Horizon | null, az: number, eyeHeight: number): number {
  if (!h) return -Math.acos(EARTH_R / (EARTH_R + eyeHeight)) * (180 / Math.PI) * 0.93;
  const f = ((((az % 360) + 360) % 360) / 360) * STEPS;
  const i = Math.floor(f) % STEPS, j = (i + 1) % STEPS;
  const a = f - Math.floor(f);
  return h.profile[i] * (1 - a) + h.profile[j] * a;
}
