import { readFileSync } from 'node:fs';
import { ConnectorClient, buscadorFotos, listarParticipantes, type FetchFn } from './connector-client';
import {
  accionesPorUsuario,
  anulacionManual,
  estadoCandidato,
  EXCLUIDOS,
  guardarVeredicto,
  registrarAccion,
  ultimoIndice,
  veredictosActuales,
  type Accion,
  type EstadoDb,
} from './estado';
import { configComun } from './config';
import { veredictoHastaCara, type Veredicto } from './vision';

/**
 * Moderacion del bot Sauvage (INFRA-746, parte B de INFRA-125).
 *
 * Detras de la bandera `SAUVAGE_MODERATION` (fail-closed, patron
 * ENABLE_OUTBOUND de la casa): cualquier valor que no sea exactamente `on` no
 * toca a nadie. La activacion es el flip a `on` en k8s/overlays/prod, paso del
 * runbook (docs/sauvage-verificacion.md); `suspend` del CronJob pausa la pasada
 * entera y `EMERGENCY_DISABLE_SENDING` corta los envios del conector.
 *
 * Todo pasa por las rutas HTTP del conector `professional` (el bot no abre
 * clientes MTProto: lo afirma sin-mtproto.test.ts):
 *   expulsion       POST /chats/:id/ban            (chats-ban.v1)
 *   readmision      POST /chats/:id/unban → POST /chats/:id/members
 *                   (chats-members.v1) → si `missing` (privacidad del
 *                   objetivo) POST /chats/:id/invite-export y el enlace por DM.
 *                   La confirmacion es SIEMPRE la lista de participantes
 *                   (GET /chats/:id/participants), nunca el retorno del add.
 *
 * INFRA-2496: ninguna accion externa (DM de guia, ban, unban, add, enlace)
 * ocurre sin una decision de Dani (`decision`, confirmed=true) posterior y
 * para esa persona. La pasada automatica solo detecta y REGISTRA el candidato
 * (y cierra el caso con `pendiente/cumplido` cuando vuelve a tener cara).
 * El DM de guia de la rama A ya no se manda nunca; en la rama B el unico DM
 * posible es el enlace de invitacion, y solo con decision de readmision.
 *
 * Reglas (INFRA-1756 + INFRA-2496):
 *  - Rama A (sin_cara dentro del grupo): la pasada solo REGISTRA el candidato
 *    (`candidato ID=... motivo=sin_cara`); no manda DM ni expulsa. Solo con
 *    una `decision` confirmed=true posterior y para esa persona se llama a
 *    `ban`; con confirmed=false queda `omitido motivo=rechazado`. `dudoso` y
 *    `no_auditar` no se tocan. Si vuelve a tener `cara`, el caso se cierra
 *    con `pendiente motivo=cumplido` aunque no hubiera decision.
 *  - Rama B (expulsados): sin `decision` confirmed=true posterior al ultimo
 *    `ban` no se hace NADA (ni re-auditar, ni unban, ni add, ni enlace/DM).
 *    Con ella: re-auditar; si sigue `sin_cara`, `omitido sigue_sin_cara`; si
 *    hay `cara`, unban → add (o enlace de invitacion por DM una sola vez si
 *    `missing`) y confirmacion SOLO por la lista de participantes. Un
 *    readmitido confirmado, anulado a mano o con decision rechazada no se toca.
 *  - Bots (`EXCLUIDOS`) y administradores del grupo (`isAdmin`) quedan fuera
 *    del control de fotos en las dos ramas.
 *
 * Formas de log exigidas por los criterios (grep del 00-spec):
 *   dm ID= | candidato ID= | ban ID= | unban ID= | add ID= | link ID= |
 *   confirmado ID= | omitido ID=... motivo=...
 */

export interface ConfigModeracion {
  moderation: boolean;
  group: string;
  account: string;
  connectorProUrl: string;
  connectorPersonalUrl: string;
  connectorSecret: string;
  litellmUrl: string;
  litellmKey: string;
  visionModel: string;
  promptVision: string;
}

export function configModeracionDesdeEntorno(env: NodeJS.ProcessEnv): ConfigModeracion {
  const moderation = env.SAUVAGE_MODERATION === 'on';
  const comun = configComun(env);
  if (!comun.connectorSecret) throw new Error('CONNECTOR_SHARED_SECRET vacio');
  if (moderation && !comun.litellmKey) throw new Error('OPENAI_API_KEY vacio (re-auditoria de expulsados)');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL vacio');
  return {
    moderation,
    ...comun,
    promptVision: (() => {
      const f = env.SAUVAGE_PROMPT_FILE ?? '/sauvage-prompt/prompt-vision.md';
      try {
        return readFileSync(f, 'utf8');
      } catch {
        return '';
      }
    })(),
  };
}

/** Cara del conector que usa la moderacion. Inyectable para los tests. */
export interface ModerationApi {
  /** Ids actuales del grupo y administradores (GET /chats/:id/participants). */
  participantes(): Promise<{ ids: Set<string>; admins: Set<string> }>;
  /** Foto + vision de un miembro (tambien de los que ya no estan dentro). */
  reauditar(userId: string): Promise<{ verdict: Veredicto; rawText: string }>;
  dm(userId: string, texto: string): Promise<void>;
  ban(userId: string): Promise<void>;
  unban(userId: string): Promise<void>;
  /** `missing: true` = el objetivo lo bloquea su privacidad → hay que mandar enlace. */
  add(userId: string): Promise<{ missing: boolean }>;
  inviteLink(): Promise<string>;
  /** Confirmacion: la lista de participantes, NUNCA el retorno del add. */
  esParticipante(userId: string): Promise<boolean>;
}

export interface ResultadoModeracion {
  off: boolean;
  dm: number;
  /** Candidatos registrados por esta pasada (INFRA-1756: la pasada no expulsa). */
  candidatos: number;
  ban: number;
  readmitidos: number;
  omitidos: number;
  /** Avisos enviados cuyo ban no se completo: pendientes del diseño (INFRA-1561). */
  pendientes: number;
  /** Miembros cuyo procesamiento fallo (la pasada los reintenta). */
  fallos: number;
}

/** Hay un caso abierto (candidato o decision) sin cerrar por cumplido? */
function casoAbierto(acts: Accion[]): boolean {
  const desde = ultimoIndice(acts, a => a.action === 'confirmado' && a.confirmed);
  const cola = acts.slice(desde + 1);
  const iApertura = Math.max(
    ultimoIndice(cola, a => a.action === 'candidato'),
    ultimoIndice(cola, a => a.action === 'decision')
  );
  if (iApertura === -1) return false;
  const iCierre = ultimoIndice(cola, a => a.action === 'pendiente' && a.motivo === 'cumplido');
  return iCierre < iApertura;
}

/**
 * INFRA-2496: readmision solo con una decision de Dani (confirmed=true)
 * posterior al ultimo ban del bot. Una decision que autorizo el ban es
 * anterior al ban, asi que no sirve para readmitir.
 */
function decisionReadmision(acts: Accion[]): boolean {
  const idxBan = ultimoIndice(acts, a => a.action === 'ban');
  if (idxBan === -1) return false;
  const idxDec = ultimoIndice(acts, a => a.action === 'decision');
  return idxDec > idxBan && acts[idxDec].confirmed;
}

/** El enlace de invitacion ya se mando con esta misma decision? */
function linkYaEnviado(acts: Accion[]): boolean {
  const idxDec = ultimoIndice(acts, a => a.action === 'decision');
  return ultimoIndice(acts, a => a.action === 'link') > idxDec;
}

export async function ejecutarModeracion(
  cfg: ConfigModeracion,
  db: EstadoDb,
  api: ModerationApi
): Promise<ResultadoModeracion> {
  const res: ResultadoModeracion = {
    off: false,
    dm: 0,
    candidatos: 0,
    ban: 0,
    readmitidos: 0,
    omitidos: 0,
    pendientes: 0,
    fallos: 0,
  };
  const fallos: string[] = [];

  if (!cfg.moderation) {
    console.log('moderacion off: ninguna accion');
    res.off = true;
    return res;
  }

  const { ids: enGrupo, admins } = await api.participantes();
  const veredictos = await veredictosActuales(db, cfg.account);
  const acciones = await accionesPorUsuario(db);

  // A) sin_cara dentro del grupo: solo se apunta el candidato (base de datos).
  // INFRA-2496: sin decision de Dani NO hay DM, ban ni ninguna llamada externa.
  for (const [userId, verdict] of veredictos) {
    if (EXCLUIDOS.has(userId) || admins.has(userId)) continue; // bots y administradores fuera del control
    if (!enGrupo.has(userId)) continue;
    const acts = acciones.get(userId) ?? [];
    if (verdict !== 'sin_cara') {
      if (verdict === 'cara' && casoAbierto(acts)) {
        console.log(`pendiente-cerrado ID=${userId} motivo=cumplido`);
        await registrarAccion(db, { userId, action: 'pendiente', motivo: 'cumplido' });
      }
      continue;
    }
    if (anulacionManual(acts)) {
      // Se registra una sola vez mientras siga anulado.
      const iOmit = ultimoIndice(acts, a => a.action === 'omitido' && a.motivo === 'anulacion_manual');
      const iCausa = Math.max(
        ultimoIndice(acts, a => a.action === 'cancelacion'),
        ultimoIndice(acts, a => a.action === 'ban')
      );
      if (iOmit <= iCausa) {
        console.log(`omitido ID=${userId} motivo=anulacion_manual`);
        await registrarAccion(db, { userId, action: 'omitido', motivo: 'anulacion_manual' });
      }
      res.omitidos++;
      continue;
    }
    const estado = estadoCandidato(acts);
    if (estado === 'pendiente') continue;
    if (estado === 'rechazada') {
      // El rechazo se registra una vez por decision (no en cada pasada).
      const iDec = ultimoIndice(acts, a => a.action === 'decision');
      const iOmit = ultimoIndice(acts, a => a.action === 'omitido' && a.motivo === 'rechazado');
      if (iOmit <= iDec) {
        console.log(`omitido ID=${userId} motivo=rechazado`);
        await registrarAccion(db, { userId, action: 'omitido', motivo: 'rechazado' });
      }
      res.omitidos++;
      continue;
    }
    if (estado === 'sin') {
      console.log(`candidato ID=${userId} motivo=sin_cara`);
      await registrarAccion(db, { userId, action: 'candidato', motivo: 'sin_cara' });
      res.candidatos++;
      continue;
    }
    // confirmada: unica accion externa, y solo la decidida para este miembro.
    try {
      await api.ban(userId);
      console.log(`ban ID=${userId}`);
      await registrarAccion(db, { userId, action: 'ban' });
      res.ban++;
    } catch (e) {
      // Un admin del grupo (USER_ADMIN_INVALID) o la cuenta del propio bot
      // (PARTICIPANT_ID_INVALID) no son expulsables por el bot.
      if (/USER_ADMIN_INVALID|PARTICIPANT_ID_INVALID/.test(String(e))) {
        console.log(`omitido ID=${userId} motivo=no_expulsable`);
        await registrarAccion(db, { userId, action: 'omitido', motivo: 'no_expulsable' });
        res.omitidos++;
        continue;
      }
      const linea = `fallo ID=${userId} ${String(e)}`;
      console.log(linea);
      fallos.push(linea);
      res.fallos++;
    }
  }

  // B) expulsados: solo se toca a quien tiene una decision de Dani posterior al
  // ultimo ban. Sin decision: ni re-auditoria ni unban/add/enlace/DM.
  for (const [userId, acts] of acciones) {
    if (EXCLUIDOS.has(userId) || admins.has(userId)) continue;
    const idxBan = ultimoIndice(acts, a => a.action === 'ban');
    if (idxBan === -1) continue;
    if (enGrupo.has(userId)) continue;
    const trasElBan = (p: (a: Accion) => boolean): boolean =>
      ultimoIndice(
        acts,
        a => p(a) && Date.parse(a.at) >= Date.parse(acts[idxBan].at)
      ) !== -1;
    // Ya readmitido y confirmado, o anulado por el dueño: no se toca.
    if (
      trasElBan(
        a =>
          (a.action === 'confirmado' && a.confirmed) ||
          a.action === 'cancelacion' ||
          (a.action === 'omitido' && a.motivo === 'anulacion_manual')
      )
    ) {
      continue;
    }
    if (!decisionReadmision(acts)) {
      console.log(`esperando-decision ID=${userId} motivo=readmision`);
      continue;
    }
    try {
      const v = await api.reauditar(userId);
      await guardarVeredicto(db, { account: cfg.account, userId, verdict: v.verdict, rawText: v.rawText });
      if (v.verdict !== 'cara') {
        const motivo = v.verdict === 'sin_cara' ? 'sigue_sin_cara' : 'no_auditable';
        console.log(`omitido ID=${userId} motivo=${motivo}`);
        await registrarAccion(db, { userId, action: 'omitido', motivo });
        res.omitidos++;
        continue;
      }
      await api.unban(userId);
      console.log(`unban ID=${userId}`);
      await registrarAccion(db, { userId, action: 'unban' });
      const { missing } = await api.add(userId);
      console.log(`add ID=${userId}${missing ? ' missing=true' : ''}`);
      await registrarAccion(db, { userId, action: 'add', motivo: missing ? 'missing' : null });
      if (missing && !linkYaEnviado(acts)) {
        const link = await api.inviteLink();
        await api.dm(
          userId,
          `Tu privacidad impide anadirte al grupo directamente. Entra con este enlace de invitacion: ${link}`
        );
        console.log(`link ID=${userId}`);
        await registrarAccion(db, { userId, action: 'link' });
        res.dm++;
      }
      // Confirmacion SOLO por la lista de participantes (C4).
      const dentro = await api.esParticipante(userId);
      console.log(`confirmado ID=${userId} ${dentro}`);
      await registrarAccion(db, { userId, action: 'confirmado', confirmed: dentro });
      if (dentro) res.readmitidos++;
    } catch (e) {
      const linea = `fallo ID=${userId} ${String(e)}`;
      console.log(linea);
      fallos.push(linea);
      res.fallos++;
    }
  }

  console.log(
    `moderacion dm=${res.dm} candidatos=${res.candidatos} ban=${res.ban} readmitidos=${res.readmitidos} omitidos=${res.omitidos} pendientes=${res.pendientes} fallos=${res.fallos}`
  );
  if (fallos.length) {
    throw new Error(`moderacion con ${fallos.length} fallos: ${fallos.join(' | ')}`);
  }
  return res;
}

export function crearApiModeracion(
  cfg: ConfigModeracion,
  fetchImpl: FetchFn
): ModerationApi {
  const pro = new ConnectorClient({
    baseUrl: cfg.connectorProUrl,
    sharedSecret: cfg.connectorSecret,
    fetchImpl,
  });
  const chat = encodeURIComponent(cfg.group);
  const personal = new ConnectorClient({
    baseUrl: cfg.connectorPersonalUrl,
    sharedSecret: cfg.connectorSecret,
    fetchImpl,
  });
  const buscarFotos = buscadorFotos(pro, personal, cfg.group);
  const ok = (r: { status: number; json: unknown }, que: string): unknown => {
    if (r.status !== 200) throw new Error(`${que} fallo status=${r.status} ${JSON.stringify(r.json ?? '')}`);
    return r.json;
  };
  return {
    async participantes() {
      const ps = await listarParticipantes(pro, cfg.group);
      return {
        ids: new Set(ps.map(p => p.id)),
        admins: new Set(ps.filter(p => p.isAdmin).map(p => p.id)),
      };
    },
    async reauditar(userId) {
      // INFRA-1655: la cara puede estar en cualquier foto del perfil; se
      // prueban en orden hasta la primera `cara` antes de dar por incumplido.
      const fotos = await buscarFotos(userId);
      if (!fotos.ok) return { verdict: 'no_auditar', rawText: fotos.causa };
      const v = await veredictoHastaCara(fotos.fotos, {
        url: cfg.litellmUrl,
        apiKey: cfg.litellmKey,
        model: cfg.visionModel,
        prompt: cfg.promptVision,
        fetchImpl,
      });
      return { verdict: v.verdict, rawText: v.fallo ? `${v.fallo} :: ${v.rawText}` : v.rawText };
    },
    async dm(userId, texto) {
      ok(await pro.post(`/messages/${encodeURIComponent(userId)}`, { text: texto }), 'dm');
    },
    async ban(userId) {
      ok(await pro.post(`/chats/${chat}/ban`, { userId }), 'ban');
    },
    async unban(userId) {
      ok(await pro.post(`/chats/${chat}/unban`, { userId }), 'unban');
    },
    async add(userId) {
      const res = await pro.post(`/chats/${chat}/members`, { members: [userId] });
      // Telegram contesta USER_NOT_MUTUAL_CONTACT cuando el objetivo no es
      // contacto mutuo y la cuenta no puede anadirle: es la misma situacion
      // que `missing` (privacidad) -> enlace de invitacion por DM.
      const error = String((res.json as { error?: unknown } | null)?.error ?? '');
      if (res.status !== 200 && error.includes('USER_NOT_MUTUAL_CONTACT')) return { missing: true };
      const json = ok(res, 'add') as { missing?: unknown };
      return { missing: Array.isArray(json?.missing) && json.missing.length > 0 };
    },
    async inviteLink() {
      const json = ok(await pro.post(`/chats/${chat}/invite-export`, {}), 'invite-export') as {
        link?: unknown;
      };
      if (typeof json?.link !== 'string' || !json.link) throw new Error('invite-export sin link');
      return json.link;
    },
    async esParticipante(userId) {
      const ps = await listarParticipantes(pro, cfg.group);
      return ps.some(p => p.id === userId);
    },
  };
}
