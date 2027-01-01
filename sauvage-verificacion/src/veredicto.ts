import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { guardarVeredicto, type EstadoDb } from './estado';
import type { Veredicto } from './vision';

/**
 * CLI para que la sesion de opencode registre el veredicto final de un caso
 * dudoso que ha decidido mirando la foto ella misma (plan INFRA-125: "el
 * agente decide casos dudosos, los scripts versionados ejecutan").
 *
 *   tsx src/veredicto.ts --file <veredictos.jsonl> --log <pasada.log>
 *   tsx src/veredicto.ts --id <userId> --verdict cara|sin_cara|dudoso --raw "<motivo>"
 *
 * `no_auditar` no es opcional aqui: es lo que deja la pasada mecanica cuando
 * fallo la foto o el modelo; el agente solo re-decide con la foto delante.
 *
 * INFRA-2496: lo que escribe la IA se trata como DATO. Con --log solo se
 * aceptan ids que la pasada de hoy dejo como `dudoso` o `no_auditar` y solo
 * los veredictos `cara|sin_cara|dudoso`. Cualquier otra linea se descarta y
 * se apunta (`veredicto-agente descartado ...`). Ademas el envoltorio aplica
 * el fichero FUERA de opencode, que no tiene credenciales de BD.
 */

const PERMITIDOS: ReadonlySet<string> = new Set(['cara', 'sin_cara', 'dudoso']);

export interface EntradaVeredicto {
  id: string;
  verdict: Veredicto;
  raw: string;
}

export function parsearArgv(argv: string[]): EntradaVeredicto | null {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const id = get('--id');
  const verdict = get('--verdict');
  const raw = get('--raw') ?? 'decidido por la sesion de opencode';
  if (!id || !verdict || !PERMITIDOS.has(verdict)) return null;
  return { id, verdict: verdict as Veredicto, raw };
}

/**
 * Ids que la pasada mecanica dejo hoy en duda, leidos de su log:
 *   veredicto ID=<id> verdict=dudoso|no_auditar
 */
export function idsEnDudaDesdeLog(texto: string): Set<string> {
  const ids = new Set<string>();
  for (const linea of texto.split(/\r?\n/)) {
    const m = /^veredicto ID=(\S+) verdict=(dudoso|no_auditar)\s*$/.exec(linea.trim());
    if (m) ids.add(m[1]);
  }
  return ids;
}

export interface ResultadoFiltrado {
  aceptados: EntradaVeredicto[];
  /** Una linea de log por cada linea descartada. */
  descartes: string[];
}

/**
 * Trata el JSONL de la IA como dato no confiable: una entrada por linea
 * `{"id","verdict","raw"}`. Solo pasan ids en `permitidos` y veredictos en
 * `cara|sin_cara|dudoso`; el resto se descarta y se devuelve para apuntarlo.
 */
export function filtrarVeredictos(lineas: string[], permitidos: ReadonlySet<string>): ResultadoFiltrado {
  const aceptados: EntradaVeredicto[] = [];
  const descartes: string[] = [];
  for (const [i, linea] of lineas.entries()) {
    const n = i + 1;
    const t = linea.trim();
    if (!t) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(t);
    } catch {
      descartes.push(`veredicto-agente descartado linea=${n} motivo=json_invalido`);
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      descartes.push(`veredicto-agente descartado linea=${n} motivo=forma_invalida`);
      continue;
    }
    const { id, verdict, raw } = obj as { id?: unknown; verdict?: unknown; raw?: unknown };
    if (typeof id !== 'string' || !id.trim() || typeof verdict !== 'string') {
      descartes.push(`veredicto-agente descartado linea=${n} motivo=campos_invalidos`);
      continue;
    }
    const userId = id.trim();
    if (!PERMITIDOS.has(verdict)) {
      descartes.push(`veredicto-agente descartado linea=${n} ID=${userId} motivo=verdict_invalido`);
      continue;
    }
    if (!permitidos.has(userId)) {
      descartes.push(`veredicto-agente descartado linea=${n} ID=${userId} motivo=no_dudoso_hoy`);
      continue;
    }
    aceptados.push({
      id: userId,
      verdict: verdict as Veredicto,
      raw: typeof raw === 'string' && raw.trim() ? raw.trim() : 'decidido por la sesion de opencode',
    });
  }
  return { aceptados, descartes };
}

/** Aplica los veredictos aceptados (usado por main y por los tests). */
export async function aplicarVeredictos(
  db: EstadoDb,
  account: string,
  r: ResultadoFiltrado
): Promise<void> {
  for (const d of r.descartes) console.log(d);
  for (const a of r.aceptados) {
    await guardarVeredicto(db, { account, userId: a.id, verdict: a.verdict, rawText: a.raw });
    // `veredicto-agente` y no `veredicto`: la linea que cuenta C2 es la de
    // la pasada mecanica (una por miembro del barrido); esta es la re-decision.
    console.log(`veredicto-agente ID=${a.id} verdict=${a.verdict}`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = get('--file');
  const log = get('--log');
  let r: ResultadoFiltrado;
  if (file) {
    const permitidos = log ? idsEnDudaDesdeLog(readFileSync(log, 'utf8')) : new Set<string>();
    const lineas = readFileSync(file, 'utf8').split(/\r?\n/);
    r = filtrarVeredictos(lineas, permitidos);
  } else {
    const uno = parsearArgv(argv);
    if (!uno) {
      console.error(
        'uso: tsx src/veredicto.ts --file <veredictos.jsonl> --log <pasada.log> | --id <userId> --verdict cara|sin_cara|dudoso --raw "<motivo>"'
      );
      process.exit(2);
    }
    r = { aceptados: [uno], descartes: [] };
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await aplicarVeredictos(pool, process.env.SAUVAGE_ACCOUNT ?? 'professional', r);
  } finally {
    await pool.end();
  }
}

// Solo corre como CLI (los tests importan las funciones puras sin tocar la BD).
const argv1 = process.argv[1] ?? '';
if (argv1.endsWith('veredicto.ts') || argv1.endsWith('veredicto.js')) {
  main().catch(e => {
    console.error(`veredicto fallo: ${String(e)}`);
    process.exit(1);
  });
}
