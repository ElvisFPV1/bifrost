// Stedsnavn for et punkt, fra Kartverkets åpne stedsnavn-API (har CORS). Brukes til å vise hvor kameravisningen «står».
const API = "https://ws.geonorge.no/stedsnavn/v1/punkt";
const cache = new Map<string, Promise<string | null>>();

interface Navn { stedsnavn?: { skrivemåte?: string }[]; skrivemåte?: string; navneobjekttype?: string; meterFraPunkt?: number }

// Adresser og veier sier lite om hvor man er; foretrekk bebyggelse, fjell og vann.
const SKIP = new Set(["Adressenavn", "Veg", "Gate", "Bru", "Tunnel", "Bygning", "Gardsbruk", "Bruk (gardsbruk)", "Hus", "Annen kulturdetalj"]);

export function placeName(lat: number, lon: number): Promise<string | null> {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  let p = cache.get(key);
  if (!p) {
    const url = `${API}?nord=${lat.toFixed(6)}&ost=${lon.toFixed(6)}&koordsys=4258&utkoordsys=4258&radius=3000&treffPerSide=30&side=1`;
    p = fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { navn?: Navn[] } | null) => {
        const list = (j?.navn ?? [])
          .map((n) => ({ name: n.stedsnavn?.[0]?.skrivemåte ?? n.skrivemåte ?? "", type: n.navneobjekttype ?? "", d: n.meterFraPunkt ?? 1e9 }))
          .filter((n) => n.name);
        if (!list.length) return null;
        const good = list.filter((n) => !SKIP.has(n.type));
        const best = (good.length ? good : list).sort((a, b) => a.d - b.d)[0];
        return best.d > 400 ? `nær ${best.name}` : best.name;
      })
      .catch(() => null);
    cache.set(key, p);
  }
  return p;
}

export function coordText(lat: number, lon: number): string {
  const nf = (v: number) => v.toLocaleString("nb-NO", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  return `${nf(Math.abs(lat))}° ${lat >= 0 ? "N" : "S"} ${nf(Math.abs(lon))}° ${lon >= 0 ? "Ø" : "V"}`;
}
