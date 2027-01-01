import { generateHMACSignature } from '@mcp-socialmedia/shared';

/**
 * Cliente HTTP fino del conector de Telegram (INFRA-745).
 *
 * El bot NO abre clientes MTProto: la sesion es propiedad del proceso del
 * conector (veredicto del architect, INFRA-125). Todo lo que hace con Telegram
 * pasa por las rutas firmadas de `connectors/telegram/src/api/controller.ts`:
 *   GET  /chats/:id/participants  (barrido paginado por offset,
 *        http.telegram-connector.chats-participants.v2 — v1 intacta para quien no pasa offset)
 *   GET  /peers/:id/photos        (fotos,    http.telegram-connector.peers-photos.v1 —
 *        INFRA-1655: un miembro cumple si CUALQUIER foto visible muestra la cara)
 *   GET  /me                      (chat de Dani = self-chat de la cuenta personal)
 *   POST /messages/:chatId        (informe,  http.telegram-connector.messages-send.v1)
 *
 * La firma es la de la casa (`generateHMACSignature`, shared/src/crypto/
 * encryption.ts): `sha256=<hex>` de `<ts>:<JSON del cuerpo>` en
 * `x-connector-signature` + `x-connector-timestamp`. Un GET no tiene cuerpo:
 * firma `{}`, igual que `providerGet` del mcp-server (ARCHITECTURE.md §2).
 */

export interface RespuestaConnector {
  status: number;
  /** JSON parseado cuando el conector contesto JSON; `null` si no. */
  json: unknown;
}

export interface FetchResponse {
  status: number;
  text(): Promise<string>;
}

export type FetchFn = (url: string, init?: {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<FetchResponse>;

export interface ConnectorClientOptions {
  /** Base ya con /api/v1, p. ej. http://telegram-connector.whatsapp-mcp.svc.cluster.local:3002/api/v1 */
  baseUrl: string;
  sharedSecret: string;
  fetchImpl?: FetchFn;
  /** epoch segundos; inyectable para tests. */
  now?: () => number;
}

export class ConnectorClient {
  private readonly baseUrl: string;
  private readonly sharedSecret: string;
  private readonly fetchImpl: FetchFn;
  private readonly now: () => number;

  constructor(opts: ConnectorClientOptions) {
    if (!opts.sharedSecret) {
      throw new Error('CONNECTOR_SHARED_SECRET vacio: el bot no arranca sin la firma');
    }
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.sharedSecret = opts.sharedSecret;
    this.fetchImpl = (opts.fetchImpl ?? ((u, i) => fetch(u, i) as unknown as Promise<FetchResponse>));
    this.now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private headers(body: unknown): Record<string, string> {
    const ts = this.now();
    return {
      'x-connector-timestamp': String(ts),
      'x-connector-signature': generateHMACSignature(body, ts, this.sharedSecret),
    };
  }

  private async call(path: string, method: string, body: unknown): Promise<RespuestaConnector> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...this.headers(body),
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json };
  }

  get(path: string): Promise<RespuestaConnector> {
    return this.call(path, 'GET', {});
  }

  post(path: string, body: unknown): Promise<RespuestaConnector> {
    return this.call(path, 'POST', body);
  }
}

export interface Participante {
  id: string;
  firstName: string;
  lastName: string | null;
  username: string | null;
  isBot: boolean;
  /** true si es creador o admin del grupo (lo añade el conector; ausente en versiones viejas). */
  isAdmin?: boolean;
}

/**
 * Barrido completo: recorre TODAS las paginas de participantes.
 *
 * MTProto devuelve como maximo 200 participantes por llamada
 * (`channels.getParticipants`) y el conector hace UNA llamada por peticion:
 * pedir `?limit=1000` en una sola peticion topaba el barrido a 200 (qa,
 * 70-qa.md de INFRA-125 — C2). Se pide de 200 en 200 con `offset` (adicion
 * compatible del contrato http.telegram-connector.chats-participants) hasta
 * el total declarado (barrerParticipantes). Dedup por id: con altas/bajas durante el barrido las
 * ventanas de offset pueden solapar; una pagina sin ids nuevos (un conector
 * viejo que ignora `offset`) termina el bucle en vez de loop infinito.
 */
export async function listarParticipantes(
  client: ConnectorClient,
  groupId: string,
  pageSize = 200
): Promise<Participante[]> {
  return (await barrerParticipantes(client, groupId, pageSize)).participantes;
}

/**
 * INFRA-1777: el barrido y el `total` que declara Telegram (`total` del v2 del
 * contrato). Una pagina corta NO termina el barrido si aun faltan miembros
 * segun ese total (Telegram puede devolver menos de `limit` con mas detras);
 * termina al llegar al total, con una pagina vacia o sin ids nuevos. Sin
 * `total` (conector viejo), la pagina corta termina como antes.
 */
export async function barrerParticipantes(
  client: ConnectorClient,
  groupId: string,
  pageSize = 200
): Promise<{ participantes: Participante[]; total?: number }> {
  const chat = encodeURIComponent(groupId);
  const vistos = new Set<string>();
  const out: Participante[] = [];
  let total: number | undefined;
  let offset = 0;
  for (;;) {
    const res = await client.get(`/chats/${chat}/participants?limit=${pageSize}&offset=${offset}`);
    if (res.status !== 200) {
      throw new Error(`barrido fallo status=${res.status} ${JSON.stringify(res.json ?? '')}`);
    }
    const body = res.json as { participants?: unknown; total?: unknown };
    const participants = body?.participants;
    if (!Array.isArray(participants)) {
      throw new Error('barrido: respuesta sin array participants');
    }
    if (typeof body.total === 'number') total = body.total;
    let nuevos = 0;
    for (const p of participants as Participante[]) {
      if (vistos.has(p.id)) continue;
      vistos.add(p.id);
      out.push(p);
      nuevos++;
    }
    if (participants.length === 0 || nuevos === 0) break;
    if (total !== undefined ? out.length >= total : participants.length < pageSize) break;
    offset += participants.length;
  }
  return { participantes: out, total };
}

export type ResultadoFotos =
  /** base64 de cada foto, en el orden del conector: la actual primero. */
  | { ok: true; fotos: string[] }
  /** 404 = sin foto visible para la cuenta. */
  | { ok: false; clase: 'sin_foto' }
  /** 403 = Telegram no da las fotos por privacidad (INFRA-1831) → no_auditar. */
  | { ok: false; clase: 'privacidad' }
  /** 504 = corte del plazo del conector (SKIRM-101) → no_auditar. */
  | { ok: false; clase: 'timeout' }
  | { ok: false; clase: 'error'; status: number };

/** Espera `segundos` de un FLOOD_WAIT si caben en lo que queda; `false` si no. */
export type EsperaFlood = (segundos: number) => Promise<boolean>;

/**
 * SKIRM-890: una por ejecucion. El presupuesto suma todas las esperas: con un
 * flood que no cede, el resto cae a no_auditar como antes y la pasada, el
 * informe y la moderacion caben en el plazo del Job (2 h).
 */
export function esperaFlood(
  presupuestoMs = 15 * 60_000,
  dormir = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
): EsperaFlood {
  let restanteMs = presupuestoMs;
  return async segundos => {
    const ms = Math.max(1, segundos) * 1000;
    if (ms > restanteMs) {
      console.log(`429 de Telegram: retryAfter=${segundos}s no cabe en los ${Math.round(restanteMs / 1000)}s de espera que quedan`);
      return false;
    }
    restanteMs -= ms;
    console.log(`429 de Telegram: espero ${segundos}s (quedan ${Math.round(restanteMs / 1000)}s de espera)`);
    await dormir(ms);
    return true;
  };
}

/**
 * Todas las fotos del perfil de golpe (INFRA-1655): el miembro cumple si
 * CUALQUIERA muestra la cara, asi que la pasada las baja en bloque y las
 * prueba en orden (vision.ts). Tope 5 por defecto: los 429 de Telegram ya se
 * ven en la descarga, y cada foto extra es una descarga extra por miembro.
 * Un 429 (FLOOD_WAIT, con floodSleepThreshold 0 en el conector) trae
 * `retryAfter` en segundos: con `espera`, se espera y se repite (SKIRM-890).
 */
export async function descargarFotos(
  client: ConnectorClient,
  userId: string,
  { limite = 5, espera }: { limite?: number; espera?: EsperaFlood } = {}
): Promise<ResultadoFotos> {
  const ruta = `/peers/${encodeURIComponent(userId)}/photos?limit=${limite}`;
  let res = await client.get(ruta);
  while (res.status === 429 && espera) {
    const retryAfter = Number((res.json as { retryAfter?: unknown } | null)?.retryAfter);
    if (!(retryAfter > 0 && (await espera(retryAfter)))) break;
    res = await client.get(ruta);
  }
  if (res.status === 200) {
    const fotos = (res.json as { photos?: unknown } | null)?.photos;
    const base64 = Array.isArray(fotos)
      ? fotos
          .map(f => (f as { data?: unknown })?.data)
          .filter((d): d is string => typeof d === 'string' && d.length > 0)
      : [];
    return base64.length ? { ok: true, fotos: base64 } : { ok: false, clase: 'sin_foto' };
  }
  if (res.status === 404) return { ok: false, clase: 'sin_foto' };
  if (res.status === 403) return { ok: false, clase: 'privacidad' };
  if (res.status === 504) return { ok: false, clase: 'timeout' };
  return { ok: false, clase: 'error', status: res.status };
}

export type FotosMiembro =
  | { ok: true; fotos: string[] }
  /** Ninguna cuenta dio foto: `causa` dice que contesto cada una (raw_text). */
  | { ok: false; causa: string };

type SinFotos = Extract<ResultadoFotos, { ok: false }>;

function describirFallo(f: SinFotos): string {
  if (f.clase === 'sin_foto') return 'sin foto visible (404)';
  if (f.clase === 'privacidad') return 'fotos de perfil no visibles por privacidad (403)';
  if (f.clase === 'timeout') return 'descarga de fotos cortada por el plazo del conector (504)';
  return `descarga de fallo (status=${f.status})`;
}

/**
 * INFRA-1831/INFRA-1950: fotos de un miembro por el bot y, si contesta 404 o
 * falla, por la cuenta personal: primero por username y despues por id. Por id
 * el personal solo resuelve peers que ya tiene en cache (si no, 502), asi que
 * antes del primer intento por id lista una vez los participantes del grupo.
 */
export function buscadorFotos(
  pro: ConnectorClient,
  personal: ConnectorClient,
  group: string,
  espera: EsperaFlood = esperaFlood()
): (userId: string, username?: string | null) => Promise<FotosMiembro> {
  let cache: Promise<void> | undefined;
  const calentarCache = (): Promise<void> =>
    (cache ??= listarParticipantes(personal, group).then(
      () => undefined,
      e => console.log(`respaldo personal: sin lista de participantes (${String(e)})`)
    ));
  return async (userId, username) => {
    const bot = await descargarFotos(pro, userId, { espera });
    if (bot.ok) return bot;
    // Privacidad y plazo ya son la causa real: no se prueba otra cuenta.
    if (bot.clase === 'privacidad' || bot.clase === 'timeout') return { ok: false, causa: describirFallo(bot) };
    let visto: SinFotos | undefined;
    for (const ref of [username, userId]) {
      if (!ref) continue;
      if (ref === userId) await calentarCache();
      const r = await descargarFotos(personal, ref, { espera });
      const via = ref === userId ? 'id' : 'username';
      if (r.ok) {
        console.log(`fotos respaldo personal ID=${userId} via=${via}`);
        return r;
      }
      console.log(`respaldo personal sin fotos ID=${userId} via=${via}: ${describirFallo(r)}`);
      // Una respuesta de Telegram (404/403/504) informa mas que un fallo de la consulta.
      if (!visto || visto.clase === 'error') visto = r;
    }
    return { ok: false, causa: `bot: ${describirFallo(bot)}; personal: ${describirFallo(visto!)}` };
  };
}
