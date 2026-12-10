// Llamas y humo como capa WebGL dentro del mapa (renderingMode 3d: respetan la
// profundidad de edificios y relieve). Cada llama es un plano con un shader de fuego
// procedural; en vista cenital se tumba sobre el suelo y se levanta al inclinar la cámara.
import * as maplibregl from 'maplibre-gl';

const VS = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec3 a_pos;
layout(location = 2) in vec4 a_attr; // tamaño (u. mercator), semilla, intensidad, tipo (0 llama, 1 humo)
uniform mat4 u_matrix;
uniform vec3 u_right;
uniform vec3 u_up;
uniform vec2 u_wind;
uniform float u_scale;
out vec2 v_uv;
out float v_seed;
out float v_life;
out float v_kind;
void main() {
  float kind = a_attr.w;
  float s = a_attr.x * (kind < 0.5 ? u_scale : 1.0);
  vec2 c = a_corner;
  vec3 p = a_pos;
  if (kind < 0.5) {
    float h = c.y * c.y;
    p += u_right * c.x * s * 0.62 + u_up * c.y * s * 1.15 + vec3(u_wind, 0.0) * h * s * 0.5;
  } else {
    p += u_right * c.x * s * 0.5 + u_up * (c.y - 0.5) * s;
  }
  gl_Position = u_matrix * vec4(p, 1.0);
  v_uv = c;
  v_seed = a_attr.y;
  v_life = a_attr.z;
  v_kind = kind;
}`;

const FS = `#version 300 es
precision highp float;
in vec2 v_uv;
in float v_seed;
in float v_life;
in float v_kind;
uniform float u_time;
out vec4 fragColor;
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) { float v = 0.0; float a = 0.5; for (int k = 0; k < 4; k++) { v += a * noise(p); p *= 2.07; a *= 0.5; } return v; }
void main() {
  if (v_kind < 0.5) {
    float t = u_time * 1.7 + v_seed * 13.0;
    vec2 p = v_uv;
    float n = fbm(vec2(p.x * 1.6 + v_seed * 9.0, p.y * 2.3 - t * 1.9));
    float n2 = noise(vec2(p.x * 4.0 + v_seed, p.y * 5.0 - t * 3.1));
    // lengua de fuego: base ancha y redondeada, punta que ondula con el ruido
    float width = 0.9 * sqrt(max(0.0, 1.0 - p.y)) * (0.75 + 0.25 * sin(p.y * 3.1416)) + 0.04;
    float sway = (n - 0.5) * 0.7 * p.y * p.y;
    float d = abs(p.x + sway) / width;
    float body = 1.0 - smoothstep(0.35, 1.0, d + (n - 0.5) * 1.1 + p.y * 0.3 - n2 * 0.45);
    body *= smoothstep(0.0, 0.12, p.y + 0.04);
    float inten = body * (0.75 + 0.55 * n);
    vec3 col = mix(vec3(0.86, 0.20, 0.03), vec3(1.0, 0.52, 0.07), smoothstep(0.12, 0.5, inten));
    col = mix(col, vec3(1.0, 0.86, 0.45), smoothstep(0.6, 1.0, inten));
    float a = smoothstep(0.08, 0.36, inten);
    // halo anaranjado que funde las llamas vecinas
    float glow = (1.0 - smoothstep(0.0, 1.0, length(vec2(p.x * 0.8, p.y - 0.25)))) * 0.28;
    vec3 c = col * a + vec3(1.0, 0.45, 0.1) * glow * (1.0 - a);
    float al = (a + glow * (1.0 - a)) * v_life;
    fragColor = vec4(c * v_life, al);
  } else {
    vec2 p = vec2(v_uv.x, v_uv.y * 2.0 - 1.0);
    float r = length(p);
    float n = fbm(p * 1.8 + v_seed * 7.0 + vec2(0.0, -u_time * 0.15));
    float puff = (1.0 - smoothstep(0.2, 1.0, r + (n - 0.5) * 0.7));
    float a = puff * v_life * (0.5 + 0.5 * n);
    vec3 col = mix(vec3(0.42, 0.39, 0.36), vec3(0.70, 0.67, 0.62), n);
    fragColor = vec4(col * a, a);
  }
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

const FLOATS = 7; // x, y, z, tamaño, semilla, intensidad, tipo
const MAX = 6000;

export class FlameLayer {
  constructor() {
    this.id = 'flames';
    this.type = 'custom';
    this.renderingMode = '3d';
    this.data = new Float32Array(MAX * FLOATS);
    this.count = 0;
    this.time = 0;
    this.wind = [0, 0];
    this.windK = 0.5;
    this.smoke = true;
  }

  onAdd(map, gl) {
    this.map = map;
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.loc = Object.fromEntries(['u_matrix', 'u_right', 'u_up', 'u_wind', 'u_time', 'u_scale'].map((k) => [k, gl.getUniformLocation(p, k)]));

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, 0, 1, 0, -1, 1, -1, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.inst = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, FLOATS * 4, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, FLOATS * 4, 12);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
  }

  /**
   * Prepara las instancias para el minuto `t`.
   * cells: { mx, my, mz, size, order, arrival } precalculado por zona (ver prepareZone).
   */
  update(t, Z, buildings, time) {
    this.time = time;
    const d = this.data;
    let k = 0;
    const push = (x, y, z, s, seed, life, kind) => {
      if (k >= MAX) return;
      const o = k * FLOATS;
      d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = s; d[o + 4] = seed; d[o + 5] = life; d[o + 6] = kind;
      k++;
    };
    if (Z && Z.order) {
      const { order, arrival, mx, my, mz, size, mpm, jitter } = Z;
      // Llamas del frente: celdas que se encendieron en los últimos minutos
      const FRONT = 6;
      const lo = lowerBound(order, arrival, t - FRONT);
      const hi = lowerBound(order, arrival, t);
      const n = hi - lo;
      const step = Math.max(1, n / 3800);
      for (let q = lo; q < hi; q += step) {
        const i = order[Math.floor(q)];
        if (!size[i]) continue;
        const age = t - arrival[i];
        // llamas altas en el frente, más bajas y escasas en la franja que sigue ardiendo
        const life = (age < 1.6 ? 1 : Math.max(0, 1 - (age - 1.6) / (FRONT - 1.6)) * 0.85) * (age < 0.25 ? age / 0.25 : 1);
        if (age > 2 && hash(i + 29) > 0.45) continue;
        const h = hash(i);
        const shrink = age < 1.6 ? 1 : 0.55 + 0.45 * life;
        push(mx[i] + (h - 0.5) * jitter, my[i] + (hash(i + 7) - 0.5) * jitter, mz[i], size[i] * (0.7 + 0.6 * h) * shrink * mpm, h * 97, Math.max(0.12, life), 0);
        if (n < 1600 && size[i] > 8) push(mx[i] + (hash(i + 11) - 0.5) * jitter, my[i] + (hash(i + 13) - 0.5) * jitter, mz[i], size[i] * 0.6 * mpm, h * 53 + 5, Math.max(0.15, life * 0.8), 0);
      }
      // Edificios en llamas
      if (buildings) {
        for (const b of buildings) {
          const age = t - b.ta;
          if (b.ta < 0 || age < 0 || age > 12) continue;
          const life = age < 1 ? age : Math.min(1, (12 - age) / 4);
          const s = (12 + Math.min(30, b.h) * 0.8) * mpm;
          push(b.mx, b.my, b.mz + b.h * 0.85 * mpm, s * 1.2, b.seed, life, 0);
          if (b.h > 12) push(b.mx + s * 0.3, b.my - s * 0.2, b.mz + b.h * 0.6 * mpm, s * 0.9, b.seed + 3, life * 0.9, 0);
        }
      }
      // Humo: columnas que suben y derivan con el viento desde la zona activa
      if (this.smoke) {
        const lo2 = lowerBound(order, arrival, t - 30);
        const hi2 = lowerBound(order, arrival, t - 1);
        const m = hi2 - lo2;
        const step2 = Math.max(1, m / 520);
        const [wx, wy] = this.wind;
        for (let q = lo2; q < hi2; q += step2) {
          const i = order[Math.floor(q)];
          const h = hash(i + 3);
          const ph = (time * 0.05 + h) % 1;
          const age = t - arrival[i];
          // densa sobre el fuego y cada vez más tenue al subir y derivar
          const life = Math.min(1, ph * 6) * (1 - ph) ** 1.6 * 0.42 * (1 - age / 30);
          const rise = (12 + ph * 190) * mpm;
          const drift = ph * 220 * mpm * (0.35 + this.windK);
          push(mx[i] + wx * drift, my[i] + wy * drift, mz[i] + rise, (22 + ph * 110) * mpm, h * 51, life, 1);
        }
      }
    }
    this.count = k;
  }

  render(gl, args) {
    if (!this.count) return;
    const map = this.map;
    const b = (map.getBearing() * Math.PI) / 180;
    const pitchK = Math.min(1, Math.max(0.12, map.getPitch() / 50));
    const right = [Math.cos(b), Math.sin(b), 0];
    const ground = [Math.sin(b), -Math.cos(b), 0];
    // eje "arriba": del plano del suelo (vista cenital) a la vertical (vista inclinada)
    let up = [ground[0] * (1 - pitchK), ground[1] * (1 - pitchK), pitchK];
    const len = Math.hypot(...up);
    up = up.map((v) => v / len);

    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.inst);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data, 0, this.count * FLOATS);
    const matrix = args.defaultProjectionData?.mainMatrix || args.modelViewProjectionMatrix;
    gl.uniformMatrix4fv(this.loc.u_matrix, false, matrix);
    gl.uniform3fv(this.loc.u_right, right);
    gl.uniform3fv(this.loc.u_up, up);
    gl.uniform2fv(this.loc.u_wind, this.wind.map((v) => v * this.windK));
    gl.uniform1f(this.loc.u_time, this.time);
    // de lejos las llamas conservan un tamaño mínimo en pantalla (~9 px para una llama de 20 m)
    const mpp = (156543.03 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / 2 ** map.getZoom();
    gl.uniform1f(this.loc.u_scale, Math.min(2, Math.max(1, (9 * mpp) / 20)));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(false);
    gl.disable(gl.CULL_FACE);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.count);
    gl.bindVertexArray(null);
  }

  /** Dirección hacia la que sopla el viento (grados de procedencia → vector mercator). */
  setWind(fromDeg, speedKmh) {
    const to = ((fromDeg + 180) * Math.PI) / 180;
    this.wind = [Math.sin(to), -Math.cos(to)];
    this.windK = Math.min(1, speedKmh / 40);
  }
}

function hash(i) {
  let x = Math.imul(i ^ 0x9e3779b9, 0x85ebca6b);
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35);
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function lowerBound(order, arrival, v) {
  let lo = 0;
  let hi = order.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (arrival[order[m]] < v) lo = m + 1;
    else hi = m;
  }
  return lo;
}

// Tamaño de llama por combustible (m de anchura)
const FLAME_M = { 5: 11, 6: 17, 7: 26, 8: 17, 9: 11, 12: 13, 3: 12, 4: 14, 2: 18, 11: 4 };

/** Precalcula posiciones mercator, altura y tamaño de llama de cada celda de la zona. */
export function zoneSprites(grid, fuel, elev, exaggeration) {
  const n = grid.cols * grid.rows;
  const mx = new Float32Array(n);
  const my = new Float32Array(n);
  const mz = new Float32Array(n);
  const size = new Float32Array(n);
  const c0 = maplibregl.MercatorCoordinate.fromLngLat([grid.west, grid.north]);
  const c1 = maplibregl.MercatorCoordinate.fromLngLat([grid.east, grid.south]);
  const mpm = maplibregl.MercatorCoordinate.fromLngLat([(grid.west + grid.east) / 2, (grid.north + grid.south) / 2]).meterInMercatorCoordinateUnits();
  const dx = (c1.x - c0.x) / grid.cols;
  const dy = (c1.y - c0.y) / grid.rows;
  const k = grid.cellM / 25;
  for (let i = 0; i < n; i++) {
    const r = (i / grid.cols) | 0;
    const c = i - r * grid.cols;
    mx[i] = c0.x + (c + 0.5) * dx;
    my[i] = c0.y + (r + 0.5) * dy;
    mz[i] = (elev ? elev[i] : 0) * exaggeration * mpm;
    size[i] = (FLAME_M[fuel[i]] || 0) * Math.sqrt(k);
  }
  return { mx, my, mz, size, mpm, jitter: Math.abs(dx) };
}
