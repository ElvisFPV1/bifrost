// Kompassmodus: bruk mobilens orientering til å styre kameraet (pek mobilen mot himmelen).
type Handler = (az: number, alt: number) => void;

interface IOSOrientationEvent extends DeviceOrientationEvent { webkitCompassHeading?: number }

let active = false;
let smoothed: [number, number, number] | null = null;
let cb: Handler = () => {};

function onOrient(e: IOSOrientationEvent): void {
  if (e.beta == null || e.gamma == null) return;
  let alpha = e.alpha ?? 0;
  if (e.webkitCompassHeading != null) alpha = 360 - e.webkitCompassHeading;
  else if (!e.absolute && e.type !== "deviceorientationabsolute") return;
  const d2r = Math.PI / 180;
  const ca = Math.cos(alpha * d2r), sa = Math.sin(alpha * d2r);
  const cb_ = Math.cos(e.beta * d2r), sb = Math.sin(e.beta * d2r);
  const cg = Math.cos(e.gamma * d2r), sg = Math.sin(e.gamma * d2r);
  // retningen bakover ut av mobilen (kameraretning), i øst/nord/opp
  const v: [number, number, number] = [-ca * sg - sa * sb * cg, -sa * sg + ca * sb * cg, -cb_ * cg];
  // skjermrotasjon (liggende modus) påvirker ikke kameraretningen, bare rull, som vi ignorerer
  smoothed = smoothed ? (smoothed.map((s, i) => s * 0.8 + v[i] * 0.2) as [number, number, number]) : v;
  const [x, y, z] = smoothed;
  let az = Math.atan2(x, y) / d2r;
  if (az < 0) az += 360;
  const alt = Math.asin(Math.max(-1, Math.min(1, z / Math.hypot(x, y, z)))) / d2r;
  cb(az, alt);
}

export function compassSupported(): boolean {
  return typeof window !== "undefined" && "DeviceOrientationEvent" in window && matchMedia("(pointer: coarse)").matches;
}

export async function startCompass(handler: Handler): Promise<boolean> {
  cb = handler;
  const DOE = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
  if (typeof DOE.requestPermission === "function") {
    try {
      if ((await DOE.requestPermission()) !== "granted") return false;
    } catch { return false; }
  }
  const evt = "ondeviceorientationabsolute" in window ? "deviceorientationabsolute" : "deviceorientation";
  window.addEventListener(evt, onOrient as EventListener);
  active = true;
  smoothed = null;
  return true;
}

export function stopCompass(): void {
  window.removeEventListener("deviceorientationabsolute", onOrient as EventListener);
  window.removeEventListener("deviceorientation", onOrient as EventListener);
  active = false;
}

export function compassActive(): boolean { return active; }
