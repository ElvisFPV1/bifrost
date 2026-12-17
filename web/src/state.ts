// Felles tilstand for appen, med enkel abonnementsmekanisme.

export type Kind = "star" | "planet" | "sun" | "moon" | "sat" | "aircraft";

export interface SkyObject {
  kind: Kind;
  id: string;
  name: string;
  az: number;
  alt: number;
  /** tilsynelatende lysstyrke (lavere = sterkere); undefined hvis ukjent */
  mag?: number;
  color?: string;
  /** skjult bak terreng */
  hidden?: boolean;
  /** for fly/satellitter: kort sti bakover i tid, [az, alt][] */
  trail?: [number, number][];
  /** tekst som vises ved siden av objektet */
  label?: string;
  /** rader i infopanelet */
  info: [string, string][];
  link?: [string, string];
  /** fly: kurs relativt til skjermen beregnes fra stien */
  heading?: number;
}

export interface Layers {
  aircraft: boolean;
  satellites: boolean;
  satAll: boolean; // vis også satellitter som ikke er synlige med øyet
  stars: boolean;
  planets: boolean;
  constellations: boolean;
  grid: boolean;
  labels: boolean;
  terrain: boolean;
  realisticSky: boolean; // demp stjerner når himmelen er lys
}

export interface Camera {
  az: number;
  alt: number;
  fov: number; // horisontalt synsfelt i grader
}

export interface AppState {
  lat: number;
  lon: number;
  eyeHeight: number; // meter over bakken / dekk
  groundElev: number | null;
  /** null = sanntid */
  time: number | null;
  playSpeed: number; // 0 = pause
  view: "sky" | "map";
  cam: Camera;
  layers: Layers;
  selected: SkyObject | null;
}

type Listener = (s: AppState, changed: Set<keyof AppState>) => void;

const DEFAULT: AppState = {
  lat: 59.9139,
  lon: 10.7522,
  eyeHeight: 1.7,
  groundElev: null,
  time: null,
  playSpeed: 0,
  view: "sky",
  cam: { az: 180, alt: 20, fov: 90 },
  layers: {
    aircraft: true, satellites: true, satAll: false, stars: true, planets: true,
    constellations: true, grid: false, labels: true, terrain: true, realisticSky: true,
  },
  selected: null,
};

class Store {
  s: AppState;
  private listeners: Listener[] = [];
  constructor() {
    const saved = loadSaved();
    this.s = { ...DEFAULT, ...saved, layers: { ...DEFAULT.layers, ...(saved.layers ?? {}) } };
    Object.assign(this.s, parseHash());
  }
  get(): AppState {
    return this.s;
  }
  set(patch: Partial<AppState>): void {
    const changed = new Set<keyof AppState>();
    for (const k of Object.keys(patch) as (keyof AppState)[]) {
      if (this.s[k] !== patch[k]) changed.add(k);
    }
    if (!changed.size) return;
    this.s = { ...this.s, ...patch };
    for (const l of this.listeners) l(this.s, changed);
    save(this.s);
  }
  on(l: Listener): void {
    this.listeners.push(l);
  }
  /** Gjeldende tidspunkt i ms */
  now(): number {
    return this.s.time ?? Date.now();
  }
}

function loadSaved(): Partial<AppState> {
  try {
    const raw = localStorage.getItem("bifrost");
    if (!raw) return {};
    const v = JSON.parse(raw);
    return { lat: v.lat, lon: v.lon, eyeHeight: v.eyeHeight, cam: v.cam, layers: v.layers };
  } catch {
    return {};
  }
}

let saveTimer = 0;
function save(s: AppState): void {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem("bifrost", JSON.stringify({
        lat: s.lat, lon: s.lon, eyeHeight: s.eyeHeight, cam: s.cam, layers: s.layers,
      }));
    } catch { /* privat modus o.l. */ }
  }, 500);
}

/** #59.91,10.75,t=1734460000,az=200,alt=15,fov=60,h=1.7 */
export function parseHash(): Partial<AppState> {
  const h = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!h) return {};
  const out: Partial<AppState> = {};
  const parts = h.split(/[,&]/);
  const cam: Partial<Camera> = {};
  const nums = parts.filter((p) => !p.includes("=")).map(Number);
  if (nums.length >= 2 && nums.every(Number.isFinite)) {
    out.lat = nums[0];
    out.lon = nums[1];
  }
  for (const p of parts) {
    const [k, v] = p.split("=");
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    if (k === "t") out.time = n * 1000;
    if (k === "az") cam.az = n;
    if (k === "alt") cam.alt = n;
    if (k === "fov") cam.fov = n;
    if (k === "h") out.eyeHeight = n;
  }
  if (Object.keys(cam).length) out.cam = { ...DEFAULT.cam, ...cam };
  return out;
}

export function shareUrl(s: AppState): string {
  const t = Math.round((s.time ?? Date.now()) / 1000);
  const hash = `${s.lat.toFixed(5)},${s.lon.toFixed(5)},t=${t},az=${s.cam.az.toFixed(1)},alt=${s.cam.alt.toFixed(1)},fov=${Math.round(s.cam.fov)},h=${s.eyeHeight}`;
  return `${location.origin}${location.pathname}#${hash}`;
}

export const store = new Store();
