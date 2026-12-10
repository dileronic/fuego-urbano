// Elevación a partir de teselas abiertas Terrarium (AWS Open Data, derivadas de SRTM/3DEP/…).
import { PNG } from 'pngjs';
import { cacheGet, cachePut, fetchBuffer } from './net.js';

const Z = 13;
const TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

const lon2x = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const lat2y = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};

async function tile(x, y) {
  const url = TILE_URL.replace('{z}', Z).replace('{x}', x).replace('{y}', y);
  let buf = await cacheGet('terrain', url, 365, { binary: true });
  if (!buf) {
    buf = await fetchBuffer(url, 30_000);
    await cachePut('terrain', url, buf, { binary: true });
  }
  const png = PNG.sync.read(buf);
  const h = new Float32Array(256 * 256);
  for (let i = 0; i < 256 * 256; i++) {
    const o = i * 4;
    h[i] = png.data[o] * 256 + png.data[o + 1] + png.data[o + 2] / 256 - 32768;
  }
  return h;
}

/** Devuelve la elevación (m) del centro de cada celda de la malla. */
export async function sampleElevation(g) {
  const x0 = Math.floor(lon2x(g.west, Z));
  const x1 = Math.floor(lon2x(g.east, Z));
  const y0 = Math.floor(lat2y(g.north, Z));
  const y1 = Math.floor(lat2y(g.south, Z));
  const tiles = new Map();
  const jobs = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      jobs.push(tile(x, y).then((t) => tiles.set(`${x}/${y}`, t)));
    }
  }
  await Promise.all(jobs);

  const px = (gx, gy) => {
    const tx = Math.floor(gx / 256);
    const ty = Math.floor(gy / 256);
    const t = tiles.get(`${tx}/${ty}`);
    if (!t) return 0;
    const ix = Math.min(255, Math.max(0, gx - tx * 256));
    const iy = Math.min(255, Math.max(0, gy - ty * 256));
    return t[iy * 256 + ix];
  };

  const out = new Float32Array(g.rows * g.cols);
  for (let r = 0; r < g.rows; r++) {
    const lat = g.north - (r + 0.5) * g.dLat;
    const fy = lat2y(lat, Z) * 256 - 0.5;
    for (let c = 0; c < g.cols; c++) {
      const lon = g.west + (c + 0.5) * g.dLon;
      const fx = lon2x(lon, Z) * 256 - 0.5;
      const ix = Math.floor(fx);
      const iy = Math.floor(fy);
      const ax = fx - ix;
      const ay = fy - iy;
      out[r * g.cols + c] =
        px(ix, iy) * (1 - ax) * (1 - ay) +
        px(ix + 1, iy) * ax * (1 - ay) +
        px(ix, iy + 1) * (1 - ax) * ay +
        px(ix + 1, iy + 1) * ax * ay;
    }
  }
  return out;
}
