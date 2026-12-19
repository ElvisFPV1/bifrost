// Innstillinger for den serverløse live-versjonen.

/**
 * Vercel-funksjon (proxy/) som videresender ADS-B-kall til adsb.lol (med adsb.fi som reserve).
 * Nødvendig fordi flykildene ikke tillater kall rett fra nettleseren (CORS).
 * Kan overstyres ved bygging med VITE_ADSB_PROXY.
 */
export const ADSB_PROXY: string =
  (import.meta.env.VITE_ADSB_PROXY as string | undefined) || "https://bifrost-adsb.vercel.app";

/** Radius (nautiske mil) rundt observatøren det hentes fly for. Fly i 12 km høyde er synlige ca. 210 nm unna. */
export const ADSB_RADIUS_NM = 250;

/** Hvor ofte flyposisjoner hentes (ms). */
export const ADSB_POLL_MS = 5000;

/** CelesTrak tillater kall fra nettleseren. Vi mellomlagrer i nettleseren i 6 timer for å skåne dem. */
export const CELESTRAK_URL = "https://celestrak.org/NORAD/elements/gp.php";
export const TLE_GROUPS = ["visual", "stations", "starlink", "oneweb"];
export const TLE_MAX_AGE_MS = 6 * 3600 * 1000;

/**
 * Hvor langt bakover tidslinjen viser fly (timer). Innsamleren (proxy/api/collect.js) lagrer 7 døgn + 6 t i Upstash Redis.
 * Historikken hentes fra `${ADSB_PROXY}/api/history`.
 */
export const HISTORY_HOURS = 7 * 24;

/**
 * Hvor langt under terrenget/horisonten (grader) et fly, en satellitt, planet eller stjerne kan ligge og fortsatt vises.
 * Objekter i dette grenselandet tegnes svakt med «(bak terreng)», fordi refraksjon og unøyaktige høydedata
 * kan gjøre at de likevel er synlige. Det som ligger lenger ned, skjules helt.
 */
export const BELOW_HORIZON_MARGIN_DEG = 2.5;
