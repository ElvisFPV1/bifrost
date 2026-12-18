// Innsamler for 7 døgn flyhistorikk (Vercel-funksjon).
// Kalles hvert minutt av cron-job.org: GET /api/collect med header "Authorization: Bearer <COLLECT_SECRET>"
// (eller ?key=<COLLECT_SECRET>). Henter de 12 sirklene fra adsb.lol (reserve adsb.fi) og lagrer
// ett kompakt øyeblikksbilde i Upstash Redis. Se lib/history.js for lagringsformatet.

import { fetchPoint, UPSTREAMS } from "../lib/upstreams.js";
import { pipeline, redisConfig } from "../lib/redis.js";
import { AREAS, HISTORY_TTL_S, buildSnapshot, hourOf, infoKey, snapKey } from "../lib/history.js";


// Innsamleren bruker bare de to kildene som gir full readsb-info.
const SOURCES = UPSTREAMS.filter((u) => u.name === "adsb.lol" || u.name === "adsb.fi");
const CONCURRENCY = 3;
const MIN_INTERVAL_S = 40;

function authorized(req) {
  const secret = process.env.COLLECT_SECRET;
  if (!secret) return false;
  const h = req.headers.authorization || "";
  const key = (req.query || {}).key;
  return h === `Bearer ${secret}` || key === secret;
}

async function fetchAll(areas, sources) {
  const results = new Array(areas.length);
  let next = 0;
  async function worker() {
    while (next < areas.length) {
      const i = next++;
      const [lat, lon, r] = areas[i];
      try {
        const { body, upstream } = await fetchPoint(lat, lon, r, { sources, timeoutMs: 9000 });
        results[i] = { ok: true, upstream, js: JSON.parse(body) };
      } catch (e) {
        results[i] = { ok: false, error: `${lat},${lon}: ${(e.details ?? [e.message]).join("; ")}` };
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return results;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!process.env.COLLECT_SECRET) return res.status(503).json({ error: "COLLECT_SECRET er ikke satt i Vercel" });
  if (!authorized(req)) return res.status(401).json({ error: "feil eller manglende nøkkel" });
  if (!redisConfig()) return res.status(503).json({ error: "Redis er ikke satt opp (UPSTASH_REDIS_REST_URL/_TOKEN)" });

  const started = Date.now();
  // Hindrer to innsamlinger tettere enn MIN_INTERVAL_S (f.eks. hvis cron fyrer dobbelt).
  const [locked] = await pipeline([["SET", "lock:collect", String(started), "NX", "EX", String(MIN_INTERVAL_S)]]);
  if (locked !== "OK") return res.status(200).json({ skipped: true, reason: "for kort tid siden forrige innsamling" });

  const results = await fetchAll(AREAS, SOURCES);
  const ok = results.filter((r) => r.ok);
  const errors = results.filter((r) => !r.ok).map((r) => r.error);
  const upstreams = {};
  for (const r of ok) upstreams[r.upstream] = (upstreams[r.upstream] ?? 0) + 1;

  if (!ok.length) {
    await pipeline([["SET", "meta:last_error", JSON.stringify({ t: Math.round(started / 1000), errors })]]);
    return res.status(502).json({ error: "ingen flykilde svarte", errors });
  }

  const snap = buildSnapshot(ok.map((r) => r.js), Date.now() / 1000);
  const h = hourOf(snap.t);
  const ttl = String(HISTORY_TTL_S);
  const infoArgs = Object.entries(snap.info).flat();
  const commands = [
    ["RPUSH", snapKey(h), JSON.stringify({ t: snap.t, ac: snap.rows })],
    ["EXPIRE", snapKey(h), ttl],
  ];
  if (infoArgs.length) commands.push(["HSET", infoKey(h), ...infoArgs], ["EXPIRE", infoKey(h), ttl]);
  const meta = { t: snap.t, n: snap.rows.length, areas_ok: ok.length, areas: AREAS.length, upstreams, errors, ms: Date.now() - started };
  commands.push(["SET", "meta:last", JSON.stringify(meta)]);
  await pipeline(commands);

  return res.status(200).json(meta);
}
