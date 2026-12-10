// Acceso a servicios externos con caché en disco (gzip) y reintentos.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = process.env.FU_CACHE_DIR || path.resolve(here, '..', '.cache');
export const USER_AGENT = 'FuegoUrbano/0.1 (prototipo educativo)';

const DAY = 86400_000;

function keyFile(ns, key, ext) {
  const h = createHash('sha1').update(key).digest('hex').slice(0, 20);
  return path.join(CACHE_DIR, ns, `${h}.${ext}`);
}

async function fresh(file, ttlDays) {
  try {
    const s = await stat(file);
    return Date.now() - s.mtimeMs < ttlDays * DAY;
  } catch {
    return false;
  }
}

export async function cacheGet(ns, key, ttlDays, { binary = false } = {}) {
  const file = keyFile(ns, key, binary ? 'bin.gz' : 'json.gz');
  if (!(await fresh(file, ttlDays))) return null;
  try {
    const raw = gunzipSync(await readFile(file));
    return binary ? raw : JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
}

export async function cachePut(ns, key, value, { binary = false } = {}) {
  const file = keyFile(ns, key, binary ? 'bin.gz' : 'json.gz');
  await mkdir(path.dirname(file), { recursive: true });
  const raw = binary ? value : Buffer.from(JSON.stringify(value));
  await writeFile(file, gzipSync(raw, { level: 6 }));
}

export async function fetchWithTimeout(url, opts = {}, timeoutMs = 30_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': USER_AGENT, ...(opts.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJson(url, opts = {}, timeoutMs = 30_000) {
  const res = await fetchWithTimeout(url, opts, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${new URL(url).host}`);
  return res.json();
}

export async function fetchBuffer(url, timeoutMs = 30_000) {
  const res = await fetchWithTimeout(url, {}, timeoutMs);
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${new URL(url).host}`);
  return Buffer.from(await res.arrayBuffer());
}
