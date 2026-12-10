// Texturas procedurales del estilo "maqueta de papel": suelo moteado, mosaico urbano,
// césped y arbolado. Se generan en un canvas al arrancar (sin descargas).

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Ruido de valor periódico (la textura se repite sin costuras). */
function valueNoise(size, cells, seed) {
  const r = rng(seed);
  const g = Array.from({ length: cells * cells }, r);
  const at = (x, y) => g[((y + cells) % cells) * cells + ((x + cells) % cells)];
  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = (x / size) * cells;
      const fy = (y / size) * cells;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const sx = (fx - x0) ** 2 * (3 - 2 * (fx - x0));
      const sy = (fy - y0) ** 2 * (3 - 2 * (fy - y0));
      const a = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * sx;
      const b = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * sx;
      out[y * size + x] = a + (b - a) * sy;
    }
  }
  return out;
}

function fbm(size, seed, octaves = [[4, 0.5], [8, 0.3], [16, 0.2]]) {
  const out = new Float32Array(size * size);
  octaves.forEach(([cells, w], k) => {
    const n = valueNoise(size, cells, seed + k * 101);
    for (let i = 0; i < out.length; i++) out[i] += n[i] * w;
  });
  return out;
}

const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

function fromField(size, field, ramp, grain = 6, seed = 1) {
  const r = rng(seed);
  const data = new Uint8ClampedArray(size * size * 4);
  const stops = ramp.map(([t, c]) => [t, hex(c)]);
  for (let i = 0; i < size * size; i++) {
    const v = field[i];
    let k = 0;
    while (k < stops.length - 2 && v > stops[k + 1][0]) k++;
    const [t0, c0] = stops[k];
    const [t1, c1] = stops[k + 1];
    const c = mix(c0, c1, Math.min(1, Math.max(0, (v - t0) / (t1 - t0))));
    const g = (r() - 0.5) * grain;
    data[i * 4] = c[0] + g;
    data[i * 4 + 1] = c[1] + g;
    data[i * 4 + 2] = c[2] + g;
    data[i * 4 + 3] = 255;
  }
  return { width: size, height: size, data };
}

/** Mosaico de manzanas: rectángulos pequeños de tonos crema, ocre y gris con juntas. */
function cityMosaic(size = 96, seed = 7) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const x = c.getContext('2d');
  const r = rng(seed);
  x.fillStyle = '#b9b2a3';
  x.fillRect(0, 0, size, size);
  const tones = ['#e9e1d1', '#ded3bf', '#d3c4aa', '#cdbba0', '#c8ab8f', '#bfc1c0', '#e4dccb', '#d8c7ad', '#c9b49b', '#d9d4ca'];
  const step = 8;
  for (let gy = 0; gy < size; gy += step) {
    for (let gx = 0; gx < size; gx += step) {
      // cada celda de la retícula se parte en 1-3 edificios
      const parts = 1 + Math.floor(r() * 3);
      let ox = gx + 1;
      for (let p = 0; p < parts; p++) {
        const w = p === parts - 1 ? gx + step - 1 - ox : Math.max(2, Math.floor((step - 2) / parts + (r() - 0.5) * 2));
        const h = step - 2 - Math.floor(r() * 2);
        x.fillStyle = tones[Math.floor(r() * tones.length)];
        x.fillRect(ox, gy + 1, w, h);
        x.fillStyle = 'rgba(80,70,60,0.18)';
        x.fillRect(ox, gy + 1 + h - 1, w, 1);
        ox += w + 1;
      }
    }
  }
  const img = x.getImageData(0, 0, size, size);
  return { width: size, height: size, data: img.data };
}

export function addTextures(map) {
  const add = (name, img) => {
    if (!map.hasImage(name)) map.addImage(name, img, { pixelRatio: 2 });
  };
  // Suelo rural: arena pálida con manchas verdosas, como el fondo del vídeo
  add('tx-paper', fromField(256, fbm(256, 11, [[3, 0.45], [6, 0.3], [12, 0.15], [24, 0.1]]), [
    [0.25, '#e8dcbc'],
    [0.5, '#e2d6b2'],
    [0.62, '#d8d6a8'],
    [0.75, '#c9cf98'],
  ], 7, 3));
  add('tx-farm', fromField(256, fbm(256, 23), [[0.3, '#e6d7ae'], [0.6, '#dccd9f'], [0.8, '#cfc98f']], 6, 5));
  add('tx-grass', fromField(256, fbm(256, 31, [[3, 0.45], [8, 0.3], [32, 0.25]]), [[0.3, '#8fba72'], [0.55, '#7dad63'], [0.8, '#6a9c53']], 9, 9));
  // arbolado: copas moteadas, con claros más amarillentos
  add('tx-wood', fromField(256, fbm(256, 41, [[3, 0.35], [10, 0.3], [40, 0.35]]), [[0.25, '#3f7436'], [0.45, '#548a46'], [0.62, '#679a52'], [0.8, '#8aae66']], 12, 13));
  add('tx-scrub', fromField(128, fbm(128, 53), [[0.3, '#b9bf86'], [0.6, '#a9b479'], [0.85, '#99a86c']], 8, 17));
  add('tx-city', cityMosaic(96, 7));
}
