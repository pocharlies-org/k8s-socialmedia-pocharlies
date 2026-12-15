/**
 * SC-552 channel adapter — WhatsApp / baileys.
 *
 * Baileys persists its session through `useMultiFileAuthState(authDir)`
 * (connectors/whatsapp-web/src/baileys-client.ts): a flat directory of small
 * files (creds.json, session-*, pre-key-*, app-state-sync-key-*, …). This
 * adapter serializes that directory to the store's opaque jsonb payload
 * (file name → base64 content) and back, so the channel keeps its on-disk
 * format and the store stays format-agnostic.
 *
 * Phase-1 note: nothing in the runtime writes this payload yet (the per-sub
 * client pool is phase 2); this module is the serialization contract plus its
 * tests.
 */
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

export interface BaileysAuthPayload {
  /** Auth-state file name → file content, base64 (binary-safe in jsonb). */
  files: Record<string, string>;
}

/** Companion artifacts baileys' own writeData leaves beside a state file. */
function isAuthCompanion(name: string): boolean {
  return name.endsWith('.tmp') || name.endsWith('.bak');
}

/** Read a baileys multi-file auth-state directory into the store payload. */
export async function serializeBaileysAuthDir(authDir: string): Promise<BaileysAuthPayload> {
  const files: Record<string, string> = {};
  for (const entry of await fsp.readdir(authDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    // Mirror only committed state: skip in-flight `.tmp` and rotated `.bak`
    // (baileys' atomic-write companions) so a half-written file never enters
    // the durable payload.
    if (isAuthCompanion(entry.name)) continue;
    const content = await fsp.readFile(join(authDir, entry.name));
    files[entry.name] = content.toString('base64');
  }
  return { files };
}

/** Validate an opaque payload as a BaileysAuthPayload (throws otherwise). */
export function deserializeBaileysAuthPayload(payload: unknown): BaileysAuthPayload {
  const files = (payload as BaileysAuthPayload | undefined)?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('invalid baileys auth payload: missing `files` map');
  }
  for (const [name, content] of Object.entries(files)) {
    if (typeof content !== 'string') {
      throw new Error(`invalid baileys auth payload: file ${name} is not base64 text`);
    }
    assertSafeAuthFileName(name);
  }
  return { files };
}

function assertSafeAuthFileName(name: string): void {
  // Payloads come from the DB; never let a stored key escape the auth dir.
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new Error(`invalid baileys auth payload: unsafe file name ${JSON.stringify(name)}`);
  }
}

/**
 * Write a store payload back into an auth-state directory (idempotent).
 * Each file goes through a same-directory temp + `rename` so a crash mid-
 * restore can never leave a truncated auth file behind (DGX-2128): the target
 * is either the previous content or the complete new content, never a partial.
 */
export async function applyBaileysAuthDir(payload: unknown, authDir: string): Promise<void> {
  const validated = deserializeBaileysAuthPayload(payload);
  await fsp.mkdir(authDir, { recursive: true });
  for (const [name, content] of Object.entries(validated.files)) {
    const target = join(authDir, name);
    const tmp = `${target}.tmp`;
    await fsp.writeFile(tmp, Buffer.from(content, 'base64'));
    await fsp.rename(tmp, target);
  }
}

/** Classify a state file: parseable JSON, truncated/corrupt, absent, or unreadable. */
async function classifyJson(path: string): Promise<'ok' | 'corrupt' | 'missing' | 'error'> {
  let raw: string;
  try {
    raw = await fsp.readFile(path, 'utf-8');
  } catch (e: any) {
    return e?.code === 'ENOENT' ? 'missing' : 'error';
  }
  try {
    JSON.parse(raw);
    return 'ok';
  } catch {
    return 'corrupt';
  }
}

/**
 * Drop auth-state files that are truncated/corrupt and have no recoverable
 * backup, so `useMultiFileAuthState` sees a clean directory and rebuilds the
 * signal record on next use instead of throwing `AuthFileCorruptError` on every
 * access to that identity (DGX-2128).
 *
 * Rules:
 *  - `creds.json` is never touched: losing it unpairs the device, so a corrupt
 *    creds must stay a loud failure, not a silent "fresh install".
 *  - A file whose `.bak` still parses is left alone — baileys recovers from it.
 *  - Only a corrupt primary with a missing-or-corrupt backup is removed (along
 *    with its dead `.tmp`/`.bak` companions), which is exactly the case baileys
 *    would otherwise throw on.
 *
 * Returns the names discarded. `log` receives one actionable line per file.
 */
export async function sanitizeBaileysAuthDir(
  authDir: string,
  log: (msg: string) => void = () => {}
): Promise<string[]> {
  let names: string[];
  try {
    names = await fsp.readdir(authDir);
  } catch {
    return [];
  }
  const discarded: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'creds.json') continue;
    const filePath = join(authDir, name);
    if ((await classifyJson(filePath)) !== 'corrupt') continue;
    if ((await classifyJson(`${filePath}.bak`)) === 'ok') continue; // baileys recovers from backup
    await Promise.all([
      fsp.rm(filePath, { force: true }),
      fsp.rm(`${filePath}.tmp`, { force: true }),
      fsp.rm(`${filePath}.bak`, { force: true }),
    ]);
    discarded.push(name);
    log(
      `auth-state: discarded corrupt session file ${name} (unparseable JSON, no valid backup) — Baileys will rebuild it on next use`
    );
  }
  return discarded;
}
