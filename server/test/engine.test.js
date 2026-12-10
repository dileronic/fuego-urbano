import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGrid, strokeLine, toXY, cellIndex } from '../lib/grid.js';
import { propagate } from '../lib/fire.js';
import { F } from '../lib/fuels.js';
import { buildGraph, timeDijkstra } from '../lib/roads.js';
import { ignitionSeeds } from '../lib/scenario.js';
import { toLonLat } from '../lib/grid.js';

const grid = makeGrid(40.45, -3.7, 3, 25); // 120 x 120 celdas
const N = grid.rows * grid.cols;
const center = (grid.rows / 2) * grid.cols + grid.cols / 2;
const flat = new Float32Array(N);
const calm = { windSpeed: 0, windDir: 270, rh: 30, temp: 25 };
const windy = { windSpeed: 30, windDir: 270, rh: 30, temp: 25 }; // sopla del oeste
const run = (fuel, weather, elev = flat) => propagate({ grid, fuel, elev, ignitions: [center], weather, horizon: 240 });
const at = (r, c) => r * grid.cols + c;
const R0 = grid.rows / 2;
const C0 = grid.cols / 2;

test('sin viento ni pendiente la propagación es simétrica', () => {
  const a = run(new Uint8Array(N).fill(F.PASTO), calm);
  const east = a[at(R0, C0 + 20)];
  const west = a[at(R0, C0 - 20)];
  const north = a[at(R0 - 20, C0)];
  assert.ok(Math.abs(east - west) < 0.01);
  assert.ok(Math.abs(east - north) / east < 0.05);
});

test('el viento del oeste acelera el avance hacia el este', () => {
  const a = run(new Uint8Array(N).fill(F.PASTO), windy);
  assert.ok(a[at(R0, C0 + 20)] * 3 < a[at(R0, C0 - 20)], 'cola mucho más lenta que la cabeza');
});

test('el fuego sube más rápido ladera arriba', () => {
  const elev = new Float32Array(N);
  for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) elev[at(r, c)] = c * 8; // sube hacia el este
  const a = run(new Uint8Array(N).fill(F.PASTO), calm, elev);
  assert.ok(a[at(R0, C0 + 20)] < a[at(R0, C0 - 20)]);
});

test('menor humedad acelera la propagación', () => {
  const fuel = new Uint8Array(N).fill(F.PASTO);
  const dry = run(fuel, { ...calm, rh: 10 });
  const wet = run(fuel, { ...calm, rh: 80 });
  assert.ok(dry[at(R0, C0 + 20)] < wet[at(R0, C0 + 20)]);
});

test('un cortafuegos continuo detiene el fuego, también en diagonal', () => {
  const fuel = new Uint8Array(N).fill(F.PASTO);
  // línea diagonal (x − y = 40, en celdas) que aísla la esquina noreste
  strokeLine(grid, fuel, [[40, -1], [grid.cols + 1, grid.cols - 39]], 1.25, F.CORTAFUEGOS);
  const a = run(fuel, windy);
  assert.ok(a[at(R0, C0 + 5)] < Infinity, 'el lado del foco sí arde');
  assert.equal(a[at(5, grid.cols - 5)], Infinity, 'la esquina noreste queda a salvo');
});

test('el agua no arde', () => {
  const fuel = new Uint8Array(N).fill(F.PASTO);
  fuel[at(R0, C0 + 10)] = F.AGUA;
  const a = run(fuel, windy);
  assert.equal(a[at(R0, C0 + 10)], Infinity);
});

test('las rutas esquivan los nodos alcanzados por el fuego', () => {
  // Cuadrícula de calles 3x3: A-B-C / D-E-F / G-H-I ; E arde
  const p = (r, c) => ({ lat: 40 + r * 0.001, lon: -3 + c * 0.001 });
  const ids = (r, c) => r * 3 + c + 1;
  const ways = [];
  let w = 1;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 2; c++) ways.push({ type: 'way', id: w++, tags: { highway: 'residential' }, nodes: [ids(r, c), ids(r, c + 1)], geometry: [p(r, c), p(r, c + 1)] });
  for (let c = 0; c < 3; c++) for (let r = 0; r < 2; r++) ways.push({ type: 'way', id: w++, tags: { highway: 'residential' }, nodes: [ids(r, c), ids(r + 1, c)], geometry: [p(r, c), p(r + 1, c)] });
  const G = buildGraph(ways);
  const node = (r, c) => [...Array(G.n).keys()].find((i) => Math.abs(G.lat[i] - p(r, c).lat) < 1e-9 && Math.abs(G.lon[i] - p(r, c).lon) < 1e-9);
  const burning = node(1, 1);
  const res = timeDijkstra(G, node(1, 0), 0, { blocked: (v) => v === burning, isTarget: (v) => v === node(1, 2) });
  assert.ok(res, 'existe ruta alternativa');
  const path = [];
  for (let v = res.target; v !== -1; v = res.prev[v]) path.push(v);
  assert.ok(!path.includes(burning));
});

test('cellIndex y toXY son coherentes', () => {
  const [x, y] = toXY(grid, grid.lon, grid.lat);
  assert.equal(Math.floor(x), grid.cols / 2);
  assert.equal(cellIndex(grid, grid.lon, grid.lat), at(Math.floor(y), Math.floor(x)));
});

test('tipos de foco: vegetación, estructural y explosión arrancan distinto', () => {
  const fuel = new Uint8Array(N).fill(F.PASTO);
  // edificio de 3x3 celdas pegado al este del punto
  for (let r = R0 - 1; r <= R0 + 1; r++) for (let c = C0 + 1; c <= C0 + 3; c++) fuel[at(r, c)] = F.EDIFICIO;
  const [lon, lat] = toLonLat(grid, C0 + 0.5, R0 + 0.5);

  const veg = ignitionSeeds(grid, fuel, { lon, lat, type: 'vegetacion' }, windy);
  assert.deepEqual(veg.seeds, [{ cell: at(R0, C0), t: 0 }]);

  const est = ignitionSeeds(grid, fuel, { lon, lat, type: 'estructural' }, windy);
  assert.ok(est.seeds.length >= 3, "arde el edificio, no solo una celda");
  assert.ok(est.seeds.every((s) => fuel[s.cell] === F.EDIFICIO && s.t === 8), 'sale al exterior en el minuto 8');

  const exp = ignitionSeeds(grid, fuel, { lon, lat, type: 'explosion' }, windy);
  assert.ok(exp.seeds.filter((s) => s.t < 1).length >= 9, 'bola de fuego en el radio (40 m = 9 celdas de 25 m)');
  const spots = exp.seeds.filter((s) => s.t >= 1);
  assert.ok(spots.length > 0 && spots.every((s) => s.cell % grid.cols > C0), 'pavesas a favor del viento (hacia el este)');

  const a = propagate({ grid, fuel, elev: flat, ignitions: exp.seeds, weather: windy, horizon: 240 });
  const b = propagate({ grid, fuel, elev: flat, ignitions: veg.seeds, weather: windy, horizon: 240 });
  assert.ok(a[at(R0, C0 + 30)] < b[at(R0, C0 + 30)], 'la explosión adelanta el frente');

  const lejos = toLonLat(grid, 5.5, 5.5);
  assert.ok(ignitionSeeds(grid, fuel, { lon: lejos[0], lat: lejos[1], type: 'estructural' }, windy).reason, 'sin edificio cerca se rechaza');
});
