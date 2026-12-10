const SVG = 'http://www.w3.org/2000/svg';
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};

export const CARDINALS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSO', 'SO', 'OSO', 'O', 'ONO', 'NO', 'NNO'];
const NAMES = ['Norte', 'Nordeste', 'Este', 'Sudeste', 'Sur', 'Suroeste', 'Oeste', 'Noroeste'];
export const cardinalName = (deg) => NAMES[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
export const cardinal = (deg) => CARDINALS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

/** Brújula de dirección de viento (de dónde sopla). Arrastrable y operable con teclado. */
export function createCompass(svg, { value = 270, onChange }) {
  let current = value;
  svg.innerHTML = '';
  el('rect', { x: -56, y: -56, width: 112, height: 112, fill: 'rgba(255,255,255,0.55)', stroke: 'rgba(20,32,44,0.18)' }, svg);
  for (let d = 0; d < 360; d += 15) {
    const major = d % 90 === 0;
    const r0 = major ? 40 : d % 45 === 0 ? 44 : 47;
    const a = ((d - 90) * Math.PI) / 180;
    el('line', {
      x1: Math.cos(a) * r0, y1: Math.sin(a) * r0, x2: Math.cos(a) * 52, y2: Math.sin(a) * 52,
      stroke: major ? '#0b2d52' : 'rgba(20,32,44,0.25)', 'stroke-width': major ? 1.5 : 1,
    }, svg);
  }
  for (const [t, x, y] of [['N', 0, -30], ['E', 31, 4], ['S', 0, 37], ['O', -31, 4]]) {
    const tx = el('text', { x, y, 'text-anchor': 'middle', fill: '#0b2d52', 'font-size': 10, 'font-family': 'IBM Plex Mono', 'font-weight': 600 }, svg);
    tx.textContent = t;
  }
  // Flecha: apunta hacia donde va el viento; la cola marca de dónde viene.
  const g = el('g', {}, svg);
  el('line', { x1: 0, y1: -40, x2: 0, y2: 26, stroke: '#0b2d52', 'stroke-width': 2 }, g);
  el('path', { d: 'M0 38 -7 24H7z', fill: '#e8590c' }, g);
  el('rect', { x: -4, y: -46, width: 8, height: 8, fill: '#0b2d52' }, g);
  el('rect', { x: -3, y: -3, width: 6, height: 6, fill: '#ffffff', stroke: '#0b2d52' }, svg);

  const draw = () => {
    g.setAttribute('transform', `rotate(${current})`);
    svg.setAttribute('aria-valuenow', Math.round(current));
    svg.setAttribute('aria-valuetext', `${cardinal(current)}, ${Math.round(current)} grados`);
  };
  const set = (v, emit = true) => {
    current = ((Math.round(v) % 360) + 360) % 360;
    draw();
    if (emit) onChange?.(current);
  };
  const fromEvent = (ev) => {
    const r = svg.getBoundingClientRect();
    const x = ev.clientX - (r.left + r.width / 2);
    const y = ev.clientY - (r.top + r.height / 2);
    // el usuario señala de dónde viene el viento
    set(((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360);
  };
  svg.addEventListener('pointerdown', (ev) => {
    svg.setPointerCapture(ev.pointerId);
    fromEvent(ev);
    const move = (e) => fromEvent(e);
    const up = () => {
      svg.removeEventListener('pointermove', move);
      svg.removeEventListener('pointerup', up);
    };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerup', up);
  });
  svg.addEventListener('keydown', (ev) => {
    const step = ev.shiftKey ? 45 : 5;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') set(current + step);
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') set(current - step);
    else return;
    ev.preventDefault();
    ev.stopPropagation();
  });
  draw();
  return { set: (v) => set(v, false), get: () => current };
}

/** Gráfica de superficie frente a tiempo con marcador del minuto actual. */
export function drawAreaChart(svg, series, horizon, t) {
  const W = svg.clientWidth || 300;
  const H = svg.clientHeight || 120;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = '';
  const pad = { l: 34, r: 8, t: 8, b: 18 };
  const vals = series.areaHa;
  const maxV = Math.max(1, ...vals);
  const nice = niceMax(maxV);
  const X = (m) => pad.l + (m / horizon) * (W - pad.l - pad.r);
  const Y = (v) => H - pad.b - (v / nice) * (H - pad.t - pad.b);

  for (let k = 0; k <= 4; k++) {
    const v = (nice / 4) * k;
    el('line', { x1: pad.l, x2: W - pad.r, y1: Y(v), y2: Y(v), stroke: k === 0 ? 'rgba(20,32,44,0.3)' : 'rgba(20,32,44,0.08)' }, svg);
    const tx = el('text', { x: pad.l - 6, y: Y(v) + 3, 'text-anchor': 'end', fill: '#55626f', 'font-size': 9.5, 'font-family': 'IBM Plex Mono' }, svg);
    tx.textContent = v >= 10 ? Math.round(v) : v.toFixed(1);
  }
  const stepT = horizon <= 120 ? 30 : horizon <= 240 ? 60 : horizon <= 720 ? 180 : 360;
  for (let m = 0; m <= horizon; m += stepT) {
    const tx = el('text', { x: X(m), y: H - 4, 'text-anchor': 'middle', fill: '#55626f', 'font-size': 9.5, 'font-family': 'IBM Plex Mono' }, svg);
    tx.textContent = m >= 360 && m % 60 === 0 ? `${m / 60}h` : `${m}′`;
  }
  const pts = vals.map((v, i) => [X(i * series.step), Y(v)]);
  el('path', { d: `M${pts[0][0]} ${Y(0)}L${pts.map((p) => p.join(' ')).join('L')}L${pts.at(-1)[0]} ${Y(0)}Z`, fill: 'rgba(232,89,12,0.14)' }, svg);
  el('path', { d: `M${pts.map((p) => p.join(' ')).join('L')}`, fill: 'none', stroke: '#e8590c', 'stroke-width': 1.75 }, svg);
  const cur = interp(vals, series.step, t);
  el('line', { x1: X(t), x2: X(t), y1: pad.t, y2: H - pad.b, stroke: '#0b2d52', 'stroke-dasharray': '3 3' }, svg);
  el('rect', { x: X(t) - 3, y: Y(cur) - 3, width: 6, height: 6, fill: '#0b2d52' }, svg);
}

export function drawSpark(svg, series, horizon) {
  const W = svg.clientWidth || 600;
  const H = svg.clientHeight || 26;
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.innerHTML = '';
  const maxV = Math.max(1, ...series.areaHa);
  const pts = series.areaHa.map((v, i) => `${(i * series.step / horizon) * W} ${H - (v / maxV) * (H - 2)}`);
  el('path', { d: `M0 ${H}L${pts.join('L')}L${W} ${H}Z`, fill: 'rgba(232,89,12,0.14)' }, svg);
  el('path', { d: `M${pts.join('L')}`, fill: 'none', stroke: 'rgba(232,89,12,0.7)', 'stroke-width': 1 }, svg);
}

export function interp(vals, step, t) {
  const k = t / step;
  const i = Math.floor(k);
  if (i >= vals.length - 1) return vals.at(-1);
  return vals[i] + (vals[i + 1] - vals[i]) * (k - i);
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
