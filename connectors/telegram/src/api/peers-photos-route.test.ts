import assert from 'node:assert/strict';
import { test, afterEach } from 'node:test';
import { MtArgumentError, tl } from '@mtcute/node';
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
  // Avatar actual del peer (peers-photo.v1): `photo.big` si existe.
  peerPhoto: unknown = null;
  albumError: Error | null = null;
  // getDialogs() (la reconstruccion de la cache de DGX-2035) se sirve por aqui.
  dialogsCalled = 0;

  withParams() {
    return this;
  }

  async *iterDialogs(): AsyncGenerator<never> {
    this.dialogsCalled++;
  }

  // getProfilePhotos no resuelve ids: el peer debe venir de getPeer (si no,
  // mtcute tira «not found in local cache» con usuarios no cacheados).
  async getPeer(peer: unknown): Promise<unknown> {
    return { resolvedFrom: peer, photo: this.peerPhoto };
  }

  async getProfilePhotos(peer: unknown, params: Record<string, unknown>): Promise<unknown[]> {
    this.calls.push({ peer, params });
    if (this.albumError) throw this.albumError;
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

test('INFRA-1831: los avatares animados se descargan por su jpeg estatico (el mp4 no se pide)', async () => {
  const fake = new FakeMtcute();
  const animated = photo(1, { animated: true });
  const still = photo(2);
  fake.photos = [animated, still];
  fake.bytes.set(animated, new Uint8Array([7]));
  fake.bytes.set(still, new Uint8Array([8]));
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos?limit=2`);
  assert.equal(r.status, 200);
  assert.equal((r.body.photos as unknown[]).length, 2, 'el avatar animado ya no se salta');
  assert.equal(fake.downloads.length, 2);
});

test('INFRA-1831: album vacio → cae al avatar actual (lo que daba peers-photo.v1)', async () => {
  const fake = new FakeMtcute();
  const big = { big: true };
  fake.photos = [];
  fake.peerPhoto = { big };
  fake.bytes.set(big, new Uint8Array([5, 5]));
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 200);
  const photos = r.body.photos as Array<{ data: string }>;
  assert.equal(photos.length, 1);
  assert.deepEqual(Buffer.from(photos[0].data, 'base64'), Buffer.from([5, 5]));
});

test('INFRA-1831: un album que mtcute no puede parsear cae al avatar actual', async () => {
  const fake = new FakeMtcute();
  const big = { big: true };
  fake.albumError = new MtArgumentError('Photo does not have any sizes');
  fake.peerPhoto = { big };
  fake.bytes.set(big, new Uint8Array([6]));
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 200);
  assert.equal((r.body.photos as unknown[]).length, 1);
});

test('INFRA-1831: la privacidad de Telegram es 403, no 404', async () => {
  const fake = new FakeMtcute();
  fake.albumError = new tl.RpcError(403, 'USER_PRIVACY_RESTRICTED');
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 403);
  assert.match(String(r.body.error), /privacy/i);
});

test('INFRA-1831: sin album y sin avatar sigue siendo 404', async () => {
  const fake = new FakeMtcute();
  fake.photos = [];
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 404);
});

// DGX-2035: tras un reinicio del conector la caché de peers esta vacia y Telegram
// no resuelve un id suelto sin su access_hash → «not found in local cache» → el
// album y el avatar salian rotos (502). Se reconstruye la caché con la lista de
// dialogos (cada respuesta trae sus users completos) y se reintenta una vez.
class MtPeerNotFoundError extends Error {}

test('peer sin caché: se reconstruye desde los dialogos y reintenta (un solo reindex por peer)', async () => {
  const fake = new FakeMtcute();
  const a = photo(1);
  fake.photos = [a];
  fake.bytes.set(a, new Uint8Array([7, 7]));
  const original = fake.getPeer.bind(fake);
  let misses = 1;
  fake.getPeer = async (peer: unknown) => {
    if (misses-- > 0) throw new MtPeerNotFoundError(`Peer ${PEER} is not found in local cache`);
    return original(peer);
  };
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 200, 'el miss de caché no puede ser un 502 para el usuario');
  assert.equal(fake.dialogsCalled, 1, 'la caché se reconstruye con la lista de dialogos');

  const again = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(again.status, 200);
  assert.equal(fake.dialogsCalled, 1, 'un peer ya reindexado no vuelve a enumerar los dialogos');
});

test('un peer que Telegram rechaza (no es miss de caché) sigue fallando sin enumerar dialogos', async () => {
  const fake = new FakeMtcute();
  fake.getPeer = async () => {
    throw new Error('PEER_ID_INVALID');
  };
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 502);
  assert.equal(fake.dialogsCalled, 0, 'nada que reindexar: no se enumeran 1000 dialogos en vano');
});

test('INFRA-1950: un peer que no esta en cache es 502, nunca el 404 de «sin foto»', async () => {
  // La pasada distingue asi «la cuenta no ve foto» de «no pudo mirar», y lista
  // los participantes antes de pedir por id al conector personal.
  const fake = new FakeMtcute();
  class MtPeerNotFoundError extends Error {}
  fake.getPeer = async () => {
    throw new MtPeerNotFoundError(`Peer ${PEER} is not found in local cache`);
  };
  const base = await serve(fake);

  const r = await get(base, `/api/v1/peers/${PEER}/photos`);
  assert.equal(r.status, 502);
  assert.match(String(r.body.error), /not found in local cache/);
  assert.equal(fake.dialogsCalled, 1, 'antes reconstruye la cache desde los dialogos');
});
