import type { FetchFn } from './connector-client';

/**
 * INFRA-2496 (pasada 01-01): los conectores de Telegram se reinician con cada
 * pin/rollout. La pasada no puede caerse en el primer `fetch` al conector:
 * espera a que AMBOS (/health -> connected:true) esten conectados antes de
 * empezar, y un fallo de red puntual en cualquier llamada al conector vuelve a
 * esperar y se reintenta.
 */

export interface ConectorDestino {
  nombre: string;
  /** Base con /api/v1, p. ej. http://telegram-connector...:3002/api/v1 */
  baseUrl: string;
}

/** URL del /health (sin firma) a partir de la base /api/v1 del conector. */
export function urlSalud(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const sinApi = base.endsWith('/api/v1') ? base.slice(0, -'/api/v1'.length) : base;
  return `${sinApi}/health`;
}

/** Describe un error con su cadena de `cause` (fetch solo dice "fetch failed"). */
export function describirError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const partes = [`${e.name}: ${e.message}`];
  let causa: unknown = (e as Error & { cause?: unknown }).cause;
  for (let i = 0; causa !== undefined && i < 4; i++) {
    if (causa instanceof Error) {
      const code = (causa as NodeJS.ErrnoException).code;
      partes.push(`${code ? `[${code}] ` : ''}${causa.message}`);
      causa = (causa as Error & { cause?: unknown }).cause;
    } else {
      partes.push(String(causa));
      break;
    }
  }
  return partes.join(' <- ');
}

export interface EsperarConectoresOpciones {
  conectores: ConectorDestino[];
  fetchImpl: FetchFn;
  /** Tope total de espera (por defecto 5 min). */
  timeoutMs?: number;
  /** Cada cuanto se sondea /health (por defecto 5 s). */
  intervalMs?: number;
  /** Plazo de cada sondeo /health (por defecto 10 s). */
  probeTimeoutMs?: number;
  dormir?: (ms: number) => Promise<void>;
  ahora?: () => number;
  log?: (mensaje: string) => void;
}

async function fetchConPlazo(fetchImpl: FetchFn, url: string, ms: number): Promise<{ status: number; text(): Promise<string> }> {
  const ctrl = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const plazo = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new Error(`timeout de ${ms} ms sondeando ${url}`));
    }, ms);
  });
  try {
    return await Promise.race([
      fetchImpl(url, { method: 'GET', signal: ctrl.signal }),
      plazo,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function estarConectado(
  c: ConectorDestino,
  fetchImpl: FetchFn,
  probeTimeoutMs: number
): Promise<{ ok: true } | { ok: false; motivo: string }> {
  const url = urlSalud(c.baseUrl);
  try {
    const res = await fetchConPlazo(fetchImpl, url, probeTimeoutMs);
    const texto = await res.text();
    let json: unknown = null;
    try {
      json = JSON.parse(texto);
    } catch {
      json = null;
    }
    const connected = (json as { connected?: unknown } | null)?.connected;
    if (res.status === 200 && connected === true) return { ok: true };
    const detalle = connected === false ? 'connected=false' : JSON.stringify(json ?? texto).slice(0, 120);
    return { ok: false, motivo: `HTTP ${res.status} ${detalle}` };
  } catch (e) {
    return { ok: false, motivo: describirError(e) };
  }
}

/**
 * Sondea ambos conectores hasta que los dos contesten `connected:true` o se
 * agote `timeoutMs`. Lanza error con el ultimo estado de cada uno.
 */
export async function esperarConectores(opts: EsperarConectoresOpciones): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const intervalMs = opts.intervalMs ?? 5_000;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 10_000;
  const dormir = opts.dormir ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const ahora = opts.ahora ?? (() => Date.now());
  const log = opts.log ?? ((m: string) => console.log(m));
  const fin = ahora() + timeoutMs;
  let intento = 0;

  for (;;) {
    intento++;
    const estados = await Promise.all(
      opts.conectores.map(async c => ({ nombre: c.nombre, ...(await estarConectado(c, opts.fetchImpl, probeTimeoutMs)) }))
    );
    if (estados.every(e => e.ok)) {
      log(`conectores listos: ${estados.map(e => e.nombre).join(', ')}(intento=${intento})`);
      return;
    }
    const resumen = estados
      .map(e => `${e.nombre}=${e.ok ? 'conectado' : e.motivo}`)
      .join('; ');
    log(`esperando conectores: ${resumen}`);
    if (ahora() >= fin) {
      throw new Error(`conectores no conectados tras ${timeoutMs} ms: ${resumen}`);
    }
    await dormir(Math.max(1, Math.min(intervalMs, fin - ahora())));
  }
}

export interface ReintentoRedOpciones {
  /** Se llama antes de cada reintento (normalmente, volver a esperar conectores). */
  esperarConector?: () => Promise<void>;
  intentos?: number;
  dormir?: (ms: number) => Promise<void>;
  esperaMs?: number;
  log?: (mensaje: string) => void;
}

/**
 * Envuelve el fetch de un ConnectorClient: si la llamada falla a nivel de red
 * (TypeError: fetch failed), espera a que el conector este conectado y la
 * repite. Agota `intentos` y lanza con la causa visible.
 */
export function fetchConReintentoDeRed(fetchImpl: FetchFn, opts: ReintentoRedOpciones = {}): FetchFn {
  const intentos = opts.intentos ?? 3;
  const esperaMs = opts.esperaMs ?? 1000;
  const dormir = opts.dormir ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const log = opts.log ?? ((m: string) => console.log(m));
  return async (url, init) => {
    let ultimo: unknown;
    for (let intento = 1; intento <= intentos; intento++) {
      try {
        return await fetchImpl(url, init);
      } catch (e) {
        ultimo = e;
        if (intento === intentos) break;
        log(`llamada al conector fallo (${describirError(e)}); espero conector y reintento ${intento + 1}/${intentos}`);
        if (opts.esperarConector) await opts.esperarConector();
        else await dormir(esperaMs);
      }
    }
    throw new Error(`conector inalcanzable tras ${intentos} intentos: ${describirError(ultimo)}`, { cause: ultimo });
  };
}
