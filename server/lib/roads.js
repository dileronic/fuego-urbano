// Grafo viario a partir de OSM y rutas dependientes del tiempo que evitan el fuego.
import { MinHeap } from './heap.js';
import { haversine } from './grid.js';

// Velocidad media de un vehículo de emergencia (km/h) por tipo de vía.
const SPEED = {
  motorway: 80, motorway_link: 45,
  trunk: 70, trunk_link: 40,
  primary: 50, primary_link: 35,
  secondary: 45, secondary_link: 30,
  tertiary: 40, tertiary_link: 30,
  unclassified: 30, road: 30,
  residential: 25, living_street: 12, service: 15,
};

// Vías con calzadas separadas: el sentido único se respeta siempre.
// En el resto, un vehículo con señales de emergencia puede circular en contradirección.
const STRICT_ONEWAY = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link']);

export function buildGraph(elements) {
  const index = new Map();
  const lon = [];
  const lat = [];
  const from = [];
  const to = [];
  const minutes = [];
  const meters = [];

  const nodeOf = (id, g) => {
    let k = index.get(id);
    if (k === undefined) {
      k = lon.length;
      index.set(id, k);
      lon.push(g.lon);
      lat.push(g.lat);
    }
    return k;
  };

  for (const el of elements) {
    if (el.type !== 'way' || !el.nodes || !el.geometry) continue;
    const hw = el.tags?.highway;
    const speed = SPEED[hw];
    if (!speed) continue;
    const ow = el.tags.oneway;
    const roundabout = el.tags.junction === 'roundabout';
    const strict = STRICT_ONEWAY.has(hw) || roundabout;
    const forwardOnly = strict && (ow === 'yes' || ow === '1' || ow === 'true' || roundabout || hw === 'motorway');
    const backwardOnly = strict && ow === '-1';
    for (let i = 0; i + 1 < el.nodes.length; i++) {
      const ga = el.geometry[i];
      const gb = el.geometry[i + 1];
      if (!ga || !gb) continue;
      const a = nodeOf(el.nodes[i], ga);
      const b = nodeOf(el.nodes[i + 1], gb);
      const m = haversine(ga.lon, ga.lat, gb.lon, gb.lat);
      const min = (m / 1000 / speed) * 60;
      if (!backwardOnly) {
        from.push(a); to.push(b); minutes.push(min); meters.push(m);
      }
      if (!forwardOnly) {
        from.push(b); to.push(a); minutes.push(min); meters.push(m);
      }
    }
  }

  // Adyacencia compacta (CSR)
  const n = lon.length;
  const start = new Int32Array(n + 1);
  for (const f of from) start[f + 1]++;
  for (let i = 0; i < n; i++) start[i + 1] += start[i];
  const fill = start.slice(0, n);
  const adjTo = new Int32Array(from.length);
  const adjMin = new Float32Array(from.length);
  const adjM = new Float32Array(from.length);
  for (let e = 0; e < from.length; e++) {
    const p = fill[from[e]]++;
    adjTo[p] = to[e];
    adjMin[p] = minutes[e];
    adjM[p] = meters[e];
  }
  return {
    n,
    lon: Float64Array.from(lon),
    lat: Float64Array.from(lat),
    start,
    adjTo,
    adjMin,
    adjM,
  };
}

/** Nodo del grafo más cercano a un punto (con componente conexa razonable). */
export function nearestNode(G, lon, lat, predicate = null) {
  let best = -1;
  let bestD = Infinity;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  for (let i = 0; i < G.n; i++) {
    if (G.start[i + 1] - G.start[i] === 0) continue;
    if (predicate && !predicate(i)) continue;
    const dx = (G.lon[i] - lon) * cosLat;
    const dy = G.lat[i] - lat;
    const d = dx * dx + dy * dy;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/**
 * Dijkstra dependiente del tiempo.
 * @param {object} G grafo
 * @param {number} src nodo origen
 * @param {number} t0 minuto de salida
 * @param {(node:number, t:number)=>boolean} blocked nodo intransitable al llegar en t
 * @param {(node:number, t:number)=>boolean} isTarget condición de llegada
 * @param {number} maxT tiempo máximo de búsqueda
 */
export function timeDijkstra(G, src, t0, { blocked, isTarget, maxT = 240 }) {
  const time = new Float64Array(G.n).fill(Infinity);
  const prev = new Int32Array(G.n).fill(-1);
  const heap = new MinHeap(4096);
  time[src] = t0;
  heap.push(t0, src);
  while (heap.size) {
    const u = heap.pop();
    const t = heap.lastKey;
    if (t > time[u]) continue;
    if (t - t0 > maxT) break;
    if (isTarget(u, t)) return { target: u, time: t, prev };
    for (let p = G.start[u]; p < G.start[u + 1]; p++) {
      const v = G.adjTo[p];
      const tv = t + G.adjMin[p];
      if (tv >= time[v]) continue;
      if (blocked(v, tv)) continue;
      time[v] = tv;
      prev[v] = u;
      heap.push(tv, v);
    }
  }
  return null;
}

export function pathCoords(G, prev, target) {
  const nodes = [];
  for (let v = target; v !== -1; v = prev[v]) nodes.push(v);
  nodes.reverse();
  let meters = 0;
  for (let i = 1; i < nodes.length; i++) {
    meters += haversine(G.lon[nodes[i - 1]], G.lat[nodes[i - 1]], G.lon[nodes[i]], G.lat[nodes[i]]);
  }
  return {
    coords: nodes.map((v) => [+G.lon[v].toFixed(6), +G.lat[v].toFixed(6)]),
    meters,
  };
}
