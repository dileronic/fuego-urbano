// Malla regular en coordenadas geográficas (celdas de tamaño métrico aproximado)
// y utilidades de rasterizado de polígonos y líneas.

const M_PER_DEG_LAT = 111_320;

export function makeGrid(lat, lon, sizeKm, cellM) {
  const n = Math.max(40, Math.round((sizeKm * 1000) / cellM));
  const dLat = cellM / M_PER_DEG_LAT;
  const dLon = cellM / (M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180));
  const north = lat + (n / 2) * dLat;
  const west = lon - (n / 2) * dLon;
  return {
    rows: n,
    cols: n,
    cellM,
    dLat,
    dLon,
    north,
    west,
    south: north - n * dLat,
    east: west + n * dLon,
    lat,
    lon,
  };
}

/** Coordenadas de celda continuas (x = columna, y = fila) para un lon/lat. */
export const toXY = (g, lon, lat) => [(lon - g.west) / g.dLon, (g.north - lat) / g.dLat];
export const toLonLat = (g, x, y) => [g.west + x * g.dLon, g.north - y * g.dLat];

export function cellIndex(g, lon, lat) {
  const [x, y] = toXY(g, lon, lat);
  const c = Math.floor(x);
  const r = Math.floor(y);
  if (r < 0 || c < 0 || r >= g.rows || c >= g.cols) return -1;
  return r * g.cols + c;
}

export function expandBbox(b, meters) {
  const dLat = meters / M_PER_DEG_LAT;
  const dLon = meters / (M_PER_DEG_LAT * Math.cos(((b.north + b.south) / 2) * (Math.PI / 180)));
  return { south: b.south - dLat, north: b.north + dLat, west: b.west - dLon, east: b.east + dLon };
}

export function haversine(lon1, lat1, lon2, lat2) {
  const R = 6_371_000;
  const toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR;
  const dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Rellena con `value` las celdas cuyo centro cae dentro del polígono (regla par-impar,
 * así los anillos interiores quedan como huecos). `rings` en coordenadas de celda.
 */
export function fillRings(g, arr, rings, value) {
  let minY = Infinity;
  let maxY = -Infinity;
  for (const ring of rings) {
    for (const [, y] of ring) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const r0 = Math.max(0, Math.floor(minY - 0.5));
  const r1 = Math.min(g.rows - 1, Math.ceil(maxY - 0.5));
  const xs = [];
  for (let r = r0; r <= r1; r++) {
    const yc = r + 0.5;
    xs.length = 0;
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if (yi > yc !== yj > yc) xs.push(xi + ((yc - yi) / (yj - yi)) * (xj - xi));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil(xs[k] - 0.5));
      const c1 = Math.min(g.cols - 1, Math.floor(xs[k + 1] - 0.5));
      const base = r * g.cols;
      for (let c = c0; c <= c1; c++) arr[base + c] = value;
    }
  }
}

/** Marca las celdas a menos de `radiusCells` de la polilínea (en coordenadas de celda). */
export function strokeLine(g, arr, pts, radiusCells, value) {
  const rad = Math.max(0.5, radiusCells);
  const r2 = rad * rad;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    const minC = Math.max(0, Math.floor(Math.min(x0, x1) - rad));
    const maxC = Math.min(g.cols - 1, Math.ceil(Math.max(x0, x1) + rad));
    const minR = Math.max(0, Math.floor(Math.min(y0, y1) - rad));
    const maxR = Math.min(g.rows - 1, Math.ceil(Math.max(y0, y1) + rad));
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len2 = dx * dx + dy * dy || 1e-9;
    for (let r = minR; r <= maxR; r++) {
      const yc = r + 0.5;
      for (let c = minC; c <= maxC; c++) {
        const xc = c + 0.5;
        let t = ((xc - x0) * dx + (yc - y0) * dy) / len2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = x0 + t * dx - xc;
        const ey = y0 + t * dy - yc;
        if (ex * ex + ey * ey <= r2) arr[r * g.cols + c] = value;
      }
    }
  }
}

/** Une segmentos de vía (miembros de una relación) en anillos cerrados. */
export function assembleRings(segments) {
  const pending = segments.filter((s) => s.length >= 2).map((s) => s.slice());
  const rings = [];
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
  while (pending.length) {
    let ring = pending.shift();
    let guard = 0;
    while (!same(ring[0], ring[ring.length - 1]) && guard++ < 10_000) {
      const end = ring[ring.length - 1];
      const idx = pending.findIndex((s) => same(s[0], end) || same(s[s.length - 1], end));
      if (idx < 0) break;
      const seg = pending.splice(idx, 1)[0];
      ring = ring.concat(same(seg[0], end) ? seg.slice(1) : seg.reverse().slice(1));
    }
    if (ring.length >= 4) rings.push(ring);
  }
  return rings;
}

/** Mínimo en una ventana cuadrada de radio `rad` (filtro separable). */
export function minFilter(g, src, rad) {
  const { rows, cols } = g;
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  for (let r = 0; r < rows; r++) {
    const base = r * cols;
    for (let c = 0; c < cols; c++) {
      let m = Infinity;
      const a = Math.max(0, c - rad);
      const b = Math.min(cols - 1, c + rad);
      for (let k = a; k <= b; k++) if (src[base + k] < m) m = src[base + k];
      tmp[base + c] = m;
    }
  }
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      let m = Infinity;
      const a = Math.max(0, r - rad);
      const b = Math.min(rows - 1, r + rad);
      for (let k = a; k <= b; k++) if (tmp[k * cols + c] < m) m = tmp[k * cols + c];
      out[r * cols + c] = m;
    }
  }
  return out;
}
