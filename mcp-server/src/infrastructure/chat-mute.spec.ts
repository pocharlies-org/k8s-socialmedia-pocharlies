/**
 * DGX-2150: el silenciado de la red manda sobre la política de avisos.
 * - WhatsApp: la lectura efectiva de `conversations` (misma fórmula que la consola).
 * - Telegram: pregunta viva al conector (`GET /api/v1/chats/:id/muted`), por cuenta.
 * - Fallo del conector: fail-open (se manda el aviso, como antes de DGX-2150).
 * - Dispatch: chat silenciado con política `instant` → sin banner; no silenciado → banner.
 */
import { Pool } from 'pg';
import { chatSilenciadoEnLaRed } from './chat-mute';

const poolQueDevuelve = (silenciado: unknown): Pool =>
  ({
    query: async () => ({ rows: [{ silenciado }] }),
  }) as unknown as Pool;

describe('chatSilenciadoEnLaRed (DGX-2150)', () => {
  it('WhatsApp: lee el estado efectivo de conversations (muted AND sin expirar)', async () => {
    let sql = '';
    const pool = {
      query: async (q: string) => {
        sql = q;
        return { rows: [{ silenciado: true }] };
      },
    } as unknown as Pool;
    await expect(chatSilenciadoEnLaRed('123@g.us', pool)).resolves.toBe(true);
    // La fórmula es la de la consola (dgx-messages): un mute temporal caducado no silencia.
    expect(sql).toMatch(/COALESCE\(muted, FALSE\) AND \(mute_until IS NULL OR mute_until > NOW\(\)\)/);
    await expect(chatSilenciadoEnLaRed('professional:123@g.us', pool)).resolves.toBe(true);
  });

  it('Telegram: pregunta al conector de SU cuenta con la firma de conector', async () => {
    process.env.CONNECTOR_SHARED_SECRET = 'test-only-secret';
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url: String(url), headers: init.headers });
      return { ok: true, status: 200, json: async () => ({ muted: true }) } as unknown as Response;
    }) as unknown as typeof fetch;

    await expect(chatSilenciadoEnLaRed('tg_-100441', poolQueDevuelve(false), { fetchImpl })).resolves.toBe(true);
    expect(calls[0].url).toBe('http://tg-personal/api/v1/chats/-100441/muted');
    expect(calls[0].headers['x-connector-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);

    await expect(
      chatSilenciadoEnLaRed('professional:tg_-100441', poolQueDevuelve(false), { fetchImpl })
    ).resolves.toBe(true);
    expect(calls[1].url).toBe('http://tg-professional/api/v1/chats/-100441/muted');
  });

  it('Telegram: sin silenciado, sin fila de conector o con fallo → se manda el aviso (fail-open)', async () => {
    const sinMute = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ muted: false }),
    })) as unknown as typeof fetch;
    await expect(chatSilenciadoEnLaRed('tg_-100441', poolQueDevuelve(false), { fetchImpl: sinMute })).resolves.toBe(false);

    const http500 = (async () => ({ ok: false, status: 500, json: async () => ({}) })) as unknown as typeof fetch;
    await expect(chatSilenciadoEnLaRed('tg_-100441', poolQueDevuelve(false), { fetchImpl: http500 })).resolves.toBe(false);

    const roto = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const warns: string[] = [];
    await expect(
      chatSilenciadoEnLaRed('tg_-100441', poolQueDevuelve(false), { fetchImpl: roto, logger: { warn: m => warns.push(m) } })
    ).resolves.toBe(false);
    expect(warns[0]).toContain('se manda el aviso');
  });

  it('Instagram: la red no tiene silenciado de chat', async () => {
    const fetchImpl = (async () => {
      throw new Error('no debe llamar al conector');
    }) as unknown as typeof fetch;
    await expect(
      chatSilenciadoEnLaRed('ig_skirmshop_thread_ig-1', poolQueDevuelve(true), { fetchImpl })
    ).resolves.toBe(false);
  });
});
