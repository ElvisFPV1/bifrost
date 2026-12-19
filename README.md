# Bifrost – hva er det på himmelen?

**Live:** https://elvisfpv1.github.io/bifrost/

Et himmelkart for Norge og sokkelen. Velg hvor du står (eller en plattform offshore), se rundt på himmelen, og trykk på fly, satellitter, planeter og stjerner for å se hva de er. Laget for å avkrefte «droneobservasjoner» som egentlig er fly, planeter, stjerner eller satellitter.

## Funksjoner

- **Fly i sanntid** fra adsb.lol, med adsb.fi som reserve, innen 250 nm rundt deg. Viser kallesignal, type, høyde, fart, avstand og en sti som viser retningen.
- **Satellitter** fra CelesTrak (ISS, Starlink, OneWeb og de mest lyssterke). Bare de som faktisk kan sees vises: solbelyst mens det er mørkt der du står.
- **Stjerner, stjernebilder, sola, månen og planetene**, med realistisk lysstyrke i skumring og dagslys.
- **Terreng-horisont:** fjell skjuler himmelen. Det som ligger mer enn 2,5° under terrenget eller horisonten, skjules helt. Det som ligger like under kanten, vises svakt med «(bak terreng)», fordi refraksjon og unøyaktige høydedata gjør at det likevel kan være synlig (`BELOW_HORIZON_MARGIN_DEG` i `web/src/config.ts`).
- **«Hva ser jeg?»** lister alt nær trådkorset.
- **Kart** med fly, synsretningen din og offshoreinnretninger. Under «Stå her» settes du 40 m over havet. Karttyper (velges oppe til venstre i kartet): topografisk (Kartverket), stedsnavn (store navn på byer, tettsteder, fjell og fjorder oppå Kartverkets gråtonekart), OpenStreetMap og satellittbilde med stedsnavn. **3D**-knappen gir terreng i 3D og bygninger med høyde (vipp med to fingre eller høyre museknapp).
- **Kameravisning** på mobil: pek telefonen mot lyset, så legges fly, satellitter, planeter og de lyseste stjernene oppå kamerabildet. Før kameraet starter, velger du om himmelen skal vises for **GPS-posisjonen** din eller for **punktet i kartet**. Valgt posisjon står øverst i bildet; trykk på den for å bytte. Er GPS-posisjonen mer enn 2 km fra kartpunktet, får du beskjed. Nektes GPS, brukes kartpunktet, med en advarsel. **Kalibrer** retter opp kompassfeil: trykk på månen, en planet, en lys stjerne eller et fly i bildet. Knip for å tilpasse synsvinkelen til kameraet. Kalibrering og synsvinkel huskes på telefonen.
- **Nattsyn:** rød skjerm som bevarer mørkesynet når du står ute.
- **Kompassmodus** uten kamera, og **delingslenke** med sted, tid og retning.
- **Tidslinje** for stjerner, planeter, satellitter og fly. Fly vises 7 døgn bakover (krever innsamleren, se under). Velg «24 t» eller «7 døgn» ved tidslinjen.

## Oppbygning

```
web/      Nettsiden (Vite + TypeScript, MapLibre, astronomy-engine, satellite.js) – publiseres til GitHub Pages
proxy/    Vercel-funksjoner: ADS-B-proxy (api/point.js), innsamler (api/collect.js) og flyhistorikk (api/history.js)
tools/    build_sky_data.py (stjernekatalog), fetch_installations.py (innretninger, kjøres i Actions)
server/   Gammel Python-server med flyhistorikk – erstattet av proxy/api/collect.js, brukes ikke
```

Nettsiden er helt statisk. Satellittbaner hentes direkte fra CelesTrak og mellomlagres i nettleseren i 6 timer. Innretningene hentes fra Sokkeldirektoratet når siden bygges, og deretter daglig.

## Publisering

- Hver push til `main` bygger og publiserer siden med GitHub Actions (`.github/workflows/pages.yml`).
- Adressen til proxyen settes i repo-variabelen `ADSB_PROXY_URL` (Settings → Secrets and variables → Actions → Variables), eller i `web/src/config.ts`.
- Proxyen (`proxy/`) ligger på Vercel (prosjekt `bifrost-adsb`, rotmappe `proxy`) og oppdateres automatisk ved push. Adresse: https://bifrost-adsb.vercel.app. Tillatte nettsider står i `ALLOWED_ORIGINS` i `proxy/api/point.js`. Status for kildene: `/api/point?probe=1`.
- Cloudflare Workers fungerer ikke som proxy: både adsb.lol og adsb.fi blokkerer Cloudflares servere.

## Kameravisning – teknisk

`web/src/ar.ts` leser `deviceorientationabsolute` (Android) eller `deviceorientation` med `webkitCompassHeading` (iPhone), bygger kameraets akser i øst/nord/opp og tar hensyn til om telefonen står eller ligger. `SkyView` tegner da med rett linjeprojeksjon (som et kamera) og gjennomsiktig bakgrunn oppå `<video>`. Kompasset i telefoner bommer ofte med 5–20°, derfor kalibreringen. Krever HTTPS (GitHub Pages har det). Testet med simulert kamera og simulert orientering i Chrome, ikke ennå på ekte iPhone og Android.

## Design

Logo: «Den skjelvende veien» (Bifröst betyr trolig den skjelvende veien): en dirrende bue i messing som ender i en stjerne, i `web/public/logo.svg` og `icon.svg`. Skrift: Archivo (variabel bredde, `@fontsource-variable/archivo`). Farger: nattblå `#0e1624`, papir `#ece6d6`, messing `#c9a24a` som eneste aksent. Gult for fly og lyseblått for satellitter går igjen i tegnforklaringen. Tilstanden «ser på fortiden» vises i messing.

## Flyhistorikk (7 døgn)

`proxy/api/collect.js` henter de 12 sirklene over Norge og sokkelen fra adsb.lol (reserve adsb.fi) og lagrer et kompakt øyeblikksbilde i Upstash Redis, én liste per time som slettes etter 7 døgn + 6 t. `proxy/api/history.js` gir én time om gangen, filtrert rundt observatøren. Nettsiden interpolerer mellom bildene.

Oppsett (én gang):

1. **Upstash Redis:** lag en gratis database på upstash.com (region eu-central-1 eller eu-west-1). Eller koble Upstash via Vercel Marketplace (setter variablene selv).
2. **Vercel → bifrost-adsb → Settings → Environment Variables:**
   - `UPSTASH_REDIS_REST_URL` og `UPSTASH_REDIS_REST_TOKEN` (fra Upstash, «REST API»)
   - `COLLECT_SECRET`: en lang tilfeldig streng
   Redeploy etterpå.
3. **cron-job.org:** ny jobb, URL `https://bifrost-adsb.vercel.app/api/collect`, hvert minutt, under «Advanced» legg til header `Authorization: Bearer <COLLECT_SECRET>`. Timeout 30 s.
4. Sjekk `https://bifrost-adsb.vercel.app/api/history?status=1` etter noen minutter: `last.n` er antall fly i siste bilde, og `snapshots_per_hour` øker med ca. 60 per time.

Uten Redis svarer `/api/history` med `not_configured`, og nettsiden viser fly bare i sanntid.

Budsjett ved innsamling hvert minutt: ca. 5 Redis-kommandoer per kjøring (≈ 220 000/mnd av 500 000 gratis) og ca. 6–15 kB per bilde (målt 18.12.2026: ca. 6 kB ved 140 fly), altså ca. 60–150 MB for 7 døgn av 250 MB gratis. Følg med på «Storage» i Upstash; blir det trangt, sett ned `HISTORY_HOURS` i `proxy/lib/history.js` og `web/src/config.ts`. Ferdige timer mellomlagres i Vercels CDN i ett døgn.

Tester for proxyen: `cd proxy && npm test`.

## Kjøre lokalt

```bash
cd web && npm install && npm run dev
```

## Datakilder

| Data | Kilde | Vilkår |
|---|---|---|
| Fly | adsb.lol (reserve: adsb.fi) | ODbL, ikke-kommersiell bruk |
| Satellittbaner | CelesTrak GP | Fritt, høyst ett kall per 2 timer per gruppe |
| Stjerner | d3-celestial (Yale Bright Star / Hipparcos) | BSD-3 |
| Planeter, sol og måne | Astronomy Engine | MIT |
| Innretninger | Sokkeldirektoratet, Factmaps | NLOD |
| Kart | Kartverket (topo, topograatone), OpenStreetMap | CC BY 4.0 / ODbL |
| Stedsnavn og bygninger i kartet | OpenFreeMap (OpenMapTiles, OpenStreetMap) | ODbL, kreditering |
| Satellittbilde | Sentinel-2 cloudless 2020, EOX | CC BY-NC-SA 4.0 (ikke-kommersielt) |
| Stedsnavn ved punktet | Kartverket stedsnavn-API | CC BY 4.0 |
| Høydedata | AWS Terrain Tiles (Terrarium) | Kildehenvisning |

## Begrensninger

- Langt til havs og i lav høyde har de åpne ADS-B-nettverkene hull. Militærfly og fly uten transponder vises ikke.
- Satellittlysstyrke er et grovt estimat.
- Terrengoppløsningen er ca. 30–75 m. Bygninger og trær er ikke med.
