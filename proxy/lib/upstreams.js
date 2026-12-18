// Felles ADS-B-kilder for proxyen (api/point.js) og innsamleren (api/collect.js).
// Alle svar gjøres om til readsb v2-format: { ac: [...], now: ms }.

export const UA = "Bifrost/0.3 (privat himmelkart, github.com/ElvisFPV1/bifrost)";

const OSKY_CAT = { 2: "A1", 3: "A2", 4: "A3", 5: "A4", 6: "A5", 7: "A6", 8: "A7", 9: "B1", 10: "B2", 12: "B4", 14: "B6" };

export const UPSTREAMS = [
  { name: "adsb.lol", url: (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}` },
  { name: "adsb.fi", url: (lat, lon, r) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${r}` },
  { name: "adsb.one", url: (lat, lon, r) => `https://api.adsb.one/v2/point/${lat}/${lon}/${r}` },
  {
    name: "opensky",
    url: (lat, lon, r) => {
      const dLat = r / 60, dLon = r / (60 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
      return `https://opensky-network.org/api/states/all?lamin=${(lat - dLat).toFixed(2)}&lamax=${(lat + dLat).toFixed(2)}&lomin=${(lon - dLon).toFixed(2)}&lomax=${(lon + dLon).toFixed(2)}&extended=1`;
    },
    convert: (js) => {
      const now = js.time || Date.now() / 1000;
      const ac = (js.states || []).filter((s) => s[5] != null && s[6] != null).map((s) => ({
        hex: s[0], flight: (s[1] || "").trim(), lat: s[6], lon: s[5],
        alt_baro: s[8] ? "ground" : s[7] != null ? Math.round(s[7] / 0.3048) : undefined,
        alt_geom: s[13] != null ? Math.round(s[13] / 0.3048) : undefined,
        gs: s[9] != null ? s[9] * 1.943844 : undefined, track: s[10] ?? undefined,
        baro_rate: s[11] != null ? Math.round(s[11] * 196.85) : undefined,
        seen_pos: s[3] ? Math.max(0, now - s[3]) : 30, category: OSKY_CAT[s[17]], type: "opensky",
      }));
      return { ac, now: now * 1000, msg: "No error" };
    },
  },
];

/**
 * Henter én sirkel fra første kilde som svarer.
 * @returns {{ body: string, upstream: string }} rå JSON-tekst (v2-format)
 */
export async function fetchPoint(lat, lon, r, { sources = UPSTREAMS, timeoutMs = 8000 } = {}) {
  const errors = [];
  for (const up of sources) {
    try {
      const resp = await fetch(up.url(lat, lon, r), {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      let body = await resp.text();
      if (!body.startsWith("{")) throw new Error("ikke JSON");
      if (up.convert) body = JSON.stringify(up.convert(JSON.parse(body)));
      return { body, upstream: up.name };
    } catch (e) {
      errors.push(`${up.name}: ${e.message}`);
    }
  }
  const err = new Error("ingen flykilde svarte");
  err.details = errors;
  throw err;
}
