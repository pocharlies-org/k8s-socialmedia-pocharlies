// SKIRM-815: Baileys 7's fetchLatestBaileysVersion never throws. When it cannot read the
// version (05-12: the monorepo move 404'd the file it reads) it returns the bundled one with
// isLatest:false, WhatsApp rejects that with Connection Failure 405, and nothing was logged
// for 19 h.
import { promises as fsp } from 'fs';
import { join } from 'path';
import { fetchLatestBaileysVersion, type WAVersion } from '@whiskeysockets/baileys';
import { describeError } from './error-text';

interface Log {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

/** The latest WA version or, when Baileys cannot fetch it, the last good one saved on the PVC. */
export async function resolveWaVersion(
  sessionPath: string,
  logger: Log,
  fetchLatest: typeof fetchLatestBaileysVersion = fetchLatestBaileysVersion
): Promise<WAVersion> {
  // Beside baileys-auth, not inside it: the credential store uploads that directory.
  const file = join(sessionPath, 'wa-version.json');
  const { version, isLatest, error } = await fetchLatest();
  if (isLatest) {
    await fsp
      .writeFile(file, JSON.stringify(version))
      .catch(e => logger.warn(`WA version not saved: ${describeError(e)}`));
    logger.info(`Baileys WA version=${version.join('.')} latest=true`);
    return version;
  }
  const status = (error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
  logger.error(
    `fetchLatestBaileysVersion failed: ${describeError(error)}${status ? ` (HTTP ${status})` : ''}`
  );
  const saved: unknown = await fsp
    .readFile(file, 'utf8')
    .then(JSON.parse)
    .catch(() => null);
  const lastGood =
    Array.isArray(saved) && saved.length === 3 && saved.every(Number.isInteger)
      ? (saved as WAVersion)
      : null;
  const chosen = lastGood ?? version;
  logger.warn(
    `Baileys WA version=${chosen.join('.')} latest=false source=${lastGood ? 'last-good' : 'bundled'}`
  );
  return chosen;
}

const DEFAULT_METRICS_URL =
  'http://vmsingle-vm-victoria-metrics-k8s-stack.monitoring.svc:8428/api/v1/import/prometheus?extra_label=job=whatsapp_connector';

/** Best effort POST to VictoriaMetrics' import; WA_METRICS_URL='' turns it off. */
export function vmImport(
  warn: (line: string) => void,
  url = process.env.WA_METRICS_URL ?? DEFAULT_METRICS_URL
): (body: string) => Promise<void> {
  return async body => {
    if (!url) return;
    try {
      const res = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
      if (!res.ok) warn(`metrics push answered HTTP ${res.status}`);
    } catch (e) {
      warn(`metrics push failed: ${describeError(e)}`);
    }
  };
}

// CONTRACT: metric.whatsapp-connector.connection-failure.v1
/** whatsapp_connection_failure_seconds{account}: time failing with Connection Failure, 0 once connected. */
export class ConnectionFailureMetric {
  private since: number | null = null;

  constructor(
    private readonly push: (body: string) => Promise<void>,
    private readonly account = process.env.CONNECTOR_ACCOUNT || 'personal'
  ) {}

  failed(now = Date.now()): Promise<void> {
    this.since ??= now;
    return this.send((now - this.since) / 1000, now);
  }

  connected(now = Date.now()): Promise<void> {
    if (this.since === null) return Promise.resolve();
    this.since = null;
    return this.send(0, now);
  }

  private send(seconds: number, now: number): Promise<void> {
    return this.push(
      `whatsapp_connection_failure_seconds{account="${this.account}"} ${seconds} ${now}\n`
    );
  }
}
