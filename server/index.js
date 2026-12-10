// API de Fuego Urbano.
import express from 'express';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { boundary, fireStations, weather } from './lib/context.js';
import { prepareZone } from './lib/zone.js';
import { runScenario, computeRoutes, ISOCHRONES } from './lib/scenario.js';
import { FUELS } from './lib/fuels.js';
import { fireList, fireScenario, findFire } from './lib/realfires.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const app = express();
app.use(express.json({ limit: '2mb' }));

// Almacenes en memoria (los datos de origen quedan cacheados en disco)
const zones = new Map(); // id -> { status, step, message, error, zone, params }
const sims = new Map(); // id -> { zoneId, sim }
const MAX_ZONES = 6;
const MAX_SIMS = 20;

function remember(map, key, value, max) {
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    console.error('[api]', err);
    res.status(err.status || 502).json({ error: err.message || 'Error interno' });
  });

const num = (v, min, max, def) => {
  const x = Number(v);
  if (!Number.isFinite(x)) return def;
  return Math.min(max, Math.max(min, x));
};

app.get('/api/health', (req, res) => res.json({ ok: true, zones: zones.size, sims: sims.size }));

app.get('/api/meta', (req, res) =>
  res.json({
    fuels: FUELS,
    isochrones: ISOCHRONES,
    limits: { sizeKm: [2, 30], cellM: [15, 50], horizon: [30, 1440] },
  }),
);

app.get('/api/boundary', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.json(await boundary());
}));

app.get('/api/stations', wrap(async (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(await fireStations());
}));

app.get('/api/weather', wrap(async (req, res) => {
  const lat = num(req.query.lat, -90, 90, NaN);
  const lon = num(req.query.lon, -180, 180, NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat/lon obligatorios' });
  res.json(await weather(lat, lon));
}));

// --- Zonas de trabajo (preparación asíncrona con progreso) ---
app.post('/api/zones', (req, res) => {
  const lat = num(req.body?.lat, 39.8, 41.3, NaN);
  const lon = num(req.body?.lon, -4.7, -2.9, NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return res.status(400).json({ error: 'El punto debe estar en el entorno de la Comunidad de Madrid' });
  }
  const params = {
    lat,
    lon,
    sizeKm: num(req.body?.sizeKm, 2, 30, 10),
    cellM: num(req.body?.cellM, 15, 50, 25),
  };
  const id = randomUUID();
  const job = { id, status: 'running', step: 'start', message: 'En cola', params, startedAt: Date.now() };
  remember(zones, id, job, MAX_ZONES);
  prepareZone(params, (step, message) => Object.assign(job, { step, message }))
    .then((zone) => Object.assign(job, { status: 'ready', step: 'done', message: 'Zona lista', zone }))
    .catch((err) => {
      console.error('[zone]', err);
      Object.assign(job, { status: 'error', error: err.message });
    });
  res.status(202).json({ id });
});

app.get('/api/zones/:id', (req, res) => {
  const job = zones.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Zona no encontrada (el servidor se reinició)' });
  const base = { id: job.id, status: job.status, step: job.step, message: job.message, error: job.error, params: job.params, elapsedMs: Date.now() - job.startedAt };
  if (job.status !== 'ready') return res.json(base);
  const z = job.zone;
  res.json({
    ...base,
    grid: z.grid,
    summary: z.summary,
    warnings: z.warnings,
    version: z.version,
    complete: z.complete,
    source: z.source,
    pending: z.complete ? '' : z.pendingDetail(),
    stations: z.stations,
    hydrants: z.hydrants,
    fuel: Buffer.from(z.fuel.buffer, z.fuel.byteOffset, z.fuel.byteLength).toString('base64'),
    // elevación en metros (Int16) para apoyar las llamas sobre el relieve 3D
    elev: Buffer.from(Int16Array.from(z.elev, (e) => Math.round(e)).buffer).toString('base64'),
  });
});

app.get('/api/zones/:id/buildings', (req, res) => {
  const job = zones.get(req.params.id);
  if (!job || job.status !== 'ready') return res.status(404).json({ error: 'Zona no disponible' });
  res.json({
    type: 'FeatureCollection',
    version: job.zone.version,
    features: job.zone.buildings.map((b, i) => ({
      type: 'Feature',
      id: i,
      properties: { h: b.h, k: b.kind },
      geometry: { type: 'Polygon', coordinates: [b.ring] },
    })),
  });
});

// --- Incendios reales (EFFIS + meteorología histórica) ---
app.get('/api/fires', wrap(async (req, res) => {
  const year = req.query.year ? Number(req.query.year) : undefined;
  const fc = await fireList(year);
  res.set('Cache-Control', 'public, max-age=1800');
  res.json(fc);
}));

app.get('/api/fires/:id', wrap(async (req, res) => {
  res.json(await fireScenario(req.params.id, { year: req.query.year ? Number(req.query.year) : undefined }));
}));

// --- Simulación ---
app.post('/api/simulate', wrap(async (req, res) => {
  const job = zones.get(req.body?.zoneId);
  if (!job || job.status !== 'ready') return res.status(404).json({ error: 'Zona no preparada' });
  const b = req.body;
  const ignitions = (b.ignitions || [])
    .filter((p) => Number.isFinite(p?.lon) && Number.isFinite(p?.lat))
    .slice(0, 12);
  if (!ignitions.length) return res.status(400).json({ error: 'Añade al menos un foco' });
  const w = b.weather || {};
  const weatherIn = {
    windSpeed: num(w.windSpeed, 0, 120, 10),
    windDir: num(w.windDir, 0, 360, 270),
    rh: num(w.rh, 2, 100, 30),
    temp: num(w.temp, -10, 50, 25),
  };
  const firebreaks = (b.firebreaks || []).slice(0, 50).filter((l) => Array.isArray(l) && l.length >= 2);
  const horizon = num(b.horizon, 30, 1440, 180);
  // meteorología horaria opcional (reproducción de incendios reales)
  const weatherSeries = Array.isArray(b.weatherSeries) && b.weatherSeries.length
    ? b.weatherSeries.slice(0, 49).map((h) => ({
      windSpeed: num(h?.windSpeed, 0, 120, weatherIn.windSpeed),
      windDir: num(h?.windDir, 0, 360, weatherIn.windDir),
      rh: num(h?.rh, 2, 100, weatherIn.rh),
      temp: num(h?.temp, -10, 50, weatherIn.temp),
    }))
    : null;
  const realFire = b.compareFireId ? await findFire(b.compareFireId).catch(() => null) : null;

  const sim = runScenario(job.zone, { ignitions, firebreaks, weather: weatherIn, weatherSeries, horizon, realFire });
  const id = randomUUID();
  remember(sims, id, { zoneId: job.id, sim }, MAX_SIMS);
  const routes = computeRoutes(job.zone, sim, { tDispatch: 0 });
  res.json({ id, zoneVersion: job.zone.version, weather: weatherIn, ...sim.payload, routes });
}));

app.post('/api/routes', wrap(async (req, res) => {
  const entry = sims.get(req.body?.simId);
  if (!entry) return res.status(404).json({ error: 'Simulación no encontrada' });
  const job = zones.get(entry.zoneId);
  if (!job || job.status !== 'ready') return res.status(404).json({ error: 'Zona no disponible' });
  const tDispatch = num(req.body?.tDispatch, 0, entry.sim.horizon, 0);
  res.json(computeRoutes(job.zone, entry.sim, { tDispatch }));
}));

// Frontend compilado (npm run build)
const dist = path.resolve(here, '..', 'dist');
if (existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.listen(PORT, () => {
  console.log(`Fuego Urbano API en http://localhost:${PORT}`);
  // Precarga: parques de bomberos y límite de la CAM quedan listos antes del primer foco
  fireStations().then((fc) => console.log(`${fc.features.length} parques de bomberos cargados`)).catch(() => {});
  boundary().catch(() => {});
});
