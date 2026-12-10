async function req(path, opts = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new Error('No hay conexión con la API (¿está arrancado el servidor?)');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

export const api = {
  meta: () => req('/meta'),
  boundary: () => req('/boundary'),
  stations: () => req('/stations'),
  weather: (lat, lon) => req(`/weather?lat=${lat}&lon=${lon}`),
  createZone: (p) => req('/zones', { method: 'POST', body: p }),
  zone: (id) => req(`/zones/${id}`),
  buildings: (id) => req(`/zones/${id}/buildings`),
  simulate: (p) => req('/simulate', { method: 'POST', body: p }),
  routes: (p) => req('/routes', { method: 'POST', body: p }),
  fires: (year) => req('/fires' + (year ? `?year=${year}` : '')),
  fire: (id) => req(`/fires/${id}`),
};

export function decodeU16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Uint16Array(bytes.buffer);
}

export function decodeI16(b64) {
  return new Int16Array(decodeU8(b64).buffer);
}

export function decodeU8(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
