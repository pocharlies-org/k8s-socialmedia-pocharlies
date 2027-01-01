// Utilidades HTTP mínimas sobre node:http (INFRA-2497). Sin framework.
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function readBody(req, limit = 32 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'body_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req, limit = 32 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not_object');
    return v;
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export async function readForm(req, limit = 32 * 1024) {
  const buf = await readBody(req, limit);
  return new URLSearchParams(buf.toString('utf8'));
}

export function send(res, status, headers, body) {
  const payload = body == null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, { ...headers, 'Content-Length': payload.length });
  res.end(payload);
}

export function redirect(res, location, extraHeaders = {}) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
}

export function safePath(urlPath) {
  // Quita query, normaliza y no deja rutas con .. ni dobles barras.
  const p = String(urlPath || '/').split('?')[0];
  if (!p.startsWith('/') || p.includes('..') || p.includes('\\') || p.includes('\0')) return null;
  return p;
}

export async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}
