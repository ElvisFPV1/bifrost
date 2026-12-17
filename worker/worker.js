// Bifrost ADS-B-proxy (Cloudflare Worker).
// Videresender GET /v2/point/{lat}/{lon}/{radius_nm} til adsb.lol (reserve: adsb.fi) og legger på CORS,
// fordi flykildene ikke tillater kall direkte fra nettleseren. Svar mellomlagres noen sekunder,
// så flere brukere på samme sted deler ett kall mot kilden.

const ALLOWED_ORIGINS = [
  "https://elvisfpv1.github.io",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
];

const UPSTREAMS = [
  { name: "adsb.lol", url: (lat, lon, r) => `https://api.adsb.lol/v2/point/${lat}/${lon}/${r}` },
  { name: "adsb.fi", url: (lat, lon, r) => `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${r}` },
];

const CACHE_SECONDS = 4;

function cors(origin) {
  const allowed = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Expose-Headers": "x-bifrost-upstream, x-bifrost-cache",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body, status, origin, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...cors(origin), ...extra },
  });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (request.method !== "GET") return json({ error: "bare GET" }, 405, origin);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ ok: true, service: "bifrost-adsb", upstreams: UPSTREAMS.map((u) => u.name) }, 200, origin);
    }
    // Bare tillatte nettsider (eller verktøy uten Origin, f.eks. curl for feilsøking)
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "ukjent opphav" }, 403, origin);

    const m = url.pathname.match(/^\/v2\/point\/(-?\d+(?:\.\d+)?)\/(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
    if (!m) return json({ error: "bruk /v2/point/{lat}/{lon}/{radius_nm}" }, 404, origin);
    let lat = Number(m[1]), lon = Number(m[2]), r = Number(m[3]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: "ugyldig posisjon" }, 400, origin);
    // Rund av til 0,25° så nærliggende brukere treffer samme mellomlager
    lat = (Math.round(lat * 4) / 4).toFixed(2);
    lon = (Math.round(lon * 4) / 4).toFixed(2);
    r = Math.min(250, Math.max(1, Math.round(r)));

    const cache = caches.default;
    const cacheKey = new Request(`https://bifrost-cache.internal/${lat}/${lon}/${r}`);
    const hit = await cache.match(cacheKey);
    if (hit) {
      const h = new Headers(hit.headers);
      for (const [k, v] of Object.entries(cors(origin))) h.set(k, v);
      h.set("x-bifrost-cache", "hit");
      return new Response(hit.body, { status: 200, headers: h });
    }

    const errors = [];
    for (const up of UPSTREAMS) {
      try {
        const resp = await fetch(up.url(lat, lon, r), {
          headers: { "User-Agent": "Bifrost/0.2 (privat himmelkart, ikke-kommersielt)", Accept: "application/json" },
          signal: AbortSignal.timeout(8000),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const body = await resp.text();
        if (!body.startsWith("{")) throw new Error("ikke JSON");
        const out = new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
            "x-bifrost-upstream": up.name,
          },
        });
        ctx.waitUntil(cache.put(cacheKey, out.clone()));
        const h = new Headers(out.headers);
        for (const [k, v] of Object.entries(cors(origin))) h.set(k, v);
        h.set("x-bifrost-cache", "miss");
        return new Response(out.body, { status: 200, headers: h });
      } catch (e) {
        errors.push(`${up.name}: ${e.message}`);
      }
    }
    return json({ error: "ingen flykilde svarte", details: errors }, 502, origin);
  },
};
