// Stjerner, stjernebilder, sol, måne og planeter.
import * as Astronomy from "astronomy-engine";
import { DEG, RAD, refraction } from "./geo";
import type { Observer } from "./geo";
import type { SkyObject } from "./state";

type StarRow = [number, number, number, number, number, string, string, string];
// ra, dec, mag, bv, id, name, bayer, con

interface Catalog {
  stars: StarRow[];
  vec: Float64Array; // enhetsvektorer J2000, 3 per stjerne
  lines: Record<string, [number, number][][]>;
  conNames: Record<string, [string, number, number]>;
}

let catalog: Catalog | null = null;

export async function loadCatalog(): Promise<void> {
  const base = import.meta.env.BASE_URL;
  const [stars, cons] = await Promise.all([
    fetch(`${base}data/stars.json`).then((r) => r.json()) as Promise<StarRow[]>,
    fetch(`${base}data/constellations.json`).then((r) => r.json()),
  ]);
  const vec = new Float64Array(stars.length * 3);
  stars.forEach((s, i) => {
    const ra = s[0] * DEG, dec = s[1] * DEG;
    vec[i * 3] = Math.cos(dec) * Math.cos(ra);
    vec[i * 3 + 1] = Math.cos(dec) * Math.sin(ra);
    vec[i * 3 + 2] = Math.sin(dec);
  });
  catalog = { stars, vec, lines: cons.lines, conNames: cons.names };
}

export function catalogLoaded(): boolean {
  return catalog !== null;
}

/** Rotasjonsmatrise J2000-ekvator -> horisont (x=nord, y=vest, z=senit). */
function horRot(date: Date, obs: Observer) {
  return Astronomy.Rotation_EQJ_HOR(Astronomy.MakeTime(date), new Astronomy.Observer(obs.lat, obs.lon, obs.h));
}

function applyRot(rot: Astronomy.RotationMatrix, x: number, y: number, z: number): [number, number] {
  const r = rot.rot;
  const hx = r[0][0] * x + r[1][0] * y + r[2][0] * z;
  const hy = r[0][1] * x + r[1][1] * y + r[2][1] * z;
  const hz = r[0][2] * x + r[1][2] * y + r[2][2] * z;
  let az = Math.atan2(-hy, hx) * RAD;
  if (az < 0) az += 360;
  let alt = Math.asin(Math.max(-1, Math.min(1, hz))) * RAD;
  alt += refraction(alt);
  return [az, alt];
}

function radec2vec(raDeg: number, decDeg: number): [number, number, number] {
  const ra = raDeg * DEG, dec = decDeg * DEG;
  return [Math.cos(dec) * Math.cos(ra), Math.cos(dec) * Math.sin(ra), Math.sin(dec)];
}

/** B-V fargeindeks -> omtrentlig RGB. */
export function bvColor(bv: number): string {
  const t = Math.max(-0.4, Math.min(2.0, bv));
  let r: number, g: number, b: number;
  if (t < 0) { r = 0.7 + 0.3 * (t + 0.4) / 0.4; g = 0.8 + 0.2 * (t + 0.4) / 0.4; b = 1; }
  else if (t < 0.6) { r = 1; g = 1 - 0.1 * t / 0.6; b = 1 - 0.3 * t / 0.6; }
  else { r = 1; g = 0.9 - 0.35 * (t - 0.6) / 1.4; b = 0.7 - 0.5 * (t - 0.6) / 1.4; }
  return `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
}

export interface StarField {
  /** az, alt, mag, bv for alle stjerner (4 per stjerne) */
  pos: Float32Array;
  objects: (i: number) => SkyObject;
  conLines: [number, number][][]; // segmenter i az/alt
  conLabels: { name: string; az: number; alt: number }[];
}

export function computeStars(date: Date, obs: Observer): StarField | null {
  if (!catalog) return null;
  const cat = catalog;
  const rot = horRot(date, obs);
  const n = cat.stars.length;
  const pos = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const [az, alt] = applyRot(rot, cat.vec[i * 3], cat.vec[i * 3 + 1], cat.vec[i * 3 + 2]);
    pos[i * 4] = az;
    pos[i * 4 + 1] = alt;
    pos[i * 4 + 2] = cat.stars[i][2];
    pos[i * 4 + 3] = cat.stars[i][3];
  }
  const conLines: [number, number][][] = [];
  for (const segs of Object.values(cat.lines)) {
    for (const seg of segs) conLines.push(seg.map(([ra, dec]) => applyRot(rot, ...radec2vec(ra, dec))));
  }
  const conLabels = Object.values(cat.conNames).map(([name, ra, dec]) => {
    const [az, alt] = applyRot(rot, ...radec2vec(ra, dec));
    return { name, az, alt };
  });
  return {
    pos, conLines, conLabels,
    objects: (i) => {
      const s = cat.stars[i];
      const desig = [s[6], s[7]].filter(Boolean).join(" ");
      const name = s[5] || desig || `HIP ${s[4]}`;
      return {
        kind: "star", id: `star-${s[4]}`, name,
        az: pos[i * 4], alt: pos[i * 4 + 1], mag: s[2], color: bvColor(s[3]),
        info: [
          ["Type", "Stjerne"],
          ...(desig && desig !== name ? [["Betegnelse", desig] as [string, string]] : []),
          ["Stjernebilde", cat.conNames[s[7]]?.[0] ?? s[7]],
          ["Lysstyrke", `${s[2].toFixed(1)} mag`],
          ["Høyde over horisont", `${pos[i * 4 + 1].toFixed(1)}°`],
          ["Retning", `${pos[i * 4].toFixed(0)}°`],
          ["Merk", "Stjerner står stille i forhold til hverandre og flytter seg sakte (ca. 15° per time) fra øst mot vest. De blinker ofte mye lavt over horisonten."],
        ],
      };
    },
  };
}

const BODIES: [Astronomy.Body, string, string][] = [
  [Astronomy.Body.Sun, "Sola", "#ffe680"],
  [Astronomy.Body.Moon, "Månen", "#f2f2e6"],
  [Astronomy.Body.Mercury, "Merkur", "#d9c9a8"],
  [Astronomy.Body.Venus, "Venus", "#fff7dc"],
  [Astronomy.Body.Mars, "Mars", "#ff9a6b"],
  [Astronomy.Body.Jupiter, "Jupiter", "#ffe8c4"],
  [Astronomy.Body.Saturn, "Saturn", "#f2dca0"],
  [Astronomy.Body.Uranus, "Uranus", "#bfeeff"],
  [Astronomy.Body.Neptune, "Neptun", "#8fb3ff"],
];

const PLANET_NOTE: Record<string, string> = {
  Venus: "Venus er ofte det klareste «lyset» på himmelen etter sola og månen, og forveksles svært ofte med droner eller fly med lys. Den står stille i forhold til stjernene og blinker lite.",
  Jupiter: "Jupiter er svært klar og står rolig. Den kan se ut som et fly som «henger» på samme sted.",
  Mars: "Mars har en tydelig oransjerød farge.",
  Saturn: "Saturn ser ut som en rolig, gulhvit stjerne.",
};

export interface SunInfo { alt: number; az: number }

export function computeSolarSystem(date: Date, obs: Observer): { objects: SkyObject[]; sun: SunInfo } {
  const time = Astronomy.MakeTime(date);
  const o = new Astronomy.Observer(obs.lat, obs.lon, obs.h);
  const objects: SkyObject[] = [];
  let sun: SunInfo = { alt: -90, az: 0 };
  for (const [body, name, color] of BODIES) {
    const eq = Astronomy.Equator(body, time, o, true, true);
    const hor = Astronomy.Horizon(time, o, eq.ra, eq.dec, "normal");
    let mag: number | undefined;
    let phase: number | undefined;
    try {
      const ill = Astronomy.Illumination(body, time);
      mag = ill.mag;
      phase = ill.phase_fraction;
    } catch { /* ikke tilgjengelig */ }
    const kind = body === Astronomy.Body.Sun ? "sun" : body === Astronomy.Body.Moon ? "moon" : "planet";
    if (kind === "sun") sun = { alt: hor.altitude, az: hor.azimuth };
    const distKm = eq.dist * 149597870.7;
    const info: [string, string][] = [
      ["Type", kind === "planet" ? "Planet" : kind === "moon" ? "Måne" : "Stjerne (sola)"],
      ["Lysstyrke", mag !== undefined ? `${mag.toFixed(1)} mag` : "–"],
      ["Høyde over horisont", `${hor.altitude.toFixed(1)}°`],
      ["Retning", `${hor.azimuth.toFixed(0)}°`],
      ["Avstand", kind === "moon" ? `${Math.round(distKm).toLocaleString("nb-NO")} km` : `${eq.dist.toFixed(3)} AU`],
    ];
    if (phase !== undefined && kind !== "sun") info.push(["Belyst", `${Math.round(phase * 100)} %`]);
    if (kind === "moon") info.push(["Fase", moonPhaseName(Astronomy.MoonPhase(time))]);
    if (PLANET_NOTE[name]) info.push(["Merk", PLANET_NOTE[name]]);
    objects.push({ kind, id: `body-${name}`, name, az: hor.azimuth, alt: hor.altitude, mag, color, info, label: name });
  }
  return { objects, sun };
}

function moonPhaseName(angle: number): string {
  const names = ["Nymåne", "Voksende månesigd", "Første kvarter", "Voksende måne", "Fullmåne", "Minkende måne", "Siste kvarter", "Minkende månesigd"];
  return names[Math.round(angle / 45) % 8];
}

/** Hvor lyst er det? 0 = mørk natt, 1 = dag. Brukes til himmelfarge og grensemagnitude. */
export function skyBrightness(sunAlt: number): number {
  if (sunAlt >= 0) return 1;
  if (sunAlt <= -18) return 0;
  return Math.pow((sunAlt + 18) / 18, 2.2);
}

/** Svakeste magnitude synlig med blotte øye gitt solhøyde (grovt). */
export function limitingMag(sunAlt: number): number {
  if (sunAlt >= 0) return -3.5;
  if (sunAlt >= -6) return -3.5 + ((-sunAlt) / 6) * 4.5; // -> 1.0 ved -6°
  if (sunAlt >= -12) return 1 + ((-sunAlt - 6) / 6) * 3; // -> 4.0 ved -12°
  if (sunAlt >= -18) return 4 + ((-sunAlt - 12) / 6) * 1.8; // -> 5.8
  return 5.8;
}
