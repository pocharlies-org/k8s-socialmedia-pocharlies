import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyBaileysAuthDir,
  deserializeBaileysAuthPayload,
  sanitizeBaileysAuthDir,
  serializeBaileysAuthDir,
} from '@mcp-socialmedia/shared';
import { deserializeMtcuteSession, serializeMtcuteSession } from '@mcp-socialmedia/shared';
import { deserializeInstagramToken, serializeInstagramToken } from '@mcp-socialmedia/shared';

describe('SC-552 baileys auth-state adapter', () => {
  test('round-trips a multi-file auth dir byte-for-byte (incl. binary)', async () => {
    const src = await mkdtemp(join(tmpdir(), 'baileys-src-'));
    const dst = await mkdtemp(join(tmpdir(), 'baileys-dst-'));
    await writeFile(join(src, 'creds.json'), JSON.stringify({ noiseKey: 'abc' }));
    await writeFile(join(src, 'session-1234'), Buffer.from([0, 1, 2, 250, 255]));
    await mkdir(join(src, 'ignored-subdir'));

    const payload = await serializeBaileysAuthDir(src);
    expect(Object.keys(payload.files).sort()).toEqual(['creds.json', 'session-1234']);

    await applyBaileysAuthDir(payload, dst);
    expect(await readFile(join(dst, 'creds.json'), 'utf-8')).toBe(
      JSON.stringify({ noiseKey: 'abc' })
    );
    expect(await readFile(join(dst, 'session-1234'))).toEqual(Buffer.from([0, 1, 2, 250, 255]));
  });

  test('rejects payloads with path-traversal file names', async () => {
    const dst = await mkdtemp(join(tmpdir(), 'baileys-dst-'));
    expect(() => deserializeBaileysAuthPayload({ files: { '../evil': 'eA==' } })).toThrow(
      /unsafe file name/
    );
    await expect(applyBaileysAuthDir({ files: { 'a/../../evil': 'eA==' } }, dst)).rejects.toThrow(
      /unsafe file name/
    );
    expect(() => deserializeBaileysAuthPayload({})).toThrow(/missing `files`/);
  });

  test('serialize skips baileys .tmp/.bak atomic-write companions', async () => {
    const src = await mkdtemp(join(tmpdir(), 'baileys-comp-'));
    await writeFile(join(src, 'creds.json'), '{}');
    await writeFile(join(src, 'session-1.json'), '{"a":1}');
    await writeFile(join(src, 'session-1.json.tmp'), '{"a":'); // in-flight write
    await writeFile(join(src, 'session-1.json.bak'), '{"a":0}'); // rotated backup
    const payload = await serializeBaileysAuthDir(src);
    expect(Object.keys(payload.files).sort()).toEqual(['creds.json', 'session-1.json']);
  });

  test('apply writes atomically: complete content, no leftover .tmp', async () => {
    const dst = await mkdtemp(join(tmpdir(), 'baileys-atomic-'));
    await writeFile(join(dst, 'session-1.json'), '{"old":true}');
    await applyBaileysAuthDir(
      { files: { 'session-1.json': Buffer.from('{"new":true}').toString('base64') } },
      dst
    );
    // Target is the complete new content, never a partial overwrite.
    expect(await readFile(join(dst, 'session-1.json'), 'utf-8')).toBe('{"new":true}');
    expect((await readdir(dst)).filter(f => f.endsWith('.tmp'))).toEqual([]);
  });

  test('sanitize discards a truncated session file and keeps the rest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'baileys-sani-'));
    await writeFile(join(dir, 'creds.json'), '{"me":1}');
    await writeFile(join(dir, 'session-good.json'), '{"k":1}');
    await writeFile(join(dir, 'session-bad.json'), '{"preKeyPublic":{"ty":'); // cut mid-JSON
    const logs: string[] = [];
    const discarded = await sanitizeBaileysAuthDir(dir, m => logs.push(m));
    expect(discarded).toEqual(['session-bad.json']);
    expect((await readdir(dir)).sort()).toEqual(['creds.json', 'session-good.json']);
    expect(logs[0]).toMatch(/session-bad\.json/);
  });

  test('sanitize never discards creds.json (a corrupt pairing stays loud)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'baileys-creds-'));
    await writeFile(join(dir, 'creds.json'), '{"noiseKey":');
    const discarded = await sanitizeBaileysAuthDir(dir, () => {});
    expect(discarded).toEqual([]);
    expect((await readdir(dir))).toContain('creds.json');
  });

  test('sanitize leaves a corrupt file that has a valid .bak for baileys to recover', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'baileys-bak-'));
    await writeFile(join(dir, 'session-x.json'), '{"a":'); // corrupt primary
    await writeFile(join(dir, 'session-x.json.bak'), '{"a":1}'); // valid backup
    const discarded = await sanitizeBaileysAuthDir(dir, () => {});
    expect(discarded).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual(['session-x.json', 'session-x.json.bak']);
  });
});

describe('SC-552 mtcute session adapter', () => {
  test('round-trips the session string', () => {
    const payload = serializeMtcuteSession('1.2.3 ABCdef==');
    expect(payload).toEqual({ sessionString: '1.2.3 ABCdef==' });
    expect(deserializeMtcuteSession(payload).sessionString).toBe('1.2.3 ABCdef==');
  });

  test('rejects empty/invalid payloads', () => {
    expect(() => serializeMtcuteSession('')).toThrow(/empty session string/);
    expect(() => deserializeMtcuteSession({ sessionString: '  ' })).toThrow(
      /missing `sessionString`/
    );
    expect(() => deserializeMtcuteSession(undefined)).toThrow(/missing `sessionString`/);
  });
});

describe('SC-552 instagram token adapter', () => {
  test('round-trips token + ids, keeping optional fields', () => {
    const payload = serializeInstagramToken({
      accessToken: 'EAAB…',
      businessAccountId: '17841400000000000',
      fbAccessToken: 'fb-token',
    });
    expect(payload).toEqual({
      accessToken: 'EAAB…',
      businessAccountId: '17841400000000000',
      fbAccessToken: 'fb-token',
    });
    expect(deserializeInstagramToken(payload)).toEqual(payload);
  });

  test('rejects payloads without accessToken/businessAccountId', () => {
    expect(() => deserializeInstagramToken({ businessAccountId: '1' })).toThrow(
      /missing `accessToken`/
    );
    expect(() => deserializeInstagramToken({ accessToken: 'x' })).toThrow(
      /missing `businessAccountId`/
    );
    expect(() => serializeInstagramToken({ accessToken: ' ', businessAccountId: '1' })).toThrow(
      /empty access token/
    );
  });
});
