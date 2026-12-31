import type { Veredicto } from './vision';

/**
 * Estado del bot en Postgres `whatsappmcp` (tablas de las migraciones 042 y
 * 044). El bot solo toca savage_verdicts / savage_actions / savage_pasadas:
 * nunca tablas del conector.
 */

export interface EstadoDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/**
 * C6: al empezar la pasada se lee el estado previo y se loggea. Tras un pod
 * matado a mitad, la pasada siguiente arranca con esta linea y ademas salta
 * los miembros ya auditados hoy (`auditadosHoy`): no empieza de cero.
 */
export async function cargarEstado(db: EstadoDb): Promise<number> {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM savage_verdicts');
  const n = Number(rows[0]?.n ?? 0);
  console.log(`estado cargado: ${n} veredictos previos`);
  return n;
}

/**
 * Una fila por pasada (savage_pasadas, migracion 044): el `ses_` de la sesion
 * de opencode que ejecuto la pasada y su fecha/hora. Es la evidencia estable de
 * C1: el log del pod con el `ses_` lo borre savage-pod-reaper a las 2 h del
 * exito (SUCCEEDED_TTL_SECONDS=7200). `sesionId` null = pasada sin ses_
 * (fuera de opencode, sin OPENCODE_SESSION_ID); la fila existe igual.
 */
export async function registrarPasada(
  db: EstadoDb,
  p: { account: string; sesionId: string | null }
): Promise<void> {
  await db.query(
    `INSERT INTO savage_pasadas (account, sesion_id, pasada_at)
     VALUES ($1, $2, NOW())`,
    [p.account, p.sesionId]
  );
}

/** Miembros con veredicto de hoy (reanudacion tras interrupcion). */
export async function auditadosHoy(db: EstadoDb, account: string): Promise<Set<string>> {
  const { rows } = await db.query(
    `SELECT DISTINCT user_id FROM savage_verdicts
      WHERE account = $1 AND audited_at >= date_trunc('day', now())`,
    [account]
  );
  return new Set(rows.map(r => String(r.user_id)));
}

export async function guardarVeredicto(
  db: EstadoDb,
  v: { account: string; userId: string; verdict: Veredicto; rawText: string }
): Promise<void> {
  // audited_at lo pone NOW(): una fila por (cuenta, miembro, momento).
  // ON CONFLICT por el PK (account, user_id, audited_at): dos veredictos del
  // mismo miembro en el mismo segundo son el caso del agente re-decidiendo un
  // dudoso — gana el ultimo.
  await db.query(
    `INSERT INTO savage_verdicts (account, user_id, verdict, raw_text, audited_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (account, user_id, audited_at)
     DO UPDATE SET verdict = EXCLUDED.verdict, raw_text = EXCLUDED.raw_text`,
    [v.account, v.userId, v.verdict, v.rawText]
  );
}

/**
 * INFRA-1777 (Dani, 14-12: «si, excluye al bot»): cuentas fuera de la
 * verificacion. @sauvageadminbot (8425738595) es el propio bot de la pasada:
 * no se audita y su veredicto antiguo no lo hace incumplidor ni candidato.
 */
export const EXCLUIDOS = new Set(['8425738595']);

export interface VeredictoActual {
  userId: string;
  verdict: Veredicto;
  /** Texto bruto guardado con el veredicto (INFRA-1831: causa del fallo tecnico). */
  rawText?: string;
}

/** Miembros auditados hoy (el total del informe cuadra con el del barrido). */
export async function auditadosDesde(db: EstadoDb, account: string): Promise<VeredictoActual[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (user_id) user_id, verdict, raw_text
       FROM savage_verdicts
      WHERE account = $1 AND audited_at >= date_trunc('day', now())
      ORDER BY user_id, audited_at DESC`,
    [account]
  );
  return rows
    .map(r => ({
      userId: String(r.user_id),
      verdict: r.verdict as Veredicto,
      rawText: r.raw_text === null || r.raw_text === undefined ? undefined : String(r.raw_text),
    }))
    .filter(v => !EXCLUIDOS.has(v.userId));
}

/**
 * Veredicto ACTUAL de cada miembro auditado alguna vez (parte B, INFRA-746):
 * sin corte de fecha, porque un expulsado se re-audita fuera del barrido y su
 * estado es su fila mas nueva, sea de cuando sea.
 */
export async function veredictosActuales(
  db: EstadoDb,
  account: string
): Promise<Map<string, Veredicto>> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (user_id) user_id, verdict
       FROM savage_verdicts
      WHERE account = $1
      ORDER BY user_id, audited_at DESC`,
    [account]
  );
  return new Map(
    rows
      .map(r => [String(r.user_id), r.verdict as Veredicto] as const)
      .filter(([userId]) => !EXCLUIDOS.has(userId))
  );
}

/** Ultimo veredicto de cada miembro con su texto bruto (motivo en el artifact). */
export interface VeredictoDetalle {
  userId: string;
  verdict: Veredicto;
  rawText?: string;
}

export async function veredictosActualesDetalle(
  db: EstadoDb,
  account: string
): Promise<Map<string, VeredictoDetalle>> {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (user_id) user_id, verdict, raw_text
       FROM savage_verdicts
      WHERE account = $1
      ORDER BY user_id, audited_at DESC`,
    [account]
  );
  return new Map(
    rows
      .map(r => ({
        userId: String(r.user_id),
        verdict: r.verdict as Veredicto,
        rawText: r.raw_text === null || r.raw_text === undefined ? undefined : String(r.raw_text),
      }))
      .filter(v => !EXCLUIDOS.has(v.userId))
      .map(v => [v.userId, v] as const)
  );
}

export interface Accion {
  userId: string;
  /** dm | ban | unban | add | link | confirmado | omitido | cancelacion | candidato | decision */
  action: string;
  at: string;
  confirmed: boolean;
  motivo: string | null;
}

/** Indice de la ultima accion que cumple `p`, o -1 (la maquina de estados de B). */
export function ultimoIndice(acts: Accion[], p: (a: Accion) => boolean): number {
  for (let i = acts.length - 1; i >= 0; i--) if (p(acts[i])) return i;
  return -1;
}

/**
 * INFRA-1756: la pasada NO expulsa por si sola. Registra al incumplidor como
 * candidato (fila `candidato` con motivo y fecha) y la expulsion ocurre en la
 * pasada siguiente SOLO si hay una decision registrada despues (fila `decision`
 * con confirmed=true; false = rechazado). El ciclo de candidato es el mismo de
 * la guia: se cierra con la ultima readmision confirmada, y una decision
 * quedada sin efecto porque el miembro cumplio (`pendiente`/`cumplido` detras)
 * no expulsa ni rechaza un incumplimiento posterior.
 */
export type EstadoCandidato = 'sin' | 'pendiente' | 'confirmada' | 'rechazada';

export function estadoCandidato(acts: Accion[]): EstadoCandidato {
  const desde = ultimoIndice(acts, a => a.action === 'confirmado' && a.confirmed);
  const cola = acts.slice(desde + 1);
  const iCand = ultimoIndice(cola, a => a.action === 'candidato');
  if (iCand === -1) return 'sin';
  const iDec = ultimoIndice(cola.slice(iCand + 1), a => a.action === 'decision');
  if (iDec === -1) return 'pendiente';
  const iCierre = ultimoIndice(
    cola.slice(iCand + 1 + iDec + 1),
    a => a.action === 'pendiente' && a.motivo === 'cumplido'
  );
  if (iCierre !== -1) return 'sin';
  return cola[iCand + 1 + iDec].confirmed ? 'confirmada' : 'rechazada';
}

/**
 * C7: anulacion manual del dueno, pegajosa: cancelacion registrada, un omitido
 * por anulacion ya emitido (la pasada siguiente vuelve a omitir y NUNCA repite
 * el ban), o el miembro esta otra vez dentro sin que el bot lo hubiera
 * readmitido (el dueno lo desbaneo/readmitio a mano). La comparten la
 * moderacion (que omite) y el informe (que no lo cuenta como candidato).
 */
export function anulacionManual(acts: Accion[]): boolean {
  const idxBan = ultimoIndice(acts, a => a.action === 'ban');
  const trasElBan = (p: (a: Accion) => boolean): boolean =>
    ultimoIndice(
      acts,
      a => p(a) && (idxBan === -1 || Date.parse(a.at) >= Date.parse(acts[idxBan].at))
    ) !== -1;
  const reingresoDelBot = trasElBan(
    a =>
      a.action === 'unban' ||
      a.action === 'add' ||
      (a.action === 'confirmado' && a.confirmed)
  );
  const duenoReadmitio = idxBan !== -1 && !reingresoDelBot;
  return (
    trasElBan(a => a.action === 'cancelacion') ||
    trasElBan(a => a.action === 'omitido' && a.motivo === 'anulacion_manual') ||
    duenoReadmitio
  );
}

/**
 * Registro append-only de la moderacion (savage_actions, migracion 042).
 * `at` lo pone NOW(): dos acciones del mismo miembro en la misma pasada salen
 * con marcas distintas y el PK (user_id, at) no choca.
 */
export async function registrarAccion(
  db: EstadoDb,
  a: { userId: string; action: string; confirmed?: boolean; motivo?: string | null }
): Promise<void> {
  await db.query(
    `INSERT INTO savage_actions (user_id, action, at, confirmed, motivo)
     VALUES ($1, $2, NOW(), $3, $4)`,
    [a.userId, a.action, a.confirmed ?? false, a.motivo ?? null]
  );
}

/** Historial completo de acciones agrupado por miembro, en orden de tiempo (la maquina de estados de B). */
export async function accionesPorUsuario(db: EstadoDb): Promise<Map<string, Accion[]>> {
  const { rows } = await db.query(
    `SELECT user_id, action, at, confirmed, motivo
       FROM savage_actions
      ORDER BY user_id, at`
  );
  const out = new Map<string, Accion[]>();
  for (const r of rows) {
    const a: Accion = {
      userId: String(r.user_id),
      action: String(r.action),
      at: String(r.at),
      confirmed: Boolean(r.confirmed),
      motivo: r.motivo == null ? null : String(r.motivo),
    };
    const lista = out.get(a.userId);
    if (lista) lista.push(a);
    else out.set(a.userId, [a]);
  }
  return out;
}

/**
 * Estado de la moderacion para el informe a Dani (INFRA-1561 C3): candidatos =
 * ultimo veredicto `sin_cara` y siguen dentro del grupo; avisados = con un `dm`
 * en su historia; expulsados = con un `ban`. `sinAccion` (candidato sin dm ni
 * ban) es el hueco que hoy seria invisible: los doce medidos el 24-11 habrian
 * salido aqui.
 *
 * INFRA-1756: el candidato rechazado (decision=false) deja de ser candidato y
 * no se lista; `candidatosDetalle` lleva user_id, motivo y decision para que
 * la mesa Sauvage pregunte a Dani solo por los pendientes.
 *
 * INFRA-1777: el miembro anulado a mano (dueno: ignorar) tampoco es candidato:
 * la moderacion lo omite por anulacion_manual y, con su ultimo veredicto
 * todavia sin_cara, el informe lo listaba como pendiente de confirmacion.
 */
export interface CandidatoInforme {
  userId: string;
  motivo: string;
  decision: 'pendiente' | 'confirmada';
}

export interface EstadoModeracion {
  candidatos: string[];
  avisados: string[];
  expulsados: string[];
  sinAccion: string[];
  candidatosDetalle: CandidatoInforme[];
}

export async function estadoModeracion(
  db: EstadoDb,
  account: string,
  enGrupo: Set<string>
): Promise<EstadoModeracion> {
  const veredictos = await veredictosActuales(db, account);
  const acciones = await accionesPorUsuario(db);
  const e: EstadoModeracion = {
    candidatos: [],
    avisados: [],
    expulsados: [],
    sinAccion: [],
    candidatosDetalle: [],
  };
  for (const [userId, verdict] of veredictos) {
    if (verdict !== 'sin_cara' || !enGrupo.has(userId)) continue;
    const acts = acciones.get(userId) ?? [];
    if (anulacionManual(acts)) continue; // anulado a mano: la moderacion lo omite (INFRA-1777)
    const estado = estadoCandidato(acts);
    if (estado === 'rechazada') continue; // rechazado: ya no es candidato (INFRA-1756)
    e.candidatos.push(userId);
    const dm = acts.some(a => a.action === 'dm');
    const ban = acts.some(a => a.action === 'ban');
    if (dm) e.avisados.push(userId);
    if (ban) e.expulsados.push(userId);
    if (!dm && !ban) e.sinAccion.push(userId);
    const iCand = ultimoIndice(acts, a => a.action === 'candidato');
    e.candidatosDetalle.push({
      userId,
      motivo: (iCand !== -1 && acts[iCand].motivo) || 'sin_cara',
      decision: estado === 'confirmada' ? 'confirmada' : 'pendiente',
    });
  }
  return e;
}

/** Readmisiones confirmadas hoy (apartado `reingresos` del informe, C4→C5). */
export async function reingresosHoy(db: EstadoDb): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT DISTINCT user_id FROM savage_actions
      WHERE action = 'confirmado' AND confirmed AND at >= date_trunc('day', now())`
  );
  return rows.map(r => String(r.user_id));
}
