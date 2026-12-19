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

export type Basemap = "topo" | "navn" | "osm" | "flyfoto";
export const BASEMAPS: [Basemap, string][] = [
  ["topo", "Topografisk (Kartverket)"],
  ["navn", "Stedsnavn, store og tydelige"],
  ["osm", "OpenStreetMap"],
  ["flyfoto", "Satellittbilde med stedsnavn"],
];

const KV = (layer: string) => `https://cache.kartverket.no/v1/wmts/1.0.0/${layer}/default/webmercator/{z}/{y}/{x}.png`;
const OFM_ATTR = "<a href='https://openfreemap.org/'>OpenFreeMap</a> © <a href='https://www.openmaptiles.org/'>OpenMapTiles</a> © <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a>";
const FONT = ["Noto Sans Bold"];
const FONT_REG = ["Noto Sans Regular"];
// Norsk navn først, så lokalt navn
const NAME = ["coalesce", ["get", "name:nb"], ["get", "name:no"], ["get", "name"]] as unknown as maplibregl.ExpressionSpecification;

const STYLE: StyleSpecification = {
  version: 8,
  glyphs: "https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf",
  sources: {
    topo: { type: "raster", tileSize: 256, maxzoom: 18, tiles: [KV("topo")], attribution: "© <a href='https://www.kartverket.no/'>Kartverket</a>" },
    grey: { type: "raster", tileSize: 256, maxzoom: 18, tiles: [KV("topograatone")], attribution: "© <a href='https://www.kartverket.no/'>Kartverket</a>" },
    osm: {
      type: "raster", tileSize: 256, maxzoom: 19,
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      attribution: "© <a href='https://www.openstreetmap.org/copyright'>OpenStreetMap</a>",
    },
    sat: {
      type: "raster", tileSize: 256, maxzoom: 15,
      tiles: ["https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg"],
      attribution: "<a href='https://s2maps.eu'>Sentinel-2 cloudless</a> av EOX IT Services GmbH (inneholder endrede Copernicus Sentinel-data 2020)",
    },
    // OpenMapTiles-vektorfliser: stedsnavn, fjelltopper og bygninger med høyde
    ofm: { type: "vector", url: "https://tiles.openfreemap.org/planet", attribution: OFM_ATTR },
    dem: { type: "raster-dem", encoding: "terrarium", tileSize: 256, maxzoom: 12, tiles: [TERRAIN_URL] },
    dem3d: { type: "raster-dem", encoding: "terrarium", tileSize: 256, maxzoom: 12, tiles: [TERRAIN_URL] },
  },
  layers: [
    { id: "bg", type: "background", paint: { "background-color": "#a9cbe0" } },
    { id: "osm", type: "raster", source: "osm", layout: { visibility: "none" } },
    { id: "sat", type: "raster", source: "sat", layout: { visibility: "none" } },
    { id: "grey", type: "raster", source: "grey", layout: { visibility: "none" }, paint: { "raster-opacity": 0.75 } },
    { id: "topo", type: "raster", source: "topo" },
    { id: "hill", type: "hillshade", source: "dem", paint: { "hillshade-exaggeration": 0.25 } },
    {
      id: "bld3d", type: "fill-extrusion", source: "ofm", "source-layer": "building", minzoom: 14,
      filter: ["!=", ["get", "hide_3d"], true],
      layout: { visibility: "none" },
      paint: {
        "fill-extrusion-color": ["interpolate", ["linear"], ["coalesce", ["get", "render_height"], 6], 0, "#d9d2c0", 40, "#c9a24a", 120, "#7a5b1e"],
        "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 14, 0, 15.5, ["coalesce", ["get", "render_height"], 6]],
        "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
        "fill-extrusion-opacity": 0.85,
      },
    },
    // Navnelagene: brukes av «Stedsnavn» og «Satellittbilde». Store, med tykk kant så de leses på alle bakgrunner.
    {
      id: "nm-water", type: "symbol", source: "ofm", "source-layer": "water_name", minzoom: 5,
      layout: { visibility: "none", "text-field": NAME, "text-font": FONT_REG, "text-size": ["interpolate", ["linear"], ["zoom"], 5, 11, 12, 15], "symbol-placement": "point", "text-letter-spacing": 0.08 },
      paint: { "text-color": "#1d4f86", "text-halo-color": "rgba(255,255,255,0.9)", "text-halo-width": 1.6 },
    },
    {
      id: "nm-peak", type: "symbol", source: "ofm", "source-layer": "mountain_peak", minzoom: 9,
      filter: ["has", "name"],
      layout: {
        visibility: "none", "text-font": FONT_REG, "text-size": 12, "text-anchor": "top", "text-offset": [0, 0.4],
        "text-field": ["format", ["get", "name"], {}, ["case", ["has", "ele"], ["concat", "\n", ["to-string", ["get", "ele"]], " moh."], ""], { "font-scale": 0.85 }],
      },
      paint: { "text-color": "#4a2f0b", "text-halo-color": "rgba(255,255,255,0.9)", "text-halo-width": 1.6 },
    },
    {
      id: "nm-place", type: "symbol", source: "ofm", "source-layer": "place",
      filter: ["in", ["get", "class"], ["literal", ["city", "town", "village", "hamlet", "suburb", "quarter", "neighbourhood", "island", "islet", "locality"]]],
      layout: {
        visibility: "none", "text-field": NAME, "text-font": FONT,
        "symbol-sort-key": ["match", ["get", "class"], "city", 0, "town", 1, "village", 2, "suburb", 3, "island", 3, 5],
        "text-size": ["match", ["get", "class"],
          "city", ["interpolate", ["linear"], ["zoom"], 4, 14, 10, 22],
          "town", ["interpolate", ["linear"], ["zoom"], 6, 12, 12, 19],
          "village", ["interpolate", ["linear"], ["zoom"], 8, 11, 14, 17],
          ["interpolate", ["linear"], ["zoom"], 10, 11, 15, 15]],
        "text-max-width": 8,
      },
      paint: { "text-color": "#111", "text-halo-color": "rgba(255,255,255,0.95)", "text-halo-width": 2 },
    },
  ],
};

const NAME_LAYERS = ["nm-water", "nm-peak", "nm-place"];
const BASE_LAYERS: Record<Basemap, string[]> = {
  topo: ["topo"], navn: ["grey", ...NAME_LAYERS], osm: ["osm"], flyfoto: ["sat", ...NAME_LAYERS],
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
      maxPitch: 75, canvasContextAttributes: { antialias: true },
    });
    this.map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "top-right");
    this.map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-left");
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
      layout: { "text-field": ["get", "fclName"], "text-size": 11, "text-offset": [0, 1.1], "text-font": FONT },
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
        "text-font": FONT, "text-optional": true,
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
    this.setBasemap(this.basemap);
    if (this.is3d) this.set3d(true);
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

  private basemap: Basemap = "topo";
  private is3d = false;

  setBasemap(name: Basemap): void {
    this.basemap = name;
    if (!this.ready) return;
    const on = new Set(BASE_LAYERS[name] ?? BASE_LAYERS.topo);
    for (const id of ["topo", "grey", "osm", "sat", ...NAME_LAYERS]) this.map.setLayoutProperty(id, "visibility", on.has(id) ? "visible" : "none");
    // Bakken i satellittbildet har egen skygge
    this.map.setPaintProperty("hill", "hillshade-exaggeration", name === "flyfoto" ? 0.1 : 0.25);
  }

  /** 3D: terreng med høyder, skrå visning og bygninger med høyde (fra OpenStreetMap). */
  set3d(on: boolean): void {
    this.is3d = on;
    if (!this.ready) return;
    const m = this.map;
    m.setTerrain(on ? { source: "dem3d", exaggeration: 1.2 } : null);
    m.setLayoutProperty("bld3d", "visibility", on ? "visible" : "none");
    if (on) m.easeTo({ pitch: 60, zoom: Math.max(m.getZoom(), 11), duration: 900 });
    else m.easeTo({ pitch: 0, bearing: 0, duration: 600 });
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
