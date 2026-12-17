# Bifrost – hva er det på himmelen?

**Live:** https://elvisfpv1.github.io/bifrost/

Et himmelkart for Norge og sokkelen. Velg hvor du står (eller en plattform offshore), se rundt på himmelen, og trykk på fly, satellitter, planeter og stjerner for å se hva de er. Laget for å avkrefte «droneobservasjoner» som egentlig er fly, planeter, stjerner eller satellitter.

## Funksjoner

- **Fly i sanntid** fra adsb.lol, med adsb.fi som reserve, innen 250 nm rundt deg. Viser kallesignal, type, høyde, fart, avstand og en sti som viser retningen.
- **Satellitter** fra CelesTrak (ISS, Starlink, OneWeb og de mest lyssterke). Bare de som faktisk kan sees vises: solbelyst mens det er mørkt der du står.
- **Stjerner, stjernebilder, sola, månen og planetene**, med realistisk lysstyrke i skumring og dagslys.
- **Terreng-horisont:** fjell skjuler himmelen.
- **«Hva er her?»** lister alt nær trådkorset.
- **Kart** (Kartverket/OSM) med fly, synsretningen din og offshoreinnretninger. Under «Stå her» settes du 40 m over havet.
- **Kompassmodus** på mobil, og **delingslenke** med sted, tid og retning.
- **Tidslinje** for stjerner, planeter og satellitter. Fly vises foreløpig bare i sanntid.

## Oppbygning

```
web/      Nettsiden (Vite + TypeScript, MapLibre, astronomy-engine, satellite.js) – publiseres til GitHub Pages
proxy/    Vercel-funksjon som videresender ADS-B-kall (flykildene tillater ikke kall direkte fra nettleseren)
tools/    build_sky_data.py (stjernekatalog), fetch_installations.py (innretninger, kjøres i Actions)
server/   Python-server med 24 timers flyhistorikk – for senere, brukes ikke av live-siden
```

Nettsiden er helt statisk. Satellittbaner hentes direkte fra CelesTrak og mellomlagres i nettleseren i 6 timer. Innretningene hentes fra Sokkeldirektoratet når siden bygges, og deretter daglig.

## Publisering

- Hver push til `main` bygger og publiserer siden med GitHub Actions (`.github/workflows/pages.yml`).
- Adressen til proxyen settes i repo-variabelen `ADSB_PROXY_URL` (Settings → Secrets and variables → Actions → Variables), eller i `web/src/config.ts`.
- Proxyen (`proxy/`) ligger på Vercel (prosjekt `bifrost-adsb`, rotmappe `proxy`) og oppdateres automatisk ved push. Adresse: https://bifrost-adsb.vercel.app. Tillatte nettsider står i `ALLOWED_ORIGINS` i `proxy/api/point.js`. Status for kildene: `/api/point?probe=1`.
- Cloudflare Workers fungerer ikke som proxy: både adsb.lol og adsb.fi blokkerer Cloudflares servere.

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
| Kart | Kartverket, OpenStreetMap | CC BY 4.0 / ODbL |
| Høydedata | AWS Terrain Tiles (Terrarium) | Kildehenvisning |

## Begrensninger

- Langt til havs og i lav høyde har de åpne ADS-B-nettverkene hull. Militærfly og fly uten transponder vises ikke.
- Satellittlysstyrke er et grovt estimat.
- Terrengoppløsningen er ca. 30–75 m. Bygninger og trær er ikke med.
