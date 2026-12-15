/**
 * DGX-2150, la línea que decide: un chat con política `instant` silenciado en la
 * red NO produce banner, y uno no silenciado SÍ. Aquí vive la precedencia medida
 * (criterios 2 y 3): el dispatch consulta el silenciado de la red antes de enviar.
 */
import { Pool } from 'pg';

jest.mock('../alertas-client', () => ({
  alertasConfigurado: () => true,
  enviarAlertaNormal: jest.fn(async () => ({ ok: true, status: 200, detalle: 'ok' })),
}));

import { enviarAlertaNormal } from '../alertas-client';
import { NotificationDispatcher } from './notification-dispatch';

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const enviar = enviarAlertaNormal as unknown as jest.Mock;

/** Pool falso: política `instant` siempre; el silenciado efectivo lo manda `waSilenciado`. */
function poolFalso(waSilenciado: boolean): Pool {
  return {
    query: async (sql: string) => {
      if (sql.includes('notification_policies')) return { rows: [{ mode: 'instant', coalesce_s: 0 }] };
      if (sql.includes('silenciado')) return { rows: [{ silenciado: waSilenciado }] };
      return { rows: [{ name: 'Grupo Sauvage' }] };
    },
  } as unknown as Pool;
}

function fetchFalso(muted: boolean): typeof fetch {
  return (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ muted }),
  })) as unknown as typeof fetch;
}

async function dispatch(pool: Pool, subject: string, event: unknown): Promise<void> {
  const d = new NotificationDispatcher(pool, 'nats://x');
  await (d as unknown as { handle: (s: string, data: Uint8Array) => Promise<void> }).handle(
    subject,
    json(event)
  );
}

describe('dispatch DGX-2150: el silenciado de la red manda sobre `instant`', () => {
  beforeEach(() => {
    enviar.mockClear();
    process.env.CONNECTOR_SHARED_SECRET = 'test-only-secret';
  });

  afterEach(() => {
    delete (globalThis as { fetch?: unknown }).fetch;
  });

  it('Telegram silenciado + política instant: sin banner (precedencia medida)', async () => {
    globalThis.fetch = fetchFalso(true);
    await dispatch(poolFalso(false), 'telegram.MessageReceived', {
      conversationId: '-100441',
      content: 'hola',
      senderFirstName: 'Ana',
      isOutbound: false,
    });
    expect(enviar).not.toHaveBeenCalled();
  });

  it('Telegram NO silenciado + política instant: su banner normal', async () => {
    globalThis.fetch = fetchFalso(false);
    await dispatch(poolFalso(false), 'telegram.MessageReceived', {
      conversationId: '-100441',
      content: 'hola',
      senderFirstName: 'Ana',
      isOutbound: false,
    });
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(enviar.mock.calls[0][0]).toMatchObject({ titulo: 'Grupo Sauvage', origen: 'socialmedia-notificaciones' });
  });

  it('WhatsApp silenciado en la BD (política instant): sin banner', async () => {
    await dispatch(poolFalso(true), 'whatsapp.MessageReceived', {
      conversationId: '123@g.us',
      content: 'hola',
      pushName: 'Mireia',
    });
    expect(enviar).not.toHaveBeenCalled();
  });

  it('WhatsApp no silenciado: su banner normal', async () => {
    await dispatch(poolFalso(false), 'whatsapp.MessageReceived', {
      conversationId: '123@g.us',
      content: 'hola',
      pushName: 'Mireia',
    });
    expect(enviar).toHaveBeenCalledTimes(1);
  });
});
