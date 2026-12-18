// Kameravisning: mobilkameraet som bakgrunn, og himmelen tegnet oppå med telefonens orientering.
// Retningen kommer fra kompass + gyro (DeviceOrientation). Kompasset bommer ofte med 5–20°,
// så brukeren kan kalibrere ved å trykke på månen, en planet eller et fly i bildet.

type V3 = [number, number, number];
export interface ArPose { r: V3; u: V3; f: V3; focal: number }

interface IOSOrientationEvent extends DeviceOrientationEvent { webkitCompassHeading?: number; webkitCompassAccuracy?: number }

const D2R = Math.PI / 180;
const LS_OFFSET = "bifrost-ar-offset";
const LS_FOV = "bifrost-ar-fov";

let video: HTMLVideoElement | null = null;
let stream: MediaStream | null = null;
let active = false;
let lastEvent = 0;
let evtName = "";
// glattede akser for telefonen i øst/nord/opp
let ax: V3 | null = null, ay: V3 | null = null, az: V3 | null = null;
// iOS: alpha er relativ; vi estimerer avviket mot kompassretningen fortløpende
let iosOffset: number | null = null;

export const arState = {
  /** Brukerens kalibrering (grader, legges til asimut). */
  offset: readNum(LS_OFFSET, 0),
  /** Kameraets synsvinkel langs bildets lange side (grader). Kan justeres ved å knipe. */
  fovLong: readNum(LS_FOV, 66),
  error: "",
  compassAccuracy: null as number | null,
};

function readNum(k: string, d: number): number {
  try { const v = Number(localStorage.getItem(k)); return localStorage.getItem(k) !== null && Number.isFinite(v) ? v : d; } catch { return d; }
}
function save(k: string, v: number): void { try { localStorage.setItem(k, String(v)); } catch { /* privat modus */ } }

export function arSupported(): boolean {
  return typeof window !== "undefined" && "DeviceOrientationEvent" in window && !!navigator.mediaDevices?.getUserMedia &&
    matchMedia("(pointer: coarse)").matches;
}
export function arActive(): boolean { return active; }

const wrap360 = (a: number) => ((a % 360) + 360) % 360;
const wrap180 = (a: number) => ((a + 540) % 360) - 180;

function onOrient(ev: Event): void {
  const e = ev as IOSOrientationEvent;
  if (e.alpha == null || e.beta == null || e.gamma == null) return;
  let alpha = e.alpha;
  if (e.webkitCompassHeading != null && e.webkitCompassHeading >= 0) {
    // iOS: alpha er relativ til retningen ved oppstart. Finn avviket mot kompasset og glatt det ut.
    const sample = wrap180(360 - e.webkitCompassHeading - e.alpha);
    iosOffset = iosOffset === null ? sample : iosOffset + wrap180(sample - iosOffset) * 0.02;
    alpha = e.alpha + iosOffset;
    arState.compassAccuracy = e.webkitCompassAccuracy ?? null;
  } else if (!e.absolute && ev.type !== "deviceorientationabsolute") {
    // Uten absolutt retning går det ikke å vite hvor nord er
    arState.error = "Telefonen gir ikke kompassretning. Kalibrer med månen eller en planet.";
  }
  const ca = Math.cos(alpha * D2R), sa = Math.sin(alpha * D2R);
  const cb = Math.cos(e.beta * D2R), sb = Math.sin(e.beta * D2R);
  const cg = Math.cos(e.gamma * D2R), sg = Math.sin(e.gamma * D2R);
  // Kolonnene i R = Rz(alpha)·Rx(beta)·Ry(gamma): telefonens akser i øst/nord/opp
  const x: V3 = [ca * cg - sa * sb * sg, sa * cg + ca * sb * sg, -cb * sg];
  const y: V3 = [-sa * cb, ca * cb, sb];
  const z: V3 = [ca * sg + sa * sb * cg, sa * sg - ca * sb * cg, cb * cg];
  const k = ax ? 0.25 : 1; // lavpass mot skjelving
  ax = lerp3(ax, x, k); ay = lerp3(ay, y, k); az = lerp3(az, z, k);
  lastEvent = performance.now();
}

function lerp3(a: V3 | null, b: V3, k: number): V3 {
  return a ? [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k] : b;
}
const norm = (v: V3): V3 => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3, k: number): V3 => [a[0] - b[0] * k, a[1] - b[1] * k, a[2] - b[2] * k];
/** Roter en vektor om loddlinjen slik at asimuten øker med `deg`. */
function rotAz(v: V3, deg: number): V3 {
  const c = Math.cos(deg * D2R), s = Math.sin(deg * D2R);
  return [v[0] * c + v[1] * s, -v[0] * s + v[1] * c, v[2]];
}

function screenAngle(): number {
  const a = screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
  return Number(a) || 0;
}

/** Kameraets retning og bildeakser i øst/nord/opp, og brennvidde i CSS-piksler for et felt på w×h. */
export function arPose(w: number, h: number): ArPose | null {
  if (!ax || !ay || !az) return null;
  // Kameraet ser ut bak telefonen (−z). Skjermens akser avhenger av om telefonen står eller ligger.
  const th = screenAngle() * D2R;
  const c = Math.cos(th), s = Math.sin(th);
  let f = norm([-az[0], -az[1], -az[2]]);
  let up: V3 = [s * ax[0] + c * ay[0], s * ax[1] + c * ay[1], s * ax[2] + c * ay[2]];
  up = norm(sub(up, f, dot(up, f)));
  let r: V3 = [f[1] * up[2] - f[2] * up[1], f[2] * up[0] - f[0] * up[2], f[0] * up[1] - f[1] * up[0]];
  f = rotAz(f, arState.offset); up = rotAz(up, arState.offset); r = rotAz(r, arState.offset);
  // Brennvidde: videoen fyller feltet (object-fit: cover), så den lange siden av kamerabildet bestemmer skalaen
  const vw = video?.videoWidth || 0, vh = video?.videoHeight || 0;
  let focal: number;
  if (vw && vh) {
    const fv = Math.max(vw, vh) / 2 / Math.tan((arState.fovLong * D2R) / 2);
    focal = fv * Math.max(w / vw, h / vh);
  } else focal = Math.max(w, h) / 2 / Math.tan((arState.fovLong * D2R) / 2);
  return { r, u: up, f, focal };
}

/** Starter kamera og orientering. Må kalles direkte fra et trykk (iPhone krever det). */
export async function startAr(container: HTMLElement): Promise<{ ok: boolean; message?: string }> {
  arState.error = "";
  // 1) Orientering (iPhone spør om lov, og bare i et brukertrykk – derfor først)
  const DOE = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
  const permP = typeof DOE.requestPermission === "function" ? DOE.requestPermission().catch(() => "denied") : Promise.resolve("granted");
  // 2) Kamera
  const camP = navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false,
  });
  const perm = await permP;
  if (perm !== "granted") {
    camP.then((s) => s.getTracks().forEach((t) => t.stop())).catch(() => {});
    return { ok: false, message: "Fikk ikke lov til å bruke kompass og gyro. Tillat «Bevegelse og retning» for nettsiden og prøv igjen." };
  }
  try {
    stream = await camP;
  } catch (e) {
    const name = (e as DOMException).name;
    return {
      ok: false,
      message: name === "NotAllowedError"
        ? "Fikk ikke tilgang til kameraet. Tillat kamera for nettsiden i nettleserens innstillinger, eller bruk kompassmodus uten kamera."
        : `Kameraet kunne ikke startes (${name}).`,
    };
  }
  video = document.createElement("video");
  video.className = "ar-video";
  video.setAttribute("playsinline", "");
  video.muted = true;
  video.srcObject = stream;
  container.prepend(video);
  try { await video.play(); } catch { /* starter når bildet kommer */ }

  ax = ay = az = null; iosOffset = null; lastEvent = 0;
  evtName = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
  window.addEventListener(evtName, onOrient);
  active = true;
  // Ingen orienteringsdata etter 3 s: enheten mangler sensorer
  setTimeout(() => {
    if (active && !lastEvent) arState.error = "Fant ikke kompass eller gyro i denne enheten.";
  }, 3000);
  return { ok: true };
}

export function stopAr(): void {
  if (evtName) window.removeEventListener(evtName, onOrient);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  video?.remove();
  video = null;
  active = false;
}

/** Kalibrering: brukeren trykket på `tapAz` der objektet med asimut `objAz` faktisk er. */
export function calibrate(objAz: number, tapAz: number): number {
  const err = wrap180(objAz - tapAz);
  arState.offset = wrap180(arState.offset + err);
  save(LS_OFFSET, arState.offset);
  return err;
}
export function resetCalibration(): void { arState.offset = 0; save(LS_OFFSET, 0); }

/** Knip for å tilpasse kameraets synsvinkel til bildet (varierer mellom telefoner). */
export function setFov(deg: number): void {
  arState.fovLong = Math.max(30, Math.min(110, deg));
  save(LS_FOV, arState.fovLong);
}

export { wrap360 };
