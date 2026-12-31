import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { guardarVeredicto } from './estado';
import type { Veredicto } from './vision';

/**
 * CLI para que la sesion de opencode registre el veredicto final de un caso
 * dudoso que ha decidido mirando la foto ella misma (plan INFRA-125: "el
 * agente decide casos dudosos, los scripts versionados ejecutan").
 *
 *   tsx src/veredicto.ts --id <userId> --verdict cara|sin_cara|dudoso --raw "<motivo>"
 *
 * `no_auditar` no es opcional aqui: es lo que deja la pasada mecanica cuando
 * fallo la foto o el modelo; el agente solo re-decide con la foto delante.
 */

const PERMITIDOS: ReadonlySet<string> = new Set(['cara', 'sin_cara', 'dudoso']);

export function parsearArgv(argv: string[]): { id: string; verdict: Veredicto; raw: string } | null {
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
 * INFRA-2496: el agente que lleva la IA ya no tiene DATABASE_URL (ni
 * CONNECTOR_SHARED_SECRET): solo deja en un JSONL las decisiones de los casos
 * dudosos y el envoltorio aplica el fichero fuera de opencode. Cada linea:
 * {"id":"<userId>","verdict":"cara|sin_cara|dudoso","raw":"..."}
 */
export function parsearLinea(linea: string): { id: string; verdict: Veredicto; raw: string } | null {
  let obj: unknown;
  try {
    obj = JSON.parse(linea);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const { id, verdict, raw } = obj as { id?: unknown; verdict?: unknown; raw?: unknown };
  if (typeof id !== 'string' || !id.trim() || typeof verdict !== 'string' || !PERMITIDOS.has(verdict)) {
    return null;
  }
  return {
    id: id.trim(),
    verdict: verdict as Veredicto,
    raw: typeof raw === 'string' && raw.trim() ? raw.trim() : 'decidido por la sesion de opencode',
  };
}

export function parsearFichero(path: string): { id: string; verdict: Veredicto; raw: string }[] {
  const lineas = readFileSync(path, 'utf8').split(/\r?\n/);
  const out: { id: string; verdict: Veredicto; raw: string }[] = [];
  for (const [i, linea] of lineas.entries()) {
    const t = linea.trim();
    if (!t) continue;
    const v = parsearLinea(t);
    if (!v) throw new Error(`linea ${i + 1} invalida: ${t.slice(0, 200)}`);
    out.push(v);
  }
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const fileIdx = argv.indexOf('--file');
  const file = fileIdx >= 0 ? argv[fileIdx + 1] : undefined;
  let args: { id: string; verdict: Veredicto; raw: string }[];
  if (file) {
    args = parsearFichero(file);
  } else {
    const uno = parsearArgv(argv);
    if (!uno) {
      console.error(
        'uso: tsx src/veredicto.ts --file <veredictos.jsonl> | --id <userId> --verdict cara|sin_cara|dudoso --raw "<motivo>"'
      );
      process.exit(2);
    }
    args = [uno];
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    for (const a of args) {
      await guardarVeredicto(pool, {
        account: process.env.SAUVAGE_ACCOUNT ?? 'professional',
        userId: a.id,
        verdict: a.verdict,
        rawText: a.raw,
      });
      // `veredicto-agente` y no `veredicto`: la linea que cuenta C2 es la de
      // la pasada mecanica (una por miembro del barrido); esta es la re-decision.
      console.log(`veredicto-agente ID=${a.id} verdict=${a.verdict}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error(`veredicto fallo: ${String(e)}`);
  process.exit(1);
});
