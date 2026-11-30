import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { MtArgumentError } from '@mtcute/node';
import { connectorFixture, getFirmado, TEST_CONNECTOR_SECRET as SECRET } from '../test-harness';

// GET /peers/:id/photos (INFRA-1655): el bot Sauvage audita TODAS las fotos
// visibles, no solo la principal. Orden mas-reciente-primero (photos[0] es la
// foto actual), limit propagado y topado, 404 sin fotos, y una foto que no se
// puede descargar no tumba la lista.

const PEER = '7848737553';

class FakeMtcute {
  readonly calls: Array<{ peer: unknown; params: Record<string, unknown> }> = [];
  downloads: Array<{ photo: unknown; signal?: AbortSignal }> = [];
  photos: unknown[] = [];
  // photo → bytes; una entrada ausente se descarga vacia (se descarta).
  bytes = new Map<unknown, Uint8Array>();
  failWith: Error | null = null;

  withParams() {
    return this;
  }

  // getProfilePhotos no resuelve ids: el peer debe venir de getPeer (si no,
  // mtcute tira «not found in local cache» con usuarios no cacheados).
  async getPeer(peer: unknown): Promise<unknown> {
    return { resolvedFrom: peer };
  }

  async getProfilePhotos(peer: unknown, params: Record<string, unknown>): Promise<unknown[]> {
    this.calls.push({ peer, params });
    return this.photos;
  }

  async downloadAsBuffer(photo: unknown, opts?: { abortSignal?: AbortSignal }): Promise<Uint8Array> {
    this.downloads.push({ photo, signal: opts?.abortSignal });
    if (this.failWith) throw this.failWith;
    return this.bytes.get(photo) ?? new Uint8Array();
  }
}

function photo(id: number, opts: { animated?: boolean } = {}) {
  return { id, isAnimatedAvatar: opts.animated === true };
}

const serve = connectorFixture(SECRET, afterEach);
const get = (base: string, path: string) => getFirmado(base, path, SECRET);

test('fotos en el orden de Telegram (la actual primero), base64 y size, y limit propagado', async () => {
  const fake = new FakeMtcute();
  const a = photo(1);
  const b = photo(2);
  fake.photos = [a, b];
  fake.bytes.set(a, new Uint8Array([1, 2, 3]));
  fake.bytes.set(b, new Uint8Array([4]));
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos?limit=2`);
  assert.equal(r.status, 200);
  const photos = r.body.photos as Array<{ data: string; size: number }>;
  assert.equal(photos.length, 2);
  assert.deepEqual(Buffer.from(photos[0].data, 'base64'), Buffer.from([1, 2, 3]), 'photos[0] = la mas reciente');
  assert.equal(photos[0].size, 3);
  assert.equal(r.body.contentType, 'image/jpeg');
  assert.equal(fake.calls[0].params.limit, 2, 'limit llega a getProfilePhotos');
  assert.ok((fake.calls[0].peer as { resolvedFrom?: unknown }).resolvedFrom, 'el peer llega resuelto por getPeer (sin caché local no hay 502)');
});

test('sin fotos accesibles (privacidad) = 404', async () => {
  const fake = new FakeMtcute();
  fake.photos = [];
  const base = await serve(fake);
  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 404);
});

test('limit por defecto 5 y topado a 1..10 (los 429 ya se ven en la descarga)', async () => {
  const fake = new FakeMtcute();
  fake.photos = [];
  const base = await serve(fake);

  await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(fake.calls[0].params.limit, 5, 'sin limit se piden 5');

  await get(base, `/api/v1/peers/${PEER}/photos?limit=1000`);
  assert.equal(fake.calls[1].params.limit, 10, 'tope superior');

  await get(base, `/api/v1/peers/${PEER}/photos?limit=0`);
  assert.equal(fake.calls[2].params.limit, 1, 'tope inferior');
});

test('una foto que no se puede descargar (forma no soportada) se salta, no tumba la lista', async () => {
  const fake = new FakeMtcute();
  const a = photo(1);
  const b = photo(2);
  fake.photos = [a, b];
  fake.bytes.set(b, new Uint8Array([9, 9]));
  // La primera cae con el error de forma que downloadPeerPhoto ya tolera.
  const original = fake.downloadAsBuffer.bind(fake);
  let first = true;
  fake.downloadAsBuffer = async (p: unknown, o?: { abortSignal?: AbortSignal }) => {
    if (first) {
      first = false;
      throw new MtArgumentError('unsupported shape');
    }
    return original(p, o);
  };
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos?limit=2`);
  assert.equal(r.status, 200);
  const photos = r.body.photos as Array<{ data: string }>;
  assert.equal(photos.length, 1);
  assert.deepEqual(Buffer.from(photos[0].data, 'base64'), Buffer.from([9, 9]));
});

test('los avatares animados se saltan (no son un jpeg estatico para vision)', async () => {
  const fake = new FakeMtcute();
  const animated = photo(1, { animated: true });
  const still = photo(2);
  fake.photos = [animated, still];
  fake.bytes.set(still, new Uint8Array([7]));
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos?limit=2`);
  assert.equal(r.status, 200);
  assert.equal((r.body.photos as unknown[]).length, 1, 'solo la foto estatica');
  assert.equal(fake.downloads.length, 1, 'el avatar animado ni se descarga');
});
