import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ConnectorClient, buscadorFotos, listarParticipantes, type FetchFn, type FetchResponse } from './connector-client';
import { cargarEstado, auditadosHoy, EXCLUIDOS, guardarVeredicto, registrarPasada, type EstadoDb } from './estado';
import { configComun } from './config';
import { esperarConectores, fetchConReintentoDeRed } from './conector-espera';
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
  /** Conector de la cuenta personal: respaldo de las fotos que el bot no ve. */
  connectorPersonalUrl: string;
  connectorSecret: string;
  litellmUrl: string;
  litellmKey: string;
  visionModel: string;
  promptVision: string;
  fotosDir: string;
  /** `ses_` de la sesion de opencode que lanzo la pasada (C1); null si no hay. */
  sesionOpencode: string | null;
  /** Tope de espera a que ambos conectores esten conectados (INFRA-2496). */
  conectorEsperaMs: number;
  /** Intervalo entre sondeos de /health de los conectores. */
  conectorSondeoMs: number;
}

function msDesdeEntorno(valor: string | undefined, porDefecto: number): number {
  if (!valor) return porDefecto;
  const n = Number(valor);
  return Number.isFinite(n) && n > 0 ? n : porDefecto;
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
  const comun = configComun(env);
  if (!comun.connectorSecret) throw new Error('CONNECTOR_SHARED_SECRET vacio');
  if (!comun.litellmKey) throw new Error('OPENAI_API_KEY vacio (clave socialmedia de LiteLLM)');
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL vacio');
  // SKIRM-886: opencode 2 exporta el id de su sesion a cada comando de su
  // herramienta de shell (lo dice la descripcion de la herramienta).
  const sesion = env.OPENCODE_SESSION_ID ?? '';
  return {
    ...comun,
    promptVision,
    fotosDir: env.SAUVAGE_FOTOS_DIR ?? '/tmp/sauvage-fotos',
    sesionOpencode: /^ses_[A-Za-z0-9]+$/.test(sesion) ? sesion : null,
    conectorEsperaMs: msDesdeEntorno(env.SAUVAGE_CONNECTOR_WAIT_MS, 5 * 60_000),
    conectorSondeoMs: msDesdeEntorno(env.SAUVAGE_CONNECTOR_POLL_MS, 5_000),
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
  // INFRA-2496: el pin de los conectores los reinicia; la pasada espera a que
  // los DOS esten conectados y reintenta un fallo de red puntual en vez de
  // caerse en el primer fetch.
  const conectores = [
    { nombre: 'professional', baseUrl: cfg.connectorProUrl },
    { nombre: 'personal', baseUrl: cfg.connectorPersonalUrl },
  ];
  const esperar = (): Promise<void> =>
    esperarConectores({
      conectores,
      fetchImpl,
      timeoutMs: cfg.conectorEsperaMs,
      intervalMs: cfg.conectorSondeoMs,
    });
  await esperar();
  const fetchConector = fetchConReintentoDeRed(fetchImpl, { esperarConector: esperar });
  const pro = new ConnectorClient({ baseUrl: cfg.connectorProUrl, sharedSecret: cfg.connectorSecret, fetchImpl: fetchConector });
  const personal = new ConnectorClient({
    baseUrl: cfg.connectorPersonalUrl,
    sharedSecret: cfg.connectorSecret,
    fetchImpl: fetchConector,
  });

  // INFRA-1777: los excluidos (los propios bots) ni se auditan ni cuentan en el total.
  // INFRA-2496: los administradores del grupo tampoco entran en el control de fotos.
  const participantes = (await listarParticipantes(pro, cfg.group)).filter(
    p => !EXCLUIDOS.has(p.id) && !p.isAdmin
  );
  const total = participantes.length;
  const yaHoy = await auditadosHoy(db, cfg.account);
  mkdirSync(cfg.fotosDir, { recursive: true });
  const buscarFotos = buscadorFotos(pro, personal, cfg.group);

  let auditados = 0;
  let noAuditados = 0;

  for (const p of participantes) {
    if (yaHoy.has(p.id)) {
      console.log(`omitido ID=${p.id} motivo=ya_auditado_hoy`);
      continue;
    }
    let verdict: Veredicto;
    let rawText: string;
    const fotos = await buscarFotos(p.id, p.username);
    if (!fotos.ok) {
      // Sin foto para auditar nunca es un juicio: no_auditar con su causa (INFRA-1950).
      verdict = 'no_auditar';
      rawText = fotos.causa;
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

