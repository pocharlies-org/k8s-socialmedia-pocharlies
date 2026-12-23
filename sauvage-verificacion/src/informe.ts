import { ConnectorClient, type Participante } from './connector-client';
import type { EstadoDb } from './estado';
import {
  auditadosDesde,
  estadoModeracion,
  reingresosHoy,
  type EstadoModeracion,
  type VeredictoActual,
} from './estado';

/**
 * Informe diario a Dani (C5), por la cuenta personal.
 *
 * Cuatro apartados, con esos nombres exactos (los busca el criterio):
 *   incumplidores — sin_cara de hoy: expulsados por B tras su aviso (C3).
 *   reingresos    — readmisiones CONFIRMADAS hoy por la lista de
 *                   participantes (C4, savage_actions confirmado=true).
 *   pendientes    — fallos tecnicos de hoy, cada uno con su causa: no_auditar
 *                   (403 privacidad, 504 plazo, error de descarga, modelo) y
 *                   dudoso por 404 sin fotos visibles. No son juicios del
 *                   modelo y no se presentan como ambiguedad (INFRA-1831).
 *   ambiguedades  — dudoso real del modelo: la foto existe pero no permite
 *                   decidir.
 *   candidatos    — INFRA-1756: incumplidores dentro del grupo con user_id y
 *                   motivo, pendientes de la confirmacion de Dani (la pasada
 *                   ya no expulsa por si sola).
 * INFRA-1777: `total` es el de miembros que declara Telegram (sin el, los
 * leidos en la lista paginada) y `auditados` el de veredictos de hoy; si el
 * barrido no termino antes del informe (15-12: 230 de 344) se ve la
 * diferencia. Si la lista leida no cuadra con el total declarado, o no hay
 * lista, la cabecera lo dice (`LECTURA INCOMPLETA`) en vez de dar la cifra
 * por buena.
 */

export interface ApartadosInforme {
  total: number;
  auditados: number;
  /** INFRA-1777: motivo de lectura incompleta de la lista de participantes. */
  incompleta?: string;
  incumplidores: string[];
  reingresos: string[];
  pendientes: string[];
  ambiguedades: string[];
  /**
   * Recuento de la moderacion (INFRA-1561 C3): hace visible el hueco — un
   * candidato `sin_cara` dentro del grupo sin `dm` ni `ban` sale en `sinAccion`.
   */
  moderacion?: EstadoModeracion;
}

/** Causa de fallo tecnico con la que la pasada marco un veredicto (INFRA-1831). */
function esFalloDescarga(v: VeredictoActual): boolean {
  return (
    v.verdict === 'no_auditar' ||
    (v.verdict === 'dudoso' && (v.rawText ?? '').startsWith('sin fotos visibles'))
  );
}

function causaTecnica(v: VeredictoActual): string | null {
  const texto = (v.rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!texto) return null;
  return texto.length > 120 ? `${texto.slice(0, 117)}...` : texto;
}

export function construirInforme(d: ApartadosInforme): string {
  const lista = (xs: string[]) => (xs.length ? xs.map(x => `  - ${x}`).join('\n') : '  - (ninguno)');
  const partes = [
    `Informe Sauvage · verificacion de cara visible · total=${d.total} auditados=${d.auditados}${d.incompleta ? ` · LECTURA INCOMPLETA (${d.incompleta})` : ''}`,
    '',
    `incumplidores (${d.incumplidores.length}):`,
    lista(d.incumplidores),
    '',
    `reingresos (${d.reingresos.length}):`,
    lista(d.reingresos),
    '',
    `pendientes (${d.pendientes.length}):`,
    lista(d.pendientes),
    '',
    `ambiguedades (${d.ambiguedades.length}):`,
    lista(d.ambiguedades),
  ];
  if (d.moderacion) {
    const m = d.moderacion;
    partes.push(
      '',
      `moderacion (candidatos=${m.candidatos.length} avisados=${m.avisados.length} expulsados=${m.expulsados.length}):`,
      `  - candidatos sin accion (${m.sinAccion.length}):`,
      lista(m.sinAccion)
    );
    // INFRA-1756: seccion de candidatos con user_id y motivo para que la mesa
    // Sauvage pregunte a Dani (el rechazado no sale: ya no es candidato).
    const det = m.candidatosDetalle.map(
      c =>
        `  - ${c.userId} — ${c.motivo}${c.decision === 'confirmada' ? ' — confirmado (expulsion proxima pasada)' : ' — pendiente de confirmacion de Dani'}`
    );
    partes.push('', `candidatos (${m.candidatosDetalle.length}):`, det.length ? det.join('\n') : '  - (ninguno)');
  }
  return partes.join('\n');
}

/**
 * INFRA-1777: nombre visible y @username de cada participante, por id. El
 * informe pone cada cuenta como `id (Nombre Apellido @usuario)`.
 */
export function nombresDe(ps: Participante[]): Map<string, string> {
  return new Map(
    ps.map(p => [
      p.id,
      [[p.firstName, p.lastName].filter(Boolean).join(' '), p.username ? `@${p.username}` : '']
        .filter(Boolean)
        .join(' '),
    ])
  );
}

/**
 * Reune los apartados desde el estado de hoy. `reingresos` sale de
 * savage_actions (confirmado=true de hoy, C4): la confirmacion la dio la
 * lista de participantes, nunca el retorno del add.
 */
export async function reunirInforme(
  db: EstadoDb,
  account: string,
  nombres: Map<string, string>,
  /**
   * Ids dentro del grupo (lista de participantes). Cuando se pasa, el informe
   * lleva el recuento de moderacion (INFRA-1561 C3): sin el, se omite el
   * apartado (no se puede decir quien sigue dentro).
   */
  enGrupo?: Set<string>,
  /** `total` que declara Telegram para el grupo (INFRA-1777). */
  totalDeclarado?: number
): Promise<ApartadosInforme> {
  const hoy = await auditadosDesde(db, account);
  const reingresos = await reingresosHoy(db);
  // El id va siempre primero (la mesa Sauvage lo usa para registrar la decision).
  const nombre = (id: string) => (nombres.get(id) ? `${id} (${nombres.get(id)})` : id);
  const moderacion = enGrupo ? await estadoModeracion(db, account, enGrupo) : undefined;
  if (moderacion) {
    moderacion.sinAccion = moderacion.sinAccion.map(nombre);
    moderacion.candidatosDetalle = moderacion.candidatosDetalle.map(c => ({ ...c, userId: nombre(c.userId) }));
  }
  return {
    total: totalDeclarado ?? enGrupo?.size ?? hoy.length,
    auditados: hoy.length,
    incompleta: !enGrupo
      ? 'sin lista de participantes'
      : totalDeclarado !== undefined && enGrupo.size < totalDeclarado
        ? `leidos=${enGrupo.size} de ${totalDeclarado}`
        : undefined,
    incumplidores: hoy.filter(v => v.verdict === 'sin_cara').map(v => nombre(v.userId)),
    reingresos: reingresos.map(nombre),
    pendientes: hoy
      .filter(esFalloDescarga)
      .map(v => {
        const causa = causaTecnica(v);
        return causa ? `${nombre(v.userId)} — ${causa}` : nombre(v.userId);
      }),
    ambiguedades: hoy
      .filter(v => v.verdict === 'dudoso' && !esFalloDescarga(v))
      .map(v => nombre(v.userId)),
    moderacion,
  };
}

/**
 * Envio por la cuenta personal: POST /api/v1/messages/:chatId (contrato
 * http.telegram-connector.messages-send.v1). `chatId` = el chat de Dani; por
 * defecto el self-chat de la cuenta (GET /me), que es donde Dani se ve sus
 * avisos. SAUVAGE_REPORT_CHAT_ID lo cambia si el operador prefiere otro chat.
 */
export async function chatInforme(
  personal: ConnectorClient,
  chatIdEnv: string | undefined
): Promise<string> {
  if (chatIdEnv && chatIdEnv.trim()) return chatIdEnv.trim();
  const res = await personal.get('/me');
  const me = res.json as { id?: unknown } | null;
  if (res.status !== 200 || !me || me.id === undefined) {
    throw new Error(`no se pudo resolver el chat propio de personal (status=${res.status})`);
  }
  return String(me.id);
}

/** Telegram rechaza mensajes de mas de 4096 caracteres; margen de 4000. */
export const INFORME_TEXTO_MAX = 4000;

/** Trocea por lineas en partes <= `max`; una linea mas larga se corta en bruto. */
export function trocearTexto(texto: string, max = INFORME_TEXTO_MAX): string[] {
  if (texto.length <= max) return [texto];
  const partes: string[] = [];
  let actual = '';
  for (const linea of texto.split('\n')) {
    const pieza = actual ? `${actual}\n${linea}` : linea;
    if (pieza.length <= max) {
      actual = pieza;
      continue;
    }
    if (actual) {
      partes.push(actual);
      actual = '';
    }
    let resto = linea;
    while (resto.length > max) {
      partes.push(resto.slice(0, max));
      resto = resto.slice(max);
    }
    actual = resto;
  }
  if (actual) partes.push(actual);
  return partes;
}

export async function enviarInforme(
  personal: ConnectorClient,
  chatId: string,
  texto: string
): Promise<void> {
  const partes = trocearTexto(texto);
  for (let i = 0; i < partes.length; i++) {
    const res = await personal.post(`/messages/${encodeURIComponent(chatId)}`, { text: partes[i] });
    if (res.status !== 200) {
      throw new Error(`informe no enviado status=${res.status} ${JSON.stringify(res.json ?? '')}`);
    }
    console.log(
      `informe enviado chat=${chatId} parte=${i + 1}/${partes.length} total=${partes[i].length}`
    );
  }
}

/**
 * INFRA-1777: el mismo texto a cada destino, en el orden dado (Dani primero,
 * luego el grupo de admins). Un fallo (envio o resolucion del chat) no impide
 * los siguientes; si alguno fallo, lanza al final para que la pasada lo vea.
 */
export async function enviarADestinos(
  destinos: Array<{ cliente: ConnectorClient; chat: () => Promise<string> }>,
  texto: string
): Promise<void> {
  const fallos: string[] = [];
  for (const d of destinos) {
    try {
      await enviarInforme(d.cliente, await d.chat(), texto);
    } catch (e) {
      console.error(`informe: destino fallido (${String(e)})`);
      fallos.push(String(e));
    }
  }
  if (fallos.length) {
    throw new Error(`${fallos.length}/${destinos.length} destinos fallaron: ${fallos.join('; ')}`);
  }
}
