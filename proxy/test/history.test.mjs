// Tester innsamler + historikk mot simulerte flykilder og en simulert Upstash Redis.
// Kjør: cd proxy && node --test
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

process.env.UPSTASH_REDIS_REST_URL = "https://redis.test";
process.env.UPSTASH_REDIS_REST_TOKEN = "tok";
process.env.COLLECT_SECRET = "hemmelig";

const { default: collect } = await import("../api/collect.js");
const { default: history } = await import("../api/history.js");
const { buildSnapshot, hourOf } = await import("../lib/history.js");

// ---- simulert Redis ----
let db;
let upstreamCalls;
let failLol;
function redisExec([cmd, key, ...a]) {
  switch (cmd) {
    case "SET": {
      if (a.includes("NX") && db.has(key)) return null;
      db.set(key, a[0]);
      return "OK";
    }
    case "GET": return db.get(key) ?? null;
    case "RPUSH": { const l = db.get(key) ?? []; l.push(...a); db.set(key, l); return l.length; }
    case "LRANGE": return db.get(key) ?? [];
    case "LLEN": return (db.get(key) ?? []).length;
    case "EXPIRE": return db.has(key) ? 1 : 0;
    case "HSET": { const m = db.get(key) ?? new Map(); for (let i = 0; i < a.length; i += 2) m.set(a[i], a[i + 1]); db.set(key, m); return 1; }
    case "HGETALL": return [...(db.get(key) ?? new Map())].flat();
    default: throw new Error(`ukjent kommando ${cmd}`);
  }
}

function fakeAircraft(lat, lon) {
  // ett fly nær sentrum av hver sirkel + ett felles fly sett fra flere sirkler
  return {
    now: Date.now(),
    ac: [
      { hex: `a${Math.round(lat * 10)}${Math.round(lon * 10)}`, flight: "TEST1  ", lat: lat + 0.1, lon: lon + 0.1, alt_baro: 35000, alt_geom: 35500, gs: 450.3, track: 90.2, baro_rate: 0, seen_pos: 1.2, type: "adsb_icao", r: "LN-ABC", t: "B738", category: "A3" },
      { hex: "47a001", flight: "SAS123", lat: 60.2, lon: 11.1, alt_baro: "ground", gs: 5, seen_pos: lat > 60 ? 0.5 : 3, type: "mlat", dbFlags: 1 },
      { hex: "47a002", lat: 60.3, lon: 11.2, alt_baro: 2000, seen_pos: 120 }, // for gammel
    ],
  };
}

globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith("https://redis.test/pipeline")) {
    assert.equal(opts.headers.Authorization, "Bearer tok");
    const cmds = JSON.parse(opts.body);
    return new Response(JSON.stringify(cmds.map((c) => ({ result: redisExec(c) }))));
  }
  upstreamCalls.push(url);
  let m = url.match(/adsb\.lol\/v2\/point\/([-\d.]+)\/([-\d.]+)\/(\d+)/);
  if (m) {
    if (failLol) return new Response("blokkert", { status: 429 });
    return new Response(JSON.stringify(fakeAircraft(+m[1], +m[2])));
  }
  m = url.match(/adsb\.fi\/api\/v2\/lat\/([-\d.]+)\/lon\/([-\d.]+)/);
  if (m) return new Response(JSON.stringify(fakeAircraft(+m[1], +m[2])));
  return new Response("nei", { status: 404 });
};

function mockRes() {
  const r = { statusCode: 0, headers: {}, body: undefined };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.send = (b) => { r.body = b; return r; };
  r.end = () => r;
  return r;
}
const req = (query = {}, headers = {}) => ({ method: "GET", query, headers });

beforeEach(() => { db = new Map(); upstreamCalls = []; failLol = false; });

test("innsamler krever nøkkel", async () => {
  const r = mockRes();
  await collect(req(), r);
  assert.equal(r.statusCode, 401);
});

test("innsamler lagrer øyeblikksbilde og hindrer dobbel kjøring", async () => {
  const r = mockRes();
  await collect(req({}, { authorization: "Bearer hemmelig" }), r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.areas_ok, 12);
  assert.equal(upstreamCalls.length, 12);
  const h = hourOf(Date.now() / 1000);
  const list = db.get(`s:${h}`);
  assert.equal(list.length, 1);
  const snap = JSON.parse(list[0]);
  // 12 unike + felles fly, det for gamle er utelatt
  assert.equal(snap.ac.length, 13);
  const shared = snap.ac.find((x) => x[0] === "47a001");
  assert.equal(shared[4], null); // på bakken
  assert.equal(shared[8], "m");
  assert.equal(JSON.parse(db.get(`i:${h}`).get("47a001"))[6], 1); // militær
  assert.ok(db.get("meta:last"));

  const r2 = mockRes();
  await collect(req({ key: "hemmelig" }), r2);
  assert.equal(r2.body.skipped, true);
  assert.equal(db.get(`s:${h}`).length, 1);
});

test("innsamler faller tilbake til adsb.fi", async () => {
  failLol = true;
  const r = mockRes();
  await collect(req({}, { authorization: "Bearer hemmelig" }), r);
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.upstreams, { "adsb.fi": 12 });
});

test("historikk filtrerer på avstand og gir info", async () => {
  await collect(req({}, { authorization: "Bearer hemmelig" }), mockRes());
  const h = hourOf(Date.now() / 1000);
  const r = mockRes();
  await history(req({ h: String(h), lat: "60.0", lon: "11.0", r: "100" }, { origin: "https://elvisfpv1.github.io" }), r);
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.complete, false);
  assert.match(r.headers["cache-control"], /s-maxage=60/);
  const hexes = new Set(r.body.snaps.flatMap((s) => s.ac.map((x) => x[0])));
  assert.ok(hexes.has("47a001"));
  assert.ok(hexes.size < 13, "fly langt unna skal filtreres bort");
  assert.equal(r.body.info["47a001"][0], "SAS123");
  for (const hex of Object.keys(r.body.info)) assert.ok(hexes.has(hex));
});

test("historikk avviser ugyldig time og fremmed opphav", async () => {
  const h = hourOf(Date.now() / 1000);
  const r = mockRes();
  await history(req({ h: String(h + 1), lat: "60", lon: "11" }), r);
  assert.equal(r.statusCode, 400);
  const r2 = mockRes();
  await history(req({ h: String(h), lat: "60", lon: "11" }, { origin: "https://ond.example" }), r2);
  assert.equal(r2.statusCode, 403);
});

test("status viser siste innsamling", async () => {
  await collect(req({}, { authorization: "Bearer hemmelig" }), mockRes());
  const r = mockRes();
  await history(req({ status: "1" }), r);
  assert.equal(r.body.last.n, 13);
  assert.equal(Object.values(r.body.snapshots_per_hour)[0], 1);
});

test("buildSnapshot beholder nyeste måling per fly", () => {
  const now = 1_800_000_000;
  const s = buildSnapshot([
    { now: now * 1000, ac: [{ hex: "abc", lat: 1, lon: 2, alt_baro: 1000, seen_pos: 10 }] },
    { now: now * 1000, ac: [{ hex: "ABC", lat: 1.5, lon: 2.5, alt_baro: 1010, seen_pos: 2 }] },
  ], now);
  assert.equal(s.rows.length, 1);
  assert.deepEqual(s.rows[0].slice(0, 5), ["abc", -2, 1.5, 2.5, 1000]);
});

test("uten Redis svarer historikk 503 not_configured", async () => {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  const r = mockRes();
  await history(req({ h: "1" }), r);
  process.env.UPSTASH_REDIS_REST_URL = url;
  assert.equal(r.statusCode, 503);
  assert.equal(r.body.error, "not_configured");
});
