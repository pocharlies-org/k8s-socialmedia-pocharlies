import type { ConnectorClient, Participante } from './connector-client';
import {
  accionesPorUsuario,
  auditadosDesde,
  estadoModeracion,
  reingresosHoy,
  veredictosActualesDetalle,
  type EstadoDb,
  type VeredictoActual,
} from './estado';
import {
  fotoDecisiva,
  type EntradaArtefacto,
  type ModeloArtefacto,
  type PersonaArtefacto,
} from './artefacto';

/**
 * Informe diario a Dani (C5 / INFRA-1827), ahora como artifact HTML privado.
 *
 * Secciones (los nombres exactos que busca el criterio):
 *   incumplidores — sin_cara de hoy.
 *   reingresos    — readmisiones CONFIRMADAS hoy por la lista de participantes.
 *   pendientes    — fallos tecnicos de hoy con su causa (no_auditar).
 *   ambiguedades  — dudoso real del modelo (la foto existe y no permite decidir).
 *   moderacion    — recuento y candidatos sin accion (INFRA-1561 C3).
 *   candidatos    — INFRA-1756: incumplidores dentro del grupo con motivo y
 *                   decision; la pasada ya no expulsa por si sola.
 * INFRA-1777: `total` es el de miembros que declara Telegram (sin el, los
 * leidos en la lista paginada) y `auditados` el de veredictos de hoy; si el
 * barrido no termino antes del informe, la cabecera lo dice (`LECTURA
 * INCOMPLETA`) en vez de dar la cifra por buena.
 *
 * INFRA-1827 (Dani, 18-12): el informe se entrega como artifact (pagina HTML
 * autocontenida con las fotos) y al DM de Dani se le manda SOLO el enlace; el
 * grupo de admins deja de recibirlo. Por persona: nombre visible y @username
 * en vez del id numerico, la foto que motiva el veredicto, si se le ha
 * enviado notificacion (cual y cuando), si nos ha hablado y el motivo.
 */

export interface Identidad {
  /** Nombre visible (sin @username). */
  nombre: string;
  /** `@usuario` o vacio. */
  username: string;
}

export function identidadesDe(ps: Participante[]): Map<string, Identidad> {
  return new Map(
    ps.map(p => [
      p.id,
      {
        nombre: [p.firstName, p.lastName].filter(Boolean).join(' ').trim(),
        username: p.username ? `@${p.username}` : '',
      },
    ])
  );
}

/** Causa que la pasada guardo con el veredicto (INFRA-1831). */
function causaTecnica(v: VeredictoActual): string | null {
  const texto = (v.rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!texto) return null;
  return texto.length > 120 ? `${texto.slice(0, 117)}...` : texto;
}

function motivoLegible(rawText: string | undefined, fallback: string): string {
  const texto = (rawText ?? '').replace(/\s+/g, ' ').trim();
  if (!texto) return fallback;
  return texto.length > 500 ? `${texto.slice(0, 497)}...` : texto;
}

interface MensajeUsuario {
  total: number;
  ultimo?: string;
  textos: string[];
}

/**
 * Mensajes INBOUND de Telegram de cada miembro (al bot o a los admins):
 * `sender_wa_id` es `tg_<id>` en personal y `professional:tg_<id>` en la
 * cuenta del bot (connectors/telegram-sync/sync/db.py, account_key). Se
 * preguntan las dos variantes y se agrupa por id de miembro.
 */
async function mensajesDeUsuarios(
  db: EstadoDb,
  ids: string[]
): Promise<Map<string, MensajeUsuario>> {
  const out = new Map<string, MensajeUsuario>();
  if (!ids.length) return out;
  const variantes: string[] = [];
  for (const id of ids) {
    for (const pre of ['', 'professional:', 'personal:']) variantes.push(`${pre}tg_${id}`);
  }
  const { rows } = await db.query(
    `SELECT regexp_replace(sender_wa_id, '^(professional|personal):', '') AS raw_id,
            count(*)::int AS total,
            max(wa_timestamp) AS ultimo,
            (array_agg(content ORDER BY wa_timestamp DESC))[1:3] AS textos
       FROM messages
      WHERE platform = 'telegram' AND direction = 'INBOUND' AND sender_wa_id = ANY($1::text[])
      GROUP BY 1`,
    [variantes]
  );
  for (const r of rows) {
    const id = String(r.raw_id ?? '').replace(/^tg_/, '');
    if (!id) continue;
    const ultimo = r.ultimo ? new Date(String(r.ultimo)) : undefined;
    out.set(id, {
      total: Number(r.total ?? 0),
      ultimo: ultimo && !Number.isNaN(ultimo.getTime()) ? ultimo.toISOString() : undefined,
      textos: Array.isArray(r.textos) ? r.textos.map(String).filter(t => t.trim().length > 0) : [],
    });
  }
  return out;
}

/**
 * Reune el modelo del artifact desde el estado de hoy. `identidades` sale de
 * la lista de participantes (nombre visible y @username); `enGrupo` habilita
 * el apartado de moderacion.
 */
export async function reunirArtefacto(
  db: EstadoDb,
  account: string,
  identidades: Map<string, Identidad>,
  enGrupo?: Set<string>,
  totalDeclarado?: number
): Promise<ModeloArtefacto> {
  const hoy = await auditadosDesde(db, account);
  const reingresos = await reingresosHoy(db);
  const moderacion = enGrupo ? await estadoModeracion(db, account, enGrupo) : undefined;
  const acciones = await accionesPorUsuario(db);
  const ultimos = await veredictosActualesDetalle(db, account);

  const personas = new Map<string, PersonaArtefacto>();
  const persona = (id: string): PersonaArtefacto => {
    let p = personas.get(id);
    if (p) return p;
    const ident = identidades.get(id);
    const acts = acciones.get(id) ?? [];
    const raw = ultimos.get(id)?.rawText;
    p = {
      id,
      nombre: ident?.nombre ?? '',
      username: ident?.username ?? '',
      motivo: motivoLegible(raw, ''),
      fotos: [],
      decisiva: fotoDecisiva(raw),
      notificaciones: acts
        .filter(a => a.action === 'dm' || a.action === 'link')
        .map(a => ({ accion: a.action, at: a.at })),
      hablado: { total: 0, textos: [] },
    };
    personas.set(id, p);
    return p;
  };

  const entrada = (id: string, motivo: string, nota?: string): EntradaArtefacto => ({
    persona: persona(id),
    motivo,
    ...(nota ? { nota } : {}),
  });

  const incumplidores = hoy
    .filter(v => v.verdict === 'sin_cara')
    .map(v => entrada(v.userId, motivoLegible(v.rawText, 'sin_cara')));
  const reingresosEntradas = reingresos.map(id =>
    entrada(id, 'readmision confirmada por la lista de participantes')
  );
  const pendientes = hoy
    .filter(v => v.verdict === 'no_auditar')
    .map(v => entrada(v.userId, causaTecnica(v) ?? 'no_auditar'));
  const ambiguedades = hoy
    .filter(v => v.verdict === 'dudoso')
    .map(v => entrada(v.userId, motivoLegible(v.rawText, 'dudoso')));

  const modelo: ModeloArtefacto = {
    titulo: '',
    generadoAt: new Date().toISOString(),
    total: totalDeclarado ?? enGrupo?.size ?? hoy.length,
    auditados: hoy.length,
    incompleta: !enGrupo
      ? 'sin lista de participantes'
      : totalDeclarado !== undefined && enGrupo.size < totalDeclarado
        ? `leidos=${enGrupo.size} de ${totalDeclarado}`
        : undefined,
    incumplidores,
    reingresos: reingresosEntradas,
    pendientes,
    ambiguedades,
  };
  if (moderacion) {
    modelo.moderacion = {
      candidatos: moderacion.candidatos.length,
      avisados: moderacion.avisados.length,
      expulsados: moderacion.expulsados.length,
      sinAccion: moderacion.sinAccion.map(id =>
        entrada(id, moderacion.candidatosDetalle.find(c => c.userId === id)?.motivo ?? 'sin_cara')
      ),
      candidatosDetalle: moderacion.candidatosDetalle.map(c =>
        entrada(
          c.userId,
          c.motivo,
          c.decision === 'confirmada'
            ? 'confirmado (expulsion proxima pasada)'
            : 'pendiente de confirmacion de Dani'
        )
      ),
    };
  }

  const mensajes = await mensajesDeUsuarios(db, [...personas.keys()]);
  for (const [id, p] of personas) {
    const m = mensajes.get(id);
    if (m) p.hablado = m;
  }
  return modelo;
}

export interface ResultadoEntrega {
  url: string;
}

export interface EntregaInforme {
  /** Conector `professional`: el DM de Dani con @sauvageadminbot. */
  pro: ConnectorClient;
  chatDani: string;
  html: string;
  titulo: string;
  publicar: (html: string, titulo: string) => Promise<{ url: string } | string>;
}

/**
 * INFRA-1827: publica el artifact y manda SOLO al DM de Dani el enlace. Si
 * falla la publicacion no se envia nada; si falla el envio, queda en el log.
 * Ningun mensaje al grupo de admins (-1003863786655).
 */
export async function entregarInforme(d: EntregaInforme): Promise<ResultadoEntrega> {
  let url: string;
  try {
    const r = await d.publicar(d.html, d.titulo);
    url = typeof r === 'string' ? r : r.url;
  } catch (e) {
    console.error(`informe: publicacion del artifact fallo (${String(e)})`);
    throw e;
  }
  console.log(`informe artifact URL=${url}`);
  let res: { status: number; json: unknown };
  try {
    res = await d.pro.post(`/messages/${encodeURIComponent(d.chatDani)}`, {
      text: `Informe Sauvage diario: ${url}`,
    });
  } catch (e) {
    console.error(`informe: envio al DM ${d.chatDani} fallo (${String(e)})`);
    throw e;
  }
  if (res.status !== 200) {
    const msg = `informe: envio al DM ${d.chatDani} fallo status=${res.status} ${JSON.stringify(res.json ?? '')}`;
    console.error(msg);
    throw new Error(msg);
  }
  console.log(`informe enviado chat=${d.chatDani} url=${url}`);
  return { url };
}
