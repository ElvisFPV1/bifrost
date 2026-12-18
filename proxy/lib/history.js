// Felles oppsett for flyhistorikken (innsamler + lesing).
//
// Lagring i Redis, én nøkkel per time (H = Math.floor(unix_sekunder / 3600)):
//   s:{H}  LIST  ett element per øyeblikksbilde: {"t":unix_s,"ac":[rad, rad, …]}
//          rad = [hex, dt, lat, lon, alt_ft|null, gs_kn|null, trk|null, vr_fpm|null, kilde]
//          dt = sekunder før t posisjonen ble målt (<= 0). alt null = på bakken / ukjent.
//   i:{H}  HASH  hex -> JSON [kallesignal, reg, type, beskrivelse, operatør, kategori, militær(0/1)]
//   meta:last     siste innsamling (status)
//   lock:collect  hindrer doble kjøringer (cron som fyrer to ganger)
// Alle timenøkler utløper etter HISTORY_TTL_S.

// 7 døgn + 6 t margin. Ca. 6–15 kB per bilde → ca. 60–150 MB for 7 døgn (Upstash gratis: 250 MB).
export const HISTORY_HOURS = 7 * 24 + 6;
export const HISTORY_TTL_S = HISTORY_HOURS * 3600;

// Sirkler (lat, lon, radius nm) som dekker fastlandet, Nordsjøen, Norskehavet, Barentshavet og Svalbard.
// Samme som server/bifrost/config.py. Overlapp er bevisst.
export const AREAS = [
  [57.5, 3.0, 200],  // sørlige Nordsjøen (Ekofisk-området)
  [59.5, 6.5, 200],  // Sørlandet/Vestlandet sør, Oslo
  [60.5, 2.5, 200],  // nordlige Nordsjøen (Oseberg/Troll/Snorre)
  [60.5, 11.0, 200], // Østlandet
  [63.0, 5.0, 220],  // Haltenbanken/Norskehavet sør
  [63.5, 11.5, 200], // Trøndelag
  [66.5, 8.0, 230],  // Norskehavet nord, Helgeland
  [68.5, 15.5, 220], // Nordland/Lofoten
  [70.0, 22.0, 230], // Troms/Finnmark vest
  [70.5, 29.0, 200], // Finnmark øst
  [72.5, 21.0, 250], // Barentshavet (Goliat/Johan Castberg)
  [78.0, 16.0, 250], // Svalbard
];

// Kildetype (readsb "type") <-> ett tegn
const SRC_CODES = { adsb_icao: "a", adsb_icao_nt: "a", adsr_icao: "r", tisb_icao: "t", mlat: "m", mode_s: "s", opensky: "o" };
export const SRC_NAMES = { a: "adsb_icao", r: "adsr_icao", t: "tisb_icao", m: "mlat", s: "mode_s", o: "opensky", "?": "" };

export const hourOf = (tSec) => Math.floor(tSec / 3600);
export const snapKey = (h) => `s:${h}`;
export const infoKey = (h) => `i:${h}`;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const round = (v, k) => (v == null ? null : Math.round(v * k) / k);

/**
 * Slår sammen flere v2-svar til ett kompakt øyeblikksbilde.
 * @param {Array<{ac?: object[], aircraft?: object[], now?: number}>} responses
 * @returns {{ t: number, rows: any[][], info: Record<string, string> }}
 */
export function buildSnapshot(responses, nowSec = Date.now() / 1000) {
  const t = Math.round(nowSec);
  const best = new Map(); // hex -> { ts, row, info }
  for (const js of responses) {
    let now = Number(js.now ?? nowSec * 1000);
    if (now > 1e11) now /= 1000;
    if (Math.abs(now - nowSec) > 300) now = nowSec;
    for (const a of js.ac ?? js.aircraft ?? []) {
      const hex = String(a.hex ?? "").toLowerCase();
      const lat = num(a.lat), lon = num(a.lon);
      if (!hex || lat === null || lon === null) continue;
      const seenPos = num(a.seen_pos) ?? num(a.seen) ?? 0;
      if (seenPos > 60) continue;
      const ts = now - seenPos;
      const prev = best.get(hex);
      if (prev && prev.ts >= ts) continue;
      const ground = a.alt_baro === "ground";
      const alt = ground ? null : num(a.alt_geom) ?? num(a.alt_baro);
      const row = [
        hex,
        Math.min(0, Math.round(ts - t)),
        round(lat, 1e4),
        round(lon, 1e4),
        alt == null ? null : Math.round(alt / 25) * 25,
        round(num(a.gs), 1),
        round(num(a.track) ?? num(a.true_heading), 1),
        round(num(a.baro_rate) ?? num(a.geom_rate), 1),
        SRC_CODES[a.type] ?? "?",
      ];
      const flight = typeof a.flight === "string" ? a.flight.trim() : "";
      const flags = num(a.dbFlags) ?? 0;
      const info = JSON.stringify([flight, a.r ?? "", a.t ?? "", a.desc ?? "", a.ownOp ?? "", a.category ?? "", flags & 1 ? 1 : 0]);
      best.set(hex, { ts, row, info });
    }
  }
  const rows = [];
  const info = {};
  for (const [hex, v] of best) {
    rows.push(v.row);
    info[hex] = v.info;
  }
  return { t, rows, info };
}

/** Avstand i nautiske mil. */
export function distNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065;
  const p1 = (lat1 * Math.PI) / 180, p2 = (lat2 * Math.PI) / 180;
  const dp = p2 - p1, dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
