// CONTRACT: http.sauvage-admin.internal-worker.v1
// Cliente de la web hacia el proceso interno (INFRA-2497). La web no tiene
// token del bot ni secreto de conectores: todo eso vive en el worker.
import { fetchWithTimeout } from './http.mjs';

export class WorkerClient {
  constructor({ baseUrl, token }) {
    this.baseUrl = baseUrl;
    this.token = token;
  }

  async call(path, { method = 'POST', body, timeoutMs = 10000 } = {}) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      timeoutMs
    );
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }

  async verifyLogin(payload) {
    const r = await this.call('/internal/verify-login', { body: payload });
    if (r.status !== 200 || !r.json) throw new Error(`worker verify-login ${r.status}`);
    return r.json;
  }

  async checkAdmin(userId) {
    const r = await this.call('/internal/check-admin', { body: { userId } });
    if (r.status !== 200 || !r.json) throw new Error(`worker check-admin ${r.status}`);
    return r.json;
  }

  async deduceBanned(userId) {
    try {
      const r = await this.call('/internal/banned/deduce', { body: { userId: String(userId) }, timeoutMs: 25000 });
      return r.status === 200 && r.json ? r.json : { deduction: null, reason: 'error' };
    } catch {
      return { deduction: null, reason: 'error' };
    }
  }

  async decide(payload) {
    const r = await this.call('/internal/decisions/decide', { body: payload, timeoutMs: 30000 });
    return { status: r.status, json: r.json };
  }

  async getPhoto(userId) {
    const res = await fetchWithTimeout(
      `${this.baseUrl}/internal/photo/${encodeURIComponent(userId)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${this.token}` } },
      25000
    );
    if (res.status !== 200) {
      const st = res.status === 404 || res.status === 403 ? res.status : 502;
      return { status: st, contentType: null, body: null };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 6 * 1024 * 1024) return { status: 404, contentType: null, body: null };
    const raw = String(res.headers.get('content-type') || '').split(';')[0].trim();
    const contentType = ['image/jpeg', 'image/png', 'image/webp'].includes(raw) ? raw : 'application/octet-stream';
    return { status: 200, contentType, body: buf };
  }
}
