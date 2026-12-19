// Himmelvisning: stereografisk projeksjon av himmelen sett fra observatøren.
import { DEG, compassName } from "./geo";
import type { StarField, SunInfo } from "./astro";
import { limitingMag, skyBrightness } from "./astro";
import type { Camera, Layers, SkyObject } from "./state";
import type { Horizon } from "./terrain";
import type { ArPose } from "./ar";
import { horizonAlt } from "./terrain";
import { BELOW_HORIZON_MARGIN_DEG } from "./config";

export interface SkyData {
  stars: StarField | null;
  bodies: SkyObject[];
  sats: SkyObject[];
  aircraft: SkyObject[];
  sun: SunInfo;
  horizon: Horizon | null;
  eyeHeight: number;
}

interface Hit { x: number; y: number; r: number; prio: number; obj: SkyObject }

type V3 = [number, number, number];
const dirVec = (az: number, alt: number): V3 => {
  const ca = Math.cos(alt * DEG);
  return [ca * Math.sin(az * DEG), ca * Math.cos(az * DEG), Math.sin(alt * DEG)];
};

function mix(a: number[], b: number[], t: number): string {
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * t));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

export class SkyView {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private w = 0; private h = 0; private dpr = 1;
  private f: V3 = [0, 1, 0]; private r: V3 = [1, 0, 0]; private u: V3 = [0, 0, 1];
  private scale = 1;
  private hits: Hit[] = [];
  private starHits: { x: number; y: number; r: number; idx: number }[] = [];
  cam: Camera;
  layers!: Layers;
  data: SkyData | null = null;
  selectedId: string | null = null;
  onCamera: (c: Camera) => void = () => {};
  onSelect: (o: SkyObject | null) => void = () => {};
  private dirty = true;
  /** Høyden (grader) til terrenghorisonten i en retning, slik den ble tegnet sist. */
  private hz: (az: number) => number = () => 0;
  /** Ligger objektet så langt under horisonten/terrenget at det ikke skal vises? */
  farBelow(az: number, alt: number): boolean { return alt < this.hz(az) - BELOW_HORIZON_MARGIN_DEG; }
  /** Kameravisning: kameraets akser og brennvidde. null = vanlig himmelkart. */
  ar: ArPose | null = null;
  /** Kniping i kameravisning (faktor > 1 = zoom inn). */
  onArPinch: (factor: number) => void = () => {};
  /** Trykk i kameravisning før vanlig valg. Returner true for å stoppe valget (brukes til kalibrering). */
  onArTap: ((x: number, y: number) => boolean) | null = null;

  constructor(parent: HTMLElement, cam: Camera) {
    this.canvas = document.createElement("canvas");
    this.canvas.className = "sky";
    parent.appendChild(this.canvas);
    this.ctx = this.canvas.getContext("2d")!;
    this.cam = { ...cam };
    new ResizeObserver(() => this.resize()).observe(parent);
    this.resize();
    this.bindInput();
  }

  invalidate(): void { this.dirty = true; }

  setCamera(c: Camera, notify = false): void {
    let az = c.az % 360; if (az < 0) az += 360;
    this.cam = { az, alt: Math.max(-30, Math.min(90, c.alt)), fov: Math.max(5, Math.min(150, c.fov)) };
    this.dirty = true;
    if (notify) this.onCamera(this.cam);
  }

  private resize(): void {
    const p = this.canvas.parentElement!;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = p.clientWidth; this.h = p.clientHeight;
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.canvas.style.width = `${this.w}px`;
    this.canvas.style.height = `${this.h}px`;
    this.dirty = true;
  }

  // ---------- projeksjon ----------
  /** Setter kameravisning (eller null for vanlig visning). Kameraets retning speiles i cam. */
  setAr(p: ArPose | null): void {
    this.ar = p;
    if (p) {
      const [x, y, z] = p.f;
      let az = Math.atan2(x, y) / DEG; if (az < 0) az += 360;
      const alt = Math.asin(Math.max(-1, Math.min(1, z))) / DEG;
      this.cam = { az, alt, fov: (2 * Math.atan(this.w / 2 / p.focal)) / DEG };
    }
    this.dirty = true;
  }

  /** Retningen (asimut, høyde) til et punkt på skjermen i kameravisning. */
  arDirAt(x: number, y: number): { az: number; alt: number } | null {
    const p = this.ar;
    if (!p) return null;
    const a = (x - this.w / 2) / p.focal, b = (this.h / 2 - y) / p.focal;
    const v: V3 = [p.f[0] + p.r[0] * a + p.u[0] * b, p.f[1] + p.r[1] * a + p.u[1] * b, p.f[2] + p.r[2] * a + p.u[2] * b];
    const l = Math.hypot(v[0], v[1], v[2]);
    let az = Math.atan2(v[0], v[1]) / DEG; if (az < 0) az += 360;
    return { az, alt: Math.asin(v[2] / l) / DEG };
  }

  private setupBasis(): void {
    if (this.ar) {
      this.f = this.ar.f; this.r = this.ar.r; this.u = this.ar.u; this.scale = this.ar.focal;
      return;
    }
    const { az, alt, fov } = this.cam;
    const sa = Math.sin(az * DEG), ca = Math.cos(az * DEG), se = Math.sin(alt * DEG), ce = Math.cos(alt * DEG);
    this.f = [sa * ce, ca * ce, se];
    this.r = [ca, -sa, 0];
    this.u = [-sa * se, -ca * se, ce];
    this.scale = (this.w / 2) / (2 * Math.tan((fov * DEG) / 4));
  }

  projectVec(d: V3): [number, number] | null {
    const z = d[0] * this.f[0] + d[1] * this.f[1] + d[2] * this.f[2];
    const x = d[0] * this.r[0] + d[1] * this.r[1] + d[2] * this.r[2];
    const y = d[0] * this.u[0] + d[1] * this.u[1] + d[2] * this.u[2];
    if (this.ar) {
      // Rett linjeprojeksjon, som et kamera
      if (z < 0.05) return null;
      return [this.w / 2 + (x / z) * this.scale, this.h / 2 - (y / z) * this.scale];
    }
    if (z < -0.35) return null;
    const k = 2 / (1 + z);
    return [this.w / 2 + x * k * this.scale, this.h / 2 - y * k * this.scale];
  }

  project(az: number, alt: number): [number, number] | null {
    return this.projectVec(dirVec(az, alt));
  }

  private onScreen(p: [number, number] | null, m = 40): p is [number, number] {
    return !!p && p[0] > -m && p[0] < this.w + m && p[1] > -m && p[1] < this.h + m;
  }

  // ---------- tegning ----------
  draw(force = false): void {
    if (!this.dirty && !force) return;
    this.dirty = false;
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // Smal variant av Archivo gir plass til flere navn på himmelen (Chrome/Safari).
    (ctx as CanvasRenderingContext2D & { fontStretch?: string }).fontStretch = "semi-condensed";
    this.setupBasis();
    this.hits = [];
    this.starHits = [];
    const d = this.data;
    const L = this.layers;
    const sunAlt = d?.sun.alt ?? -30;
    const bright = L.realisticSky ? skyBrightness(sunAlt) : Math.min(0.15, skyBrightness(sunAlt));
    const ar = !!this.ar;
    if (ar) ctx.clearRect(0, 0, this.w, this.h);
    else this.drawSky(bright);
    if (L.grid && !ar) this.drawGrid(bright);
    // I kameravisning: bare stjernene man ser med øynene i en by, så bildet ikke drukner
    const limMag = ar ? Math.min(L.realisticSky ? limitingMag(sunAlt) : 6, 2.6) : L.realisticSky ? limitingMag(sunAlt) : 6;
    if (d?.stars && L.constellations && !ar) this.drawConstellations(d.stars, bright);
    const hz = (az: number) => horizonAlt(L.terrain ? d?.horizon ?? null : null, az, d?.eyeHeight ?? 1.7);
    this.hz = hz;
    if (d?.stars && L.stars) this.drawStars(d.stars, limMag);
    const all: SkyObject[] = [];
    if (d && L.planets) all.push(...d.bodies);
    if (d && L.satellites) all.push(...d.sats);
    if (d && L.aircraft) all.push(...d.aircraft);
    for (const o of all) o.hidden = o.alt < hz(o.az);
    for (const o of all) if (!o.hidden) this.drawObject(o, limMag);
    this.drawGround(hz, ar ? 0.1 : bright, !ar);
    // Like under kanten (grenseland): tegnes svakt. Langt under terrenget: skjules helt.
    for (const o of all) if (o.hidden && !this.farBelow(o.az, o.alt)) this.drawObject(o, limMag, true);
    this.drawCardinals(hz, bright);
    this.drawReticle();
  }

  private drawSky(bright: number): void {
    const ctx = this.ctx;
    const night = [4, 8, 20], twi = [28, 44, 86], day = [88, 140, 214];
    const top = bright < 0.35 ? mix(night, twi, bright / 0.35) : mix(twi, day, (bright - 0.35) / 0.65);
    const low = bright < 0.35 ? mix([12, 20, 40], [70, 70, 100], bright / 0.35) : mix([70, 70, 100], [170, 200, 235], (bright - 0.35) / 0.65);
    const hp = this.project(this.cam.az, 0);
    const zp = this.project(this.cam.az, 90);
    const y0 = zp ? zp[1] : -this.h, y1 = hp ? hp[1] : this.h;
    if (!Number.isFinite(y0) || !Number.isFinite(y1) || y0 === y1) { ctx.fillStyle = low; ctx.fillRect(0, 0, this.w, this.h); return; }
    const g = ctx.createLinearGradient(0, y0, 0, y1);
    g.addColorStop(0, top);
    g.addColorStop(1, low);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, this.w, this.h);
  }

  private polyline(pts: [number, number][], close = false): void {
    const ctx = this.ctx;
    let pen = false;
    let prev: [number, number] | null = null;
    for (const [az, alt] of pts) {
      const p = this.project(az, alt);
      if (!p || (prev && Math.hypot(p[0] - prev[0], p[1] - prev[1]) > this.w)) { pen = false; prev = p; continue; }
      if (!pen) { ctx.moveTo(p[0], p[1]); pen = true; } else ctx.lineTo(p[0], p[1]);
      prev = p;
    }
    if (close && pen) ctx.closePath();
  }

  private drawGrid(bright: number): void {
    const ctx = this.ctx;
    ctx.strokeStyle = bright > 0.5 ? "rgba(255,255,255,0.25)" : "rgba(120,160,255,0.18)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let alt = 15; alt < 90; alt += 15) {
      const pts: [number, number][] = [];
      for (let az = 0; az <= 360; az += 3) pts.push([az, alt]);
      this.polyline(pts);
    }
    for (let az = 0; az < 360; az += 30) {
      const pts: [number, number][] = [];
      for (let alt = 0; alt <= 88; alt += 4) pts.push([az, alt]);
      this.polyline(pts);
    }
    ctx.stroke();
    ctx.fillStyle = "rgba(160,190,255,0.5)";
    ctx.font = "10px \"Archivo Variable\", system-ui, sans-serif";
    for (let alt = 15; alt < 90; alt += 15) {
      const p = this.project(this.cam.az, alt);
      if (this.onScreen(p, 0)) ctx.fillText(`${alt}°`, p[0] + 3, p[1] - 2);
    }
  }

  private drawConstellations(s: StarField, bright: number): void {
    if (bright > 0.6) return;
    const ctx = this.ctx;
    const a = 0.28 * (1 - bright / 0.6);
    ctx.strokeStyle = `rgba(110,150,230,${a})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const seg of s.conLines) if (seg.some(([, alt]) => alt > -5)) this.polyline(seg);
    ctx.stroke();
    if (this.layers.labels && this.cam.fov < 130) {
      ctx.fillStyle = `rgba(130,170,240,${a * 1.6})`;
      ctx.font = "11px \"Archivo Variable\", system-ui, sans-serif";
      ctx.textAlign = "center";
      for (const l of s.conLabels) {
        if (l.alt < 3) continue;
        const p = this.project(l.az, l.alt);
        if (this.onScreen(p, 0)) ctx.fillText(l.name, p[0], p[1]);
      }
      ctx.textAlign = "left";
    }
  }

  private starRadius(mag: number): number {
    const zoom = Math.max(1, Math.sqrt(90 / this.cam.fov));
    return Math.max(0.55, (3.4 - 0.55 * mag)) * zoom * 0.85;
  }

  private drawStars(s: StarField, limMag: number): void {
    const ctx = this.ctx;
    const n = s.pos.length / 4;
    const zoomBonus = Math.log2(Math.max(1, 90 / this.cam.fov)) * 0.7;
    const lim = limMag + zoomBonus;
    const labelled: number[] = [];
    for (let i = 0; i < n; i++) {
      const alt = s.pos[i * 4 + 1];
      if (alt < -1) continue;
      if (alt < 30 && this.farBelow(s.pos[i * 4], alt)) continue; // bak fjellet
      const mag = s.pos[i * 4 + 2];
      if (mag > lim) continue;
      const p = this.project(s.pos[i * 4], alt);
      if (!this.onScreen(p, 5)) continue;
      const r = this.starRadius(mag);
      const fade = Math.max(0.25, Math.min(1, (lim - mag) / 1.5));
      // atmosfærisk demping nær horisonten
      const ext = alt < 10 ? 0.45 + 0.055 * Math.max(0, alt) : 1;
      ctx.globalAlpha = fade * ext;
      const bv = s.pos[i * 4 + 3];
      ctx.fillStyle = bv < 0.2 ? "#cfdcff" : bv < 0.6 ? "#f4f6ff" : bv < 1.1 ? "#fff1d8" : "#ffd2a6";
      ctx.beginPath();
      ctx.arc(p[0], p[1], r, 0, Math.PI * 2);
      ctx.fill();
      if (mag < 4.5 || this.cam.fov < 40) this.starHits.push({ x: p[0], y: p[1], r: Math.max(r, 4), idx: i });
      if (mag < 1.6 + zoomBonus && labelled.length < 40) labelled.push(i);
    }
    ctx.globalAlpha = 1;
    if (this.layers.labels) {
      ctx.fillStyle = "rgba(220,230,255,0.75)";
      ctx.font = "11px \"Archivo Variable\", system-ui, sans-serif";
      for (const i of labelled) {
        const o = s.objects(i);
        if (o.name.startsWith("HIP")) continue;
        const p = this.project(o.az, o.alt)!;
        this.label(o.name, p[0] + 6, p[1] + 4);
      }
    }
  }

  private drawObject(o: SkyObject, limMag: number, ghost = false): void {
    const ctx = this.ctx;
    const p = this.project(o.az, o.alt);
    if (!this.onScreen(p)) return;
    ctx.globalAlpha = ghost ? 0.4 : 1;
    let r = 4, prio = 3;
    const sel = o.id === this.selectedId;
    if (o.kind === "sun" || o.kind === "moon") {
      r = Math.max(6, (0.53 / this.cam.fov) * this.w * 0.5);
      if (o.kind === "sun") {
        const g = ctx.createRadialGradient(p[0], p[1], r * 0.6, p[0], p[1], r * 3);
        g.addColorStop(0, "rgba(255,240,180,0.9)"); g.addColorStop(1, "rgba(255,240,180,0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p[0], p[1], r * 3, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#fff6cc"; ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, Math.PI * 2); ctx.fill();
      } else this.drawMoon(o, p, r);
      prio = 4;
    } else if (o.kind === "planet") {
      const mag = o.mag ?? 3;
      if (!ghost && mag > limMag + 1.5) { ctx.globalAlpha = 1; return; }
      r = Math.max(2.2, this.starRadius(mag) * 1.15);
      ctx.fillStyle = o.color ?? "#fff";
      ctx.shadowColor = o.color ?? "#fff"; ctx.shadowBlur = 8;
      ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, Math.PI * 2); ctx.fill();
      ctx.shadowBlur = 0;
      prio = 4;
    } else if (o.kind === "sat") {
      this.drawTrail(o, "rgba(170,240,255,0.55)");
      const mag = o.mag;
      r = mag !== undefined ? Math.max(2, this.starRadius(mag)) : 2;
      ctx.fillStyle = o.color ?? "#aef0ff";
      ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = "rgba(174,240,255,0.6)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(p[0], p[1], r + 3, 0, Math.PI * 2); ctx.stroke();
      prio = 5;
    } else if (o.kind === "aircraft") {
      this.drawTrail(o, "rgba(255,215,94,0.5)");
      this.drawPlane(o, p);
      r = 9; prio = 6;
    }
    if (this.ar && !ghost && o.kind !== "sun") {
      // Tydelig ring rundt objektet, så det er lett å se hvilket lys i bildet det gjelder
      const col = o.kind === "aircraft" ? "#ffd75e" : o.kind === "sat" ? "#aef0ff" : "#ece6d6";
      ctx.lineWidth = 4; ctx.strokeStyle = "rgba(0,0,0,0.55)";
      ctx.beginPath(); ctx.arc(p[0], p[1], r + 11, 0, Math.PI * 2); ctx.stroke();
      ctx.lineWidth = 2; ctx.strokeStyle = col;
      ctx.beginPath(); ctx.arc(p[0], p[1], r + 11, 0, Math.PI * 2); ctx.stroke();
      r += 11;
    }
    const showLabel = (this.layers.labels || !!this.ar) && !!o.label && (!ghost || this.cam.fov < 50);
    if (showLabel || sel) {
      const big = this.ar ? 14 : sel ? 12 : 11;
      ctx.font = `${sel || this.ar ? "600 " : ""}${big}px "Archivo Variable", system-ui, sans-serif`;
      ctx.fillStyle = o.kind === "aircraft" ? "#ffe7a0" : o.kind === "sat" ? "#bff3ff" : "#ffffff";
      const text = (o.label ?? o.name) + (ghost ? " (bak terreng)" : "");
      this.label(text, p[0] + r + 5, p[1] + 4);
    }
    if (sel) {
      ctx.strokeStyle = "#c9a24a"; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(p[0], p[1], r + 8, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    this.hits.push({ x: p[0], y: p[1], r: Math.max(r, 6), prio, obj: o });
  }

  /** Tekst; i kameravisning med mørk kant så den kan leses mot kamerabildet. */
  private label(text: string, x: number, y: number): void {
    const ctx = this.ctx;
    if (this.ar) {
      ctx.lineWidth = 3.5; ctx.strokeStyle = "rgba(0,0,0,0.75)"; ctx.lineJoin = "round";
      ctx.strokeText(text, x, y);
    }
    ctx.fillText(text, x, y);
  }

  private drawTrail(o: SkyObject, color: string): void {
    if (!o.trail || o.trail.length < 2) return;
    const ctx = this.ctx;
    ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]);
    ctx.beginPath(); this.polyline([...o.trail, [o.az, o.alt]]); ctx.stroke();
    ctx.setLineDash([]);
  }

  private drawPlane(o: SkyObject, p: [number, number]): void {
    const ctx = this.ctx;
    // retning på skjermen fra stien, ellers pek oppover
    let ang = -Math.PI / 2;
    const t = o.trail;
    if (t && t.length) {
      const a = this.project(t[Math.max(0, t.length - 3)][0], t[Math.max(0, t.length - 3)][1]);
      if (a && Math.hypot(p[0] - a[0], p[1] - a[1]) > 0.5) ang = Math.atan2(p[1] - a[1], p[0] - a[0]);
    }
    ctx.save();
    ctx.translate(p[0], p[1]);
    ctx.rotate(ang + Math.PI / 2);
    ctx.fillStyle = o.color ?? "#ffd75e";
    ctx.strokeStyle = "rgba(0,0,0,0.6)"; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, -9); ctx.lineTo(1.6, -3); ctx.lineTo(8, 1); ctx.lineTo(8, 3); ctx.lineTo(1.6, 1);
    ctx.lineTo(1.2, 6); ctx.lineTo(3.5, 8); ctx.lineTo(3.5, 9); ctx.lineTo(0, 8); ctx.lineTo(-3.5, 9);
    ctx.lineTo(-3.5, 8); ctx.lineTo(-1.2, 6); ctx.lineTo(-1.6, 1); ctx.lineTo(-8, 3); ctx.lineTo(-8, 1);
    ctx.lineTo(-1.6, -3); ctx.closePath();
    ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  private drawMoon(o: SkyObject, p: [number, number], r: number): void {
    const ctx = this.ctx;
    const lit = Number((o.info.find(([k]) => k === "Belyst")?.[1] ?? "100").replace(/[^\d]/g, "")) / 100;
    // retning mot sola på skjermen
    let ang = 0;
    const sun = this.data?.bodies.find((b) => b.kind === "sun");
    if (sun) {
      const m = dirVec(o.az, o.alt), s = dirVec(sun.az, sun.alt);
      const q = this.projectVec([m[0] + (s[0] - m[0]) * 0.02, m[1] + (s[1] - m[1]) * 0.02, m[2] + (s[2] - m[2]) * 0.02]);
      if (q) ang = Math.atan2(q[1] - p[1], q[0] - p[0]);
    }
    ctx.save();
    ctx.translate(p[0], p[1]);
    ctx.rotate(ang);
    ctx.fillStyle = "#2a2d36";
    ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#f3f1e4";
    ctx.beginPath();
    ctx.arc(0, 0, r, -Math.PI / 2, Math.PI / 2); // opplyst halvdel mot sola (+x)
    const k = 1 - 2 * lit; // terminatorens ellipse
    ctx.ellipse(0, 0, Math.abs(k) * r, r, 0, Math.PI / 2, -Math.PI / 2, k > 0);
    ctx.fill();
    ctx.restore();
  }

  private drawGround(hz: (az: number) => number, bright: number, fill = true): void {
    const ctx = this.ctx;
    if (!fill) {
      // Kameravisning: bare horisontlinjen (med fjell), så den kan sammenlignes med bildet
      ctx.strokeStyle = "rgba(236,230,214,0.7)"; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
      ctx.beginPath();
      const line: [number, number][] = [];
      for (let az = 0; az <= 360; az += 1) line.push([az, hz(az)]);
      this.polyline(line);
      ctx.stroke(); ctx.setLineDash([]);
      return;
    }
    const col = bright > 0.5 ? "rgb(52,64,52)" : mix([10, 14, 12], [52, 64, 52], bright / 0.5);
    ctx.fillStyle = col;
    ctx.strokeStyle = bright > 0.3 ? "rgba(20,30,20,0.9)" : "rgba(90,120,100,0.6)";
    const step = 2;
    const alts = [-3, -8, -15, -25, -40, -55, -70, -89];
    for (let az = 0; az < 360; az += step) {
      const h1 = hz(az), h2 = hz(az + step);
      const t1 = this.project(az, h1), t2 = this.project(az + step, h2);
      if (!t1 || !t2) continue;
      // gå nedover så langt projeksjonen er gyldig (bak kameraet stopper vi)
      const right: [number, number][] = [], left: [number, number][] = [];
      for (const a of alts) {
        const r = this.project(az + step, Math.min(h2 - 0.01, a));
        const l = this.project(az, Math.min(h1 - 0.01, a));
        if (!r || !l) break;
        right.push(r); left.push(l);
      }
      if (!right.length) continue;
      ctx.beginPath();
      ctx.moveTo(t1[0], t1[1]);
      ctx.lineTo(t2[0], t2[1]);
      for (const q of right) ctx.lineTo(q[0], q[1]);
      for (let i = left.length - 1; i >= 0; i--) ctx.lineTo(left[i][0], left[i][1]);
      ctx.closePath();
      ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = col; ctx.stroke(); // tett skjøtene
    }
    // horisontlinje
    ctx.strokeStyle = bright > 0.3 ? "rgba(255,255,255,0.35)" : "rgba(140,190,160,0.55)";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    const line: [number, number][] = [];
    for (let az = 0; az <= 360; az += 1) line.push([az, hz(az)]);
    this.polyline(line);
    ctx.stroke();
  }

  private drawCardinals(hz: (az: number) => number, bright: number): void {
    const ctx = this.ctx;
    ctx.textAlign = "center";
    for (let az = 0; az < 360; az += 45) {
      const p = this.project(az, hz(az) - 2.5);
      if (!this.onScreen(p, 0)) continue;
      ctx.font = az % 90 === 0 ? "bold 15px \"Archivo Variable\", system-ui, sans-serif" : "12px \"Archivo Variable\", system-ui, sans-serif";
      ctx.fillStyle = az === 0 ? "#ff7b7b" : bright > 0.5 ? "#f0f0f0" : "#b9d3c4";
      this.label(compassName(az), p[0], p[1] + 6);
    }
    ctx.font = "10px \"Archivo Variable\", system-ui, sans-serif";
    ctx.fillStyle = "rgba(200,220,210,0.6)";
    for (let az = 15; az < 360; az += 15) {
      if (az % 45 === 0) continue;
      const p = this.project(az, hz(az) - 2);
      if (this.onScreen(p, 0)) this.label(`${az}°`, p[0], p[1] + 4);
    }
    ctx.textAlign = "left";
  }

  private drawReticle(): void {
    const ctx = this.ctx;
    const cx = this.w / 2, cy = this.h / 2;
    ctx.strokeStyle = "rgba(255,255,255,0.45)"; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 10, cy); ctx.lineTo(cx - 4, cy); ctx.moveTo(cx + 4, cy); ctx.lineTo(cx + 10, cy);
    ctx.moveTo(cx, cy - 10); ctx.lineTo(cx, cy - 4); ctx.moveTo(cx, cy + 4); ctx.lineTo(cx, cy + 10);
    ctx.stroke();
  }

  // ---------- input ----------
  private bindInput(): void {
    const c = this.canvas;
    const pointers = new Map<number, { x: number; y: number }>();
    let start: { x: number; y: number; t: number; moved: boolean } | null = null;
    let pinch: { d: number; fov: number } | null = null;
    c.addEventListener("pointerdown", (e) => {
      c.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) start = { x: e.clientX, y: e.clientY, t: performance.now(), moved: false };
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), fov: this.cam.fov };
      }
    });
    c.addEventListener("pointermove", (e) => {
      const prev = pointers.get(e.pointerId);
      if (!prev) return;
      const cur = { x: e.clientX, y: e.clientY };
      pointers.set(e.pointerId, cur);
      if (pointers.size === 2 && pinch) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (this.ar) { this.onArPinch(d / Math.max(pinch.d, 1)); pinch.d = d; }
        else this.setCamera({ ...this.cam, fov: pinch.fov * (pinch.d / Math.max(d, 1)) }, true);
        if (start) start.moved = true;
        return;
      }
      const dx = cur.x - prev.x, dy = cur.y - prev.y;
      if (start && Math.hypot(cur.x - start.x, cur.y - start.y) > 6) start.moved = true;
      if (this.ar) return; // telefonen styrer retningen
      const degPerPx = this.cam.fov / this.w;
      this.setCamera({ ...this.cam, az: this.cam.az - dx * degPerPx, alt: this.cam.alt + dy * degPerPx }, true);
    });
    const end = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0 && start && !start.moved && performance.now() - start.t < 600) {
        const rect = c.getBoundingClientRect();
        const x = e.clientX - rect.left, y = e.clientY - rect.top;
        if (!(this.ar && this.onArTap?.(x, y))) this.tap(x, y);
      }
      if (pointers.size === 0) start = null;
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", end);
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (this.ar) return;
      this.setCamera({ ...this.cam, fov: this.cam.fov * Math.exp(e.deltaY * 0.001) }, true);
    }, { passive: false });
  }

  private tap(x: number, y: number): void {
    let best: Hit | null = null, bestScore = Infinity;
    for (const h of this.hits) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d > h.r + 18) continue;
      const score = d - h.prio * 4;
      if (score < bestScore) { bestScore = score; best = h; }
    }
    if (best) { this.onSelect(best.obj); return; }
    let si = -1, sd = Infinity;
    for (const h of this.starHits) {
      const d = Math.hypot(h.x - x, h.y - y);
      if (d <= h.r + 14 && d < sd) { sd = d; si = h.idx; }
    }
    this.onSelect(si >= 0 && this.data?.stars ? this.data.stars.objects(si) : null);
  }

  /** Objekter nær midten av skjermen (for «Hva er her?»), sortert etter avstand. */
  objectsNearCenter(maxDeg: number): SkyObject[] {
    const d = this.data;
    if (!d) return [];
    const cands: SkyObject[] = [...d.bodies, ...d.sats, ...d.aircraft];
    if (d.stars) {
      const n = d.stars.pos.length / 4;
      for (let i = 0; i < n; i++) {
        if (d.stars.pos[i * 4 + 2] > 3.5) continue;
        const alt = d.stars.pos[i * 4 + 1];
        if (Math.abs(alt - this.cam.alt) > maxDeg) continue;
        cands.push(d.stars.objects(i));
      }
    }
    const c = dirVec(this.cam.az, this.cam.alt);
    return cands
      .map((o) => {
        const v = dirVec(o.az, o.alt);
        const ang = Math.acos(Math.max(-1, Math.min(1, v[0] * c[0] + v[1] * c[1] + v[2] * c[2]))) / DEG;
        return { o, ang };
      })
      .filter((x) => x.ang <= maxDeg && !this.farBelow(x.o.az, x.o.alt))
      .sort((a, b) => a.ang - b.ang)
      .map((x) => x.o);
  }
}
