// Ejecución de un escenario: propagación, métricas, isócronas y rutas.
import { contours } from 'd3-contour';
import { propagate } from './fire.js';
import { F, FUELS } from './fuels.js';
import { cellIndex, toXY, toLonLat, strokeLine, fillRings, minFilter, haversine } from './grid.js';
import { nearestNode, timeDijkstra, pathCoords } from './roads.js';

export const ISOCHRONES = [15, 30, 60, 90, 120, 180, 360, 720, 1440];
const TURNOUT_MIN = 2; // tiempo de salida de la dotación

/**
 * Tipos de foco. Cambian cómo arranca el fuego, no cómo se propaga después:
 *  - vegetacion: colilla, quema agrícola, chispa de maquinaria, rayo… Un punto en el minuto 0.
 *  - estructural: cocina, cortocircuito, estufa… Empieza dentro del edificio más cercano y
 *    sale al exterior al cabo de unos minutos (combustión súbita / flashover).
 *  - explosion: bombona de butano, fuga de gas, depósito de combustible… Prende todo en un
 *    radio de unas decenas de metros y lanza pavesas y restos a favor del viento.
 */
export const IGNITION_TYPES = {
  vegetacion: { name: 'Vegetación' },
  estructural: { name: 'Estructural', flashoverMin: 8, searchM: 40, spreadM: 30 },
  explosion: { name: 'Explosión', radiusM: 40, spots: 6 },
};

function hashRng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Celdas (y minuto de encendido) con las que arranca un foco según su tipo. */
export function ignitionSeeds(grid, fuel, p, weather) {
  const { rows, cols, cellM } = grid;
  const type = IGNITION_TYPES[p.type] ? p.type : 'vegetacion';
  const idx = cellIndex(grid, p.lon, p.lat);
  if (idx < 0) return { reason: 'fuera de la zona' };
  const r0 = (idx / cols) | 0;
  const c0 = idx - r0 * cols;
  const burnable = (i) => FUELS[fuel[i]].ros > 0;
  const around = (radiusM, fn) => {
    const k = Math.ceil(radiusM / cellM);
    for (let dr = -k; dr <= k; dr++) {
      for (let dc = -k; dc <= k; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        const d = Math.hypot(dr, dc) * cellM;
        if (r >= 0 && c >= 0 && r < rows && c < cols && d <= radiusM) fn(r * cols + c, d, r, c);
      }
    }
  };

  if (type === 'vegetacion') {
    if (!burnable(idx)) return { reason: `sin combustible (${FUELS[fuel[idx]].name})` };
    return { seeds: [{ cell: idx, t: 0 }] };
  }

  if (type === 'estructural') {
    const cfg = IGNITION_TYPES.estructural;
    let best = -1;
    let bestD = Infinity;
    around(cfg.searchM, (i, d) => {
      if (fuel[i] === F.EDIFICIO && d < bestD) {
        best = i;
        bestD = d;
      }
    });
    if (best < 0) return { reason: `no hay ningún edificio a menos de ${cfg.searchM} m` };
    // el edificio entero (celdas de edificación contiguas, hasta ~30 m) sale a la vez
    const seeds = [];
    const seen = new Set([best]);
    const queue = [best];
    const br = (best / cols) | 0;
    const bc = best - br * cols;
    while (queue.length) {
      const i = queue.pop();
      seeds.push({ cell: i, t: cfg.flashoverMin });
      const r = (i / cols) | 0;
      const c = i - r * cols;
      for (const [dr, dc] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const rr = r + dr;
        const cc = c + dc;
        const j = rr * cols + cc;
        if (rr < 0 || cc < 0 || rr >= rows || cc >= cols || seen.has(j) || fuel[j] !== F.EDIFICIO) continue;
        if (Math.hypot(rr - br, cc - bc) * cellM > Math.max(cfg.spreadM, 1.5 * cellM)) continue;
        seen.add(j);
        queue.push(j);
      }
    }
    return { seeds };
  }

  // Explosión: bola de fuego en el radio y proyecciones a favor del viento
  const cfg = IGNITION_TYPES.explosion;
  const seeds = [];
  around(Math.max(cfg.radiusM, cellM * 0.75), (i, d) => {
    if (burnable(i)) seeds.push({ cell: i, t: (d / cfg.radiusM) * 0.3 });
  });
  if (!seeds.length) return { reason: 'no hay nada que pueda arder alrededor' };
  const rnd = hashRng(idx * 2654435761);
  const wind = weather.windSpeed || 0;
  const to = (weather.windDir + 180) % 360;
  for (let s = 0; s < cfg.spots; s++) {
    const bearing = wind >= 5 ? to + (rnd() - 0.5) * 60 : rnd() * 360;
    const dist = cfg.radiusM + 30 + rnd() * (80 + 5 * Math.min(wind, 60));
    const a = (bearing * Math.PI) / 180;
    const r = Math.round(r0 - (Math.cos(a) * dist) / cellM);
    const c = Math.round(c0 + (Math.sin(a) * dist) / cellM);
    if (r < 0 || c < 0 || r >= rows || c >= cols) continue;
    const i = r * cols + c;
    if (burnable(i)) seeds.push({ cell: i, t: 1 + rnd() * 3 });
  }
  return { seeds };
}

export function runScenario(zone, { ignitions, firebreaks = [], weather, weatherSeries = null, horizon = 180, realFire = null }) {
  const { grid, elev } = zone;
  const fuel = zone.fuel.slice();
  const fbWidthCells = Math.max(1, 20 / grid.cellM); // cortafuegos de ~20 m de anchura

  for (const line of firebreaks) {
    if (!Array.isArray(line) || line.length < 2) continue;
    strokeLine(grid, fuel, line.map(([lon, lat]) => toXY(grid, lon, lat)), fbWidthCells / 2 + 0.25, F.CORTAFUEGOS);
  }

  const ignitionCells = [];
  const rejected = [];
  for (const p of ignitions) {
    const { seeds, reason } = ignitionSeeds(grid, fuel, p, weatherSeries?.[0] || weather);
    if (reason) rejected.push({ ...p, reason });
    else ignitionCells.push(...seeds);
  }
  if (!ignitionCells.length) {
    const err = new Error('Ningún foco válido: ' + rejected.map((r) => r.reason).join(', '));
    err.status = 400;
    throw err;
  }

  const t0 = performance.now();
  const arrival = propagate({ grid, fuel, elev, ignitions: ignitionCells, weather, weatherSeries, horizon });
  const computeMs = Math.round(performance.now() - t0);

  const n = arrival.length;
  const cellHa = (grid.cellM * grid.cellM) / 10_000;

  // Centroide de los focos y distancia de cada celda a él
  let cx = 0;
  let cy = 0;
  for (const p of ignitions) {
    cx += p.lon;
    cy += p.lat;
  }
  cx /= ignitions.length;
  cy /= ignitions.length;

  // Serie temporal cada 5 minutos
  const step = 5;
  const steps = Math.floor(horizon / step) + 1;
  const areaHa = new Array(steps).fill(0);
  const maxDist = new Array(steps).fill(0);
  const byFuel = FUELS.map(() => new Array(steps).fill(0));
  let farCell = -1;
  let farD = -1;
  for (let i = 0; i < n; i++) {
    const a = arrival[i];
    if (a === Infinity) continue;
    const k = Math.ceil(a / step);
    const r = (i / grid.cols) | 0;
    const c = i - r * grid.cols;
    const [lon, lat] = toLonLat(grid, c + 0.5, r + 0.5);
    const d = haversine(cx, cy, lon, lat);
    if (d > farD) {
      farD = d;
      farCell = i;
    }
    for (let s = k; s < steps; s++) {
      areaHa[s] += cellHa;
      byFuel[fuel[i]][s] += cellHa;
      if (d > maxDist[s]) maxDist[s] = d;
    }
  }
  const rate = maxDist.map((d, s) => (s === 0 ? 0 : Math.max(0, (d - maxDist[s - 1]) / step)));

  // Dirección de avance principal
  let headBearing = null;
  if (farCell >= 0) {
    const r = (farCell / grid.cols) | 0;
    const c = farCell - r * grid.cols;
    const [lon, lat] = toLonLat(grid, c + 0.5, r + 0.5);
    const y = (lat - cy) * 111_320;
    const x = (lon - cx) * 111_320 * Math.cos((cy * Math.PI) / 180);
    headBearing = (Math.round((Math.atan2(x, y) * 180) / Math.PI) + 360) % 360;
  }

  // Edificios: minuto en que les alcanza el fuego
  const buildingArrival = zone.buildings.map((b) => {
    const a = arrival[b.cell];
    return a === Infinity ? -1 : Math.round(a * 10) / 10;
  });
  const buildingsSeries = new Array(steps).fill(0);
  for (const a of buildingArrival) {
    if (a < 0) continue;
    for (let s = Math.ceil(a / step); s < steps; s++) buildingsSeries[s]++;
  }

  // Hidrantes alcanzados
  const hydrantArrival = zone.hydrants.map((h) => {
    const idx = cellIndex(grid, h.lon, h.lat);
    const a = idx < 0 ? Infinity : arrival[idx];
    return a === Infinity ? -1 : Math.round(a);
  });

  const comparison = realFire ? compareWithReal(grid, arrival, realFire, step, steps) : null;

  // Isócronas (curvas de igual tiempo de llegada)
  const neg = new Float64Array(n);
  for (let i = 0; i < n; i++) neg[i] = arrival[i] === Infinity ? -1e6 : -arrival[i];
  const levels = ISOCHRONES.filter((t) => t <= horizon);
  const iso = contours().size([grid.cols, grid.rows]).thresholds(levels.map((t) => -t))(neg);
  const isoFeatures = iso
    .filter((m) => m.coordinates.length)
    .map((m) => ({
      type: 'Feature',
      properties: { t: -m.value },
      geometry: {
        type: 'MultiPolygon',
        coordinates: m.coordinates.map((poly) =>
          poly.map((ring) => ring.map(([x, y]) => toLonLat(grid, x, y).map((v) => +v.toFixed(6)))),
        ),
      },
    }));

  // Codificación compacta del tiempo de llegada: décimas de minuto en Uint16 (65535 = nunca)
  const enc = new Uint16Array(n);
  for (let i = 0; i < n; i++) enc[i] = arrival[i] === Infinity ? 65535 : Math.min(65534, Math.round(arrival[i] * 10));

  return {
    arrival,
    fuel,
    centroid: [cx, cy],
    horizon,
    computeMs,
    rejected,
    payload: {
      horizon,
      computeMs,
      rejected,
      arrival: Buffer.from(enc.buffer).toString('base64'),
      fuel: Buffer.from(fuel.buffer, fuel.byteOffset, fuel.byteLength).toString('base64'),
      series: {
        step,
        areaHa: areaHa.map((v) => +v.toFixed(2)),
        rateMMin: rate.map((v) => +v.toFixed(1)),
        buildings: buildingsSeries,
        byFuel: byFuel.map((s) => s.map((v) => +v.toFixed(2))),
      },
      headBearing,
      buildingArrival,
      hydrantArrival,
      isochrones: { type: 'FeatureCollection', features: isoFeatures },
      comparison,
    },
  };
}

/**
 * Compara la simulación con el perímetro real de un incendio (EFFIS), celda a celda:
 *  - coincidencia (índice de Jaccard / IoU) = real ∩ simulado / real ∪ simulado
 *  - alcanzado = parte del área real que la simulación también quema (sensibilidad)
 *  - acierto = parte del área simulada que de verdad ardió (precisión)
 * El perímetro de EFFIS es el final del incendio, que pudo durar días: la comparación mide
 * cuánto del incendio real explica la simulación dentro de su horizonte.
 */
export function compareWithReal(grid, arrival, real, step, steps) {
  const n = arrival.length;
  const mask = new Uint8Array(n);
  const polys = real.geometry.type === 'Polygon' ? [real.geometry.coordinates] : real.geometry.coordinates;
  for (const poly of polys) fillRings(grid, mask, poly.map((r) => r.map(([x, y]) => toXY(grid, x, y))), 1);
  let realN = 0;
  const simN = new Array(steps).fill(0);
  const hitN = new Array(steps).fill(0);
  for (let i = 0; i < n; i++) {
    if (mask[i]) realN++;
    const a = arrival[i];
    if (a === Infinity) continue;
    const k = Math.ceil(a / step);
    if (k < steps) {
      simN[k]++;
      if (mask[i]) hitN[k]++;
    }
  }
  for (let k = 1; k < steps; k++) {
    simN[k] += simN[k - 1];
    hitN[k] += hitN[k - 1];
  }
  const cellHa = (grid.cellM * grid.cellM) / 10_000;
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
  const last = steps - 1;
  return {
    fireId: real.id ?? real.properties?.id ?? null,
    realHaTotal: real.properties?.areaHa ?? null,
    realHa: Math.round(realN * cellHa),
    simHa: Math.round(simN[last] * cellHa),
    overlapHa: Math.round(hitN[last] * cellHa),
    iou: pct(hitN[last], realN + simN[last] - hitN[last]),
    recall: pct(hitN[last], realN),
    precision: pct(hitN[last], simN[last]),
    series: { step, recall: hitN.map((h) => pct(h, realN)), iou: hitN.map((h, k) => pct(h, realN + simN[k] - h)) },
  };
}

/**
 * Rutas de acceso (parques más cercanos → punto de ataque) y de evacuación
 * (zonas amenazadas → zona segura), evitando calles alcanzadas por el fuego.
 */
export function computeRoutes(zone, sim, { tDispatch = 0 } = {}) {
  const { grid, graph: G } = zone;
  const { arrival, horizon } = sim;
  if (!G.n) return { tDispatch, dispatch: [], evacuation: [], pending: !!zone.pending?.includes('red viaria') };

  const cellOfNode = new Int32Array(G.n);
  for (let v = 0; v < G.n; v++) cellOfNode[v] = cellIndex(grid, G.lon[v], G.lat[v]);
  const fireAt = (v) => (cellOfNode[v] < 0 ? Infinity : arrival[cellOfNode[v]]);

  const near = minFilter(grid, arrival, Math.max(2, Math.round(150 / grid.cellM)));
  const safe = minFilter(grid, arrival, Math.max(4, Math.round(500 / grid.cellM)));
  const nearAt = (v) => (cellOfNode[v] < 0 ? Infinity : near[cellOfNode[v]]);
  const safeAt = (v) => (cellOfNode[v] < 0 ? Infinity : safe[cellOfNode[v]]);

  const MARGIN = 5; // minutos de seguridad respecto al frente

  // --- Dotaciones ---
  const dispatch = [];
  for (const st of zone.stations) {
    const [slon, slat] = st.coordinates;
    const src = nearestNode(G, slon, slat);
    if (src < 0) continue;
    const t0 = tDispatch + TURNOUT_MIN;
    let res = timeDijkstra(G, src, t0, {
      blocked: (v, t) => fireAt(v) <= t + MARGIN,
      isTarget: (v, t) => fireAt(v) > t + MARGIN && nearAt(v) <= t + 10,
      maxT: 120,
    });
    let mode = 'frente';
    if (!res) {
      // Sin frente accesible: aproximación al foco por el punto seguro más cercano
      const [cx, cy] = sim.centroid;
      const tgt = nearestNode(G, cx, cy, (v) => fireAt(v) > t0 + 30);
      if (tgt >= 0) {
        res = timeDijkstra(G, src, t0, {
          blocked: (v, t) => fireAt(v) <= t + MARGIN,
          isTarget: (v) => v === tgt,
          maxT: 120,
        });
        mode = 'aproximacion';
      }
    }
    if (!res) continue;
    const { coords, meters } = pathCoords(G, res.prev, res.target);
    dispatch.push({
      station: st.name,
      operator: st.operator,
      stationCoord: st.coordinates,
      attackPoint: [G.lon[res.target], G.lat[res.target]],
      etaMin: +(res.time - tDispatch).toFixed(1),
      arrivalT: +res.time.toFixed(1),
      km: +(meters / 1000).toFixed(2),
      mode,
      coords,
    });
  }
  dispatch.sort((a, b) => a.etaMin - b.etaMin);

  // --- Evacuación ---
  const [cx, cy] = sim.centroid;
  const sectors = new Array(8).fill(null);
  const isPopulated = (cell) => {
    const f = sim.fuel[cell];
    return f === F.EDIFICIO || f === F.URBANO || f === F.INDUSTRIAL;
  };
  for (let v = 0; v < G.n; v++) {
    const cell = cellOfNode[v];
    if (cell < 0) continue;
    const a = arrival[cell];
    if (!(a > tDispatch + 8 && a <= horizon)) continue;
    // ¿hay población alrededor? (la propia celda o un vecino inmediato)
    const r = (cell / grid.cols) | 0;
    const c = cell - r * grid.cols;
    let populated = false;
    for (let dr = -1; dr <= 1 && !populated; dr++) {
      for (let dc = -1; dc <= 1 && !populated; dc++) {
        const rr = r + dr;
        const cc = c + dc;
        if (rr >= 0 && cc >= 0 && rr < grid.rows && cc < grid.cols && isPopulated(rr * grid.cols + cc)) populated = true;
      }
    }
    if (!populated) continue;
    const y = G.lat[v] - cy;
    const x = (G.lon[v] - cx) * Math.cos((cy * Math.PI) / 180);
    const sector = (Math.round(((Math.atan2(x, y) * 180) / Math.PI + 360) / 45) % 8 + 8) % 8;
    if (!sectors[sector] || a < sectors[sector].a) sectors[sector] = { v, a };
  }
  const SECTOR_NAMES = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  const origins = sectors
    .map((s, i) => (s ? { ...s, sector: SECTOR_NAMES[i] } : null))
    .filter(Boolean)
    .sort((a, b) => a.a - b.a)
    .slice(0, 4);

  const evacuation = [];
  for (const o of origins) {
    const t0 = tDispatch + 3;
    const res = timeDijkstra(G, o.v, t0, {
      blocked: (v, t) => fireAt(v) <= t + 2,
      isTarget: (v) => safeAt(v) === Infinity,
      maxT: 90,
    });
    if (!res) continue;
    const { coords, meters } = pathCoords(G, res.prev, res.target);
    evacuation.push({
      sector: o.sector,
      fireArrivalAtOrigin: +o.a.toFixed(1),
      origin: [G.lon[o.v], G.lat[o.v]],
      safePoint: [G.lon[res.target], G.lat[res.target]],
      minutes: +(res.time - t0).toFixed(1),
      km: +(meters / 1000).toFixed(2),
      slackMin: +(o.a - tDispatch).toFixed(1),
      coords,
    });
  }

  return { tDispatch, dispatch, evacuation };
}
