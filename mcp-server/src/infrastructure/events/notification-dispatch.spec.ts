/**
 * DGX-1999: el parser de eventos del dispatch (qué mensaje merece banner y cuál no) y la firma de
 * máquina del cliente de alertas (golden: el mismo vector que produce el script pago-alerta).
 * DGX-2144: y el `destino` del aviso de chats (solo con destino=messages via en el cuerpo).
 */
import { parseMensajeEntrante } from './notification-dispatch';
import { firmarAlerta, enviarAlertaNormal } from '../alertas-client';

const json = (o: unknown) => Buffer.from(JSON.stringify(o));

describe('parseMensajeEntrante (DGX-1999)', () => {
  it('WhatsApp entrante: chat, remitente y texto', () => {
    const m = parseMensajeEntrante(
      'whatsapp.MessageReceived',
      json({ conversationId: '123@g.us', content: 'Mañana gymkana', pushName: 'Mireia', senderWaId: '34600@s.whatsapp.net' })
    );
    expect(m).toEqual({ chatId: '123@g.us', senderName: 'Mireia', text: 'Mañana gymkana' });
  });

  it('WhatsApp professional: el chatId sale namespaced como en la BD (migración 002)', () => {
    const m = parseMensajeEntrante(
      'whatsapp.MessageReceived',
      json({ account: 'professional', conversationId: '123@g.us', content: 'pedido', pushName: 'Cliente' })
    );
    expect(m).toEqual({ chatId: 'professional:123@g.us', senderName: 'Cliente', text: 'pedido' });
  });

  it('WhatsApp fromMe (nuestro móvil) y texto vacío: nada', () => {
    expect(
      parseMensajeEntrante('whatsapp.MessageReceived', json({ conversationId: '123@g.us', content: 'hola', fromMe: true }))
    ).toBeNull();
    expect(
      parseMensajeEntrante('whatsapp.MessageReceived', json({ conversationId: '123@g.us', content: '' }))
    ).toBeNull();
  });

  it('Telegram entrante usa chatTitle-agnostic sender y descarta el saliente', () => {
    const m = parseMensajeEntrante(
      'telegram.MessageReceived',
      json({ conversationId: '-100441', content: 'Va', senderFirstName: 'Ana', isOutbound: false })
    );
    // El evento lleva el id crudo de Telegram; la BD lo guarda como `tg_<id>`.
    expect(m).toEqual({ chatId: 'tg_-100441', senderName: 'Ana', text: 'Va' });
    const prof = parseMensajeEntrante(
      'telegram.MessageReceived',
      json({ account: 'professional', conversationId: '-100441', content: 'Va', senderFirstName: 'Ana', isOutbound: false })
    );
    expect(prof).toEqual({ chatId: 'professional:tg_-100441', senderName: 'Ana', text: 'Va' });
    expect(
      parseMensajeEntrante('telegram.MessageReceived', json({ conversationId: '-100441', content: 'Va', isOutbound: true }))
    ).toBeNull();
  });

  it('Instagram .received con `text`; otros subjects, nada', () => {
    const m = parseMensajeEntrante(
      'instagram.skirmshop.dm.received',
      json({ conversationId: 'ig-1', text: 'Hola!', senderUsername: 'cliente' })
    );
    // instagram-ingestion.service.ts es la dueña de la forma de la BD: ig_<cuenta>_thread_<id>.
    expect(m).toEqual({ chatId: 'ig_skirmshop_thread_ig-1', senderName: 'cliente', text: 'Hola!' });
    expect(parseMensajeEntrante('instagram.skirmshop.dm.sent', json({ conversationId: 'ig-1', text: 'Hola!' }))).toBeNull();
    expect(parseMensajeEntrante('whatsapp.MessageUpdated', json({ conversationId: 'x', content: 'edit' }))).toBeNull();
    expect(parseMensajeEntrante('whatsapp.MessageReceived', Buffer.from('no-json'))).toBeNull();
  });
});

describe('firmarAlerta (dgx.app.alertas.v1, guarda_maquina V2)', () => {
  it('firma estable sobre "<ts>.POST /api/alertas\\n<cuerpo>"', () => {
    // Vector golden (openssl dgst -hmac): si cambia la ruta o el orden, la API responde 401.
    expect(firmarAlerta('{"mensaje":"hola"}', 's3cr3to', '1700000000')).toBe(
      'ca752e4417ec5003057abe5a6000d1a42b0101044b525272de018c56be96e4dd'
    );
  });
});

describe('enviarAlertaNormal (DGX-2144)', () => {
  const antes = process.env.ALERTAS_HMAC_NOTIFICACIONES;
  beforeAll(() => { process.env.ALERTAS_HMAC_NOTIFICACIONES = 's3cr3to'; });
  afterAll(() => { process.env.ALERTAS_HMAC_NOTIFICACIONES = antes; });

  it('con destino=messages va en el cuerpo firmado; sin destino, el cuerpo de siempre', async () => {
    const cuerpos: string[] = [];
    global.fetch = jest.fn(async (_url: unknown, init: RequestInit) => {
      cuerpos.push(String(init.body));
      return { ok: true, status: 201, text: async () => '' } as Response;
    }) as never;
    await enviarAlertaNormal({ titulo: 't', mensaje: 'm', origen: 'o', destino: 'messages' });
    await enviarAlertaNormal({ titulo: 't', mensaje: 'm', origen: 'o' });
    expect(JSON.parse(cuerpos[0])).toMatchObject({ destino: 'messages', nivel: 'normal' });
    expect(JSON.parse(cuerpos[1])).not.toHaveProperty('destino');
  });
});
