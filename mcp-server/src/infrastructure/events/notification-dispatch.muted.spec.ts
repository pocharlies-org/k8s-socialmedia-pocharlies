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
      if (sql.includes('notification_policies'))
        return { rows: [{ mode: 'instant', coalesce_s: 0 }] };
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
    expect(enviar.mock.calls[0][0]).toMatchObject({
      titulo: 'Grupo Sauvage',
      origen: 'socialmedia-notificaciones',
    });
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

/** Pool falso con la política indicada (`null` = sin fila = heredada). */
function poolPolitica(mode: string | null): Pool {
  return {
    query: async (sql: string) => {
      if (sql.includes('notification_policies')) {
        return { rows: mode === null ? [] : [{ mode, coalesce_s: 0 }] };
      }
      return { rows: [{ name: 'Chat de prueba' }] };
    },
  } as unknown as Pool;
}

function conLog(pool: Pool) {
  const d = new NotificationDispatcher(pool, 'nats://x');
  const logger = { info: jest.fn(), warn: jest.fn() };
  (d as unknown as { logger: typeof logger }).logger = logger;
  const handle = (
    d as unknown as { handle: (s: string, b: Uint8Array) => Promise<void> }
  ).handle.bind(d);
  return { logger, handle };
}

describe('DGX-2151: el emisor deja su decisión en el log', () => {
  const evento = { conversationId: '123@g.us', content: 'hola', pushName: 'Mireia' };
  const subject = 'whatsapp.MessageReceived';

  beforeEach(() => {
    enviar.mockClear();
    process.env.CONNECTOR_SHARED_SECRET = 'test-only-secret';
  });

  afterEach(() => {
    delete (globalThis as { fetch?: unknown }).fetch;
  });

  it('sin fila (heredada): loggea sin aviso y no envía', async () => {
    const { logger, handle } = conLog(poolPolitica(null));
    await handle(subject, json(evento));
    expect(enviar).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('sin aviso'));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('sin política (heredada)'));
  });

  it('política silent: loggea la política y no envía', async () => {
    const { logger, handle } = conLog(poolPolitica('silent'));
    await handle(subject, json(evento));
    expect(enviar).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('política silent'));
  });

  it('política digest: loggea la política (lo consume el cron) y no envía', async () => {
    const { logger, handle } = conLog(poolPolitica('digest'));
    await handle(subject, json(evento));
    expect(enviar).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('política digest'));
  });

  it('política instant y no silenciado: loggea el aviso entregado a Messages+', async () => {
    globalThis.fetch = fetchFalso(false);
    const { logger, handle } = conLog(poolPolitica('instant'));
    await handle(subject, json(evento));
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Messages+'));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('destino=messages'));
  });
});
