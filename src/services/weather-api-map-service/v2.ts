import fetch from "node-fetch";
import { safeFetch } from "../../utils";
import { FetchResult } from "../../utils/safeFetch";

const apiKey = process.env.OPEN_WEATHER_MAP_API_KEY ?? "";
const baseUrl = process.env.OPEN_WEATHER_MAP_URL;

type Entry<T> = { at: number; value: T };
// Small TTL caches: the free plan allows 60 calls a minute for the whole app, shared by every user.
// shortcut: in-memory, per process; move to a shared store if the API scales out.
function ttlCache<T>(ttlMs: number, max: number) {
  const map = new Map<string, Entry<T>>();
  return {
    get(key: string) {
      const hit = map.get(key);
      return hit && Date.now() - hit.at < ttlMs ? hit.value : undefined;
    },
    set(key: string, value: T) {
      if (map.size >= max) map.delete(map.keys().next().value!);
      map.set(key, { at: Date.now(), value });
    },
    clear: () => map.clear(),
  };
}

// Weather Maps 1.0 layers on the free plan.
export const TILE_LAYERS = [
  "clouds_new",
  "precipitation_new",
  "pressure_new",
  "wind_new",
  "temp_new",
] as const;
const tileCache = ttlCache<Buffer>(10 * 60_000, 3000); // ~10 kB each, ~30 MB worst case

export async function fetchTile(
  layer: string,
  z: number,
  x: number,
  y: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; status: number }> {
  const key = `${layer}/${z}/${x}/${y}`;
  const hit = tileCache.get(key);
  if (hit) return { ok: true, body: hit };
  const res = await fetch(
    `https://tile.openweathermap.org/map/${key}.png?appid=${encodeURIComponent(
      apiKey,
    )}`,
  ).catch(() => null);
  if (!res?.ok) return { ok: false, status: res?.status ?? 502 };
  const body = await res.buffer();
  tileCache.set(key, body);
  return { ok: true, body };
}

export type Nowcast = { data: { dt: number; precipitation: number }[] };
const nowcastCache = ttlCache<Nowcast>(5 * 60_000, 500);
// Where OpenWeatherMap has no nowcast (Argentina) the answer is always empty: remember that for a day per ~10 km,
// so the app's 5-minute poll stops spending One Call quota (1000 a day free, then billed).
const noNowcast = ttlCache<true>(24 * 60 * 60_000, 2000);

// Next 60 minutes of precipitation, minute by minute (One Call API 4.0). Needs the "One Call API" subscription:
// without it OpenWeatherMap answers 401 and the app simply hides the minute bar.
export async function fetchNowcast(
  lat: string,
  lon: string,
): Promise<FetchResult | { ok: true; data: Nowcast }> {
  const key = `${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
  const hit = nowcastCache.get(key);
  if (hit) return { ok: true, data: hit };
  const area = `${Number(lat).toFixed(1)},${Number(lon).toFixed(1)}`;
  if (noNowcast.get(area)) return { ok: true, data: { data: [] } };
  const q = new URLSearchParams({ lat, lon, appid: apiKey });
  const res = await safeFetch(`${baseUrl}/data/4.0/onecall/timeline/1min?${q}`);
  if (!res.ok) return res;
  const list =
    (res.data as { data?: { dt: number; precipitation?: number }[] }).data ??
    [];
  const data: Nowcast = {
    data: list.map((m) => ({ dt: m.dt, precipitation: m.precipitation ?? 0 })),
  };
  if (!data.data.length) noNowcast.set(area, true);
  else nowcastCache.set(key, data);
  return { ok: true, data };
}

export type Nearby = {
  name: string;
  lat: number;
  lon: number;
  kind: string;
  population: number;
}[];
const nearbyCache = ttlCache<Nearby>(24 * 60 * 60_000, 2000);
const OVERPASS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

// Towns and cities within 60 km from OpenStreetMap (Overpass). Proxied and cached for a day per ~10 km: Overpass
// rate-limits by IP and answers its 429s without CORS headers, which the browser reports as a CORS failure.
export async function fetchNearby(
  lat: number,
  lon: number,
): Promise<{ ok: true; data: Nearby } | { ok: false; status: number }> {
  const key = `${lat.toFixed(1)},${lon.toFixed(1)}`;
  const hit = nearbyCache.get(key);
  if (hit) return { ok: true, data: hit };
  const q = `[out:json][timeout:15];node(around:60000,${lat.toFixed(
    3,
  )},${lon.toFixed(3)})[place~"^(city|town)$"][name];out 40;`;
  // Overpass is community-run and often saturated: try a mirror, never wait more than 8 s per server.
  let res = null;
  for (const url of OVERPASS) {
    res = await fetch(url, {
      method: "POST",
      body: new URLSearchParams({ data: q }),
      timeout: 8000,
      headers: {
        "User-Agent":
          "weather-app-api (+https://github.com/marcesdan/weather-app-api)",
      },
    }).catch(() => null);
    if (res?.ok) break;
  }
  if (!res?.ok) return { ok: false, status: res?.status ?? 504 };
  const { elements } = (await res.json()) as {
    elements: { lat: number; lon: number; tags: Record<string, string> }[];
  };
  const data = elements
    .map((e) => ({
      name: e.tags["name:es"] ?? e.tags.name,
      lat: e.lat,
      lon: e.lon,
      kind: e.tags.place,
      population: Number(e.tags.population) || 0,
    }))
    .sort((a, b) => b.population - a.population);
  nearbyCache.set(key, data);
  return { ok: true, data };
}

export const clearV2Caches = () => {
  nearbyCache.clear();
  nowcastCache.clear();
  noNowcast.clear();
  tileCache.clear();
};
