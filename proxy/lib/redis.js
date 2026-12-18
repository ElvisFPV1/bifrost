// Minimal Upstash Redis REST-klient (ingen avhengigheter).
// Leser UPSTASH_REDIS_REST_URL/_TOKEN, eller KV_REST_API_URL/_TOKEN som Vercels Upstash-integrasjon setter.

export function redisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ""), token } : null;
}

/** Kjører flere kommandoer i ett kall. Returnerer resultatene i samme rekkefølge. */
export async function pipeline(commands, cfg = redisConfig()) {
  if (!cfg) throw new Error("Redis er ikke satt opp (mangler UPSTASH_REDIS_REST_URL/_TOKEN)");
  const resp = await fetch(`${cfg.url}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
    signal: AbortSignal.timeout(10000),
  });
  if (!resp.ok) throw new Error(`Redis HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const out = await resp.json();
  return out.map((r) => {
    if (r.error) throw new Error(`Redis: ${r.error}`);
    return r.result;
  });
}
