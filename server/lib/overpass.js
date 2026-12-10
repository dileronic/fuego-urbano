// Cliente Overpass (OpenStreetMap) con caché y reparto en paralelo entre servidores.
//
// Cada servidor Overpass admite unas 2 consultas simultáneas por IP. Las consultas se
// reparten entre los servidores disponibles (2 huecos en cada uno), y si uno falla o está
// saturado la consulta se reintenta en otro.
import { cacheGet, cachePut, fetchWithTimeout } from './net.js';

const ENDPOINTS = (process.env.FU_OVERPASS ||
  'https://overpass-api.de/api/interpreter,https://maps.mail.ru/osm/tools/overpass/api/interpreter')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const SLOTS_PER_ENDPOINT = 2;
const pool = ENDPOINTS.map((url) => ({ url, host: new URL(url).host, busy: 0, failures: 0 }));
const waiters = [];

function release() {
  while (waiters.length) {
    const w = waiters[0];
    const ep = pick(w.exclude);
    if (!ep) return;
    waiters.shift();
    ep.busy++;
    w.resolve(ep);
  }
}

function pick(exclude) {
  const free = pool
    .filter((e) => e.busy < SLOTS_PER_ENDPOINT && !exclude.has(e.host))
    .sort((a, b) => a.failures - b.failures || a.busy - b.busy);
  return free[0] || null;
}

function acquire(exclude) {
  const ep = pick(exclude);
  if (ep) {
    ep.busy++;
    return Promise.resolve(ep);
  }
  return new Promise((resolve) => waiters.push({ exclude, resolve }));
}

async function ask(ep, query, timeoutMs) {
  const res = await fetchWithTimeout(
    ep.url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'data=' + encodeURIComponent(query),
    },
    timeoutMs,
  );
  const text = await res.text();
  if (!res.ok || !text.trimStart().startsWith('{')) {
    throw new Error(`HTTP ${res.status} ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
  }
  const json = JSON.parse(text);
  if (json.remark && /runtime error|timed out|out of memory/i.test(json.remark)) throw new Error(json.remark);
  return json;
}

export async function overpass(query, { ttlDays = 14, timeoutMs = 150_000 } = {}) {
  const cached = await cacheGet('overpass', query, ttlDays);
  if (cached) return cached;

  const errors = [];
  for (let round = 0; round < 2; round++) {
    if (round > 0) await new Promise((r) => setTimeout(r, 3000));
    const tried = new Set();
    while (tried.size < pool.length) {
      const ep = await acquire(tried);
      try {
        const json = await ask(ep, query, timeoutMs);
        ep.failures = Math.max(0, ep.failures - 1);
        await cachePut('overpass', query, json);
        return json;
      } catch (err) {
        ep.failures++;
        tried.add(ep.host);
        errors.push(`${ep.host}: ${err.message}`);
      } finally {
        ep.busy--;
        release();
      }
    }
  }
  throw new Error('OpenStreetMap (Overpass) no responde: ' + errors.slice(-2).join(' | '));
}

export const bboxStr = (b) => `${b.south.toFixed(6)},${b.west.toFixed(6)},${b.north.toFixed(6)},${b.east.toFixed(6)}`;
