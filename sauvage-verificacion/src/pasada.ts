import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConnectorClient, descargarFotos, esperaFlood, listarParticipantes, type FetchFn, type FetchResponse } from './connector-client';
import { cargarEstado, auditadosHoy, EXCLUIDOS, guardarVeredicto, registrarPasada, type EstadoDb } from './estado';
import { veredictoHastaCara, type Veredicto } from './vision';

/**
 * Pasada mecanica del bot Sauvage (INFRA-745), ejecutada por la sesion de
 * opencode del CronJob (el prompt manda ejecutar este script; el agente
 * revisa despues los casos dudosos y lanza `informe.ts`).
 *
 * Solo lectura sobre los miembros: ninguna expulsion, ningun DM a un miembro,
 * ningun cambio de participantes (lo afirma `sin-mtproto.test.ts`). El unico
 * envio del bot es el informe a Dani, en `informe.ts`.
 *
 * Formas de log exigidas por los criterios del spec:
 *   estado cargado: N veredictos previos      (C6)
 *   veredicto ID=<id> verdict=<v>             (C2, una linea por miembro)
 *   barrido total=N auditados=X no_auditados=Y (C2)
 *   pasada-sesion ses=<ses_...|desconocido>   (C1; la fila estable va a
 *     savage_pasadas — el log se lo lleva el pod-reaper a las 2 h)
 */

export interface ConfigPasada {
  group: string;
  account: string;
  connectorProUrl: string;
  /** Conector de la cuenta personal: respaldo por username de fotos que el bot no ve. */
  connectorPersonalUrl: string;
  connectorSecret: string;
  litellmUrl: string;
  litellmKey: string;
  visionModel: string;
  promptVision: string;
  fotosDir: string;
  /** `ses_` de la sesion de opencode que lanzo la pasada (C1); null si no hay. */
  sesionOpencode: string | null;
}

export function configDesdeEntorno(env: NodeJS.ProcessEnv): ConfigPasada {
  const promptFile = env.SAUVAGE_PROMPT_FILE ?? '/sauvage-prompt/prompt-vision.md';
  let promptVision = '';
  try {
    promptVision = readFileSync(promptFile, 'utf8');
  } catch {
    promptVision = '';
  }
  if (!promptVision.trim()) {
    throw new Error(`criterio de vision vacio o ilegible en ${promptFile}`);
  }
  const secret = env.CONNECTOR_SHARED_SECRET ?? '';
  if (!secret) throw new Error('CONNECTOR_SHARED_SECRET vacio');
  const key = env.OPENAI_API_KEY ?? '';
  if (!key) throw new Error('OPENAI_API_KEY vacio (clave socialmedia de LiteLLM)');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL vacio');
  // SKIRM-886: opencode 2 exporta el id de su sesion a cada comando de su
  // herramienta de shell (lo dice la descripcion de la herramienta).
  const sesion = env.OPENCODE_SESSION_ID ?? '';
  return {
    group: env.SAUVAGE_GROUP_ID ?? '-1003365295248',
    account: env.SAUVAGE_ACCOUNT ?? 'professional',
    connectorProUrl:
      env.SAUVAGE_CONNECTOR_PRO_URL ??
      'http://telegram-connector-professional.whatsapp-mcp.svc.cluster.local:3002/api/v1',
    connectorPersonalUrl:
      env.SAUVAGE_CONNECTOR_PERSONAL_URL ??
      'http://telegram-connector.whatsapp-mcp.svc.cluster.local:3002/api/v1',
    connectorSecret: secret,
    litellmUrl:
      env.LITELLM_CHAT_COMPLETIONS_URL ??
      'http://litellm.litellm.svc.cluster.local:4000/v1/chat/completions',
    litellmKey: key,
    visionModel: env.SAUVAGE_VISION_MODEL ?? 'local-flash-uncensored',
    promptVision,
    fotosDir: env.SAUVAGE_FOTOS_DIR ?? '/tmp/sauvage-fotos',
    sesionOpencode: /^ses_[A-Za-z0-9]+$/.test(sesion) ? sesion : null,
  };
}

export interface ResultadoPasada {
  total: number;
  auditados: number;
  noAuditados: number;
}

/**
 * Ejecuta la pasada. `db` inyectable para tests (misma interfaz que pg.Pool).
 */
const fetchNativa: FetchFn = (u, i) => fetch(u, i) as unknown as Promise<FetchResponse>;

export async function ejecutarPasada(
  cfg: ConfigPasada,
  db: EstadoDb,
  fetchImpl: FetchFn = fetchNativa
): Promise<ResultadoPasada> {
  await cargarEstado(db);
  const pro = new ConnectorClient({ baseUrl: cfg.connectorProUrl, sharedSecret: cfg.connectorSecret, fetchImpl });
  const personal = new ConnectorClient({
    baseUrl: cfg.connectorPersonalUrl,
    sharedSecret: cfg.connectorSecret,
    fetchImpl,
  });

  // INFRA-1777: los excluidos (el propio bot) ni se auditan ni cuentan en el total.
  const participantes = (await listarParticipantes(pro, cfg.group)).filter(p => !EXCLUIDOS.has(p.id));
  const total = participantes.length;
  const yaHoy = await auditadosHoy(db, cfg.account);
  mkdirSync(cfg.fotosDir, { recursive: true });
  const espera = esperaFlood();

  let auditados = 0;
  let noAuditados = 0;

  for (const p of participantes) {
    if (yaHoy.has(p.id)) {
      console.log(`omitido ID=${p.id} motivo=ya_auditado_hoy`);
      continue;
    }
    let verdict: Veredicto;
    let rawText: string;
    let fotos = await descargarFotos(pro, p.id, { espera });
    // INFRA-1831: Telegram devuelve 404 al bot cuando la foto solo es visible
    // para cuentas humanas (o 502 si el peer no está en caché). La cuenta
    // personal resuelve por username sin caché (contacts.resolveUsername), así
    // que se intenta como respaldo antes de dar el miembro por dudoso.
    if (!fotos.ok && p.username && (fotos.clase === 'sin_foto' || fotos.clase === 'error')) {
      const respaldo = await descargarFotos(personal, p.username, { espera });
      if (respaldo.ok) {
        console.log(`fotos respaldo personal ID=${p.id}`);
        fotos = respaldo;
      }
    }
    if (!fotos.ok) {
      if (fotos.clase === 'sin_foto') {
        // Sin ninguna foto visible para la cuenta = dudoso (spec).
        verdict = 'dudoso';
        rawText = 'sin fotos visibles para la cuenta (404)';
      } else if (fotos.clase === 'privacidad') {
        // INFRA-1831: Telegram no las da por privacidad; no es «sin fotos visibles».
        verdict = 'no_auditar';
        rawText = 'fotos de perfil no visibles por privacidad (403)';
      } else if (fotos.clase === 'timeout') {
        // Corte del plazo del conector (SKIRM-101): no auditar hoy, nunca incumplimiento.
        verdict = 'no_auditar';
        rawText = 'descarga de fotos cortada por el plazo del conector (504)';
      } else {
        verdict = 'no_auditar';
        rawText = `descarga de fallo (status=${fotos.status})`;
      }
    } else {
      // INFRA-1655: todas las fotos en disco (evidencia) y vision en orden
      // hasta la primera `cara` — la cara puede estar en cualquier foto.
      fotos.fotos.forEach((b64, i) =>
        writeFileSync(join(cfg.fotosDir, `${p.id}-${i + 1}.jpg`), Buffer.from(b64, 'base64'))
      );
      const v = await veredictoHastaCara(fotos.fotos, {
        url: cfg.litellmUrl,
        apiKey: cfg.litellmKey,
        model: cfg.visionModel,
        prompt: cfg.promptVision,
        fetchImpl,
      });
      verdict = v.verdict;
      rawText = v.fallo ? `${v.fallo} :: ${v.rawText}` : v.rawText;
    }
    await guardarVeredicto(db, { account: cfg.account, userId: p.id, verdict, rawText });
    console.log(`veredicto ID=${p.id} verdict=${verdict}`);
    if (verdict === 'no_auditar') noAuditados++;
    else auditados++;
  }

  // C1 (defecto encontrado por qa tras el cierre): la evidencia del ses_ no
  // puede vivir solo en el log (savage-pod-reaper borra el pod a las 2 h). La
  // fila en savage_pasadas es la prueba estable; el log del ses_ sigue igual.
  // Fallo blando: sin tabla o sin ses_ la pasada termina y su informe se manda
  // igual (la evidencia es metadata; no tumba el barrido).
  try {
    await registrarPasada(db, { account: cfg.account, sesionId: cfg.sesionOpencode });
    console.log(`pasada-sesion ses=${cfg.sesionOpencode ?? 'desconocido'}`);
  } catch (e) {
    console.log(`pasada-sesion: registro en BD fallo (${String(e)}); la pasada sigue`);
  }

  console.log(`barrido total=${total} auditados=${auditados} no_auditados=${noAuditados}`);
  return { total, auditados, noAuditados };
}

