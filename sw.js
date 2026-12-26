// Bifrost service worker: gjør siden installerbar og brukbar uten nett.
// - Selve appen (HTML, JS, CSS, skrift, stjernekatalog, plattformer): lagres og oppdateres i bakgrunnen.
// - Kartfliser og terreng: lagres når de vises (maks MAX_TILES), så områder du har sett virker uten nett.
// - Satellittbaner: håndteres av satellites.ts (Cache API, «bifrost-tle»).
// - Flydata (proxy, OGN, historikk, arkiv) lagres IKKE: gamle flyposisjoner må aldri se ut som sanntid.

const VERSION = "v6";
const scope = new URL(self.registration.scope);
// Lokal (…/) og Sentral (…/sentral/) ligger på samme nettsted og må ikke røre hverandres filer
const NAME = scope.pathname.endsWith("/sentral/") ? "sentral" : "lokal";
const SENTRAL_PATH = new URL("sentral/", scope).pathname;
const APP = `bifrost-app-${NAME}-${VERSION}`;
const TILES = "bifrost-tiles-v2";
const MAX_TILES = 2500;
const MAX_APP = 120;

const PRECACHE = ["./", "index.html", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png",
  "data/stars.json", "data/constellations.json", "data/installations.json"].map((p) => new URL(p, scope).href);

const TILE_HOSTS = [/(^|\.)kartverket\.no$/, /(^|\.)openfreemap\.org$/, /(^|\.)eox\.at$/, /tile\.openstreetmap\.org$/,
  /elevation-tiles-prod\.s3\.amazonaws\.com$/, /^s3\.amazonaws\.com$/, /(^|\.)geonorge\.no$/];
const NEVER = [/bifrost-adsb\.vercel\.app$/, /raw\.githubusercontent\.com$/, /celestrak\.org$/, /vercel-storage\.com$/, /glidernet\.org$/];

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(APP);
    // Enkeltvis, så én manglende fil ikke stopper installasjonen
    await Promise.all(PRECACHE.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if ((k.startsWith(`bifrost-app-${NAME}-`) || /^bifrost-(app|tiles)-v\d+$/.test(k)) && k !== APP && k !== TILES) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

async function trim(name, max) {
  const c = await caches.open(name);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || req.url.includes("index.html?ny=")) return; // «ny»: siden sjekker om det er lagt ut en ny versjon
  const url = new URL(req.url);
  if (NEVER.some((r) => r.test(url.hostname))) return;
  if (url.origin === scope.origin && (url.pathname.startsWith(SENTRAL_PATH) || url.pathname.startsWith(new URL("cesium/", scope).pathname))) return;

  // Navigasjon: nett først, ellers siste lagrede side
  if (req.mode === "navigate") {
    e.respondWith((async () => {
      try {
        // no-cache: spør alltid GitHub Pages om siden er endret (ellers kan en gammel versjon vises i opptil 10 min)
        const r = await fetch(req.url, { cache: "no-cache", credentials: "same-origin" });
        const c = await caches.open(APP);
        if (r.ok) c.put(new URL("index.html", scope).href, r.clone()); // en feilside skal ikke erstatte den lagrede siden
        return r;
      } catch {
        return (await caches.match(new URL("index.html", scope).href)) ?? (await caches.match(scope.href)) ?? Response.error();
      }
    })());
    return;
  }

  // Egen app (samme opphav): lagret kopi med en gang, oppdateres i bakgrunnen
  if (url.origin === scope.origin && url.pathname.startsWith(scope.pathname)) {
    e.respondWith((async () => {
      const c = await caches.open(APP);
      const hit = await c.match(req);
      const net = fetch(req).then((r) => {
        if (r.ok) { c.put(req, r.clone()); trim(APP, MAX_APP); }
        return r;
      }).catch(() => undefined);
      if (hit) { e.waitUntil(net); return hit; }
      return (await net) ?? Response.error();
    })());
    return;
  }

  // OpenFreeMap: adressen til flisene endres hver uke. Nett først, ellers forrige svar
  if (url.hostname === "tiles.openfreemap.org" && /^\/(planet|styles\/[^/]+)$/.test(url.pathname)) {
    e.respondWith((async () => {
      const c = await caches.open(TILES);
      try { const r = await fetch(req); if (r.ok) c.put(req, r.clone()); return r; }
      catch { return (await c.match(req)) ?? Response.error(); }
    })());
    return;
  }

  // Kartfliser, skrift og terreng: lagret kopi først
  if (TILE_HOSTS.some((r) => r.test(url.hostname))) {
    e.respondWith((async () => {
      const c = await caches.open(TILES);
      const hit = await c.match(req);
      if (hit) return hit;
      try {
        const r = await fetch(req);
        if (r.ok && (r.type === "cors" || r.type === "basic")) { c.put(req, r.clone()); e.waitUntil(trim(TILES, MAX_TILES)); }
        return r;
      } catch {
        return Response.error();
      }
    })());
  }
});
