/**
 * DGX-2373: una ráfaga en un chat con política instant no pierde avisos. La cola del
 * emisor agrupa los que llegan mientras hay uno en vuelo y reintenta el 429 del
 * difusor (6/min global, 30/h por clase) cuando cambia el minuto.
 */
import { Pool } from 'pg';

jest.mock('../alertas-client', () => ({
  alertasConfigurado: () => true,
  enviarAlertaNormal: jest.fn(),
}));

import { enviarAlertaNormal } from '../alertas-client';
import { NotificationDispatcher, esperaTras429 } from './notification-dispatch';

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const enviar = enviarAlertaNormal as unknown as jest.Mock;
const SUBJECT = 'whatsapp.MessageReceived';
const EVENTO = { conversationId: '123@g.us', content: 'hola', pushName: 'Ana' };

function poolInstant(): Pool {
  return {
    query: async (sql: string) => {
      if (sql.includes('notification_policies')) return { rows: [{ mode: 'instant', coalesce_s: 0 }] };
      if (sql.includes('silenciado')) return { rows: [{ silenciado: false }] };
      return { rows: [{ name: 'Chat de Dani' }] };
    },
  } as unknown as Pool;
}

const flush = () => new Promise(r => setImmediate(r));

async function hasta(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await flush();
  expect(cond()).toBe(true);
}

function dispatcher(esperaMs = 5) {
  const d = new NotificationDispatcher(poolInstant(), 'nats://x', undefined, () => esperaMs);
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  (d as unknown as { logger: typeof logger }).logger = logger;
  const handle = (texto: string) =>
    (d as unknown as { handle: (s: string, b: Uint8Array) => Promise<void> }).handle(
      SUBJECT,
      json({ ...EVENTO, content: texto })
    );
  return { d, logger, handle };
}

describe('DGX-2373: la ráfaga de mensajes instant no pierde avisos', () => {
  beforeEach(() => enviar.mockReset());

  it('agrupa los mensajes que llegan mientras hay uno en vuelo', async () => {
    let soltar!: (v: unknown) => void;
    enviar.mockImplementationOnce(() => new Promise(r => (soltar = r)));
    enviar.mockResolvedValue({ ok: true, status: 201, detalle: '' });
    const { d, handle } = dispatcher();
    const h1 = handle('uno');
    await hasta(() => enviar.mock.calls.length === 1);
    const resto = [handle('dos'), handle('tres'), handle('cuatro')];
    await hasta(() => (d as unknown as { cola: { count: number }[] }).cola[0]?.count === 3);
    soltar({ ok: true, status: 201, detalle: '' });
    await Promise.all([h1, ...resto]);
    expect(enviar).toHaveBeenCalledTimes(2);
    expect(enviar.mock.calls[0][0]).toMatchObject({ mensaje: 'Ana: uno', destino: 'messages' });
    expect(enviar.mock.calls[1][0]).toMatchObject({
      mensaje: '3 mensajes nuevos · último: Ana: cuatro',
      destino: 'messages',
    });
  });

  it('un 429 espera su turno, agrupa lo que llega y se reintenta sin perder el aviso', async () => {
    let llamada = 0;
    enviar.mockImplementation(async () => {
      llamada++;
      return llamada === 1
        ? { ok: false, status: 429, detalle: 'más de 6 alertas en un minuto: espera' }
        : { ok: true, status: 201, detalle: '' };
    });
    const { d, logger, handle } = dispatcher(100);
    const h1 = handle('uno');
    await hasta(() => logger.warn.mock.calls.length === 1);
    const h2 = handle('dos');
    await hasta(() => (d as unknown as { cola: { count: number }[] }).cola[0]?.count === 2);
    await Promise.all([h1, h2]);
    expect(enviar).toHaveBeenCalledTimes(2);
    expect(enviar.mock.calls[1][0].mensaje).toBe('2 mensajes nuevos · último: Ana: dos');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('429 en espera'));
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no entregada'));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('(2 mensajes)'));
  });

  it('una ráfaga que pasa de 6/min reintenta el rechazo y entrega todos los avisos', async () => {
    let llamada = 0;
    enviar.mockImplementation(async () => {
      llamada++;
      return llamada === 7
        ? { ok: false, status: 429, detalle: 'más de 6 alertas en un minuto: espera' }
        : { ok: true, status: 201, detalle: '' };
    });
    const { logger, handle } = dispatcher(5);
    for (let i = 1; i <= 8; i++) await handle(`m${i}`);
    expect(enviar).toHaveBeenCalledTimes(9);
    expect(enviar.mock.calls[7][0].mensaje).toBe('Ana: m7');
    expect(enviar.mock.calls[8][0].mensaje).toBe('Ana: m8');
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no entregada'));
  });

  it('esperaTras429 apunta al siguiente minuto', () => {
    expect(esperaTras429(0)).toBe(61_000);
    expect(esperaTras429(59_500)).toBe(1_500);
    expect(esperaTras429(30_000)).toBe(31_000);
  });
});
