import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import 'maplibre-gl/dist/maplibre-gl.css';
import './styles.css';

import * as maplibregl from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { api, decodeU16, decodeU8, decodeI16 } from './api.js';
import { sceneStyle, BLOCK_TONES } from './scene-style.js';
import { addTextures } from './textures.js';
import { FireGround } from './fire-ground.js';
import { FlameLayer, zoneSprites } from './flames.js';
import { CameraDirector } from './camera.js';
import { createCompass, cardinal, cardinalName, drawAreaChart, drawSpark, interp } from './widgets.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const EMPTY = { type: 'FeatureCollection', features: [] };
const fmt = (v, d = 0) => Number(v).toLocaleString('es-ES', { minimumFractionDigits: d, maximumFractionDigits: d });
const pad3 = (n) => String(Math.floor(n)).padStart(3, '0');
const EXAG = 1.2; // exageración del relieve 3D
const LABEL_LAYERS = ['lbl-street', 'lbl-suburb', 'lbl-town'];
const SCENE_FILLS = ['lc-farm', 'lc-scrub', 'lc-grass', 'lc-wood', 'lc-sand', 'hillshade', 'lu-city', 'lu-industrial', 'lu-civic', 'park', 'park-soft', 'road-minor', 'road-mid', 'road-major', 'rail', 'water', 'water-edge'];

// ---------------------------------------------------------------- estado
const S = {
  tool: null,
  ignitions: [],
  firebreaks: [],
  draft: null,
  hover: null,
  zone: null,
  zoneBusy: false,
  zoneCenter: null,
  weather: { windSpeed: 20, windDir: 270, rh: 25, temp: 32 },
  weatherSource: 'default',
  horizon: 180,
  sim: null,
  simStale: false,
  t: 0,
  playing: false,
  speed: 5,
  alarm: null,
  fuels: [],
  buildings: null,
  bFlames: null,
  Z: null, // posiciones precalculadas de las celdas de la zona (llamas)
  terrain: true,
  seq: 1,
  isoMarkers: [],
  routeMarkers: [],
};

// ---------------------------------------------------------------- mapa
maplibregl.setWorkerUrl(workerUrl);
const map = new maplibregl.Map({
  container: 'map',
  style: sceneStyle(),
  center: [-3.74, 40.43],
  zoom: 9.6,
  pitch: 38,
  bearing: -12,
  maxPitch: 78,
  attributionControl: { compact: true },
  fadeDuration: 0,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-right');
map.on('styleimagemissing', (e) => {
  if (e.id.startsWith('tx-')) addTextures(map);
});

const fire = new FireGround(map);
const flames = new FlameLayer();
const camera = new CameraDirector(map, (on) => $('#btn-follow').setAttribute('aria-pressed', String(on)));

function icon(draw, size = 22) {
  const c = document.createElement('canvas');
  const r = 2;
  c.width = c.height = size * r;
  const ctx = c.getContext('2d');
  ctx.scale(r, r);
  draw(ctx, size);
  return { width: size * r, height: size * r, data: ctx.getImageData(0, 0, size * r, size * r).data, pixelRatio: r };
}

map.on('load', async () => {
  map.setTerrain({ source: 'dem', exaggeration: EXAG });
  const addIcon = (name, img) => map.addImage(name, { width: img.width, height: img.height, data: img.data }, { pixelRatio: img.pixelRatio });
  addIcon('ic-station', icon((x, s) => {
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, s, s);
    x.fillStyle = '#c62828'; x.fillRect(1.5, 1.5, s - 3, s - 3);
    x.fillStyle = '#ffffff';
    x.beginPath(); x.moveTo(5, 11); x.lineTo(11, 5); x.lineTo(17, 11); x.lineTo(17, 17); x.lineTo(5, 17); x.closePath(); x.fill();
    x.fillStyle = '#c62828'; x.fillRect(9, 12, 4, 5);
  }));
  const diamond = (fill, cross) => icon((x, s) => {
    x.translate(s / 2, s / 2); x.rotate(Math.PI / 4);
    x.fillStyle = '#ffffff'; x.fillRect(-5.5, -5.5, 11, 11);
    x.fillStyle = fill; x.fillRect(-4, -4, 8, 8);
    if (cross) { x.fillStyle = '#ffffff'; x.fillRect(-4, -1, 8, 2); }
  }, 16);
  addIcon('ic-hyd', diamond('#0284c7', false));
  addIcon('ic-hyd-off', diamond('#c62828', true));

  for (const id of ['cam', 'zone', 'real', 'iso', 'buildings', 'fb', 'fb-draft', 'disp', 'evac', 'stations', 'hydrants']) {
    map.addSource(id, { type: 'geojson', data: EMPTY });
  }
  const below = 'lbl-street';
  map.addLayer({ id: 'cam-mask', type: 'fill', source: 'cam', filter: ['==', ['get', 'role'], 'mask'], paint: { 'fill-color': '#efe9da', 'fill-opacity': 0.55 } }, 'blocks');
  map.addLayer({ id: 'cam-line', type: 'line', source: 'cam', filter: ['==', ['get', 'role'], 'line'], paint: { 'line-color': '#0b2d52', 'line-width': 1.4, 'line-dasharray': [4, 2], 'line-opacity': 0.7 } }, 'blocks');
  // edificios propios de la zona (con estado del fuego); tapan a los del mapa base
  map.addLayer({
    id: 'zb', type: 'fill-extrusion', source: 'buildings', minzoom: 12,
    paint: {
      'fill-extrusion-color': toneExpr(),
      'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], 12, 0, 13.5, ['get', 'h']],
      'fill-extrusion-opacity': 1,
      'fill-extrusion-vertical-gradient': true,
    },
  }, 'boundary');
  map.addLayer(flames, 'boundary');
  // perímetro real del incendio (EFFIS) para comparar con la simulación
  map.addLayer({ id: 'real-fill', type: 'fill', source: 'real', paint: { 'fill-color': '#7f1d1d', 'fill-opacity': 0.07 } }, below);
  map.addLayer({ id: 'real-case', type: 'line', source: 'real', paint: { 'line-color': '#ffffff', 'line-width': 4, 'line-opacity': 0.8 } }, below);
  map.addLayer({ id: 'real-line', type: 'line', source: 'real', paint: { 'line-color': '#7f1d1d', 'line-width': 2, 'line-dasharray': [3, 2] } }, below);
  map.addLayer({ id: 'zone', type: 'line', source: 'zone', paint: { 'line-color': '#0b2d52', 'line-width': 1.6, 'line-dasharray': [5, 3], 'line-opacity': 0.75 } }, below);
  map.addLayer({
    id: 'iso', type: 'line', source: 'iso',
    paint: { 'line-color': '#6b3a14', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.6, 16, 1.2], 'line-dasharray': [2, 3], 'line-opacity': 0.45 },
  }, below);
  map.addLayer({ id: 'fb-case', type: 'line', source: 'fb', paint: { 'line-color': '#ffffff', 'line-width': 8 } }, below);
  map.addLayer({ id: 'fb', type: 'line', source: 'fb', paint: { 'line-color': '#1f2937', 'line-width': 4.5, 'line-dasharray': [1.2, 0.8] } }, below);
  map.addLayer({ id: 'fb-draft', type: 'line', source: 'fb-draft', paint: { 'line-color': '#1f2937', 'line-width': 2, 'line-dasharray': [2, 2] } }, below);
  map.addLayer({ id: 'evac', type: 'line', source: 'evac', layout: { 'line-join': 'round' }, paint: { 'line-color': '#0a8754', 'line-width': ['case', ['boolean', ['feature-state', 'hi'], false], 6, 3.5], 'line-dasharray': [2, 1.2] } }, below);
  map.addLayer({ id: 'disp-case', type: 'line', source: 'disp', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': ['case', ['boolean', ['feature-state', 'hi'], false], 10, 7] } }, below);
  map.addLayer({ id: 'disp', type: 'line', source: 'disp', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['case', ['==', ['get', 'rank'], 1], '#0b5cad', '#4f86c6'], 'line-width': ['case', ['boolean', ['feature-state', 'hi'], false], 6, 4] } }, below);
  map.addLayer({ id: 'hydrants', type: 'symbol', source: 'hydrants', minzoom: 14, layout: { 'icon-image': 'ic-hyd', 'icon-allow-overlap': true } });
  map.addLayer({ id: 'stations', type: 'symbol', source: 'stations', minzoom: 11, layout: { 'icon-image': 'ic-station', 'icon-allow-overlap': true, 'icon-size': ['interpolate', ['linear'], ['zoom'], 11, 0.75, 15, 1] } });

  for (const id of ['stations', 'hydrants']) {
    map.on('mouseenter', id, () => { if (!S.tool) map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', id, () => { if (!S.tool) map.getCanvas().style.cursor = ''; });
  }
  map.on('click', 'stations', (e) => {
    if (S.tool) return;
    const p = e.features[0].properties;
    popup(e.lngLat, 'Parque de bomberos', p.name, [p.operator, p.address].filter(Boolean).join(' · '));
  });
  map.on('click', 'hydrants', (e) => {
    if (S.tool) return;
    const p = e.features[0].properties;
    const label = { fire_hydrant: 'Hidrante', water_tank: 'Depósito de agua', suction_point: 'Punto de aspiración', fire_water_pond: 'Balsa' }[p.kind] || p.kind;
    popup(e.lngLat, 'Recurso hídrico', label + (p.ref ? ` ${p.ref}` : ''), p.ta >= 0 ? `Alcanzado por el fuego en T+${pad3(p.ta)}` : 'Fuera del alcance del fuego');
  });

  try {
    const meta = await api.meta();
    S.fuels = meta.fuels;
    buildFuelLegend();
  } catch (e) {
    toast(e.message, true);
  }
  api.boundary().then(setBoundary).catch(() => {});
  api.stations().then((fc) => map.getSource('stations').setData(fc)).catch(() => {});
  if (new URLSearchParams(location.search).has('ejemplo')) setTimeout(() => loadExample(), 300);
  requestAnimationFrame(loop);
});

function toneExpr(tt = null) {
  const tone = ['match', ['get', 'tone'], ...BLOCK_TONES.slice(0, 7).flatMap((c, i) => [i, c]), BLOCK_TONES[7]];
  if (tt == null) return tone;
  return [
    'case',
    ['<', ['get', 'ta'], 0], tone,
    ['<=', ['get', 'ta'], tt - 25], '#3d332c',
    ['<=', ['get', 'ta'], tt - 9], '#5e3424',
    ['<=', ['get', 'ta'], tt], '#e0601c',
    tone,
  ];
}

function popup(lngLat, title, name, meta) {
  const div = document.createElement('div');
  div.innerHTML = '<div class="pop-t"></div><div class="pop-n"></div><div class="pop-m"></div>';
  div.children[0].textContent = title;
  div.children[1].textContent = name;
  div.children[2].textContent = meta || '';
  new maplibregl.Popup({ closeButton: true, maxWidth: '280px' }).setLngLat(lngLat).setDOMContent(div).addTo(map);
}

function setBoundary(feature) {
  const g = feature.geometry;
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  const world = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];
  map.getSource('cam').setData({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { role: 'mask' }, geometry: { type: 'Polygon', coordinates: [world, ...polys.map((p) => p[0])] } },
      { type: 'Feature', properties: { role: 'line' }, geometry: { type: 'MultiLineString', coordinates: polys.flatMap((p) => p) } },
    ],
  });
  S.camPolys = polys;
}

function insideCam(lon, lat) {
  if (!S.camPolys) return true;
  const inRing = (ring) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  return S.camPolys.some((p) => inRing(p[0]) && !p.slice(1).some(inRing));
}

// ---------------------------------------------------------------- utilidades de interfaz
function setStatus(id, text, cls = '', title = '') {
  const e = document.getElementById(id);
  e.textContent = text;
  e.className = cls;
  e.title = title;
}

let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'g toast' + (err ? ' err' : '');
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), err ? 7000 : 4200);
}

function buildFuelLegend() {
  const box = $('#fuel-legend');
  box.innerHTML = '';
  for (const f of S.fuels) {
    const d = document.createElement('div');
    d.innerHTML = `<i style="background:${f.color}"></i><span></span>`;
    d.querySelector('span').textContent = f.name;
    box.appendChild(d);
  }
}


function updateStartHint() {
  $('#start-hint').hidden = !!(S.ignitions.length || S.sim || S.zoneBusy);
}

// Pestañas del panel de resultados
function selectTab(id) {
  for (const b of $$('.tabs [role="tab"]')) {
    const on = b.id === id;
    b.setAttribute('aria-selected', String(on));
    $('#' + b.getAttribute('aria-controls')).hidden = !on;
    if (on) b.querySelector('.dot')?.remove();
  }
}
for (const b of $$('.tabs [role="tab"]')) b.addEventListener('click', () => selectTab(b.id));
function flagTab(id) {
  const b = $('#' + id);
  if (b.getAttribute('aria-selected') === 'true' || b.querySelector('.dot')) return;
  const d = document.createElement('i');
  d.className = 'dot';
  b.appendChild(d);
}

// Ocultar paneles (vista limpia)
function toggleClean(force) {
  const on = force ?? !document.body.classList.contains('clean');
  document.body.classList.toggle('clean', on);
  $('#btn-show').hidden = !on;
}
$('#btn-hide').addEventListener('click', () => toggleClean(true));
$('#btn-show').addEventListener('click', () => toggleClean(false));

// Capas (desplegable)
const layersBtn = $('#btn-layers');
layersBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = $('#layers').hidden;
  $('#layers').hidden = !open;
  layersBtn.setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (!$('#layers').hidden && !e.target.closest('.vb-pop')) {
    $('#layers').hidden = true;
    layersBtn.setAttribute('aria-expanded', 'false');
  }
});

// ---------------------------------------------------------------- herramientas
const HINTS = {
  ignition: 'Pulsa en el mapa para colocar un foco. Puedes arrastrarlo después.',
  firebreak: 'Pulsa para añadir vértices. Doble clic o Intro para terminar, Esc para cancelar.',
  zone: 'Pulsa en el mapa para centrar ahí la zona de trabajo.',
  null: 'Elige <b>Foco</b> y pulsa en el mapa. El primer foco prepara la zona de trabajo.',
};

function setTool(tool) {
  if (S.tool === 'firebreak' && tool !== 'firebreak') finishFirebreak(false);
  S.tool = S.tool === tool ? null : tool;
  for (const b of $$('.tool')) b.setAttribute('aria-pressed', String(b.dataset.tool === S.tool));
  const c = map.getContainer();
  c.className = c.className.replace(/\btool-\S+/g, '').trim();
  if (S.tool) c.classList.add('tool-' + S.tool);
  $('#tool-hint').innerHTML = HINTS[S.tool];
  if (S.tool === 'firebreak') map.doubleClickZoom.disable();
  else map.doubleClickZoom.enable();
}
for (const b of $$('.tool')) b.addEventListener('click', () => setTool(b.dataset.tool));

function inZone(lon, lat) {
  const g = S.zone?.grid;
  return g && lon > g.west && lon < g.east && lat > g.south && lat < g.north;
}

map.on('click', (e) => {
  const { lng: lon, lat } = e.lngLat;
  if (S.tool === 'ignition') {
    if (!insideCam(lon, lat)) return toast('El foco debe estar dentro de la Comunidad de Madrid.', true);
    if (!S.zone && !S.zoneBusy) {
      addIgnition(lon, lat);
      prepareZone(lon, lat);
    } else if (S.zoneBusy || inZone(lon, lat)) {
      addIgnition(lon, lat);
    } else if (!S.ignitions.length) {
      addIgnition(lon, lat);
      prepareZone(lon, lat);
    } else {
      toast('Foco fuera de la zona de trabajo. Usa «Mover zona» (Z) o elimina los focos actuales.', true);
    }
  } else if (S.tool === 'zone') {
    if (!insideCam(lon, lat)) return toast('La zona debe estar dentro de la Comunidad de Madrid.', true);
    prepareZone(lon, lat);
    setTool(null);
  } else if (S.tool === 'firebreak') {
    if (!S.draft) S.draft = [];
    S.draft.push([lon, lat]);
    drawDraft();
  }
});
map.on('dblclick', (e) => {
  if (S.tool !== 'firebreak') return;
  e.preventDefault();
  finishFirebreak(true);
});
map.on('mousemove', (e) => {
  if (S.tool === 'firebreak' && S.draft?.length) {
    S.hover = [e.lngLat.lng, e.lngLat.lat];
    drawDraft();
  }
});

function drawDraft() {
  const pts = S.draft ? [...S.draft, ...(S.hover ? [S.hover] : [])] : [];
  map.getSource('fb-draft')?.setData(pts.length >= 2 ? { type: 'Feature', geometry: { type: 'LineString', coordinates: pts } } : EMPTY);
}

function finishFirebreak(commit) {
  const pts = (S.draft || []).filter((p, i, a) => i === 0 || Math.hypot(p[0] - a[i - 1][0], p[1] - a[i - 1][1]) > 1e-6);
  if (commit && pts.length >= 2) {
    S.firebreaks.push({ id: S.seq++, coords: pts });
    renderFirebreaks();
    markStale();
  }
  S.draft = null;
  S.hover = null;
  drawDraft();
}

function lineMeters(coords) {
  let m = 0;
  for (let i = 1; i < coords.length; i++) {
    const [x0, y0] = coords[i - 1];
    const [x1, y1] = coords[i];
    m += Math.hypot((x1 - x0) * 111320 * Math.cos((y0 * Math.PI) / 180), (y1 - y0) * 111320);
  }
  return m;
}

function renderFirebreaks() {
  map.getSource('fb')?.setData({
    type: 'FeatureCollection',
    features: S.firebreaks.map((f) => ({ type: 'Feature', properties: { id: f.id }, geometry: { type: 'LineString', coordinates: f.coords } })),
  });
  const ul = $('#list-fb');
  ul.innerHTML = '';
  S.firebreaks.forEach((f, i) => {
    const li = document.createElement('li');
    li.innerHTML = `<span class="tag fb">C${i + 1}</span><span>${fmt(lineMeters(f.coords))} m · ${f.coords.length} vértices</span><button aria-label="Eliminar cortafuegos C${i + 1}">✕</button>`;
    li.querySelector('button').onclick = () => {
      S.firebreaks = S.firebreaks.filter((x) => x !== f);
      renderFirebreaks();
      markStale();
    };
    ul.appendChild(li);
  });
  if (!S.firebreaks.length) ul.innerHTML = '<li class="empty-item">Ninguno · herramienta C</li>';
  $('#n-fb').textContent = S.firebreaks.length;
}

// Tipos de foco (el servidor decide cómo arranca cada uno: ver IGNITION_TYPES en scenario.js)
const IGN_TYPES = {
  vegetacion: { name: 'Vegetación', short: 'veg', hint: 'Colilla, quema agrícola, chispa de maquinaria o rayo. Arranca en un punto.' },
  estructural: { name: 'Estructural', short: 'est', hint: 'Cocina, cortocircuito o estufa. Prende el edificio más cercano y sale al exterior a los 8 min.' },
  explosion: { name: 'Explosión', short: 'exp', hint: 'Bombona de butano, fuga de gas o depósito. Prende 40 m a la redonda y lanza pavesas con el viento.' },
};
S.ignType = 'vegetacion';
function setIgnType(type) {
  S.ignType = type;
  $$('#ign-type button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.type === type)));
  $('#ign-type-hint').textContent = IGN_TYPES[type].hint;
}
$$('#ign-type button').forEach((b) => b.addEventListener('click', () => {
  setIgnType(b.dataset.type);
  setTool('ignition');
}));
setIgnType('vegetacion');

function addIgnition(lon, lat, type = S.ignType) {
  const el = document.createElement('div');
  el.className = `mk-ign ${IGN_TYPES[type].short}`;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', `Foco de ignición · ${IGN_TYPES[type].name}`);
  el.title = IGN_TYPES[type].name;
  const ign = { id: S.seq++, lon, lat, type };
  ign.marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat([lon, lat]).addTo(map);
  ign.marker.on('dragend', () => {
    const p = ign.marker.getLngLat();
    if (S.zone && !inZone(p.lng, p.lat)) {
      ign.marker.setLngLat([ign.lon, ign.lat]);
      return toast('El foco no puede salir de la zona de trabajo.', true);
    }
    ign.lon = p.lng;
    ign.lat = p.lat;
    renderIgnitions();
    markStale();
  });
  S.ignitions.push(ign);
  renderIgnitions();
  markStale();
}

function renderIgnitions() {
  const ul = $('#list-ign');
  ul.innerHTML = '';
  S.ignitions.forEach((f, i) => {
    const li = document.createElement('li');
    const ty = IGN_TYPES[f.type];
    li.innerHTML = `<span class="tag ${ty.short}">F${i + 1}</span><span>${ty.name} · ${f.lat.toFixed(4)}, ${f.lon.toFixed(4)}</span><button aria-label="Eliminar foco F${i + 1}">✕</button>`;
    li.querySelector('button').onclick = () => removeIgnition(f);
    const s = li.querySelector('span:nth-child(2)');
    s.style.cursor = 'pointer';
    s.onclick = () => { camera.stop(); map.easeTo({ center: [f.lon, f.lat], zoom: Math.max(map.getZoom(), 15) }); };
    ul.appendChild(li);
  });
  if (!S.ignitions.length) ul.innerHTML = '<li class="empty-item">Ninguno · herramienta F</li>';
  $('#n-ign').textContent = S.ignitions.length;
  updateSimButton();
  updateStartHint();
}

function removeIgnition(f) {
  f.marker.remove();
  S.ignitions = S.ignitions.filter((x) => x !== f);
  renderIgnitions();
  markStale();
}

function updateSimButton() {
  const ready = (S.zone || S.zoneBusy) && S.ignitions.length > 0;
  $('#btn-sim').disabled = !ready;
  $('#btn-sim span').textContent = S.zoneBusy ? (S.autoSim ? 'Se simulará al cargar…' : 'Simular al terminar la carga') : 'Simular propagación';
  let hint = '';
  if (S.zoneBusy) hint = 'Descargando datos de la zona. Puedes pulsar Simular: se lanzará en cuanto estén listos.';
  else if (!S.ignitions.length) hint = 'Coloca al menos un foco.';
  else if (!S.zone) hint = 'Sin zona de trabajo.';
  else if (S.simStale && S.sim) hint = 'Parámetros modificados: vuelve a simular.';
  else if (S.sim) hint = `Último cálculo: ${S.sim.computeMs} ms de motor.`;
  else hint = 'Listo para simular.';
  $('#sim-hint').textContent = hint;
}

function markStale() {
  if (S.sim) {
    S.simStale = true;
    setStatus('st-sim', 'Desactualizado', 'busy', 'Los parámetros cambiaron después de simular');
  }
  updateSimButton();
}

// ---------------------------------------------------------------- zona de trabajo
const STEP_LABEL = { start: 'En cola', stations: 'Parques', osm: 'Datos', grid: 'Malla' };

async function prepareZone(lon, lat) {
  const sizeKm = Number($('#zone-size').value);
  const cellM = Number($('#zone-cell').value);
  S.zoneCenter = [lon, lat];
  S.zoneBusy = true;
  const token = Symbol();
  S.zoneToken = token;
  clearSimulation();
  const half = (sizeKm * 1000) / 2;
  const dLat = half / 111320;
  const dLon = half / (111320 * Math.cos((lat * Math.PI) / 180));
  const box = { west: lon - dLon, east: lon + dLon, south: lat - dLat, north: lat + dLat };
  const inside = (p) => p[0] > box.west && p[0] < box.east && p[1] > box.south && p[1] < box.north;
  const outIgn = S.ignitions.filter((f) => !inside([f.lon, f.lat]));
  outIgn.forEach((f) => f.marker.remove());
  S.ignitions = S.ignitions.filter((f) => inside([f.lon, f.lat]));
  const before = S.firebreaks.length;
  S.firebreaks = S.firebreaks.filter((f) => f.coords.every(inside));
  if (outIgn.length || before !== S.firebreaks.length) toast('Se han descartado los elementos que quedaban fuera de la nueva zona.');
  renderIgnitions();
  renderFirebreaks();

  S.zone = null;
  S.Z = null;
  S.buildings = null;
  S.bFlames = null;
  map.getSource('zone').setData(rectFeature(box));
  map.getSource('buildings').setData(EMPTY);
  map.getSource('hydrants').setData(EMPTY);
  fire.clear();
  camera.stop();
  map.fitBounds([[box.west, box.south], [box.east, box.north]], { padding: { top: 80, bottom: 120, left: 380, right: 400 }, pitch: 45, bearing: map.getBearing(), duration: 1400 });

  $('#zone-progress').hidden = false;
  $('#zone-warnings').hidden = true;
  setStatus('st-zone', 'Preparando', 'busy');
  updateSimButton();
  updateStartHint();

  if (S.weatherSource === 'default' || S.weatherSource === 'live') loadWeather(lat, lon);

  try {
    const { id } = await api.createZone({ lat, lon, sizeKm, cellM });
    for (;;) {
      if (S.zoneToken !== token) return;
      const z = await api.zone(id);
      if (S.zoneToken !== token) return;
      if (z.status === 'running') {
        $('#zone-progress-text').textContent = `${STEP_LABEL[z.step] || z.step} · ${z.message} · ${Math.round(z.elapsedMs / 1000)} s`;
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      if (z.status === 'error') throw new Error(z.error);
      onZoneReady(z);
      if (!z.complete) followZone(id, token, z.version);
      break;
    }
  } catch (e) {
    if (S.zoneToken !== token) return;
    S.zoneBusy = false;
    $('#zone-progress').hidden = true;
    setStatus('st-zone', 'Error', 'err', e.message);
    toast('No se pudo preparar la zona: ' + e.message, true);
    updateSimButton();
    updateStartHint();
  }
}

function rectFeature(b) {
  return { type: 'Feature', geometry: { type: 'LineString', coordinates: [[b.west, b.north], [b.east, b.north], [b.east, b.south], [b.west, b.south], [b.west, b.north]] } };
}

async function followZone(id, token, version) {
  setStatus('st-zone', 'Completando', 'busy');
  for (;;) {
    await new Promise((r) => setTimeout(r, 2000));
    if (S.zoneToken !== token) return;
    let z;
    try {
      z = await api.zone(id);
    } catch {
      continue;
    }
    if (S.zoneToken !== token) return;
    $('#zone-progress').hidden = z.complete;
    $('#zone-progress-text').textContent = z.complete ? '' : `Zona utilizable · completando: ${z.pending}`;
    if (z.version !== version) {
      version = z.version;
      onZoneUpdate(z);
    }
    if (z.complete) {
      toast(`Zona completa: ${fmt(z.summary.buildings)} edificios, ${fmt(z.hydrants.length)} hidrantes y ${fmt(z.summary.roadNodes)} nodos viarios.`);
      return;
    }
  }
}

function decodeZone(z) {
  const zone = { ...z, fuel: decodeU8(z.fuel), elev: z.elev ? decodeI16(z.elev) : null };
  S.Z = zoneSprites(z.grid, zone.fuel, zone.elev, EXAG);
  return zone;
}

function setHydrants(z) {
  map.getSource('hydrants').setData({
    type: 'FeatureCollection',
    features: z.hydrants.map((h, i) => ({ type: 'Feature', id: i, properties: { kind: h.kind, ref: h.ref, ta: -1 }, geometry: { type: 'Point', coordinates: [h.lon, h.lat] } })),
  });
  $('#k-hyd').textContent = fmt(z.hydrants.length);
  $('#k-hyd-fire').textContent = '0';
  renderHydrants();
}

function onZoneUpdate(z) {
  const hydrantsChanged = z.hydrants.length !== S.zone?.hydrants?.length;
  S.zone = decodeZone(z);
  fire.drawFuel(S.zone.fuel, S.fuels);
  renderZoneInfo(z);
  if (hydrantsChanged) setHydrants(z);
  if (z.summary.buildings !== S.buildings?.features.length) loadBuildings(z);
  if (S.sim && !S.simStale) simulate({ silent: true });
}

function loadBuildings(z) {
  api.buildings(z.id).then((fc) => {
    if (S.zone?.id !== z.id) return;
    prepareBuildings(fc);
    S.buildings = fc;
    map.getSource('buildings').setData(fc);
    applyBuildingArrival();
  }).catch(() => {});
}

/** Ensancha ligeramente cada huella (para tapar el bloque del mapa base) y precalcula su llama. */
function prepareBuildings(fc) {
  const g = S.zone.grid;
  const Z = S.Z;
  const c0 = maplibregl.MercatorCoordinate.fromLngLat([g.west, g.north]);
  S.bFlames = [];
  fc.features.forEach((f, i) => {
    const ring = f.geometry.coordinates[0];
    let cx = 0;
    let cy = 0;
    for (const [x, y] of ring) {
      cx += x;
      cy += y;
    }
    cx /= ring.length;
    cy /= ring.length;
    const kx = 111320 * Math.cos((cy * Math.PI) / 180);
    f.geometry.coordinates[0] = ring.map(([x, y]) => {
      const dx = (x - cx) * kx;
      const dy = (y - cy) * 111320;
      const d = Math.hypot(dx, dy) || 1;
      const s = 1 + 0.45 / d;
      return [cx + (x - cx) * s, cy + (y - cy) * s];
    });
    f.properties.h = (f.properties.h || 9) + 0.6;
    f.properties.tone = (i * 7 + Math.round(f.properties.h)) % 8;
    f.properties.ta = -1;
    const m = maplibregl.MercatorCoordinate.fromLngLat([cx, cy]);
    const col = Math.floor((m.x - c0.x) / (Z.mx[1] - Z.mx[0] || 1));
    const row = Math.floor((m.y - c0.y) / (Z.my[g.cols] - Z.my[0] || 1));
    const cell = Math.max(0, Math.min(g.cols * g.rows - 1, row * g.cols + col));
    S.bFlames.push({ mx: m.x, my: m.y, mz: Z.mz[cell], h: f.properties.h, ta: -1, seed: (i * 0.618) % 1 * 50 });
  });
}

function renderZoneInfo(z) {
  const g = z.grid;
  setStatus('st-zone', `${z.params.sizeKm} km · ${g.cellM} m`, z.complete ? 'ok' : 'busy', `${z.summary.cells} celdas de ${g.cellM} m`);
  const warn = [...(z.warnings || [])];
  if (z.summary.unclassifiedPct > 40) warn.push(`El ${z.summary.unclassifiedPct} % de la zona no tiene uso del suelo en OSM: se trata como combustible genérico.`);
  const ul = $('#zone-warnings');
  ul.innerHTML = '';
  for (const w of warn) {
    const li = document.createElement('li');
    li.textContent = w;
    ul.appendChild(li);
  }
  ul.hidden = !warn.length;
}

function onZoneReady(z) {
  S.zone = decodeZone(z);
  S.zoneBusy = false;
  $('#zone-progress').hidden = z.complete;
  $('#zone-progress-text').textContent = z.complete ? '' : `Zona utilizable · completando: ${z.pending}`;
  const g = z.grid;
  map.getSource('zone').setData(rectFeature(g));
  fire.setZone(g, S.zone.fuel, S.fuels, 'blocks');
  renderZoneInfo(z);
  setHydrants(z);
  S.buildings = null;
  if (z.summary.buildings) loadBuildings(z);
  toast(z.complete
    ? `Zona lista: ${fmt(z.summary.buildings)} edificios, ${fmt(z.hydrants.length)} hidrantes, ${z.stations.length} parques cercanos.`
    : `Zona lista en ${(z.elapsedMs / 1000).toFixed(1)} s: ${fmt(z.summary.buildings)} edificios. Hidrantes y red viaria se completan en segundo plano.`);
  updateSimButton();
  updateStartHint();
  renderDispatch();
  if (S.autoSim) {
    S.autoSim = false;
    simulate();
  }
}

// Ejemplo principal: el incendio real de la Sierra Oeste (23 de julio de 2026, EFFIS 592438).
// Si EFFIS u Open-Meteo no responden, se carga el escenario hipotético de Monte del Pilar.
const EXAMPLE_FIRE = 592438;
function loadExample() {
  replayFire(EXAMPLE_FIRE).catch((e) => {
    toast('Incendio real no disponible (' + e.message + '): se carga un escenario hipotético.', true);
    loadHypothetical();
  });
}

// Escenario hipotético: interfaz urbano-forestal en Monte del Pilar (Majadahonda / Pozuelo)
function loadHypothetical(lat = 40.4555, lon = -3.829) {
  clearRealFire();
  S.ignitions.forEach((f) => f.marker.remove());
  S.ignitions = [];
  S.firebreaks = [];
  renderFirebreaks();
  setWeather({ temp: 36, rh: 18, windSpeed: 30, windDir: 270 }, 'preset');
  $('#zone-size').value = '10';
  $('#zone-cell').value = '25';
  addIgnition(lon, lat);
  S.autoSim = true;
  prepareZone(lon, lat);
}
$('#btn-example').addEventListener('click', () => loadExample());
$('#btn-example-2').addEventListener('click', () => loadExample());

for (const id of ['#zone-size', '#zone-cell']) {
  $(id).addEventListener('change', () => {
    if (S.zoneCenter) prepareZone(...S.zoneCenter);
  });
}

// ---------------------------------------------------------------- meteorología
const compass = createCompass($('#compass'), {
  value: S.weather.windDir,
  onChange: (v) => setWeather({ windDir: v }, 'manual-edited'),
});

function setWeather(patch, source) {
  Object.assign(S.weather, patch);
  if (source && source !== 'historical' && S.weatherSeries) {
    S.weatherSeries = null;
    toast('Meteorología editada: la simulación usará valores constantes en lugar de la serie horaria real.');
  }
  if (source) S.weatherSource = source;
  const w = S.weather;
  $('#in-wind').value = w.windSpeed;
  $('#in-rh').value = w.rh;
  $('#in-temp').value = w.temp;
  $('#o-wind').textContent = `${Math.round(w.windSpeed)} km/h`;
  $('#o-rh').textContent = `${Math.round(w.rh)} %`;
  $('#o-temp').textContent = `${Math.round(w.temp)} °C`;
  compass.set(w.windDir);
  $('#wind-dir-txt').textContent = `${cardinalName(w.windDir)} · ${Math.round(w.windDir)}°`;
  $('#wind-arrow').setAttribute('transform', `rotate(${w.windDir})`);
  $('#wind-badge-txt').textContent = `${cardinalName(w.windDir)} ${Math.round(w.windSpeed)} km/h · HR ${Math.round(w.rh)} % · ${Math.round(w.temp)} °C`;
  if (S.weatherSource === 'live') {
    $('#meteo-src').textContent = `En vivo · Open-Meteo ${S.weatherTime || ''}`;
    setStatus('st-meteo', `En vivo ${S.weatherTime || ''}`, 'ok');
  } else if (S.weatherSource === 'historical') {
    $('#meteo-src').textContent = `Histórico hora a hora · ${S.weatherTime || ''}`;
    setStatus('st-meteo', 'Histórico', 'ok', 'Serie horaria real de Open-Meteo: el viento y la humedad cambian durante la simulación');
  } else {
    $('#meteo-src').textContent = { preset: 'Preajuste (hipotético)', default: 'Valores por defecto' }[S.weatherSource] || 'Manual (hipotético)';
    setStatus('st-meteo', 'Manual', '');
  }
  const fm = Math.min(2.5, Math.max(0.12, Math.exp(-0.03 * (w.rh - 30)) * (1 + 0.015 * (w.temp - 25))));
  const idx = fm * Math.min(20, Math.exp(0.055 * Math.min(80, w.windSpeed)));
  const level = idx < 1 ? 1 : idx < 2.5 ? 2 : idx < 6 ? 3 : idx < 14 ? 4 : 5;
  $$('#danger-meter i').forEach((i, k) => i.classList.toggle('on', k < level));
  $('#danger-label').textContent = ['Baja', 'Moderada', 'Alta', 'Muy alta', 'Extrema'][level - 1] + ` · ×${idx.toFixed(1)}`;
  if (source) markStale();
}

async function loadWeather(lat, lon) {
  setStatus('st-meteo', 'Cargando', 'busy');
  try {
    const w = await api.weather(lat, lon);
    S.weatherTime = w.time?.slice(11, 16);
    setWeather({ windSpeed: w.windSpeed, windDir: w.windDir, rh: w.rh, temp: w.temp }, 'live');
  } catch (e) {
    setStatus('st-meteo', 'No disponible', 'err', e.message);
    toast('Meteorología en vivo no disponible: usa los controles manuales.', true);
  }
}

for (const [id, key] of [['#in-wind', 'windSpeed'], ['#in-rh', 'rh'], ['#in-temp', 'temp']]) {
  $(id).addEventListener('input', (e) => setWeather({ [key]: Number(e.target.value) }, 'manual-edited'));
}
$('#meteo-live').addEventListener('click', () => {
  const c = S.zoneCenter || [map.getCenter().lng, map.getCenter().lat];
  loadWeather(c[1], c[0]);
});
const PRESETS = { summer: { temp: 38, rh: 12, windSpeed: 25 }, wind: { temp: 30, rh: 20, windSpeed: 55 } };
for (const b of $$('[data-preset]')) b.addEventListener('click', () => setWeather({ ...PRESETS[b.dataset.preset] }, 'preset'));
setWeather({});

// ---------------------------------------------------------------- simulación
for (const b of $$('#horizon button')) {
  b.addEventListener('click', () => {
    S.horizon = Number(b.dataset.h);
    $$('#horizon button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    markStale();
  });
}

async function simulate({ silent = false } = {}) {
  if (!silent && $('#btn-sim').disabled) return;
  if (S.zoneBusy) {
    S.autoSim = true;
    updateSimButton();
    return;
  }
  if (!S.zone || !S.ignitions.length) return;
  const btn = $('#btn-sim');
  btn.disabled = true;
  btn.querySelector('span').textContent = 'Calculando…';
  setStatus('st-sim', 'Calculando', 'busy');
  const keep = silent && S.sim ? { t: S.t, playing: S.playing } : null;
  try {
    const res = await api.simulate({
      zoneId: S.zone.id,
      ignitions: S.ignitions.map((f) => ({ lon: f.lon, lat: f.lat, type: f.type })),
      firebreaks: S.firebreaks.map((f) => f.coords),
      weather: S.weather,
      horizon: S.horizon,
      weatherSeries: S.weatherSeries || undefined,
      compareFireId: S.realFire?.id,
    });
    res.wxSeries = S.weatherSeries;
    onSimulation(res, keep);
  } catch (e) {
    setStatus('st-sim', 'Error', 'err', e.message);
    toast(e.message, true);
  } finally {
    updateSimButton();
  }
}
$('#btn-sim').addEventListener('click', () => simulate());

function clearSimulation() {
  S.autoPlay = false;
  S.sim = null;
  S.simStale = false;
  S.playing = false;
  fire.clear();
  flames.update(0, null, null, 0);
  for (const id of ['iso', 'disp', 'evac']) map.getSource(id)?.setData(EMPTY);
  clearMarkers();
  $('#results').hidden = true;
  $('#empty-state').hidden = false;
  $('#btn-play').disabled = true;
  $('#t-slider').disabled = true;
  $('#btn-reroute').disabled = true;
  $('#list-evac').innerHTML = '';
  $('#t-ticks').innerHTML = '';
  $('#t-spark').innerHTML = '';
  setStatus('st-sim', 'Sin simular');
  setT(0);
}

function onSimulation(res, keep = null) {
  const u16 = decodeU16(res.arrival);
  const arrival = new Float32Array(u16.length);
  let count = 0;
  for (let i = 0; i < u16.length; i++) {
    arrival[i] = u16[i] === 65535 ? Infinity : u16[i] / 10;
    if (u16[i] !== 65535) count++;
  }
  const order = new Int32Array(count);
  let k = 0;
  for (let i = 0; i < arrival.length; i++) if (arrival[i] !== Infinity) order[k++] = i;
  order.sort((a, b) => arrival[a] - arrival[b]);
  res.arrivalF = arrival;
  res.order = order;
  res.buildingSorted = Float32Array.from(res.buildingArrival.filter((a) => a >= 0)).sort();
  S.sim = res;
  S.simStale = false;
  S.lastWxH = -1;
  if (!keep) S.alarm = S.realFire ? new Date(S.realFire.start) : new Date();
  renderComparison();
  fire.setArrival(arrival);
  flames.setWind(res.weather.windDir, res.weather.windSpeed);
  map.getSource('iso').setData(res.isochrones);
  placeIsoLabels(res.isochrones);
  applyBuildingArrival();
  applyHydrantArrival();

  $('#results').hidden = false;
  $('#empty-state').hidden = true;
  $('#k-bld-total').textContent = `de ${fmt(res.buildingArrival.length)}`;
  $('#k-head').textContent = res.headBearing == null ? '—' : cardinal(res.headBearing);
  $('#k-head-deg').textContent = res.headBearing == null ? '' : `${res.headBearing}°`;
  const sl = $('#t-slider');
  sl.max = res.horizon;
  sl.disabled = false;
  $('#btn-play').disabled = false;
  $('#btn-reroute').disabled = false;
  const ticks = $('#t-ticks');
  ticks.innerHTML = '';
  const tickList = res.horizon <= 240 ? [15, 30, 60, 90, 120, 180, 240] : res.horizon <= 720 ? [60, 180, 360, 540] : [360, 720, 1080];
  for (const t of tickList.filter((t) => t < res.horizon)) {
    const s = document.createElement('span');
    s.style.left = `${(t / res.horizon) * 100}%`;
    s.dataset.t = t >= 360 ? `${t / 60}h` : `${t}′`;
    ticks.appendChild(s);
  }
  drawSpark($('#t-spark'), res.series, res.horizon);
  if (res.rejected?.length) toast(`${res.rejected.length} foco(s) descartado(s): ${res.rejected.map((r) => r.reason).join(', ')}`, true);
  setStatus('st-sim', `${res.horizon >= 360 ? res.horizon / 60 + ' h' : res.horizon + '′'} · ${res.computeMs} ms`, 'ok');
  showRoutes(res.routes);
  if (keep) {
    setT(keep.t);
    S.playing = keep.playing;
  } else {
    setT(0);
    S.playing = false;
    selectTab('tab-sit');
    camera.start({ center: centroid(), headBearing: res.headBearing });
    // la reproducción arranca cuando la cámara ha bajado sobre el foco
    // (un recálculo silencioso al completarse la zona no debe cancelarla)
    S.autoPlay = true;
    clearTimeout(S.playTimer);
    S.playTimer = setTimeout(() => {
      if (S.autoPlay && S.sim) {
        S.autoPlay = false;
        S.playing = true;
        updatePlay();
      }
    }, 1900);
  }
  updatePlay();
  updateSimButton();
  updateStartHint();
}

function placeIsoLabels(fc) {
  S.isoMarkers.forEach((m) => m.remove());
  S.isoMarkers = [];
  const [cx, cy] = centroid();
  for (const f of fc.features) {
    let best = null;
    let bd = -1;
    for (const poly of f.geometry.coordinates) {
      for (const [x, y] of poly[0]) {
        const d = (x - cx) ** 2 + (y - cy) ** 2;
        if (d > bd) {
          bd = d;
          best = [x, y];
        }
      }
    }
    if (!best) continue;
    const el = document.createElement('div');
    el.className = 'mk-label zone';
    el.textContent = f.properties.t >= 360 ? `${f.properties.t / 60} h` : `${f.properties.t}′`;
    S.isoMarkers.push(new maplibregl.Marker({ element: el }).setLngLat(best).addTo(map));
  }
  toggleIsoLabels();
}

function toggleIsoLabels() {
  const on = $('[data-layer="iso"]').checked;
  S.isoMarkers.forEach((m) => (m.getElement().style.display = on ? '' : 'none'));
}

function centroid() {
  const n = S.ignitions.length || 1;
  return [S.ignitions.reduce((a, f) => a + f.lon, 0) / n, S.ignitions.reduce((a, f) => a + f.lat, 0) / n];
}

function applyBuildingArrival() {
  if (!S.buildings) return;
  const arr = S.sim?.buildingArrival;
  S.buildings.features.forEach((f, i) => {
    f.properties.ta = arr ? arr[i] ?? -1 : -1;
    if (S.bFlames?.[i]) S.bFlames[i].ta = f.properties.ta;
  });
  map.getSource('buildings').setData(S.buildings);
  S.lastBuildingT = null;
  updateBuildingColors(S.t);
}

function updateBuildingColors(t) {
  if (!map.getLayer('zb')) return;
  const tt = Math.floor(t);
  if (S.lastBuildingT === tt) return;
  S.lastBuildingT = tt;
  map.setPaintProperty('zb', 'fill-extrusion-color', toneExpr(S.sim ? tt : null));
}

function applyHydrantArrival() {
  const src = map.getSource('hydrants');
  if (!S.zone || !src) return;
  const arr = S.sim?.hydrantArrival;
  src.setData({
    type: 'FeatureCollection',
    features: S.zone.hydrants.map((h, i) => ({ type: 'Feature', id: i, properties: { kind: h.kind, ref: h.ref, ta: arr ? arr[i] : -1 }, geometry: { type: 'Point', coordinates: [h.lon, h.lat] } })),
  });
  S.lastHydT = null;
}

function updateHydrants(t) {
  if (!S.sim || !map.getLayer('hydrants')) return;
  const tt = Math.floor(t);
  if (S.lastHydT === tt) return;
  S.lastHydT = tt;
  map.setLayoutProperty('hydrants', 'icon-image', ['case', ['all', ['>=', ['get', 'ta'], 0], ['<=', ['get', 'ta'], tt]], 'ic-hyd-off', 'ic-hyd']);
  $('#k-hyd-fire').textContent = fmt(S.sim.hydrantArrival.filter((a) => a >= 0 && a <= t).length);
  renderHydrants();
}

function renderHydrants() {
  const ul = $('#list-hyd');
  ul.innerHTML = '';
  if (!S.zone) return;
  const ref = S.sim?.routes?.dispatch?.[0]?.attackPoint || S.zoneCenter;
  if (!ref || !S.zone.hydrants.length) {
    ul.innerHTML = '<li class="empty-item">Sin hidrantes cartografiados en OSM para esta zona.</li>';
    return;
  }
  const cos = Math.cos((ref[1] * Math.PI) / 180);
  const list = S.zone.hydrants
    .map((h, i) => ({ h, i, d: Math.hypot((h.lon - ref[0]) * cos, h.lat - ref[1]) * 111320 }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 6);
  const label = S.sim?.routes?.dispatch?.length ? 'de D1' : 'del centro';
  for (const { h, i, d } of list) {
    const ta = S.sim?.hydrantArrival?.[i] ?? -1;
    const burning = ta >= 0 && ta <= S.t;
    const li = document.createElement('li');
    li.innerHTML = `<span class="tag hy${burning ? ' burn' : ''}">H</span><span></span><span></span>`;
    li.children[1].textContent = `${fmt(d)} m ${label}`;
    li.children[2].textContent = burning ? 'bajo fuego' : ta >= 0 ? `fuego T+${pad3(ta)}` : 'seguro';
    li.children[2].style.color = burning ? 'var(--crit)' : 'var(--muted)';
    li.style.cursor = 'pointer';
    li.onclick = () => { camera.stop(); map.easeTo({ center: [h.lon, h.lat], zoom: 17.5, pitch: 55 }); };
    ul.appendChild(li);
  }
}

// ---------------------------------------------------------------- rutas
function clearMarkers() {
  S.routeMarkers.forEach((m) => m.remove());
  S.routeMarkers = [];
  S.isoMarkers.forEach((m) => m.remove());
  S.isoMarkers = [];
}

function showRoutes(routes) {
  S.routeMarkers.forEach((m) => m.remove());
  S.routeMarkers = [];
  S.sim.routes = routes;
  const disp = routes.dispatch || [];
  const evac = routes.evacuation || [];
  map.getSource('disp').setData({
    type: 'FeatureCollection',
    features: disp.map((d, i) => ({ type: 'Feature', id: i, properties: { rank: i + 1 }, geometry: { type: 'LineString', coordinates: d.coords } })),
  });
  map.getSource('evac').setData({
    type: 'FeatureCollection',
    features: evac.map((d, i) => ({ type: 'Feature', id: i, properties: { rank: i + 1 }, geometry: { type: 'LineString', coordinates: d.coords } })),
  });
  disp.forEach((d, i) => {
    const a = document.createElement('div');
    a.className = 'mk-attack';
    a.textContent = i + 1;
    a.title = `Punto de ataque D${i + 1}`;
    S.routeMarkers.push(new maplibregl.Marker({ element: a }).setLngLat(d.attackPoint).addTo(map));
    if (i === 0) {
      const l = document.createElement('div');
      l.className = 'mk-label disp';
      l.innerHTML = `<b>D1</b> ${d.etaMin.toFixed(1)}′`;
      S.routeMarkers.push(new maplibregl.Marker({ element: l, anchor: 'bottom' }).setLngLat(d.attackPoint).addTo(map));
    }
  });
  evac.forEach((d, i) => {
    const a = document.createElement('div');
    a.className = 'mk-safe';
    a.textContent = 'S';
    a.title = `Zona segura E${i + 1}`;
    S.routeMarkers.push(new maplibregl.Marker({ element: a }).setLngLat(d.safePoint).addTo(map));
  });
  if (disp.length) flagTab('tab-disp');
  if (evac.length) flagTab('tab-evac');
  toggleRouteMarkers();
  renderDispatch();
  renderEvac();
  renderHydrants();
}

function toggleRouteMarkers() {
  const on = $('[data-layer="routes"]').checked;
  S.routeMarkers.forEach((m) => (m.getElement().style.display = on ? '' : 'none'));
}

function renderDispatch() {
  const ol = $('#list-disp');
  ol.innerHTML = '';
  const disp = S.sim?.routes?.dispatch;
  if (!disp) {
    const st = S.zone?.stations || [];
    if (!st.length) {
      ol.innerHTML = '<li><span class="none">Coloca un foco para localizar los parques más cercanos.</span></li>';
      return;
    }
    st.forEach((s, i) => {
      const li = document.createElement('li');
      li.innerHTML = `<span class="rk">${i + 1}</span><span class="nm"></span><span class="mt"></span><span class="eta">${(s.distM / 1000).toFixed(1)}<small>km lineal</small></span>`;
      li.querySelector('.nm').textContent = s.name;
      li.querySelector('.mt').textContent = s.operator || 'Parque de bomberos';
      ol.appendChild(li);
    });
    return;
  }
  if (!disp.length) {
    ol.innerHTML = S.sim.routes.pending
      ? '<li><span class="none">Descargando la red viaria… las rutas aparecerán automáticamente.</span></li>'
      : '<li><span class="none">Sin ruta segura disponible con la red viaria descargada.</span></li>';
    return;
  }
  $('#disp-hint').textContent = `Salida en T+${pad3(S.sim.routes.tDispatch)} · 2′ de salida incluidos.`;
  disp.forEach((d, i) => {
    const li = document.createElement('li');
    li.tabIndex = 0;
    const cls = d.mode === 'aproximacion' ? 'warn' : '';
    li.innerHTML = `<span class="rk">D${i + 1}</span><span class="nm"></span><span class="mt"></span><span class="eta">${d.etaMin.toFixed(1)}′<small>llega T+${pad3(d.arrivalT)}</small></span>`;
    li.querySelector('.nm').textContent = d.station;
    li.querySelector('.mt').innerHTML = `${d.km.toFixed(1)} km · <span class="${cls}">${d.mode === 'frente' ? 'al frente de llama' : 'aproximación al foco'}</span>`;
    hoverRoute(li, 'disp', i, d.coords);
    ol.appendChild(li);
  });
}

function renderEvac() {
  const ol = $('#list-evac');
  ol.innerHTML = '';
  const evac = S.sim?.routes?.evacuation || [];
  if (!evac.length && S.sim?.routes?.pending) {
    ol.innerHTML = '<li><span class="none">Descargando la red viaria… las rutas aparecerán automáticamente.</span></li>';
    return;
  }
  if (!evac.length) {
    ol.innerHTML = '<li><span class="none">Ninguna zona habitada amenazada dentro del horizonte.</span></li>';
    return;
  }
  evac.forEach((e, i) => {
    const li = document.createElement('li');
    li.tabIndex = 0;
    const margin = e.slackMin - e.minutes;
    const cls = margin < 10 ? 'crit' : margin < 20 ? 'warn' : '';
    li.innerHTML = `<span class="rk">E${i + 1}</span><span class="nm">Sector ${e.sector}</span><span class="mt"></span><span class="eta">${e.minutes.toFixed(1)}′<small>${e.km.toFixed(1)} km</small></span>`;
    li.querySelector('.mt').innerHTML = `Fuego en T+${pad3(e.fireArrivalAtOrigin)} · <span class="${cls}">margen ${Math.round(margin)}′</span>`;
    hoverRoute(li, 'evac', i, e.coords);
    ol.appendChild(li);
  });
}

function hoverRoute(li, source, id, coords) {
  const on = () => map.setFeatureState({ source, id }, { hi: true });
  const off = () => map.setFeatureState({ source, id }, { hi: false });
  li.addEventListener('mouseenter', on);
  li.addEventListener('mouseleave', off);
  li.addEventListener('focus', on);
  li.addEventListener('blur', off);
  const fit = () => {
    camera.stop();
    const b = new maplibregl.LngLatBounds(coords[0], coords[0]);
    coords.forEach((c) => b.extend(c));
    map.fitBounds(b, { padding: { top: 90, bottom: 120, left: 380, right: 400 }, maxZoom: 16, pitch: 40 });
  };
  li.addEventListener('click', fit);
  li.addEventListener('keydown', (e) => e.key === 'Enter' && fit());
}

$('#btn-reroute').addEventListener('click', async () => {
  if (!S.sim) return;
  const btn = $('#btn-reroute');
  btn.disabled = true;
  try {
    const r = await api.routes({ simId: S.sim.id, tDispatch: Math.floor(S.t) });
    showRoutes(r);
    toast(`Rutas recalculadas con salida en T+${pad3(S.t)}.`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- línea temporal
function setT(t) {
  const h = S.sim?.horizon || S.horizon;
  S.t = Math.max(0, Math.min(h, t));
  $('#t-slider').value = S.t;
  $('#t-label').textContent = `T+${pad3(S.t)}`;
  $('#sit-t').textContent = `T+${pad3(S.t)}`;
  $('#reroute-t').textContent = `T+${pad3(S.t)}`;
  $('#t-slider').setAttribute('aria-valuetext', `Minuto ${Math.floor(S.t)}`);
  if (!S.alarm) $('#t-clock').textContent = '--:--';
  else {
    const d = new Date(S.alarm.getTime() + S.t * 60000);
    const hm = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    $('#t-clock').textContent = S.realFire ? `${d.toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit' })} ${hm}` : `${hm} prev.`;
  }
  // con meteorología horaria, el viento que se muestra (y el que inclina las llamas) es el de esa hora
  const wx = S.sim?.wxSeries;
  if (wx?.length) {
    const h = Math.min(wx.length - 1, Math.floor(S.t / 60));
    if (h !== S.lastWxH) {
      S.lastWxH = h;
      const w = wx[h];
      flames.setWind(w.windDir, w.windSpeed);
      $('#wind-arrow').setAttribute('transform', `rotate(${w.windDir})`);
      $('#wind-badge-txt').textContent = `${w.time.slice(11, 16)} · ${cardinalName(w.windDir)} ${Math.round(w.windSpeed)} km/h · HR ${Math.round(w.rh)} % · ${Math.round(w.temp)} °C`;
    }
  }
  S.dirty = true;
}

function updateResults() {
  const r = S.sim;
  if (!r) return;
  const t = S.t;
  const s = r.series;
  $('#k-area').textContent = fmt(interp(s.areaHa, s.step, t), 1);
  let lo = 0;
  let hi = r.buildingSorted.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (r.buildingSorted[m] <= t) lo = m + 1;
    else hi = m;
  }
  $('#k-bld').textContent = fmt(lo);
  $('#k-bld').parentElement.classList.toggle('alert', lo > 0);
  $('#k-rate').textContent = fmt(s.rateMMin[Math.max(1, Math.ceil(t / s.step))] ?? 0, 1);
  drawAreaChart($('#area-chart'), s, r.horizon, t);
  const ul = $('#fuel-bars');
  const rows = S.fuels.map((f) => ({ f, v: interp(s.byFuel[f.id], s.step, t) })).filter((x) => x.v > 0.005).sort((a, b) => b.v - a.v);
  const max = Math.max(0.01, ...rows.map((x) => x.v));
  ul.innerHTML = '';
  for (const { f, v } of rows.slice(0, 6)) {
    const li = document.createElement('li');
    li.innerHTML = `<span></span><span class="bar"><i style="width:${(v / max) * 100}%;background:${f.color}"></i></span><b>${fmt(v, 1)} ha</b>`;
    li.firstChild.textContent = f.name;
    ul.appendChild(li);
  }
  if (!rows.length) ul.innerHTML = '<li><span>Sin superficie afectada todavía</span></li>';
  const c = r.comparison;
  if (c) {
    $('#c-iou').textContent = fmt(interp(c.series.iou, c.series.step, t), 1);
    $('#c-recall').textContent = fmt(interp(c.series.recall, c.series.step, t), 1);
  }
}

// ---------------------------------------------------------------- incendios reales
S.realFire = null;
S.weatherSeries = null;

function renderComparison() {
  const c = S.sim?.comparison;
  $('#cmp').hidden = !c;
  if (!c) return;
  $('#cmp-name').textContent = `${S.realFire?.name || 'Incendio real'} · ${S.realFire ? new Date(S.realFire.start).toLocaleDateString('es-ES', { day: 'numeric', month: 'long', year: 'numeric' }) : ''}`;
  $('#c-prec').textContent = fmt(c.precision, 1);
  $('#c-ha').textContent = `${fmt(c.realHa)} / ${fmt(c.simHa)}`;
  const h = S.sim.horizon >= 60 ? `${Math.round(S.sim.horizon / 60)} h` : `${S.sim.horizon}′`;
  $('#cmp-note').textContent = `Perímetro final de EFFIS (${fmt(c.realHaTotal ?? c.realHa)} ha${c.realHa < (c.realHaTotal ?? 0) * 0.98 ? `, ${fmt(c.realHa)} dentro de la zona` : ''}). El incendio real duró días y la simulación cubre ${h}: «real alcanzado» dice qué parte del incendio explica la simulación. ${S.realFire?.note || ''}`;
}

function clearRealFire() {
  S.realFire = null;
  S.weatherSeries = null;
  map.getSource('real')?.setData(EMPTY);
  $('#lg-real').hidden = true;
  $('#cmp').hidden = true;
  $$('#list-real li').forEach((li) => li.classList.remove('on'));
}
$('#cmp-close').addEventListener('click', () => {
  clearRealFire();
  if (S.weatherSource === 'historical') setWeather({}, 'manual-edited');
  markStale();
});

function showRealPerimeter(feature) {
  map.getSource('real').setData(feature);
  $('#lg-real').hidden = false;
}

const fmtDate = (s) => new Date(s.replace(' ', 'T')).toLocaleDateString('es-ES', { day: '2-digit', month: 'short' });

async function loadRealFires(year) {
  const ul = $('#list-real');
  ul.innerHTML = '<li class="empty-item">Consultando EFFIS…</li>';
  try {
    const fc = await api.fires(year);
    S.realList = fc.features;
    const list = [...fc.features].sort((a, b) => !!b.properties.featured - !!a.properties.featured || b.properties.areaHa - a.properties.areaHa).slice(0, 10);
    ul.innerHTML = '';
    if (!list.length) ul.innerHTML = `<li class="empty-item">EFFIS no registra incendios de más de unas 30 ha en ${fc.year}.</li>`;
    for (const f of list) {
      const p = f.properties;
      const li = document.createElement('li');
      li.dataset.id = p.id;
      li.classList.toggle('on', S.realFire?.id === p.id);
      li.innerHTML = `<span class="tag${p.featured ? ' star' : ''}">${p.featured ? '★' : 'R'}</span><span class="nm"><b></b><small></small></span><button class="play-real" aria-label="Reproducir y comparar">▶</button>`;
      li.querySelector('b').textContent = p.featured?.name || p.commune;
      li.querySelector('small').textContent = `${fmtDate(p.date)} · ${p.featured ? p.commune + ' · ' : ''}${fmt(p.areaHa)} ha`;
      li.querySelector('.nm').title = p.landcover.map((x) => `${x.name} ${x.pct} %`).join(' · ');
      li.querySelector('.nm').onclick = () => {
        camera.stop();
        showRealPerimeter(f);
        const [w, s2, e, n] = p.bbox;
        map.fitBounds([[w, s2], [e, n]], { padding: { top: 80, bottom: 120, left: 380, right: 400 }, pitch: 40, duration: 1200, maxZoom: 15 });
      };
      li.querySelector('.play-real').onclick = () => replayFire(p.id).catch((e) => toast('No se pudo cargar el incendio: ' + e.message, true));
      ul.appendChild(li);
    }
  } catch (e) {
    ul.innerHTML = '<li class="empty-item">EFFIS no responde ahora mismo.</li>';
  }
}

const yearSel = $('#real-year');
for (let y = new Date().getFullYear(); y >= 2016; y--) yearSel.add(new Option(String(y), String(y)));
yearSel.addEventListener('change', () => loadRealFires(Number(yearSel.value)));
loadRealFires(Number(yearSel.value));

/** Carga un incendio real: perímetro, focos, meteorología horaria y zona, y lo simula. */
async function replayFire(id) {
  toast('Cargando incendio real: perímetro de EFFIS y meteorología de ese día…');
  const sc = await api.fire(id);
  camera.stop();
  S.ignitions.forEach((f) => f.marker.remove());
  S.ignitions = [];
  S.firebreaks = [];
  renderFirebreaks();
  S.realFire = sc;
  showRealPerimeter(sc.fire);
  $$('#list-real li').forEach((li) => li.classList.toggle('on', Number(li.dataset.id) === sc.id));
  // meteorología horaria real (se muestra la primera hora)
  S.weatherSeries = sc.weather.series;
  const w0 = sc.weather.series[0];
  S.weatherTime = new Date(sc.start).toLocaleString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '');
  setWeather({ windSpeed: w0.windSpeed, windDir: w0.windDir, rh: w0.rh, temp: w0.temp }, 'historical');
  // horizonte y zona que abarcan el incendio
  S.horizon = sc.horizonMin;
  $$('#horizon button').forEach((x) => x.setAttribute('aria-checked', String(Number(x.dataset.h) === sc.horizonMin)));
  const sizes = [...$('#zone-size').options].map((o) => Number(o.value));
  $('#zone-size').value = String(sizes.find((v) => v >= sc.zone.sizeKm) ?? sizes.at(-1));
  $('#zone-cell').value = '25';
  if (sc.horizonMin >= 720) {
    S.speed = 60;
    $$('#speed button').forEach((x) => x.setAttribute('aria-checked', String(Number(x.dataset.speed) === 60)));
  }
  for (const g of sc.ignitions) addIgnition(g.lon, g.lat, g.type);
  S.autoSim = true;
  prepareZone(sc.zone.lon, sc.zone.lat);
  toast(`${sc.name}: ${sc.ignitions.length} foco(s) ${sc.ignitions[0]?.estimated ? 'aproximado(s)' : ''}, meteorología real del ${new Date(sc.start).toLocaleDateString('es-ES')} y perímetro de EFFIS.`);
}

const slider = $('#t-slider');
slider.addEventListener('input', () => {
  S.autoPlay = false;
  S.playing = false;
  updatePlay();
  setT(Number(slider.value));
});

function updatePlay() {
  $('#play-shape').setAttribute('d', S.playing ? 'M3 2h4v12H3zM9 2h4v12H9z' : 'M4 2v12l10-6z');
  $('#btn-play').setAttribute('aria-label', S.playing ? 'Pausar' : 'Reproducir');
}
function togglePlay() {
  if (!S.sim) return;
  S.autoPlay = false;
  if (!S.playing && S.t >= S.sim.horizon) setT(0);
  S.playing = !S.playing;
  updatePlay();
}
$('#btn-play').addEventListener('click', togglePlay);
for (const b of $$('#speed button')) {
  b.addEventListener('click', () => {
    S.speed = Number(b.dataset.speed);
    $$('#speed button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
  });
}

/** Centro y radio (m) del frente activo, para la cámara. */
function frontFocus() {
  const r = S.sim;
  const Z = S.Z;
  if (!r || !Z) return null;
  const { order, arrivalF: a } = r;
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[order[m]] < S.t - 6) lo = m + 1;
    else hi = m;
  }
  let end = lo;
  while (end < order.length && a[order[end]] <= S.t) end++;
  if (end - lo < 3) return null;
  let sx = 0;
  let sy = 0;
  const step = Math.max(1, Math.floor((end - lo) / 400));
  let n = 0;
  for (let q = lo; q < end; q += step) {
    sx += Z.mx[order[q]];
    sy += Z.my[order[q]];
    n++;
  }
  sx /= n;
  sy /= n;
  let ext = 0;
  for (let q = lo; q < end; q += step) ext = Math.max(ext, Math.hypot(Z.mx[order[q]] - sx, Z.my[order[q]] - sy));
  const ll = new maplibregl.MercatorCoordinate(sx, sy).toLngLat();
  return { center: [ll.lng, ll.lat], extent: ext / Z.mpm };
}

let last = performance.now();
let lastResults = 0;
let lastFocus = 0;
let focus = null;
function loop(now) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (S.playing && S.sim) {
    setT(S.t + dt * S.speed);
    if (S.t >= S.sim.horizon) {
      S.playing = false;
      updatePlay();
    }
  }
  if (S.sim) {
    const time = now / 1000;
    fire.render(S.t, time);
    flames.update(S.t, { ...S.Z, order: S.sim.order, arrival: S.sim.arrivalF }, S.bFlames, time);
    map.triggerRepaint();
    if (now - lastFocus > 250) {
      lastFocus = now;
      focus = frontFocus();
    }
    camera.step(dt, focus?.center, focus?.extent);
    if (S.dirty && now - lastResults > 120) {
      S.dirty = false;
      lastResults = now;
      updateResults();
      updateBuildingColors(S.t);
      updateHydrants(S.t);
    }
  }
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------- vista y capas
for (const b of $$('#basemap button')) {
  b.addEventListener('click', () => {
    $$('#basemap button').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    const photo = b.dataset.base === 'pnoa';
    map.setLayoutProperty('pnoa', 'visibility', photo ? 'visible' : 'none');
    for (const id of SCENE_FILLS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', photo ? 'none' : 'visible');
  });
}
for (const b of $$('#cam-presets button')) b.addEventListener('click', () => camera.preset(b.dataset.cam));
$('#btn-follow').addEventListener('click', () => {
  if (camera.following) camera.stop();
  else if (S.sim) camera.resume(S.sim.headBearing);
  else toast('Simula un incendio para que la cámara siga al frente.');
});

const LAYERS = {
  buildings: ['blocks', 'zb'],
  iso: ['iso'],
  routes: ['disp', 'disp-case', 'evac'],
  stations: ['stations'],
  hydrants: ['hydrants'],
  labels: LABEL_LAYERS,
};
for (const cb of $$('[data-layer]')) {
  cb.addEventListener('change', () => {
    const key = cb.dataset.layer;
    if (key === 'fuel') {
      fire.setFuelVisible(cb.checked);
      $('#fuel-legend').hidden = !cb.checked;
      return;
    }
    if (key === 'terrain') {
      map.setTerrain(cb.checked ? { source: 'dem', exaggeration: EXAG } : null);
      if (S.zone) S.Z = zoneSprites(S.zone.grid, S.zone.fuel, cb.checked ? S.zone.elev : null, EXAG);
      if (S.buildings) prepareFlamesOnly();
      return;
    }
    if (key === 'smoke') {
      flames.smoke = cb.checked;
      return;
    }
    for (const id of LAYERS[key]) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', cb.checked ? 'visible' : 'none');
    if (key === 'iso') toggleIsoLabels();
    if (key === 'routes') toggleRouteMarkers();
  });
}

/** Recalcula la altura de las llamas de los edificios tras activar o quitar el relieve. */
function prepareFlamesOnly() {
  const g = S.zone.grid;
  const Z = S.Z;
  const c0x = Z.mx[0] - (Z.mx[1] - Z.mx[0]) / 2;
  const c0y = Z.my[0] - (Z.my[g.cols] - Z.my[0]) / 2;
  for (const b of S.bFlames || []) {
    const col = Math.floor((b.mx - c0x) / (Z.mx[1] - Z.mx[0]));
    const row = Math.floor((b.my - c0y) / (Z.my[g.cols] - Z.my[0]));
    b.mz = Z.mz[Math.max(0, Math.min(Z.mz.length - 1, row * g.cols + col))];
  }
}

// ---------------------------------------------------------------- teclado y ayuda
const help = $('#help');
$('#btn-help').addEventListener('click', () => help.showModal());
help.querySelector('[data-close]').addEventListener('click', () => help.close());

document.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  const typing = tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox';
  if (typing || tag === 'SELECT' || help.open || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'escape') {
    if (S.draft) finishFirebreak(false);
    else setTool(null);
  } else if (k === 'enter' && S.tool === 'firebreak' && S.draft) finishFirebreak(true);
  else if (k === 'f') setTool('ignition');
  else if (k === 'c') setTool('firebreak');
  else if (k === 'z') setTool('zone');
  else if (k === 's') simulate();
  else if (k === 'g') $('#btn-follow').click();
  else if (k === 'h') toggleClean();
  else if (k === '1') camera.preset('plan');
  else if (k === '2') camera.preset('oblique');
  else if (k === '3') camera.preset('low');
  else if (k === '?') help.showModal();
  else if (k === ' ' && tag !== 'BUTTON') {
    e.preventDefault();
    togglePlay();
  } else if ((k === 'arrowright' || k === 'arrowleft') && tag !== 'INPUT' && S.sim) {
    e.preventDefault();
    S.playing = false;
    updatePlay();
    setT(S.t + (k === 'arrowright' ? 1 : -1) * (e.shiftKey ? 10 : 1));
  } else if (k === 'delete' || k === 'backspace') {
    if (S.tool === 'firebreak' && S.firebreaks.length) {
      S.firebreaks.pop();
      renderFirebreaks();
      markStale();
    } else if (S.ignitions.length) removeIgnition(S.ignitions.at(-1));
  } else return;
});

renderIgnitions();
renderFirebreaks();
updateStartHint();

// Depuración: ?debug expone el estado en la consola
if (new URLSearchParams(location.search).has('debug')) window.__fu = { map, S, camera, flames, fire };
