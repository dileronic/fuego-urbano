// Motor de propagación: autómata celular de tiempo continuo.
//
// Cada celda tiene un combustible con una velocidad de propagación de referencia.
// La velocidad efectiva entre dos celdas depende de la dirección del avance respecto
// al viento, de la pendiente y de la humedad/temperatura. El tiempo de llegada del
// fuego a cada celda se obtiene como camino mínimo (Dijkstra) sobre una vecindad de
// 16 celdas, lo que equivale a un autómata celular con reloj continuo y evita el
// sesgo octogonal de las vecindades de 8.
import { MinHeap } from './heap.js';
import { FUELS } from './fuels.js';

const ROS = Float32Array.from(FUELS.map((f) => f.ros));

// Vecindad: [dc, dr, celdas intermedias atravesadas]
const NEIGHBOURS = [];
for (const [dc, dr] of [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
  [1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1],
]) {
  let mids = [];
  if (Math.abs(dc) === 2) mids = [[Math.sign(dc), 0], [Math.sign(dc), dr]];
  else if (Math.abs(dr) === 2) mids = [[0, Math.sign(dr)], [dc, Math.sign(dr)]];
  const diag = Math.abs(dc) === 1 && Math.abs(dr) === 1;
  NEIGHBOURS.push({
    dc,
    dr,
    dist: Math.hypot(dc, dr),
    // rumbo hacia el que avanza el fuego (grados desde el norte, sentido horario)
    bearing: (Math.atan2(dc, -dr) * 180) / Math.PI,
    mids,
    diag,
  });
}

/** Factor de humedad y temperatura (1 a HR 30 % y 25 °C). */
export function moistureFactor(rh, temp) {
  const f = Math.exp(-0.03 * (rh - 30)) * (1 + 0.015 * (temp - 25));
  return Math.min(2.5, Math.max(0.12, f));
}

/** Factor de viento para un avance con rumbo `bearing`. */
export function windFactor(windKmh, windFromDeg, bearing) {
  const to = (windFromDeg + 180) % 360;
  const delta = ((bearing - to) * Math.PI) / 180;
  const u = Math.min(80, Math.max(0, windKmh));
  return Math.min(20, Math.exp(0.055 * u * Math.cos(delta)));
}

/** Factor de pendiente: favorece el avance ladera arriba. */
export function slopeFactor(dz, distM) {
  const deg = (Math.atan2(dz, distM) * 180) / Math.PI;
  return Math.min(5, Math.max(0.3, Math.exp(0.05 * deg)));
}

/**
 * @param {object} p
 * @param {object} p.grid
 * @param {Uint8Array} p.fuel  combustible por celda (ya con cortafuegos)
 * @param {Float32Array} p.elev elevación por celda
 * @param {Array<number|{cell:number,t:number}>} p.ignitions celdas que arden desde el
 *   minuto 0, o semillas { cell, t } que se encienden en el minuto t (estructural, pavesas)
 * @param {{windSpeed:number, windDir:number, rh:number, temp:number}} p.weather
 * @param {Array<{windSpeed:number, windDir:number, rh:number, temp:number}>} [p.weatherSeries]
 *   meteorología horaria (índice 0 = minuto 0). Si se da, sustituye a `weather` y el viento y
 *   la humedad cambian a lo largo de la simulación (Dijkstra dependiente del tiempo).
 * @param {number} p.horizon minutos a simular
 * @returns {Float32Array} minuto de llegada del fuego (Infinity si no llega)
 */
export function propagate({ grid, fuel, elev, ignitions, weather, weatherSeries, horizon }) {
  const { rows, cols, cellM } = grid;
  const n = rows * cols;
  const hours = weatherSeries?.length ? weatherSeries : [weather];

  // Inversa de la velocidad base de cada celda (min/m) sin meteorología; Infinity = no combustible.
  const inv = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = ROS[fuel[i]];
    inv[i] = r > 0 ? 1 / r : Infinity;
  }

  // Por cada hora: factor de humedad y factor de viento de cada dirección de la vecindad
  // (iguales en toda la malla).
  const fmH = hours.map((w) => moistureFactor(w.rh, w.temp));
  const wfH = hours.map((w) => NEIGHBOURS.map((nb) => windFactor(w.windSpeed, w.windDir, nb.bearing)));
  const lastH = hours.length - 1;

  const arrival = new Float64Array(n).fill(Infinity);
  const done = new Uint8Array(n);
  const heap = new MinHeap(n);
  for (const seed of ignitions) {
    const i = typeof seed === 'number' ? seed : seed.cell;
    const t0 = typeof seed === 'number' ? 0 : seed.t;
    if (i < 0 || i >= n || inv[i] === Infinity || !(t0 < arrival[i])) continue;
    arrival[i] = t0;
    heap.push(t0, i);
  }

  while (heap.size) {
    const i = heap.pop();
    const t = heap.lastKey;
    if (done[i] || t > arrival[i]) continue;
    done[i] = 1;
    if (t > horizon) break;
    const r = (i / cols) | 0;
    const c = i - r * cols;
    // la meteorología que se aplica es la de la hora en que la celda empieza a arder
    const h = Math.min(lastH, Math.floor(t / 60));
    const wf = wfH[h];
    const fm = fmH[h];
    for (let k = 0; k < NEIGHBOURS.length; k++) {
      const nb = NEIGHBOURS[k];
      const rr = r + nb.dr;
      const cc = c + nb.dc;
      if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
      const j = rr * cols + cc;
      if (done[j] || inv[j] === Infinity) continue;

      // Barreras: el fuego no "salta" en diagonal entre dos celdas no combustibles
      // ni atraviesa una celda intermedia no combustible en los saltos largos.
      let sumInv = inv[i] + inv[j];
      let count = 2;
      if (nb.diag) {
        if (inv[r * cols + cc] === Infinity && inv[rr * cols + c] === Infinity) continue;
      } else if (nb.mids.length) {
        let blocked = false;
        for (const [mc, mr] of nb.mids) {
          const m = (r + mr) * cols + (c + mc);
          if (inv[m] === Infinity) {
            blocked = true;
            break;
          }
          sumInv += inv[m];
          count++;
        }
        if (blocked) continue;
      }

      const distM = nb.dist * cellM;
      const factor = fm * wf[k] * slopeFactor(elev[j] - elev[i], distM);
      const tt = t + (distM * (sumInv / count)) / factor;
      if (tt < arrival[j]) {
        arrival[j] = tt;
        heap.push(tt, j);
      }
    }
  }
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = arrival[i] > horizon ? Infinity : arrival[i];
  return out;
}
