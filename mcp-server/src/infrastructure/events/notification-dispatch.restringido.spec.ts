/**
 * MSG-65: Restringir chat oculta un chat en un dispositivo. El aviso push se difunde
 * a todos los iPhone sin decir a cuál va, así que si el chat está restringido en
 * alguno sale sin nombre ni texto (título y cuerpo genéricos). Si la tabla 064 no
 * existe, el helper se comporta como antes; ante otro error de BD falla cerrado.
 */
import { Pool } from 'pg';

jest.mock('../alertas-client', () => ({
  alertasConfigurado: () => true,
  enviarAlertaNormal: jest.fn(async () => ({ ok: true, status: 200, detalle: 'ok' })),
}));

import { enviarAlertaNormal } from '../alertas-client';
import { NotificationDispatcher } from './notification-dispatch';
import { chatRestringidoParaAvisos } from '../chat-restricted';

const enviar = enviarAlertaNormal as unknown as jest.Mock;

function poolCon(restringido: boolean): Pool {
  return {
    query: async (sql: string) => {
      if (sql.includes('notification_policies'))
        return { rows: [{ mode: 'instant', coalesce_s: 0 }] };
      if (sql.includes('dispositivos_restringidos')) return { rows: [{ restringido }] };
      if (sql.includes('silenciado')) return { rows: [{ silenciado: false }] };
      return { rows: [{ name: 'Grupo Sauvage' }] };
    },
  } as unknown as Pool;
}

async function dispatch(pool: Pool, event: unknown): Promise<void> {
  const d = new NotificationDispatcher(pool, 'nats://x');
  await (d as unknown as { handle: (s: string, data: Uint8Array) => Promise<void> }).handle(
    'whatsapp.MessageReceived',
    Buffer.from(JSON.stringify(event))
  );
}

describe('MSG-65: avisos de un chat restringido, sin nombre ni texto', () => {
  beforeEach(() => enviar.mockClear());

  it('restringido: título y cuerpo genéricos, sin remitente ni texto', async () => {
    await dispatch(poolCon(true), {
      conversationId: '123@g.us',
      content: 'secreto',
      pushName: 'Ana',
    });
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(enviar.mock.calls[0][0]).toMatchObject({
      titulo: 'Mensaje nuevo',
      mensaje: 'Tienes un mensaje nuevo',
      destino: 'messages',
    });
    const cuerpo = JSON.stringify(enviar.mock.calls[0][0]);
    expect(cuerpo).not.toContain('Ana');
    expect(cuerpo).not.toContain('secreto');
    expect(cuerpo).not.toContain('Sauvage');
  });

  it('no restringido: el aviso de siempre con nombre del chat y del remitente', async () => {
    await dispatch(poolCon(false), {
      conversationId: '123@g.us',
      content: 'hola',
      pushName: 'Ana',
    });
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(enviar.mock.calls[0][0]).toMatchObject({
      titulo: 'Grupo Sauvage',
      mensaje: 'Ana: hola',
    });
  });

  it('el helper consulta la tabla 064 y, si no existe, se comporta como antes', async () => {
    const sqls: string[] = [];
    const p = {
      query: async (sql: string) => {
        sqls.push(sql);
        throw Object.assign(new Error('relation "dispositivos_restringidos" does not exist'), {
          code: '42P01',
        });
      },
    } as unknown as Pool;
    expect(await chatRestringidoParaAvisos('123@g.us', p)).toBe(false);
    expect(sqls[0]).toContain('dispositivos_restringidos');
    expect(sqls[0]).toContain('external_id');
  });

  it('el helper falla cerrado ante cualquier otro error de BD', async () => {
    const p = {
      query: async () => {
        throw Object.assign(new Error('connection terminated'), { code: '57P01' });
      },
    } as unknown as Pool;
    expect(await chatRestringidoParaAvisos('123@g.us', p)).toBe(true);
  });

  it('al fusionar un aviso restringido con uno ya encolado, fuerza el título genérico', async () => {
    let restringido = false;
    const p = {
      query: async (sql: string) => {
        if (sql.includes('notification_policies'))
          return { rows: [{ mode: 'instant', coalesce_s: 0 }] };
        if (sql.includes('dispositivos_restringidos')) return { rows: [{ restringido }] };
        if (sql.includes('silenciado')) return { rows: [{ silenciado: false }] };
        return { rows: [{ name: 'Grupo Sauvage' }] };
      },
    } as unknown as Pool;
    let soltar: () => void = () => {};
    enviar.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          soltar = () => resolve({ ok: true, status: 200, detalle: 'ok' });
        })
    );
    const d = new NotificationDispatcher(p, 'nats://x');
    const h = (event: unknown) =>
      (d as unknown as { handle: (s: string, data: Uint8Array) => Promise<void> }).handle(
        'whatsapp.MessageReceived',
        Buffer.from(JSON.stringify(event))
      );
    const primero = h({ conversationId: '123@g.us', content: 'uno', pushName: 'Ana' });
    await new Promise(r => setImmediate(r));
    void h({ conversationId: '123@g.us', content: 'dos', pushName: 'Ana' });
    await new Promise(r => setImmediate(r));
    // El aviso encolado ya trae un cuerpo con el nombre y el texto (p. ej. de una ventana anterior).
    (d as unknown as { cola: { mensaje: string }[] }).cola[0].mensaje =
      '2 mensajes más · último: Ana: dos';
    restringido = true;
    void h({ conversationId: '123@g.us', content: 'secreto', pushName: 'Ana' });
    await new Promise(r => setImmediate(r));
    soltar();
    await primero;
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(enviar.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(enviar.mock.calls[1][0]).toMatchObject({
      titulo: 'Mensaje nuevo',
      mensaje: '2 mensajes nuevos',
      destino: 'messages',
    });
    const cuerpo = JSON.stringify(enviar.mock.calls[1][0]);
    expect(cuerpo).not.toContain('Sauvage');
    expect(cuerpo).not.toContain('Ana');
    expect(cuerpo).not.toContain('secreto');
  });
});
