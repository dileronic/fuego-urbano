// Datos de contexto de la Comunidad de Madrid: límite administrativo, parques de bomberos y meteorología.
import { overpass } from './overpass.js';
import { cacheGet, cachePut, fetchJson } from './net.js';

const CAM_RELATION = 349055; // Comunidad de Madrid en OSM

export async function boundary() {
  const key = `boundary-${CAM_RELATION}`;
  const hit = await cacheGet('context', key, 90);
  if (hit) return hit;
  const url =
    `https://nominatim.openstreetmap.org/lookup?osm_ids=R${CAM_RELATION}` +
    '&format=geojson&polygon_geojson=1&polygon_threshold=0.0015';
  const gj = await fetchJson(url, {}, 40_000);
  const feature = gj.features?.[0];
  if (!feature) throw new Error('Límite de la Comunidad de Madrid no disponible');
  const out = { type: 'Feature', properties: { name: 'Comunidad de Madrid' }, geometry: feature.geometry };
  await cachePut('context', key, out);
  return out;
}

let stationsMemo = null;
export async function fireStations() {
  if (stationsMemo) return stationsMemo;
  const q = `[out:json][timeout:90];area(${3600000000 + CAM_RELATION})->.cam;nwr["amenity"="fire_station"](area.cam);out center tags;`;
  const data = await overpass(q, { ttlDays: 30 });
  const features = [];
  for (const el of data.elements) {
    const lon = el.lon ?? el.center?.lon;
    const lat = el.lat ?? el.center?.lat;
    if (lon == null) continue;
    const t = el.tags || {};
    features.push({
      type: 'Feature',
      id: features.length,
      geometry: { type: 'Point', coordinates: [lon, lat] },
      properties: {
        id: `${el.type}/${el.id}`,
        name: t.name || t['name:es'] || 'Parque de bomberos',
        operator: t.operator || t['fire_station:operator'] || '',
        address: [t['addr:street'], t['addr:housenumber'], t['addr:city']].filter(Boolean).join(' '),
      },
    });
  }
  // Un mismo parque suele estar en OSM como nodo y como edificio: se fusionan los que distan < 250 m
  const generic = (n) => /^parque de bomberos$/i.test(n.trim());
  const merged = [];
  for (const f of features) {
    const [x, y] = f.geometry.coordinates;
    const dup = merged.find((m) => {
      const [mx, my] = m.geometry.coordinates;
      return Math.hypot((mx - x) * 85_000, (my - y) * 111_320) < 250;
    });
    if (!dup) merged.push(f);
    else if (generic(dup.properties.name) && !generic(f.properties.name)) {
      dup.properties = { ...f.properties, operator: f.properties.operator || dup.properties.operator };
    }
  }
  merged.forEach((f, i) => (f.id = i));
  stationsMemo = { type: 'FeatureCollection', features: merged };
  return stationsMemo;
}

export async function weather(lat, lon) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}` +
    '&current=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m' +
    '&wind_speed_unit=kmh&timezone=Europe%2FMadrid';
  const j = await fetchJson(url, {}, 15_000);
  const c = j.current;
  return {
    source: 'Open-Meteo',
    time: c.time,
    temp: c.temperature_2m,
    rh: c.relative_humidity_2m,
    windSpeed: c.wind_speed_10m,
    windDir: c.wind_direction_10m,
    gusts: c.wind_gusts_10m,
  };
}
