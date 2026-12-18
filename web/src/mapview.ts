// Kart: velg hvor du står, se fly og offshoreinnretninger, og synsretningen din.
import * as maplibregl from "maplibre-gl";
import type { GeoJSONSource, Map as MlMap, StyleSpecification } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";

maplibregl.setWorkerUrl(workerUrl);
import { destination } from "./geo";
import { TERRAIN_URL } from "./terrain";

export interface MapCallbacks {
  onPick: (lat: number, lon: number, opts?: { eyeHeight?: number; name?: string }) => void;
  onAircraft: (hex: string) => void;
}

const STYLE: StyleSpecification = {
  version: 8,
  glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
  sources: {
    topo: {
      type: "raster", tileSize: 256, maxzoom: 18,
      tiles: ["https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png"],
      attribution: "© <a href='https://www.kartverket.no/'>Kartverket</a>",
    },
    osm: {
      type: "raster", tileSize: 256, maxzoom: 19,
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      attribution: "© <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a>",
    },
    dem: { type: "raster-dem", encoding: "terrarium", tileSize: 256, maxzoom: 12, tiles: [TERRAIN_URL] },
  },
  layers: [
    { id: "bg", type: "background", paint: { "background-color": "#a9cbe0" } },
    { id: "osm", type: "raster", source: "osm", layout: { visibility: "none" } },
    { id: "topo", type: "raster", source: "topo" },
    { id: "hill", type: "hillshade", source: "dem", paint: { "hillshade-exaggeration": 0.25 } },
  ],
};

function planeIcon(color: string): ImageData {
  const c = document.createElement("canvas");
  c.width = c.height = 32;
  const x = c.getContext("2d")!;
  x.translate(16, 16);
  x.fillStyle = color; x.strokeStyle = "#222"; x.lineWidth = 1.2;
  x.beginPath();
  x.moveTo(0, -13); x.lineTo(2.2, -4); x.lineTo(12, 2); x.lineTo(12, 4.5); x.lineTo(2.2, 2); x.lineTo(1.6, 9);
  x.lineTo(5, 12); x.lineTo(5, 13.5); x.lineTo(0, 12); x.lineTo(-5, 13.5); x.lineTo(-5, 12); x.lineTo(-1.6, 9);
  x.lineTo(-2.2, 2); x.lineTo(-12, 4.5); x.lineTo(-12, 2); x.lineTo(-2.2, -4); x.closePath();
  x.fill(); x.stroke();
  return x.getImageData(0, 0, 32, 32);
}

export class MapView {
  map: MlMap;
  private marker: maplibregl.Marker;
  private ready = false;
  private pendingAc: GeoJSON.FeatureCollection | null = null;
  private pendingView: [number, number, number, number] | null = null;
  private cb: MapCallbacks;

  constructor(el: HTMLElement, lat: number, lon: number, cb: MapCallbacks) {
    this.cb = cb;
    this.map = new maplibregl.Map({
      container: el, style: STYLE, center: [lon, lat], zoom: 6, attributionControl: { compact: true },
    });
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "top-right");
    this.map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "top-left");
    const dot = document.createElement("div");
    dot.className = "me-marker";
    this.marker = new maplibregl.Marker({ element: dot, draggable: true }).setLngLat([lon, lat]).addTo(this.map);
    this.marker.on("dragend", () => {
      const p = this.marker.getLngLat();
      this.cb.onPick(p.lat, p.lng);
    });
    this.map.on("load", () => this.onLoad());
    this.map.on("click", (e) => {
      const f = this.map.queryRenderedFeatures(e.point, { layers: ["ac", "inst"].filter((l) => this.map.getLayer(l)) });
      if (f.length) return; // håndteres av lagene
      this.cb.onPick(e.lngLat.lat, e.lngLat.lng);
    });
  }

  private onLoad(): void {
    const m = this.map;
    m.addImage("plane", planeIcon("#ffd75e"));
    m.addImage("plane-mil", planeIcon("#ffb347"));
    m.addImage("heli", planeIcon("#9fff9f"));
    m.addSource("view", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    m.addLayer({ id: "view-fill", type: "fill", source: "view", paint: { "fill-color": "#b08a2e", "fill-opacity": 0.12 } });
    m.addLayer({ id: "view-line", type: "line", source: "view", paint: { "line-color": "#b08a2e", "line-width": 1.5, "line-opacity": 0.7 } });

    m.addSource("inst", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    m.addLayer({
      id: "inst", type: "circle", source: "inst",
      paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 4, 2.5, 9, 6], "circle-color": "#e0457b", "circle-stroke-color": "#fff", "circle-stroke-width": 1 },
    });
    m.addLayer({
      id: "inst-label", type: "symbol", source: "inst", minzoom: 7,
      layout: { "text-field": ["get", "fclName"], "text-size": 11, "text-offset": [0, 1.1], "text-font": ["Open Sans Semibold"] },
      paint: { "text-color": "#7a0f35", "text-halo-color": "#fff", "text-halo-width": 1.2 },
    });

    m.addSource("ac", { type: "geojson", data: this.pendingAc ?? { type: "FeatureCollection", features: [] } });
    m.addLayer({
      id: "ac", type: "symbol", source: "ac",
      layout: {
        "icon-image": ["case", ["get", "heli"], "heli", ["get", "mil"], "plane-mil", "plane"],
        "icon-rotate": ["get", "trk"], "icon-rotation-alignment": "map", "icon-allow-overlap": true,
        "icon-size": ["interpolate", ["linear"], ["zoom"], 4, 0.55, 9, 0.9],
        "text-field": ["step", ["zoom"], "", 6, ["get", "label"]], "text-size": 10, "text-offset": [0, 1.4],
        "text-font": ["Open Sans Semibold"], "text-optional": true,
      },
      paint: { "text-color": "#333", "text-halo-color": "#fff", "text-halo-width": 1 },
    });
    m.on("click", "ac", (e) => {
      const hex = e.features?.[0]?.properties?.hex;
      if (hex) this.cb.onAircraft(String(hex));
    });
    m.on("click", "inst", (e) => {
      const f = e.features?.[0];
      if (!f) return;
      const p = f.properties as Record<string, string>;
      const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
      const html = document.createElement("div");
      html.className = "popup";
      html.innerHTML = `<b></b><div class="muted"></div><div class="muted"></div><button>Stå her (40 m over havet)</button> <a target="_blank" rel="noopener">Faktaside</a>`;
      html.querySelector("b")!.textContent = p.fclName ?? "Innretning";
      const muted = html.querySelectorAll(".muted");
      muted[0].textContent = [p.fclKind, p.fclPhase].filter(Boolean).join(" · ");
      muted[1].textContent = [p.fclBelongsToName, p.fclCurrentOperatorName].filter(Boolean).join(" · ");
      const a = html.querySelector("a")!;
      if (p.fclFactPageUrl) a.href = p.fclFactPageUrl; else a.remove();
      const popup = new maplibregl.Popup({ offset: 8 }).setLngLat([lon, lat]).setDOMContent(html).addTo(m);
      html.querySelector("button")!.addEventListener("click", () => {
        popup.remove();
        this.cb.onPick(lat, lon, { eyeHeight: 40, name: p.fclName });
      });
    });
    for (const l of ["ac", "inst"]) {
      m.on("mouseenter", l, () => (m.getCanvas().style.cursor = "pointer"));
      m.on("mouseleave", l, () => (m.getCanvas().style.cursor = ""));
    }
    this.ready = true;
    if (this.pendingView) this.setView(...this.pendingView);
    this.loadInstallations();
  }

  private async loadInstallations(): Promise<void> {
    try {
      const r = await fetch(`${import.meta.env.BASE_URL}data/installations.json`);
      if (!r.ok) return;
      (this.map.getSource("inst") as GeoJSONSource).setData(await r.json());
    } catch { /* ikke kritisk */ }
  }

  setBasemap(name: "topo" | "osm"): void {
    if (!this.ready) return;
    this.map.setLayoutProperty("topo", "visibility", name === "topo" ? "visible" : "none");
    this.map.setLayoutProperty("osm", "visibility", name === "osm" ? "visible" : "none");
  }

  setObserver(lat: number, lon: number, fly = false): void {
    this.marker.setLngLat([lon, lat]);
    if (fly) this.map.easeTo({ center: [lon, lat], zoom: Math.max(this.map.getZoom(), 8) });
  }

  setView(lat: number, lon: number, az: number, fov: number): void {
    if (!this.ready) { this.pendingView = [lat, lon, az, fov]; return; }
    const len = 60000;
    const ring: [number, number][] = [[lon, lat]];
    const half = Math.min(fov, 170) / 2;
    for (let a = -half; a <= half; a += half / 8) {
      const [la, lo] = destination(lat, lon, az + a, len);
      ring.push([lo, la]);
    }
    ring.push([lon, lat]);
    (this.map.getSource("view") as GeoJSONSource).setData({
      type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] },
    });
  }

  setAircraft(fc: GeoJSON.FeatureCollection): void {
    if (!this.ready) { this.pendingAc = fc; return; }
    (this.map.getSource("ac") as GeoJSONSource).setData(fc);
  }

  resize(): void { this.map.resize(); }
}
