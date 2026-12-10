// Usos del suelo, agua, vías principales y edificios a partir de las teselas vectoriales
// abiertas de OpenFreeMap (esquema OpenMapTiles, datos © OpenStreetMap).
//
// Es la vía rápida para preparar la zona: las teselas están servidas por una CDN y una zona
// de 10 km se descarga en un par de segundos, frente a las decenas de segundos de Overpass.
// Se guardan en disco por tesela (z/x/y), así que zonas vecinas o solapadas se reutilizan.
import { VectorTile } from '@mapbox/vector-tile';
import { PbfReader } from 'pbf';
import { gunzipSync } from 'node:zlib';
import { cacheGet, cachePut, fetchJson, fetchBuffer } from './net.js';

const TILEJSON = process.env.FU_TILEJSON || 'https://tiles.openfreemap.org/planet';
const Z = 14;
const CONCURRENCY = 16;

let template = null;
async function tileTemplate() {
  if (template) return template;
  let tj = await cacheGet('vt', TILEJSON, 1);
  if (!tj) {
    tj = await fetchJson(TILEJSON, {}, 15_000);
    await cachePut('vt', TILEJSON, tj);
  }
  template = tj.tiles[0];
  return template;
}

const lon2x = (lon) => ((lon + 180) / 360) * 2 ** Z;
const lat2y = (lat) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** Z;
};
const y2lat = (y) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** Z))) * 180) / Math.PI;
const x2lon = (x) => (x / 2 ** Z) * 360 - 180;

async function loadTile(x, y) {
  const key = `omt/${Z}/${x}/${y}`;
  let buf = await cacheGet('vt', key, 30, { binary: true });
  if (!buf) {
    const url = (await tileTemplate()).replace('{z}', Z).replace('{x}', x).replace('{y}', y);
    buf = await fetchBuffer(url, 20_000);
    // fetch descomprime la respuesta; si llegara aún comprimida se descomprime aquí
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
    await cachePut('vt', key, buf, { binary: true });
  }
  return new VectorTile(new PbfReader(buf));
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

// Traducción de las clases de OpenMapTiles a etiquetas OSM equivalentes para reutilizar
// las mismas reglas de combustible (fuels.js) que con Overpass.
const INSTITUTIONAL = new Set(['hospital', 'school', 'university', 'college', 'kindergarten', 'library', 'bus_station', 'prison']);
function landuseTags(cls) {
  if (INSTITUTIONAL.has(cls)) return { landuse: 'institutional' };
  if (cls === 'playground' || cls === 'theme_park' || cls === 'zoo') return { leisure: 'park' };
  if (cls === 'neighbourhood' || cls === 'suburb' || cls === 'quarter') return { landuse: 'residential' };
  return { landuse: cls, leisure: cls };
}
function landcoverTags(cls, sub) {
  const v = sub || cls;
  if (cls === 'wood') return { landuse: 'forest' };
  if (cls === 'rock') return { natural: 'bare_rock' };
  if (cls === 'sand') return { natural: 'sand' };
  return { landuse: v, natural: v, leisure: v };
}

function signedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += (ring[j].x - ring[i].x) * (ring[i].y + ring[j].y);
  return a;
}

/** Agrupa los anillos de un polígono MVT en polígonos [exterior, ...huecos]. */
function splitPolygons(rings) {
  const out = [];
  let cur = null;
  for (const r of rings) {
    const a = signedArea(r);
    if (a === 0) continue;
    if (a > 0 || !cur) {
      cur = [r];
      out.push(cur);
    } else cur.push(r);
  }
  return out;
}

/**
 * Descarga las teselas que cubren la malla y devuelve, en coordenadas lon/lat:
 *  - areas: [{ tags, rings }] polígonos de uso del suelo y agua
 *  - roads: [{ highway, coords }] vías principales (para pintarlas como barrera)
 *  - buildings: [{ h, ring, inner }] huellas de edificios sin duplicados entre teselas
 */
export async function loadVectorData(g, onProgress = () => {}) {
  const x0 = Math.floor(lon2x(g.west));
  const x1 = Math.floor(lon2x(g.east));
  const y0 = Math.floor(lat2y(g.north));
  const y1 = Math.floor(lat2y(g.south));
  const list = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) list.push([x, y]);

  let done = 0;
  const tiles = await pool(list, CONCURRENCY, async ([x, y]) => {
    const vt = await loadTile(x, y);
    onProgress(++done, list.length);
    return { x, y, vt };
  });

  const areas = [];
  const roads = [];
  const buildings = [];

  for (const { x, y, vt } of tiles) {
    const conv = (layer) => {
      const k = 1 / layer.extent;
      return (p) => [x2lon(x + p.x * k), y2lat(y + p.y * k)];
    };
    const each = (name, fn) => {
      const layer = vt.layers[name];
      if (!layer) return;
      const tr = conv(layer);
      for (let i = 0; i < layer.length; i++) {
        const f = layer.feature(i);
        fn(f, () => f.loadGeometry().map((ring) => ring.map(tr)));
      }
    };

    each('landcover', (f, geom) => {
      if (f.type !== 3) return;
      areas.push({ tags: landcoverTags(f.properties.class, f.properties.subclass), rings: geom() });
    });
    each('landuse', (f, geom) => {
      if (f.type !== 3) return;
      areas.push({ tags: landuseTags(f.properties.class), rings: geom() });
    });
    each('water', (f, geom) => {
      if (f.type !== 3) return;
      areas.push({ tags: f.properties.class === 'swimming_pool' ? { leisure: 'swimming_pool' } : { natural: 'water' }, rings: geom() });
    });
    each('aeroway', (f, geom) => {
      if (f.type !== 3 || !['runway', 'apron'].includes(f.properties.class)) return;
      areas.push({ tags: { aeroway: f.properties.class }, rings: geom() });
    });
    each('transportation', (f, geom) => {
      const p = f.properties;
      if (f.type !== 2 || !['motorway', 'trunk', 'primary', 'secondary'].includes(p.class)) return;
      if (p.brunnel === 'bridge' || p.brunnel === 'tunnel') return;
      const highway = p.ramp ? `${p.class}_link` : p.class;
      for (const coords of geom()) roads.push({ highway, coords });
    });
    // OpenMapTiles agrupa en un único multipolígono todos los edificios con la misma altura:
    // se separan por el sentido de giro de los anillos (área positiva = anillo exterior).
    const bl = vt.layers.building;
    if (bl) {
      const tr = conv(bl);
      for (let i = 0; i < bl.length; i++) {
        const f = bl.feature(i);
        if (f.type !== 3 || f.properties.hide_3d) continue;
        const h = Number(f.properties.render_height) - Number(f.properties.render_min_height || 0);
        for (const poly of splitPolygons(f.loadGeometry())) {
          const outer = poly[0];
          if (outer.length < 4) continue;
          let cx = 0;
          let cy = 0;
          for (const p of outer) {
            cx += p.x;
            cy += p.y;
          }
          cx /= outer.length;
          cy /= outer.length;
          // cada edificio pertenece a la tesela que contiene su centro (evita duplicados en el margen)
          if (cx < 0 || cy < 0 || cx >= bl.extent || cy >= bl.extent) continue;
          buildings.push({ h: h > 0 ? h : 0, ring: outer.map(tr), inner: poly.slice(1).map((r) => r.map(tr)) });
        }
      }
    }
  }

  return { tiles: list.length, areas, roads, buildings };
}
