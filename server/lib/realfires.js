// Incendios reales: perímetros de zonas quemadas de EFFIS (Copernicus, Comisión Europea)
// y meteorología horaria histórica de Open-Meteo, para reproducir un incendio con el
// modelo y medir cuánto se parece la simulación al perímetro real.
import { cacheGet, cachePut, fetchJson } from './net.js';

const EFFIS_WFS = 'https://maps.effis.emergency.copernicus.eu/effis';
// Recuadro de la Comunidad de Madrid con margen
const CAM_BBOX = { south: 39.85, west: -4.65, north: 41.25, east: -3.0 };
const FIRST_YEAR = 2016;

/**
 * Incendios destacados: datos que EFFIS no da (focos de inicio y hora aproximada),
 * tomados de la información publicada durante la emergencia. Los focos son aproximados.
 */
const FEATURED = {
  592438: {
    name: 'Incendio de la Sierra Oeste',
    start: '2026-07-23T13:00',
    horizonMin: 1440,
    ignitions: [
      // entrada desde Almorox (Toledo) por el suroeste de Villa del Prado
      { lon: -4.352, lat: 40.262, type: 'vegetacion', label: 'Villa del Prado (desde Almorox)' },
      // vehículo incendiado en la M-501, entre San Martín de Valdeiglesias y Pelayos de la Presa
      { lon: -4.362, lat: 40.361, type: 'vegetacion', label: 'M-501, San Martín de Valdeiglesias' },
    ],
    note: 'Unió los focos de Almorox (Toledo, 22 jul), Villa del Prado y San Martín de Valdeiglesias (vehículo en la M-501) y siguió hacia Ávila. Unas 27.000 ha en Madrid según la Comunidad; controlado el 4 de agosto. Focos aproximados: no hay coordenadas oficiales publicadas.',
  },
};

const LANDCOVER = {
  BROADLEA: 'Frondosas',
  CONIFER: 'Coníferas',
  MIXED: 'Bosque mixto',
  SCLEROPH: 'Esclerófilo',
  TRANSIT: 'Matorral de transición',
  OTHERNATLC: 'Otra vegetación natural',
  AGRIAREAS: 'Agrícola',
  ARTIFSURF: 'Artificial',
  OTHERLC: 'Otros',
};

const currentYear = () => new Date().getFullYear();

function ringsOf(geom) {
  if (geom.type === 'Polygon') return [geom.coordinates];
  if (geom.type === 'MultiPolygon') return geom.coordinates;
  return [];
}

function bboxOf(geom) {
  let w = Infinity;
  let s = Infinity;
  let e = -Infinity;
  let n = -Infinity;
  for (const poly of ringsOf(geom)) {
    for (const [x, y] of poly[0]) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
  }
  return [w, s, e, n];
}

const round5 = (geom) => ({
  type: geom.type,
  coordinates: geom.type === 'Polygon'
    ? geom.coordinates.map((r) => r.map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]))
    : geom.coordinates.map((p) => p.map((r) => r.map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]))),
});

/** Incendios de un año en la Comunidad de Madrid (perímetros EFFIS). */
export async function fireList(year = currentYear()) {
  year = Math.round(year);
  if (!(year >= FIRST_YEAR && year <= currentYear())) {
    const err = new Error(`Año fuera de rango (${FIRST_YEAR}-${currentYear()})`);
    err.status = 400;
    throw err;
  }
  const layer = year === currentYear() ? 'ms:modis.ba.poly.season' : `ms:modis.ba.poly.${year}`;
  const key = `effis-${layer}`;
  const ttl = year === currentYear() ? 0.25 : 60; // la temporada en curso se refresca cada 6 h
  let fc = await cacheGet('fires', key, ttl);
  if (!fc) {
    const b = CAM_BBOX;
    const url = `${EFFIS_WFS}?service=WFS&version=2.0.0&request=GetFeature&typeNames=${layer}` +
      `&bbox=${b.south},${b.west},${b.north},${b.east},urn:ogc:def:crs:EPSG::4326&outputFormat=geojson`;
    const raw = await fetchJson(url, {}, 60_000);
    const features = (raw.features || [])
      .filter((f) => f.geometry && f.properties?.PROVINCE === 'Madrid')
      .map((f) => {
        const p = f.properties;
        const id = Number(p.id);
        const lc = Object.entries(LANDCOVER)
          .map(([k, name]) => ({ name, pct: Math.round(Number(p[k]) || 0) }))
          .filter((x) => x.pct > 0)
          .sort((a, b) => b.pct - a.pct);
        return {
          type: 'Feature',
          id,
          properties: {
            id,
            date: p.FIREDATE,
            updated: p.LASTUPDATE?.slice(0, 10),
            commune: p.COMMUNE,
            province: p.PROVINCE,
            areaHa: Math.round(Number(p.AREA_HA) || 0),
            landcover: lc,
            bbox: bboxOf(f.geometry).map((v) => +v.toFixed(5)),
            featured: FEATURED[id] ? { name: FEATURED[id].name } : null,
          },
          geometry: round5(f.geometry),
        };
      })
      .sort((a, b) => b.properties.areaHa - a.properties.areaHa);
    fc = { type: 'FeatureCollection', year, source: 'EFFIS (Copernicus)', features };
    await cachePut('fires', key, fc);
  }
  return fc;
}

/** Busca un incendio por id en el año en curso y, si no está, en los anteriores. */
export async function findFire(id, year) {
  const years = year ? [year] : Array.from({ length: currentYear() - FIRST_YEAR + 1 }, (_, i) => currentYear() - i);
  for (const y of years) {
    const fc = await fireList(y).catch(() => null);
    const f = fc?.features.find((x) => x.id === Number(id));
    if (f) return f;
  }
  return null;
}

/** Meteorología horaria (histórica) desde `start` (hora local de Madrid) durante `hours` horas. */
export async function historicalWeather(lat, lon, start, hours = 25) {
  const d0 = start.slice(0, 10);
  const end = new Date(new Date(`${d0}T00:00:00Z`).getTime() + Math.ceil((Number(start.slice(11, 13)) + hours) / 24) * 86400_000);
  const d1 = end.toISOString().slice(0, 10);
  const key = `wx-${lat.toFixed(2)},${lon.toFixed(2)},${d0},${d1}`;
  let j = await cacheGet('fires', key, 365);
  if (!j) {
    const q = `latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&start_date=${d0}&end_date=${d1}` +
      '&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=kmh&timezone=Europe%2FMadrid';
    // el archivo histórico va con unos días de retraso: para fechas muy recientes se usa la API de previsión
    j = await fetchJson(`https://archive-api.open-meteo.com/v1/archive?${q}`, {}, 20_000)
      .catch(() => fetchJson(`https://api.open-meteo.com/v1/forecast?${q}`, {}, 20_000));
    if (j.hourly?.temperature_2m?.some((v) => v == null)) j = await fetchJson(`https://api.open-meteo.com/v1/forecast?${q}`, {}, 20_000);
    await cachePut('fires', key, j);
  }
  const h = j.hourly;
  const i0 = h.time.indexOf(start.slice(0, 13) + ':00');
  if (i0 < 0) throw new Error('Meteorología histórica no disponible para esa fecha');
  const series = [];
  for (let i = i0; i < Math.min(h.time.length, i0 + hours); i++) {
    series.push({
      time: h.time[i],
      temp: h.temperature_2m[i],
      rh: h.relative_humidity_2m[i],
      windSpeed: h.wind_speed_10m[i],
      windDir: h.wind_direction_10m[i],
      gusts: h.wind_gusts_10m[i],
    });
  }
  return { source: 'Open-Meteo (histórico)', series };
}

function pointInRings(x, y, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > y !== yj > y && x < xi + ((y - yi) / (yj - yi)) * (xj - xi)) inside = !inside;
    }
  }
  return inside;
}

export function insideFire(geom, lon, lat) {
  return ringsOf(geom).some((poly) => pointInRings(lon, lat, poly));
}

/** Lleva un punto al interior del perímetro, acercándolo poco a poco al centro. */
function nudgeInside(geom, [lon, lat], [cx, cy]) {
  for (let k = 0; k <= 20; k++) {
    const t = k / 20;
    const x = lon + (cx - lon) * t;
    const y = lat + (cy - lat) * t;
    if (insideFire(geom, x, y)) return [x, y];
  }
  return [cx, cy];
}

/**
 * Foco estimado cuando no se conoce el punto de inicio: el extremo del perímetro más a
 * barlovento (de donde venía el viento), metido unos cientos de metros hacia dentro.
 */
function estimateIgnition(geom, windFromDeg) {
  const polys = ringsOf(geom);
  const main = polys.reduce((a, b) => (b[0].length > a[0].length ? b : a));
  let cx = 0;
  let cy = 0;
  for (const [x, y] of main[0]) {
    cx += x;
    cy += y;
  }
  cx /= main[0].length;
  cy /= main[0].length;
  const k = Math.cos((cy * Math.PI) / 180);
  const a = (windFromDeg * Math.PI) / 180;
  const ux = Math.sin(a);
  const uy = Math.cos(a);
  let best = main[0][0];
  let bestP = -Infinity;
  for (const [x, y] of main[0]) {
    const p = (x - cx) * k * ux + (y - cy) * uy;
    if (p > bestP) {
      bestP = p;
      best = [x, y];
    }
  }
  const inner = [best[0] + (cx - best[0]) * 0.08, best[1] + (cy - best[1]) * 0.08];
  return nudgeInside(geom, inner, [cx, cy]);
}

/** Escenario listo para reproducir: perímetro, focos, meteorología horaria y zona sugerida. */
export async function fireScenario(id, { year } = {}) {
  const f = await findFire(id, year);
  if (!f) {
    const err = new Error('Incendio no encontrado en EFFIS');
    err.status = 404;
    throw err;
  }
  const p = f.properties;
  const feat = FEATURED[p.id];
  const [w, s, e, n] = p.bbox;
  const cx = (w + e) / 2;
  const cy = (s + n) / 2;
  const spanKm = Math.max((e - w) * 111.32 * Math.cos((cy * Math.PI) / 180), (n - s) * 111.32);
  const sizeKm = Math.min(30, Math.max(3, Math.ceil(spanKm * 1.15 + 1)));
  // EFFIS da la hora de detección por satélite: se empieza a la hora en punto anterior
  const start = feat?.start || `${p.date.slice(0, 10)}T${p.date.slice(11, 13)}:00`;
  const horizonMin = feat?.horizonMin || (p.areaHa > 3000 ? 1440 : p.areaHa > 500 ? 720 : 360);
  const wx = await historicalWeather(cy, cx, start, Math.ceil(horizonMin / 60) + 1);
  const ignitions = feat
    ? feat.ignitions.map((g) => {
      const [lon, lat] = insideFire(f.geometry, g.lon, g.lat) ? [g.lon, g.lat] : nudgeInside(f.geometry, [g.lon, g.lat], [cx, cy]);
      return { ...g, lon: +lon.toFixed(5), lat: +lat.toFixed(5), estimated: true };
    })
    : [(() => {
      const [lon, lat] = estimateIgnition(f.geometry, wx.series[0].windDir);
      return { lon: +lon.toFixed(5), lat: +lat.toFixed(5), type: 'vegetacion', label: 'Foco estimado (extremo a barlovento)', estimated: true };
    })()];
  return {
    id: p.id,
    name: feat?.name || `Incendio de ${p.commune}`,
    note: feat?.note || 'Foco estimado a partir del perímetro y del viento de ese día: EFFIS no publica el punto de inicio.',
    fire: f,
    start,
    horizonMin,
    zone: { lat: +cy.toFixed(5), lon: +cx.toFixed(5), sizeKm },
    ignitions,
    weather: wx,
    sources: ['EFFIS · Copernicus Emergency Management Service', 'Open-Meteo (histórico)'],
  };
}
