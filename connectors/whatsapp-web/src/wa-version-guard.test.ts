import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConnectionFailureMetric, resolveWaVersion } from './wa-version-guard';

const DEFAULTS_TS = (v: string) => `// 1\n// 2\n// 3\n// 4\n// 5\n// 6\nconst version = [${v}]\n`;

function capture() {
  const lines: string[] = [];
  return {
    lines,
    logger: {
      info: (l: string) => lines.push(`info ${l}`),
      warn: (l: string) => lines.push(`warn ${l}`),
      error: (l: string) => lines.push(`error ${l}`),
    },
  };
}

// The real fetchLatestBaileysVersion against a stubbed GitHub: 200, then the 05-12 404.
test('SKIRM-815: 404 al leer la versión → última buena guardada y el error literal en el log', async t => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const dir = mkdtempSync(join(tmpdir(), 'wa-version-'));

  globalThis.fetch = async () => new Response(DEFAULTS_TS('2, 3000, 1057620564'), { status: 200 });
  const ok = capture();
  assert.deepEqual(await resolveWaVersion(dir, ok.logger), [2, 3000, 1057620564]);
  assert.deepEqual(ok.lines, ['info Baileys WA version=2.3000.1057620564 latest=true']);
  assert.equal(readFileSync(join(dir, 'wa-version.json'), 'utf8'), '[2,3000,1057620564]');

  globalThis.fetch = async () =>
    new Response('404: Not Found', { status: 404, statusText: 'Not Found' });
  const down = capture();
  assert.deepEqual(await resolveWaVersion(dir, down.logger), [2, 3000, 1057620564]);
  assert.deepEqual(down.lines, [
    'error fetchLatestBaileysVersion failed: Failed to fetch latest Baileys version: Not Found (HTTP 404)',
    'warn Baileys WA version=2.3000.1057620564 latest=false source=last-good',
  ]);

  // No version saved yet (fresh PVC): Baileys' bundled one, said so.
  const fresh = capture();
  const bundled = await resolveWaVersion(mkdtempSync(join(tmpdir(), 'wa-version-')), fresh.logger);
  assert.notDeepEqual(bundled, [2, 3000, 1057620564]);
  assert.match(
    fresh.lines[1],
    /^warn Baileys WA version=\d+\.\d+\.\d+ latest=false source=bundled$/
  );
});

test('SKIRM-815: whatsapp_connection_failure_seconds crece con cada Connection Failure y vuelve a 0', async () => {
  const pushed: string[] = [];
  const metric = new ConnectionFailureMetric(async body => void pushed.push(body), 'professional');
  await metric.connected(1_000); // never failed: nothing to say
  await metric.failed(10_000);
  await metric.failed(670_000);
  await metric.connected(700_000);
  assert.deepEqual(pushed, [
    'whatsapp_connection_failure_seconds{account="professional"} 0 10000\n',
    'whatsapp_connection_failure_seconds{account="professional"} 660 670000\n',
    'whatsapp_connection_failure_seconds{account="professional"} 0 700000\n',
  ]);
});
