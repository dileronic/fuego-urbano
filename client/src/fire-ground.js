// Suelo del incendio: cicatriz quemada, frente incandescente, brasas y previsión.
//
// Se dibuja con un shader en un canvas WebGL propio (fuera del mapa) a partir del tiempo
// de llegada de cada celda; MapLibre lo usa como fuente "canvas", así queda pegado al
// relieve 3D. El ruido del shader rompe la retícula y da bordes orgánicos.

const VS = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = vec2(a_pos.x * 0.5 + 0.5, 0.5 - a_pos.y * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 fragColor;
uniform sampler2D u_arr;
uniform vec2 u_cells;
uniform float u_t;
uniform float u_time;
uniform float u_forecast;

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) { float v = 0.0; float a = 0.5; for (int k = 0; k < 4; k++) { v += a * noise(p); p *= 2.03; a *= 0.5; } return v; }

void main() {
  vec2 c = v_uv * u_cells;                      // coordenadas en celdas
  vec2 warp = vec2(fbm(c * 0.45), fbm(c * 0.45 + 17.3)) - 0.5;
  vec2 uv = v_uv + warp * 1.25 / u_cells;       // bordes irregulares
  float a = texture(u_arr, uv).r;
  float age = u_t - a;

  vec3 charA = vec3(0.200, 0.160, 0.130);
  vec3 charB = vec3(0.370, 0.305, 0.255);
  vec3 ash = vec3(0.50, 0.46, 0.41);
  float n1 = fbm(c * 1.7) * 0.6 + fbm(c * 0.22 + 5.0) * 0.4;
  float n2 = noise(c * 6.0);
  vec3 charCol = mix(charA, charB, n1);
  charCol = mix(charCol, ash, smoothstep(0.68, 0.9, n2) * 0.45);

  vec3 col = vec3(0.0);
  float alpha = 0.0;

  if (age < 0.0) {
    // halo incandescente justo delante del frente
    float g = clamp(1.0 + age / 0.9, 0.0, 1.0);
    if (g > 0.0) {
      col = vec3(1.0, 0.52, 0.12);
      alpha = 0.55 * g * g;
    } else if (age > -u_forecast) {
      // previsión de los próximos minutos: trama diagonal ámbar muy suave
      float s = step(0.7, fract((c.x + c.y) * 1.6));
      float edge = smoothstep(-u_forecast, -u_forecast + 1.5, age);
      col = vec3(0.93, 0.58, 0.08);
      alpha = (0.05 + 0.10 * s) * edge;
    }
  } else {
    float flick = 0.75 + 0.25 * sin(u_time * 9.0 + n2 * 30.0);
    if (age < 1.3) {
      float hot = 1.0 - age / 1.3;
      col = mix(vec3(0.95, 0.36, 0.06), vec3(1.0, 0.82, 0.38), hot * flick);
      alpha = 0.96;
    } else if (age < 9.0) {
      float k = smoothstep(0.0, 1.0, (age - 1.3) / 7.7);
      col = mix(vec3(0.80, 0.25, 0.06), charCol, k);
      float emb = smoothstep(0.62 + 0.3 * k, 0.95, noise(c * 3.2 + floor(u_time * 2.0) * 0.0)) * flick;
      col = mix(col, vec3(1.0, 0.55, 0.12), emb * (1.0 - k * 0.5));
      alpha = 0.95;
    } else {
      col = charCol;
      float fade = 1.0 - smoothstep(15.0, 70.0, age);
      float sp = noise(c * 4.3 + 3.1);
      float emb = step(0.86, sp) * (0.5 + 0.5 * sin(u_time * (2.0 + sp * 3.0) + sp * 40.0)) * fade;
      col = mix(col, vec3(1.0, 0.48, 0.10), emb * 0.85);
      alpha = 0.94;
    }
  }
  fragColor = vec4(col, alpha);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
  return s;
}

function hexToRgb(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

export class FireGround {
  constructor(map) {
    this.map = map;
    this.canvas = document.createElement('canvas');
    this.fuelCanvas = document.createElement('canvas');
    this.gl = this.canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
    this.ok = !!this.gl;
    this.added = false;
    this.active = false;
    this.fuelVisible = false;
    if (this.ok) this.initGL();
  }

  initGL() {
    const gl = this.gl;
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VS));
    gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.prog = p;
    this.loc = Object.fromEntries(['u_arr', 'u_cells', 'u_t', 'u_time', 'u_forecast'].map((k) => [k, gl.getUniformLocation(p, k)]));
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const loc = gl.getAttribLocation(p, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.vao = vao;
    this.tex = gl.createTexture();
  }

  coords(g) {
    return [[g.west, g.north], [g.east, g.north], [g.east, g.south], [g.west, g.south]];
  }

  /** Añade las capas al mapa por debajo de `before` (los bloques 3D). */
  setZone(grid, fuel, fuels, before) {
    this.grid = grid;
    const scale = Math.max(2, Math.min(6, Math.floor(1400 / Math.max(grid.cols, grid.rows))));
    this.canvas.width = grid.cols * scale;
    this.canvas.height = grid.rows * scale;
    this.fuelCanvas.width = grid.cols;
    this.fuelCanvas.height = grid.rows;
    this.drawFuel(fuel, fuels);
    this.clear();
    const map = this.map;
    const coordinates = this.coords(grid);
    if (!this.added) {
      map.addSource('fuel', { type: 'canvas', canvas: this.fuelCanvas, coordinates, animate: false });
      map.addLayer({ id: 'fuel', type: 'raster', source: 'fuel', layout: { visibility: this.fuelVisible ? 'visible' : 'none' }, paint: { 'raster-opacity': 0.72, 'raster-resampling': 'nearest', 'raster-fade-duration': 0 } }, before);
      map.addSource('fire', { type: 'canvas', canvas: this.canvas, coordinates, animate: false });
      map.addLayer({ id: 'fire', type: 'raster', source: 'fire', paint: { 'raster-opacity': 1, 'raster-resampling': 'linear', 'raster-fade-duration': 0 } }, before);
      this.added = true;
    } else {
      map.getSource('fuel').setCoordinates(coordinates);
      map.getSource('fire').setCoordinates(coordinates);
      this.refresh('fuel');
    }
  }

  refresh(id) {
    const src = this.map.getSource(id);
    if (!src) return;
    src.play();
    requestAnimationFrame(() => {
      if (id !== 'fire' || !this.active) src.pause();
    });
  }

  drawFuel(fuel, fuels) {
    const g = this.grid;
    const ctx = this.fuelCanvas.getContext('2d');
    const img = ctx.createImageData(g.cols, g.rows);
    const colors = fuels.map((f) => hexToRgb(f.color));
    for (let i = 0; i < fuel.length; i++) {
      const [r, gg, b] = colors[fuel[i]] || [0, 0, 0];
      img.data.set([r, gg, b, 255], i * 4);
    }
    ctx.putImageData(img, 0, 0);
    if (this.added) this.refresh('fuel');
  }

  setFuelVisible(v) {
    this.fuelVisible = v;
    if (this.map.getLayer('fuel')) this.map.setLayoutProperty('fuel', 'visibility', v ? 'visible' : 'none');
  }

  /** `arrival`: Float32Array de minutos (Infinity = no llega). */
  setArrival(arrival) {
    if (!this.ok) return;
    const gl = this.gl;
    const g = this.grid;
    const data = new Float32Array(arrival.length);
    for (let i = 0; i < data.length; i++) data[i] = arrival[i] === Infinity ? 9999 : arrival[i];
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, g.cols, g.rows, 0, gl.RED, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.active = true;
    this.map.getSource('fire')?.play(); // la textura del canvas se refresca en cada fotograma
  }

  clear() {
    this.active = false;
    if (this.ok) {
      const gl = this.gl;
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.refresh('fire');
  }

  render(t, time, forecast = 15) {
    if (!this.active || !this.ok) return;
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.uniform1i(this.loc.u_arr, 0);
    gl.uniform2f(this.loc.u_cells, this.grid.cols, this.grid.rows);
    gl.uniform1f(this.loc.u_t, t);
    gl.uniform1f(this.loc.u_time, time);
    gl.uniform1f(this.loc.u_forecast, forecast);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}
