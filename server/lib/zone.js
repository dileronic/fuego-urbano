// Preparación de una zona de trabajo: malla de combustible, elevación, edificios,
// hidrantes y red viaria para el cálculo de rutas.
import { overpass, bboxStr } from './overpass.js';
import { makeGrid, toXY, fillRings, strokeLine, assembleRings, expandBbox, haversine, cellIndex } from './grid.js';
import { F, FUELS, classifyArea, ROAD_WIDTH } from './fuels.js';
import { sampleElevation } from './elevation.js';
import { buildGraph } from './roads.js';
import { fireStations } from './context.js';
import { loadVectorData } from './vtiles.js';

const MAX_BUILDINGS = 90_000;

function areasQuery(b) {
  const bb = bboxStr(b);
  const leisure = 'park|garden|golf_course|pitch|track|stadium|swimming_pool';
  return `[out:json][timeout:120];
(
  way[landuse](${bb});
  way[natural][natural!~"^(tree_row|tree|coastline|cliff|ridge)$"](${bb});
  way[leisure~"^(${leisure})$"](${bb});
  way[waterway=riverbank](${bb});
  way[aeroway~"^(runway|apron)$"](${bb});
  way[highway~"^(motorway|trunk|primary|secondary)(_link)?$"](${bb});
);
out tags geom qt;
(
  relation[landuse](${bb});
  relation[natural](${bb});
  relation[leisure~"^(${leisure})$"](${bb});
);
out body geom qt;
node[emergency~"^(fire_hydrant|water_tank|suction_point|fire_water_pond)$"](${bb});
out body qt;`;
}

const buildingsQuery = (b) => `[out:json][timeout:120];
way[building](${bboxStr(b)});
out tags geom qt;`;

/** Divide el recuadro en k×k teselas para consultas más ligeras. */
function tiles(b, k) {
  const out = [];
  const h = (b.north - b.south) / k;
  const w = (b.east - b.west) / k;
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < k; j++) {
      out.push({ south: b.south + i * h, north: b.south + (i + 1) * h, west: b.west + j * w, east: b.west + (j + 1) * w });
    }
  }
  return out;
}

function roadsQuery(zoneBox, bigBox, stations) {
  const major = '^(motorway|trunk|primary|secondary)(_link)?$';
  const minor = '^(tertiary|unclassified|residential|living_street|service|road)$';
  const around = stations
    .map(([lon, lat]) => `  way[highway~"${minor}"][access!~"^(private|no)$"](around:1500,${lat.toFixed(6)},${lon.toFixed(6)});`)
    .join('\n');
  return `[out:json][timeout:150];
(
  way[highway~"${major}"](${bboxStr(bigBox)});
  way[highway~"${minor}"][access!~"^(private|no)$"](${bboxStr(zoneBox)});
${around}
);
out body geom qt;`;
}

const ringXY = (g, geom) => geom.filter(Boolean).map((p) => toXY(g, p.lon, p.lat));
const closed = (geom) =>
  geom.length >= 4 && geom[0].lat === geom[geom.length - 1].lat && geom[0].lon === geom[geom.length - 1].lon;

function buildingHeight(t) {
  const h = parseFloat(t.height);
  if (Number.isFinite(h) && h > 0) return Math.min(250, h);
  const l = parseFloat(t['building:levels']);
  if (Number.isFinite(l) && l > 0) return Math.min(250, l * 3.2 + 1);
  return 9;
}

function relationRings(el) {
  const outer = [];
  const inner = [];
  for (const m of el.members || []) {
    if (m.type !== 'way' || !m.geometry) continue;
    const seg = m.geometry.filter(Boolean).map((p) => [p.lon, p.lat]);
    (m.role === 'inner' ? inner : outer).push(seg);
  }
  return { outer: assembleRings(outer), inner: assembleRings(inner) };
}

function paintAreas(grid, fuel, elements) {
  const areas = [];
  for (const el of elements) {
    if (el.type === 'node' || el.tags?.building) continue;
    const cls = classifyArea(el.tags);
    if (!cls) continue;
    if (el.type === 'way') {
      if (!el.geometry || !closed(el.geometry)) continue;
      areas.push({ prio: cls.prio, fuel: cls.fuel, rings: [ringXY(grid, el.geometry)] });
    } else if (el.type === 'relation') {
      const { outer, inner } = relationRings(el);
      const rings = [...outer, ...inner].map((r) => r.map(([x, y]) => toXY(grid, x, y)));
      if (rings.length) areas.push({ prio: cls.prio, fuel: cls.fuel, rings });
    }
  }
  areas.sort((a, b) => a.prio - b.prio);
  for (const a of areas) fillRings(grid, fuel, a.rings, a.fuel);

  // Vías principales como barrera parcial
  for (const el of elements) {
    const w = ROAD_WIDTH[el.tags?.highway];
    if (el.type !== 'way' || !w || !el.geometry) continue;
    if (el.tags.tunnel === 'yes' || el.tags.bridge === 'yes') continue;
    strokeLine(grid, fuel, ringXY(grid, el.geometry), w / 2 / grid.cellM, F.VIA);
  }
}

function paintBuildings(grid, fuel, elements) {
  const buildings = [];
  const seen = new Set();
  for (const el of elements) {
    if (!el.tags?.building || el.tags.building === 'no') continue;
    if (seen.has(el.id)) continue; // edificios en el borde de dos teselas
    seen.add(el.id);
    if (el.type !== 'way' || !el.geometry || !closed(el.geometry)) continue;
    const ring = el.geometry.map((p) => [p.lon, p.lat]);
    fillRings(grid, fuel, [ringXY(grid, el.geometry)], F.EDIFICIO);
    let cx = 0;
    let cy = 0;
    for (const [x, y] of ring) {
      cx += x;
      cy += y;
    }
    const cell = cellIndex(grid, cx / ring.length, cy / ring.length);
    if (cell < 0) continue;
    fuel[cell] = F.EDIFICIO; // edificios menores que una celda
    if (buildings.length < MAX_BUILDINGS) {
      buildings.push({
        cell,
        h: Math.round(buildingHeight(el.tags)),
        ring: ring.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]),
        kind: el.tags.building,
      });
    }
  }
  return buildings;
}

function summarize(zone) {
  const n = zone.fuel.length;
  const counts = new Array(FUELS.length).fill(0);
  for (let i = 0; i < n; i++) counts[zone.fuel[i]]++;
  let emin = Infinity;
  let emax = -Infinity;
  for (const e of zone.elev) {
    if (e < emin) emin = e;
    if (e > emax) emax = e;
  }
  zone.summary = {
    cells: n,
    fuelCounts: counts,
    elevMin: Math.round(emin),
    elevMax: Math.round(emax),
    buildings: zone.buildings.length,
    hydrants: zone.hydrants.length,
    roadNodes: zone.graph.n,
    unclassifiedPct: Math.round((counts[F.SINCLASIFICAR] / n) * 100),
  };
}

/** Amplía el recuadro hasta una retícula fija para que zonas cercanas compartan caché. */
function snapBox(b, step = 0.02) {
  const r = (v) => +v.toFixed(6);
  return {
    south: r(Math.floor(b.south / step) * step),
    west: r(Math.floor(b.west / step) * step),
    north: r(Math.ceil(b.north / step) * step),
    east: r(Math.ceil(b.east / step) * step),
  };
}

const hydrantsQuery = (b) => `[out:json][timeout:60];
node[emergency~"^(fire_hydrant|water_tank|suction_point|fire_water_pond)$"](${bboxStr(b)});
out body qt;`;

const hydrantsOf = (elements, box) =>
  elements
    .filter((e) => e.type === 'node' && e.tags?.emergency && e.lat >= box.south && e.lat <= box.north && e.lon >= box.west && e.lon <= box.east)
    .map((e) => ({ lon: e.lon, lat: e.lat, kind: e.tags.emergency, ref: e.tags.ref || '' }));

/** Pinta usos del suelo, agua y vías principales que vienen de las teselas vectoriales. */
function paintVectorAreas(grid, fuel, areas, roads) {
  const list = [];
  for (const a of areas) {
    const cls = classifyArea(a.tags);
    if (cls) list.push({ prio: cls.prio, fuel: cls.fuel, rings: a.rings.map((r) => r.map(([x, y]) => toXY(grid, x, y))) });
  }
  list.sort((a, b) => a.prio - b.prio);
  for (const a of list) fillRings(grid, fuel, a.rings, a.fuel);
  for (const r of roads) {
    const w = ROAD_WIDTH[r.highway];
    if (w) strokeLine(grid, fuel, r.coords.map(([x, y]) => toXY(grid, x, y)), w / 2 / grid.cellM, F.VIA);
  }
}

function paintVectorBuildings(grid, fuel, list) {
  const buildings = [];
  // si hay más edificios que el máximo para el visor 3D, se quedan los más cercanos al centro
  // (todos se pintan igualmente en la malla de combustible)
  if (list.length > MAX_BUILDINGS) {
    const d = (b) => (b.ring[0][0] - grid.lon) ** 2 + (b.ring[0][1] - grid.lat) ** 2;
    list = list.map((b) => [d(b), b]).sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  }
  for (const b of list) {
    fillRings(grid, fuel, [b.ring, ...b.inner].map((r) => r.map(([x, y]) => toXY(grid, x, y))), F.EDIFICIO);
    let cx = 0;
    let cy = 0;
    for (const [x, y] of b.ring) {
      cx += x;
      cy += y;
    }
    const cell = cellIndex(grid, cx / b.ring.length, cy / b.ring.length);
    if (cell < 0) continue;
    fuel[cell] = F.EDIFICIO;
    if (buildings.length < MAX_BUILDINGS) {
      buildings.push({
        cell,
        h: Math.round(b.h > 0 ? Math.min(250, b.h) : 9),
        ring: b.ring.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]),
        kind: 'yes',
      });
    }
  }
  return buildings;
}

/** Lado máximo de la malla en celdas: por encima se agranda la celda para que la simulación siga siendo inmediata. */
export const MAX_CELLS_SIDE = 640;

/**
 * Prepara la zona en dos fases para no hacer esperar al usuario:
 *  1. Teselas vectoriales (usos del suelo, agua, vías y edificios) y elevación → la zona
 *     ya se puede simular, normalmente en pocos segundos.
 *  2. Hidrantes y red viaria (Overpass) siguen descargándose; al llegar se integran en la
 *     zona (sube `version`) y `complete` pasa a true.
 * Si las teselas no están disponibles se recurre a Overpass para todo, como antes.
 */
export async function prepareZone({ lat, lon, sizeKm = 10, cellM = 25 }, progress = () => {}) {
  cellM = Math.max(cellM, Math.ceil((sizeKm * 1000) / MAX_CELLS_SIDE));
  const grid = makeGrid(lat, lon, sizeKm, cellM);
  const n = grid.rows * grid.cols;
  const box = { north: grid.north, south: grid.south, west: grid.west, east: grid.east };
  const warnings = [];

  progress('stations', 'Localizando parques de bomberos cercanos');
  const stations = await fireStations().catch((err) => {
    warnings.push('Parques de bomberos no disponibles: ' + err.message);
    return { features: [] };
  });
  // Los 3 parques más cercanos (hasta 15 km) delimitan la red viaria que hay que descargar.
  const near = stations.features
    .map((f) => ({ f, d: haversine(lon, lat, ...f.geometry.coordinates) }))
    .sort((a, b) => a.d - b.d)
    .filter((s, i) => i < 3 && (s.d < 15_000 || i === 0));
  let bigBox = { ...box };
  for (const s of near) {
    const [slon, slat] = s.f.geometry.coordinates;
    bigBox = {
      north: Math.max(bigBox.north, slat),
      south: Math.min(bigBox.south, slat),
      west: Math.min(bigBox.west, slon),
      east: Math.max(bigBox.east, slon),
    };
  }
  bigBox = snapBox(expandBbox(bigBox, 1500), 0.05);

  // Todas las descargas arrancan a la vez.
  const elevPromise = sampleElevation(grid).catch((err) => {
    warnings.push('Elevación no disponible: se simula en llano (' + err.message + ')');
    return new Float32Array(n);
  });
  let tilesMsg = 'Descargando teselas de usos del suelo y edificios';
  const vectorPromise = loadVectorData(grid, (d, total) => {
    tilesMsg = `Teselas de usos del suelo y edificios ${d}/${total}`;
    progress('osm', tilesMsg);
  }).catch((err) => {
    console.warn('[zone] teselas vectoriales no disponibles:', err.message);
    return null;
  });
  const hydrantsPromise = overpass(hydrantsQuery(snapBox(box))).catch((err) => {
    warnings.push('Hidrantes no disponibles: ' + err.message);
    return { elements: [] };
  });
  const roadsPromise = overpass(roadsQuery(snapBox(expandBbox(box, 800)), bigBox, near.map((s) => s.f.geometry.coordinates))).catch((err) => {
    warnings.push('Red viaria no disponible: no se calcularán rutas. ' + err.message);
    return { elements: [] };
  });

  progress('osm', tilesMsg);
  const [vector, elev] = await Promise.all([vectorPromise, elevPromise]);

  progress('grid', 'Rasterizando combustibles en la malla');
  const baseFuel = new Uint8Array(n).fill(F.SINCLASIFICAR);
  let buildings = [];
  let fallback = null;
  if (vector) {
    paintVectorAreas(grid, baseFuel, vector.areas, vector.roads);
    buildings = paintVectorBuildings(grid, baseFuel, vector.buildings);
  } else {
    fallback = await overpassFallback(grid, box, sizeKm, warnings, progress);
    paintAreas(grid, baseFuel, fallback.areas);
  }

  const zone = {
    grid,
    fuel: baseFuel.slice(),
    elev,
    buildings,
    hydrants: fallback ? hydrantsOf(fallback.areas, box) : [],
    graph: buildGraph([]),
    stations: near.map((s) => ({ ...s.f.properties, coordinates: s.f.geometry.coordinates, distM: Math.round(s.d) })),
    warnings,
    version: 1,
    complete: false,
    pending: [...(fallback ? ['edificios'] : ['hidrantes']), 'red viaria'],
    pendingDetail: () => zone.pending.map((p) => (p === 'edificios' && fallback ? `edificios ${fallback.tilesDone()}/${fallback.parts}` : p)).join(' · '),
    source: vector ? 'teselas' : 'overpass',
  };
  summarize(zone);

  const settle = (what, fn) => (data) => {
    fn(data);
    zone.pending = zone.pending.filter((p) => p !== what);
    summarize(zone);
    zone.version++;
  };

  // Fase 2 en segundo plano
  zone.completion = Promise.all([
    fallback
      ? fallback.buildings.then(settle('edificios', (elements) => {
        const fuel = baseFuel.slice();
        zone.buildings = paintBuildings(grid, fuel, elements);
        zone.fuel = fuel;
      }))
      : hydrantsPromise.then(settle('hidrantes', (d) => {
        zone.hydrants = hydrantsOf(d.elements, box);
      })),
    roadsPromise.then(settle('red viaria', (roads) => {
      zone.graph = buildGraph(roads.elements);
    })),
  ]).then(() => {
    zone.complete = true;
  });

  if (fallback && !fallback.areas.length) {
    // Sin usos del suelo la malla no sirve: se espera a los edificios antes de dar la zona por buena
    await zone.completion;
    if (!zone.buildings.length) throw new Error('No se han podido descargar los datos de OpenStreetMap. Inténtalo de nuevo en unos minutos.');
  }
  return zone;
}

/** Vía lenta (solo si fallan las teselas): usos del suelo y edificios por Overpass. */
async function overpassFallback(grid, box, sizeKm, warnings, progress) {
  progress('osm', 'Teselas no disponibles: descargando de OpenStreetMap (Overpass)');
  const parts = tiles(box, Math.max(1, Math.ceil(sizeKm / 2.5)));
  let failed = 0;
  let done = 0;
  const buildings = Promise.all(
    parts.map((part) =>
      overpass(buildingsQuery(part))
        .catch(() => {
          failed++;
          return { elements: [] };
        })
        .finally(() => done++),
    ),
  ).then((all) => {
    if (failed) warnings.push(`Edificios incompletos: ${failed} de ${parts.length} teselas sin datos`);
    return all.flatMap((d) => d.elements);
  });
  const areas = await overpass(areasQuery(box)).then((d) => d.elements).catch((err) => {
    warnings.push('Usos del suelo no disponibles: combustible sin clasificar. ' + err.message);
    return [];
  });
  return { areas, buildings, parts: parts.length, tilesDone: () => done };
}
