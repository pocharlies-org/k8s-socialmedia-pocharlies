import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server.mjs';
import { mediaRequest } from '../lib/media.mjs';
import { uploadBytes } from '../lib/security.mjs';
const auth = `Basic ${Buffer.from('operator:password').toString('base64')}`;
test('chat API returns scoped continuation cursors and rejects malformed pagination', async t => {
  const rows = Array.from({length:3}, (_,i) => ({id:`chat-${3-i}`,name:`Contact ${i}`,preview:'text',previewType:'TEXT',archived:false,_sortTimestamp:'2026-09-27 12:00:00.123456'}));
  const db = {query:async (sql,args) => ({rows:/FROM conversations c/.test(sql) ? (args.length>3 ? rows.slice(2) : rows) : []})};
  const {request} = await fixture(t,{db});
  const first = await (await request('/api/chats?account=personal&limit=2')).json();
  assert.equal(first.chats.length,2);
  assert.equal(typeof first.nextCursor,'string');
  assert(first.chats.every(chat=>!('_sortTimestamp' in chat)));
  const second = await (await request(`/api/chats?account=personal&limit=2&cursor=${first.nextCursor}`)).json();
  assert.deepEqual(second.chats.map(chat=>chat.id),['chat-1']);
  assert.equal(second.nextCursor,null);
  assert.equal((await request(`/api/chats?account=personal&archived=only&cursor=${first.nextCursor}`)).status,400);
  assert.equal((await request('/api/chats?account=personal&limit=501')).status,400);
  assert.equal((await request('/api/chats?account=personal&cursor=garbage')).status,400);
});
test('/api/chats con q filtra en el servidor y escapa el patrón LIKE (UX #62.2)', async t => {
  const calls = [];
  const db = {query:async (sql,args) => { calls.push({sql,args}); return {rows:[{id:'chat-lola',name:'Lola',preview:'hola',previewType:'TEXT',archived:false,_sortTimestamp:'2026-09-27 12:00:00.123456'}]}; }};
  const {request} = await fixture(t,{db});
  const body = await (await request('/api/chats?account=personal&q=lola')).json();
  assert.deepEqual(body.chats.map(chat => chat.id), ['chat-lola']);
  assert.equal(body.nextCursor, null);
  const chatCalls = calls.filter(({sql}) => /FROM conversations c/.test(sql));
  assert.match(chatCalls[0].sql, /ILIKE \$3/);
  assert.deepEqual(chatCalls[0].args, ['personal', false, '%lola%', 101]);
  await request('/api/chats?account=personal&q=100%25_');
  const escaped = calls.filter(({sql}) => /FROM conversations c/.test(sql)).at(-1);
  assert.deepEqual(escaped.args, ['personal', false, '%100\\%\\_%', 101]);
});
async function fixture(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'whatsapp-test-')); const calls = [];
  const env = { DATA_DIR: dir, UI_AUTH_USERNAME: 'operator', UI_AUTH_PASSWORD: 'password', APP_PUBLIC_URL: 'https://wa.example', APP_ENABLE_SENDING: 'true', PERSONAL_SECRET: 'test-secret', ...extra.env };
  const db = extra.db || { query: async (sql, args) => { calls.push({ sql, args }); return { rows: args[0] === 'personal' && args[1] === 'personal-chat' ? [{ id: 'personal-chat' }] : [] }; } };
  const fetchImpl = async (url, options) => {
    if (extra.fetchImpl) return extra.fetchImpl(url, options);
    throw Error('Unexpected upstream request');
  };
  const app = await createApp({ databaseSchema: {messageIdType: 'uuid', attachmentIdType: 'uuid', attachmentDurationColumns: ['duration_seconds', 'duration']}, env, db, registry: [{ channel: 'whatsapp', accountId: 'personal', secretEnv: 'PERSONAL_SECRET', connectorUrl: 'http://connector' }], fetchImpl });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (path, body, headers = {}) => fetch(base + path, { method: body ? 'POST' : 'GET', headers: { authorization: auth, ...(body ? { origin: env.APP_PUBLIC_URL, 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { app, request, calls };
}
test('health is public; all UI/API require basic authentication', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/health', null, { authorization: '' })).status, 200);
  assert.equal((await request('/api/accounts', null, { authorization: '' })).status, 401);
  assert.equal((await request('/', null, { authorization: '' })).status, 401);
  assert.deepEqual((await (await request('/api/accounts')).json()).accounts, [{ id: 'personal', label: 'personal' }]);
});
test('UI modules are served with a browser executable MIME type and require authentication', async t => {
  const { request } = await fixture(t);
  const response = await request('/message-render.mjs');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/javascript/);
  assert.equal((await request('/message-render.mjs', null, { authorization: '' })).status, 401);
  const font = await request('/fonts/roboto-latin-wght-normal.woff2');
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  // QA velocidad: sin ETag el navegador no puede revalidar y bajaba los 2,33 MB de
  // public/ en cada navegación (el no-store global heredado).
  assert.equal(response.headers.get('cache-control'), 'private, max-age=300');
  const etag = response.headers.get('etag');
  assert.match(etag, /^"[A-Za-z0-9_-]{16,}"$/);
  assert.equal((await request('/message-render.mjs', null, { 'if-none-match': etag })).status, 304);
  // El HTML del shell sigue no-store: es el que apunta a los assets.
  const shell = await request('/');
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('cache-control'), 'no-store');
});
test('QA velocidad: estáticos y JSON grandes salen gzip si el cliente lo acepta', async t => {
  const rows = Array.from({length: 40}, (_, i) => ({id: `chat-${i}`, name: `Contacto con un nombre largo de prueba ${i}`, preview: 'texto de previsualización repetido para pasar del umbral', previewType: 'TEXT', archived: false, _sortTimestamp: '2026-09-27 12:00:00.123456'}));
  const db = {query: async (sql, args) => ({rows: /FROM conversations c/.test(sql) ? rows : []})};
  const { app, request } = await fixture(t, {db});
  const base = `http://127.0.0.1:${app.server.address().port}`;
  // fetch descomprime a escondidas: el crudo se pide con node:http.
  const raw = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get(base + path, {headers: {authorization: auth, ...headers}}, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks)}));
    }).on('error', reject);
  });
  const asset = await raw('/message-render.mjs', {'accept-encoding': 'gzip'});
  assert.equal(asset.headers['content-encoding'], 'gzip');
  assert.equal(asset.headers.vary, 'accept-encoding');
  assert.ok(asset.body.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b])));
  assert.ok(gunzipSync(asset.body).length > asset.body.length);
  assert.equal((await raw('/message-render.mjs')).headers['content-encoding'], undefined);
  const chats = await raw('/api/chats?account=personal', {'accept-encoding': 'gzip'});
  assert.equal(chats.status, 200);
  assert.equal(chats.headers['content-encoding'], 'gzip');
  assert.ok(JSON.parse(gunzipSync(chats.body)).chats.length === 40);
  // Un JSON pequeño (health) no merece el coste de comprimir.
  assert.equal((await raw('/health', {'accept-encoding': 'gzip'})).headers['content-encoding'], undefined);
});
test('authenticated media preserves partial responses for audio seeking and rejects invalid ranges', async t => {
  const id = '11111111-1111-1111-1111-111111111111';
  const upstreamCalls = [];
  const db = { query: async (sql, args) => {
    if (/FROM conversations/.test(sql)) return { rows: args[1] === 'personal-chat' ? [{ id: 'personal-chat' }] : [] };
    assert.match(sql, /m\.account=\$2 AND m\.conversation_id=ANY\(\$3::text\[\]\)/);
    return { rows: args[1] === 'personal' && args[2]?.includes('personal-chat')
      ? [{ ref: 'https://media.example/audio', mime_type: 'audio/ogg', file_name: 'voice.ogg' }] : [] };
  } };
  const { request } = await fixture(t, {
    db, env: { MEDIA_ALLOWED_ORIGINS: 'https://media.example' },
    fetchImpl: async (url, options) => {
      upstreamCalls.push(options.headers);
      assert.equal(url, 'https://media.example/audio');
      if (options.headers.range === 'bytes=999-') return new Response(null, { status: 416, headers: { 'content-range': 'bytes */10' } });
      return new Response('abcd', { status: 206, headers: { 'accept-ranges': 'bytes', 'content-range': 'bytes 2-5/10', 'content-length': '4', etag: '"fixture"' } });
    },
  });
  const path = `/api/media/${id}?account=personal&chat=personal-chat`;
  const response = await request(path, null, { range: 'bytes=2-5', 'if-range': '"fixture"' });
  assert.equal(response.status, 206);
  // QA velocidad: attachments es inmutable por id; sin esto el scroll volvía a bajar cada foto.
  assert.equal(response.headers.get('cache-control'), 'private, max-age=86400, immutable');
  assert.equal(response.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
  assert.equal(response.headers.get('content-length'), '4');
  assert.equal(await response.text(), 'abcd');
  assert.equal(upstreamCalls[0].range, 'bytes=2-5');
  assert.equal(upstreamCalls[0]['if-range'], '"fixture"');
  const unsatisfied = await request(path, null, { range: 'bytes=999-' });
  assert.equal(unsatisfied.status, 416);
  assert.equal(unsatisfied.headers.get('content-range'), 'bytes */10');
  assert.equal((await request(path, null, { range: 'bytes=0-1,4-5' })).status, 400);
  assert.equal((await request(path.replace('chat=personal-chat', 'chat=other-chat'), null, { range: 'bytes=0-1' })).status, 404);
  assert.equal((await request(path, null, { authorization: '', range: 'bytes=0-1' })).status, 401);
  assert.equal(upstreamCalls.length, 2);
});
test('CSRF and account/chat isolation reject before outbound request', async t => {
  const { request, calls } = await fixture(t);
  const body = { account: 'personal', chat: 'personal-chat', text: 'hello' };
  assert.equal((await request('/api/send', body, { origin: 'https://evil.example' })).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await request('/api/send', { ...body, account: 'secondary' })).status, 404);
  assert.equal((await request('/api/send', { ...body, chat: 'secondary-chat' })).status, 404);
  assert.deepEqual(calls[0].args, ['personal', 'secondary-chat']);
  assert.match(calls[0].sql, /account=\$1/);
});
test('global media library requires authentication and a configured account before querying', async t => {
  const { request, calls } = await fixture(t);
  assert.equal((await request('/api/media-library?account=personal', null, { authorization: '' })).status, 401);
  assert.equal((await request('/api/media-library?account=secondary')).status, 404);
  assert.equal((await request('/api/media-library?account=personal&kind=invalid')).status, 400);
  assert.equal(calls.length, 0);
  const response = await request('/api/media-library?account=personal&kind=documents');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { account: 'personal', items: [], nextCursor: null });
  assert.equal(calls[0].args[0], 'personal');
});

test('emergency gate prevents connector calls', async t => {
  const { request } = await fixture(t, { env: { EMERGENCY_DISABLE_SENDING: 'true' } });
  assert.equal((await request('/api/send', { account: 'personal', chat: 'personal-chat', text: 'hello' })).status, 403);
  assert.equal((await (await request('/api/accounts')).json()).sendingEnabled, false);
});

test('privacy projects online and group-add settings without inventing missing values', async t => {
  const { request } = await fixture(t, { fetchImpl: async () => Response.json({ ok: true, data: {
    profile: 'contact_blacklist', online: 'match_last_seen', groupadd: 'contacts', status: 'contact_blacklist', readreceipts: 'all',
  } }) });
  const response = await request('/api/privacy?account=personal');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).privacy, {
    profile: 'contact_blacklist', online: 'match_last_seen', groupsAdd: 'contacts', status: 'contact_blacklist', readReceipts: true,
  });
});
test('status audience change is forwarded to the selected account connector', async t => {
  const calls = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return Response.json({ ok: true, data: { field: 'status', value: 'contacts' } });
  } });
  const response = await request('/api/privacy', { account: 'personal', field: 'status', value: 'contacts' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).confirmed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://connector/api/v1/privacy');
  assert.deepEqual(JSON.parse(calls[0].options.body), { field: 'status', setting: 'status', value: 'contacts', confirm: true });
});
test('presence stream is authenticated, chat-scoped and forwards provider events', async t => {
  const calls = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    calls.push({url, options});
    return new Response('event: presence\ndata: {"chatId":"personal-chat","status":"composing"}\n\n', {
      headers: {'content-type': 'text/event-stream'},
    });
  } });
  const path = '/api/presence/stream?account=personal&chat=personal-chat';
  assert.equal((await request(path, null, {authorization: ''})).status, 401);
  assert.equal((await request(path.replace('account=personal', 'account=secondary'))).status, 404);
  assert.equal((await request(path.replace('chat=personal-chat', 'chat=other-chat'))).status, 404);
  assert.equal(calls.length, 0);
  const response = await request(path);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.match(await response.text(), /"status":"composing"/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/chats\/personal-chat\/presence\/stream$/);
  assert.match(calls[0].options.headers['x-connector-signature'], /^sha256=[a-f0-9]{64}$/);
});
test('closing a presence stream aborts its upstream connector request', async t => {
  let signal;
  let resolveAborted;
  const upstreamAborted = new Promise(resolve => { resolveAborted = resolve; });
  const { app } = await fixture(t, { fetchImpl: async (_url, options) => {
    signal = options.signal;
    signal.addEventListener('abort', resolveAborted, {once:true});
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('event: presence\ndata: {"status":"available"}\n\n')); },
    }), {headers: {'content-type': 'text/event-stream'}});
  } });
  const abort = new AbortController();
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const response = await fetch(`${base}/api/presence/stream?account=personal&chat=personal-chat`, {
    headers: {authorization: auth}, signal: abort.signal,
  });
  assert.equal(response.status, 200);
  assert.match(new TextDecoder().decode((await response.body.getReader().read()).value), /available/);
  abort.abort();
  await Promise.race([upstreamAborted, new Promise((_, reject) => {
    const timer = setTimeout(() => reject(Error('Upstream presence did not abort')), 2000);
    timer.unref();
  })]);
  assert.equal(signal.aborted, true);
});
test('connector requests are signed; success requires provider message ID', async t => {
  let outbound;
  const { request } = await fixture(t, { fetchImpl: async (url, options) => { outbound = { url, options }; return Response.json({ messageId: 'provider-id' }); } });
  const response = await request('/api/send', { account: 'personal', chat: 'personal-chat', text: 'hello' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).messageId, 'provider-id');
  assert.match(outbound.options.headers['x-connector-signature'], /^sha256=[a-f0-9]{64}$/);
  assert.equal(JSON.parse(outbound.options.body).conversationId, 'personal-chat');
});
test('image upload sends one media message with its caption', async t => {
  let outbound;
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    outbound = { url, body: JSON.parse(options.body) };
    return Response.json({ messageId: 'image-receipt' });
  } });
  const response = await request('/api/upload', {
    account: 'personal', chat: 'personal-chat', name: 'photo.png',
    mimeType: 'image/png', data: 'iVBORw0KGgo=', caption: 'A caption',
  });
  assert.equal(response.status, 200);
  assert.match(outbound.url, /\/messages\/media\/send$/);
  assert.equal(outbound.body.caption, 'A caption');
  assert.match(outbound.body.fileUrl, /^data:image\/png;base64,/);
  assert.equal(outbound.body.sourceDigest, createHash('sha256').update(Buffer.from('iVBORw0KGgo=', 'base64')).digest('hex'));
  assert.equal(outbound.body.sourceMimeType, 'image/png');
  assert.equal((await response.json()).messageId, 'image-receipt');
});
for (const size of [4 * 1024 * 1024, 10 * 1024 * 1024]) {
  test(`image upload forwards ${size} bytes once with metadata and idempotency`, async t => {
    const bytes = Buffer.alloc(size, 0x61);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
    const outbound = [];
    const { request } = await fixture(t, { fetchImpl: async (url, options) => {
      outbound.push({ url, body: JSON.parse(options.body) });
      return Response.json({ messageId: 'large-image-receipt' });
    } });
    const token = '11111111-1111-4111-8111-111111111111';
    const response = await request('/api/upload', {
      account: 'personal', chat: 'personal-chat', name: 'image.png', mimeType: 'image/png',
      data: bytes.toString('base64'), caption: '  Large image  ', quality: 'hd', sendToken: token,
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).messageId, 'large-image-receipt');
    assert.equal(outbound.length, 1);
    const { url, body } = outbound[0];
    assert.equal(url, 'http://connector/api/v1/messages/media/send');
    assert.equal(body.conversationId, 'personal-chat');
    assert.equal(body.fileName, 'image.png');
    assert.equal(body.caption, 'Large image');
    assert.equal(body.quality, 'hd');
    assert.equal(body.sendToken, token);
    assert.equal(body.idempotencyKey, token);
    assert.equal(body.sourceMimeType, 'image/png');
    assert.equal(body.sourceDigest, createHash('sha256').update(bytes).digest('hex'));
    assert.match(body.fileUrl, /^data:image\/png;base64,/);
    assert.deepEqual(Buffer.from(body.fileUrl.split(',')[1], 'base64'), bytes);
  });
}
test('upload rejects malformed base64 and decoded bytes above 10 MiB before dispatch', async t => {
  let dispatches = 0;
  const { request } = await fixture(t, { fetchImpl: async () => {
    dispatches++;
    return Response.json({ messageId: 'unexpected' });
  } });
  const body = { account: 'personal', chat: 'personal-chat', name: 'image.png', mimeType: 'image/png' };
  for (const data of ['eA=', 'eA===', 'e=A=', '=eAA', 'eA==AAAA', 'eA==\n', 'eA==\r', 'eA==\t', 'eA== ', 'eA==\0', 'eA-_']) {
    assert.equal((await request('/api/upload', { ...body, data })).status, 400, JSON.stringify(data));
  }
  assert.equal((await request('/api/upload', {
    ...body, data: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64'),
  })).status, 413);
  assert.equal(dispatches, 0);
});
test('view-once media is forwarded only for supported photos and videos', async t => {
  const outbound = [];
  const { request } = await fixture(t, { fetchImpl: async (_url, options) => {
    outbound.push(JSON.parse(options.body));
    return Response.json({ messageId: 'media-receipt' });
  } });
  const base = { account: 'personal', chat: 'personal-chat', data: 'iVBORw0KGgo=' };
  for (const media of [
    { name: 'photo.png', mimeType: 'image/png' },
    { name: 'clip.mp4', mimeType: 'video/mp4' },
  ]) {
    assert.equal((await request('/api/upload', { ...base, ...media, viewOnce: true })).status, 200);
    assert.equal(outbound.at(-1).viewOnce, true);
    assert.equal((await request('/api/upload', { ...base, ...media })).status, 200);
    assert.equal(Object.hasOwn(outbound.at(-1), 'viewOnce'), false);
  }
  assert.equal(outbound.length, 4);
});
test('view-once upload rejects invalid flags and unsupported media before dispatch', async t => {
  const outbound = [];
  const { request } = await fixture(t, { fetchImpl: async (_url, options) => {
    outbound.push(JSON.parse(options.body));
    return Response.json({ messageId: 'unexpected' });
  } });
  const base = { account: 'personal', chat: 'personal-chat', data: 'iVBORw0KGgo=' };
  for (const media of [
    { name: 'photo.png', mimeType: 'image/png', viewOnce: 'true' },
    { name: 'document.pdf', mimeType: 'application/pdf', viewOnce: true },
    { name: 'voice.ogg', mimeType: 'audio/ogg', voice: true, viewOnce: true },
    { name: 'animation.gif', mimeType: 'image/gif', kind: 'gif', viewOnce: true },
  ]) {
    assert.equal((await request('/api/upload', { ...base, ...media })).status, 400);
  }
  assert.equal(outbound.length, 0);
});
test('iPhone AAC voice recordings are converted to Opus before provider send', async t => {
  const audio = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=0.1', '-c:a', 'aac', '-f', 'mp4',
    '-movflags', 'frag_keyframe+empty_moov', 'pipe:1']);
  const outbound = [];
  const { request } = await fixture(t, { fetchImpl: async (url, options) => {
    assert.match(url, /\/messages\/audio$/);
    outbound.push(JSON.parse(options.body));
    return Response.json({ messageId: 'voice-receipt' });
  } });
  for (const mimeType of ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4; codecs="mp4a.40.2"']) {
    const response = await request('/api/upload', {
      account: 'personal', chat: 'personal-chat', name: 'nota-de-voz.m4a',
      mimeType, data: audio.toString('base64'), voice: true,
    });
    assert.equal(response.status, 200, await response.text());
    const sent = outbound.at(-1);
    const converted = Buffer.from(sent.audioBase64, 'base64');
    assert.equal(converted.subarray(0, 4).toString(), 'OggS');
    assert(converted.includes(Buffer.from('OpusHead')));
    assert.equal(sent.mimeType, 'audio/ogg; codecs=opus');
    assert.equal(sent.sourceMimeType, mimeType);
    assert.equal(sent.sourceDigest, createHash('sha256').update(audio).digest('hex'));
  }
  for (const mimeType of ['text/html;codecs=mp4a.40.2', 'audio/mp4;codecs="mp4a.40.2', 'audio/mp4;codecs=mp4a.40.2;evil=yes']) {
    assert.equal((await request('/api/upload', {
      account: 'personal', chat: 'personal-chat', name: 'voice.m4a',
      mimeType, data: audio.toString('base64'), voice: true,
    })).status, 400);
  }
  assert.equal(outbound.length, 2);
});
test('audio with text is rejected before provider send', async t => {
  let calls = 0;
  const { request } = await fixture(t, { fetchImpl: async () => { calls += 1; return Response.json({ messageId: 'unwanted' }); } });
  const response = await request('/api/upload', {
    account: 'personal', chat: 'personal-chat', name: 'clip.ogg',
    mimeType: 'audio/ogg', data: 'YXVkaW8=', caption: 'Keep this text',
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /Audio attachments cannot include a caption/);
  assert.equal(calls, 0);
});
test('media upload resolves a quoted message within the same chat', async t => {
  let outbound;
  const db = { query: async (sql, args) => {
    if (/FROM conversations/.test(sql)) return { rows: args[1] === 'personal-chat' ? [{ id: 'personal-chat', wa_chat_id: 'personal-chat' }] : [] };
    if (/FROM messages m/.test(sql)) return { rows: args[1]?.includes('personal-chat')
      ? [{ wa_message_id: 'personal:quoted-provider-id' }] : [] };
    return { rows: [] };
  } };
  const { request } = await fixture(t, { db, fetchImpl: async (_url, options) => {
    outbound = JSON.parse(options.body);
    return Response.json({ messageId: 'image-receipt' });
  } });
  const body = { account: 'personal', chat: 'personal-chat', name: 'photo.png', mimeType: 'image/png', data: 'iVBORw0KGgo=', replyToMessageId: 'quoted-row-id' };
  assert.equal((await request('/api/upload', body)).status, 200);
  assert.equal(outbound.replyTo, 'quoted-provider-id');
  assert.equal((await request('/api/upload', { ...body, chat: 'other-chat' })).status, 404);
});
test('thumbnail fallback is account and chat scoped and serves only bounded JPEGs', async t => {
  const id = '11111111-1111-1111-1111-111111111111';
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  // Buffer.toJSON() is the shape written inside the connector's durable JSON payload.
  let thumbnail = JSON.parse(JSON.stringify({ imageMessage: { jpegThumbnail: jpeg } })).imageMessage.jpegThumbnail;
  const db = { query: async (sql, args) => {
    if (/FROM conversations/.test(sql)) return { rows: args[1] === 'personal-chat' ? [{ id: 'personal-chat' }] : [] };
    // UX #63: la SQL ahora es COALESCE(imageMessage|videoMessage) — el stub casa el nuevo prefijo.
    if (/SELECT COALESCE\(p\.message_payload->'imageMessage'/.test(sql)) return { rows: args[1] === 'personal' && args[2]?.includes('personal-chat') ? [{ thumbnail }] : [] };
    return { rows: [] };
  } };
  const { request } = await fixture(t, { db });
  const path = `/api/media/thumb/${id}?account=personal&chat=personal-chat`;
  const response = await request(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/jpeg');
  // QA velocidad: la miniatura del payload es inmutable por id → cacheable.
  assert.equal(response.headers.get('cache-control'), 'private, max-age=86400, immutable');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), jpeg);
  thumbnail = { __socialmedia_type: 'Uint8Array', value: jpeg.toString('base64') };
  assert.deepEqual(Buffer.from(await (await request(path)).arrayBuffer()), jpeg);
  assert.equal((await request(path.replace('personal-chat', 'other-chat'))).status, 404);
  assert.equal((await request(path, null, { authorization: '' })).status, 401);
});
test('an image without a stored attachment exposes its scoped thumbnail in messages', async t => {
  const id = '11111111-1111-1111-1111-111111111111';
  const db = { query: async (sql, args) => {
    if (/FROM conversations/.test(sql)) return { rows: [{ id: 'personal-chat', account: 'personal' }] };
    if (/FROM messages m/.test(sql) && /AS text/.test(sql)) return { rows: [{
      id, waMessageId: 'provider-image', text: null, fromMe: true,
      timestamp: new Date('2026-09-23T14:09:36Z'), type: 'IMAGE', metadata: null,
    }] };
    if (/SELECT m\.id, m\.message_type FROM messages m\s+WHERE/.test(sql)) {
      assert.deepEqual(args, [[id], 'personal', ['personal-chat']]);
      return { rows: [{ id, message_type: 'IMAGE' }] };
    }
    return { rows: [] };
  } };
  const { request } = await fixture(t, { db });
  const response = await request('/api/messages?account=personal&chat=personal-chat');
  assert.equal(response.status, 200);
  const { messages } = await response.json();
  assert.equal(messages[0].attachments[0].previewOnly, true);
  assert.equal(messages[0].attachments[0].url,
    `/api/media/thumb/${id}?account=personal&chat=personal-chat`);
});
test('chat list labels a captionless image instead of an empty preview', async t => {
  const db = { query: async (sql, args) => {
    if (/SELECT c\.id,/.test(sql)) return { rows: [{
      id: 'personal-chat', waChatId: 'personal-chat', name: 'Chat',
      preview: '', timestamp: new Date('2026-09-23T14:09:36Z'), archived: false,
    }] };
    if (/SELECT DISTINCT ON \(m\.conversation_id\)/.test(sql)) {
      assert.deepEqual(args, ['personal', ['personal-chat']]);
      return { rows: [{ conversation_id: 'personal-chat', message_type: 'IMAGE' }] };
    }
    return { rows: [] };
  } };
  const { request } = await fixture(t, { db });
  const response = await request('/api/chats?account=personal');
  assert.equal(response.status, 200);
  const chat = (await response.json()).chats[0];
  assert.equal(chat.preview, 'Imagen');
  assert.equal(chat.previewType, 'IMAGE');
});
test('chat previews preserve typed captions and label typed media without secondary lookups', async t => {
  const db = { query: async sql => {
    if (/SELECT c\.id,/.test(sql)) return { rows: [
      { id: 'a', name: 'A', preview: 'Un recuerdo', previewType: 'IMAGE', archived: false },
      { id: 'b', name: 'B', preview: '', previewType: 'AUDIO', archived: false },
      { id: 'c', name: 'C', preview: 'Imagen', previewType: 'TEXT', archived: false },
    ] };
    if (/SELECT DISTINCT ON \(m\.conversation_id\)/.test(sql)) assert.fail('Typed previews must not query again');
    return { rows: [] };
  } };
  const { request } = await fixture(t, { db });
  const response = await request('/api/chats?account=personal');
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).chats.map(({ preview, previewType }) => ({ preview, previewType })), [
    { preview: 'Un recuerdo', previewType: 'IMAGE' },
    { preview: 'Audio', previewType: 'AUDIO' },
    { preview: 'Imagen', previewType: 'TEXT' },
  ]);
});
test('timeouts and absent confirmation never claim sending succeeded', async t => {
  const { request } = await fixture(t, { fetchImpl: async () => Response.json({ sent: true }) });
  const response = await request('/api/send', { account: 'personal', chat: 'personal-chat', text: 'hello' });
  assert.equal(response.status, 502); assert.match((await response.json()).error, /unconfirmed/);
});
test('malicious uploads and storage URLs are rejected', () => {
  assert.throws(() => uploadBytes({ name: '../secret', mimeType: 'image/png', data: 'eA==' }));
  assert.throws(() => uploadBytes({ name: 'file', mimeType: 'image/png', data: '%%%%' }));
  assert.throws(() => uploadBytes({ name: 'file', mimeType: 'text/html', data: 'eA==' }));
  assert.throws(() => mediaRequest('http://169.254.169.254/latest/meta-data', {}));
  assert.throws(() => mediaRequest('https://user:pass@media.example/a', { MEDIA_ALLOWED_ORIGINS: 'https://media.example' }));
  assert.equal(mediaRequest('https://media.example/a', { MEDIA_ALLOWED_ORIGINS: 'https://media.example' }).url, 'https://media.example/a');
  assert.throws(() => mediaRequest('s3://other/private', { S3_ENDPOINT: 'http://minio:9000', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's' }));
  // QA #46: s3:// se firma contra S3_ENDPOINT; la clave suelta, contra el MinIO legacy (QA #46)
  const twoBackends = {
    S3_ENDPOINT: 'http://drive-s3:9000', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 's',
    MINIO_ENDPOINT: 'http://minio:9000', MINIO_ACCESS_KEY: 'm', MINIO_SECRET_KEY: 'p',
    MEDIA_ALLOWED_BUCKETS: 'skirmshop-drive,socialmedia-media',
  };
  assert.match(mediaRequest('s3://skirmshop-drive/x.jpg', twoBackends).url, /^http:\/\/drive-s3:9000\/skirmshop-drive\/x\.jpg/);
  assert.match(mediaRequest('attachments/1/x.jpg', twoBackends).url, /^http:\/\/minio:9000\/socialmedia-media\/attachments\/1\/x\.jpg/);
  // sin S3_ENDPOINT (despliegues de un solo backend): el s3:// sigue firmando contra el MinIO
  assert.match(mediaRequest('s3://socialmedia-media/y.jpg', { MINIO_ENDPOINT: 'http://minio:9000', MINIO_ACCESS_KEY: 'm', MINIO_SECRET_KEY: 'p' }).url, /^http:\/\/minio:9000\/socialmedia-media\/y\.jpg/);
});
test('common documents need matching extensions and safe signatures', () => {
  const asBody = (name, mimeType, bytes) => ({ name, mimeType, data: Buffer.from(bytes).toString('base64') });
  const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  assert.deepEqual(uploadBytes(asBody('report.pdf', 'application/pdf', '%PDF-1.7')), Buffer.from('%PDF-1.7'));
  for (const [name, mimeType] of [
    ['report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['sheet.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['slides.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    ['archive.zip', 'application/zip'],
  ]) assert.deepEqual(uploadBytes(asBody(name, mimeType, zip)), zip);
  assert.equal(uploadBytes(asBody('note.txt', 'text/plain', 'hello')).toString(), 'hello');
  assert.throws(() => uploadBytes(asBody('report.txt', 'application/pdf', '%PDF-1.7')));
  assert.throws(() => uploadBytes(asBody('report.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'fake')));
  assert.throws(() => uploadBytes(asBody('page.html', 'text/html', '<html>')));
  assert.throws(() => uploadBytes(asBody('icon.svg', 'image/svg+xml', '<svg>')));
  assert.throws(() => uploadBytes(asBody('note.txt', 'text/plain', '<script>alert(1)</script>')));
});
test('attachment lookup rejects unknown conversations before fetching media', async t => {
  const { request, calls } = await fixture(t);
  const response = await request('/api/media/11111111-1111-1111-1111-111111111111?account=personal&chat=other-chat');
  assert.equal(response.status, 404);
  assert.deepEqual(calls[0].args, ['personal', 'other-chat']);
  assert.match(calls[0].sql, /FROM conversations/);
  assert.equal(calls.some(call => /FROM attachments a JOIN messages m/.test(call.sql)), false);
});
test('upstream timeout returns explicit uncertainty', async t => {
  const { request } = await fixture(t, { fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); } });
  const response = await request('/api/send', { account: 'personal', chat: 'personal-chat', text: 'hello' });
  assert.equal(response.status, 502); assert.match((await response.json()).error, /no está confirmada/);
});
test('model catalog excludes non-chat metadata and exposes configured default', async t => {
  const { request } = await fixture(t, { env: { LITELLM_BASE_URL: 'http://models/v1', LITELLM_API_KEY: 'key', APP_AI_DEFAULT_MODEL: 'chat-a' }, fetchImpl: async url => {
    if (url.endsWith('/model/info')) return Response.json({ data: [{ model_name: 'image-a', model_info: { mode: 'image_generation' } }, { model_name: 'chat-a', model_info: { mode: 'responses' } }] });
    return Response.json({ data: [{ id: 'image-a' }, { id: 'chat-a' }] });
  } });
  const response = await request('/api/models');
  assert.deepEqual(await response.json(), { models: [{ id: 'chat-a' }], defaultModel: 'chat-a' });
});



test('access log records method, path (query stripped) and status; /health is not logged (QA #77)', async t => {
  const { request } = await fixture(t);
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  t.after(() => { console.log = original; });
  await request('/api/chats?account=personal&limit=2');
  await request('/health', null, { authorization: '' });
  const access = lines.find(l => l.startsWith('GET /api/chats '));
  assert(access, `expected an access line, got: ${JSON.stringify(lines)}`);
  assert(!access.includes('account=personal'), 'query must not be logged (avoids leaking the callback code/token)');
  assert(/^GET \/api\/chats 200 \d+ms$/.test(access), `unexpected access line: ${access}`);
  assert(!lines.some(l => l.includes(' /health ')), '/health must not be logged (probe spam)');
});
test('/api/chats revalida con ETag: el ciclo sin cambios responde 304 (#160, #142)', async t => {
  const { request } = await fixture(t);
  const response = await request('/api/chats?account=personal');
  assert.equal(response.status, 200);
  const etag = response.headers.get('etag');
  assert.match(etag, /^"[A-Za-z0-9_-]{16,}"$/);
  assert.equal(response.headers.get('cache-control'), 'no-cache');
  const revalidated = await request('/api/chats?account=personal', null, { 'if-none-match': etag });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get('etag'), etag);
});
function exportDb(rows, attachments = []) {
  return { query: async sql => {
    if (/FROM conversations c/.test(sql)) return { rows: [{ id: '34600112234@s.whatsapp.net', name: 'Chat', wa_chat_id: null, is_group: false, archived: false, unread: 0 }] };
    if (/LIMIT 50001/.test(sql)) return { rows };
    if (/FROM attachments a JOIN messages m/.test(sql)) return { rows: attachments };
    return { rows: [] };
  } };
}
test('/api/chat-export devuelve toda la conversación en una consulta y deriva el nombre del adjunto (#95)', async t => {
  const stamp = new Date('2026-10-01T10:00:00.000Z');
  const db = exportDb([
    { id: '11111111-1111-1111-1111-111111111111', text: 'hola', fromMe: false, timestamp: stamp, type: 'TEXT', senderName: 'Ana' },
    { id: '22222222-2222-2222-2222-222222222222', text: null, fromMe: true, timestamp: stamp, type: 'IMAGE', senderName: null },
  ], [{ message_id: '22222222-2222-2222-2222-222222222222', mime_type: 'image/jpeg', file_name: '', file_type: 'IMAGE' }]);
  const { request } = await fixture(t, { db });
  const response = await request('/api/chat-export?account=personal&chat=34600112234%40s.whatsapp.net');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.nextCursor, null);
  assert.deepEqual(body.messages[0], {
    id: '11111111-1111-1111-1111-111111111111', text: 'hola', timestamp: stamp.toISOString(),
    fromMe: false, senderName: 'Ana', type: 'TEXT', attachments: [],
  });
  assert.deepEqual(body.messages[1].attachments, [{ name: 'foto-2026-10-01.jpg', mimeType: 'image/jpeg' }]);
});
test('/api/chat-export responde 413 si la conversación pasa de 50 000 mensajes, nunca trunca (#95)', async t => {
  const rows = Array.from({ length: 50001 }, (_, i) => ({ id: String(i + 1), text: 'x', fromMe: false, timestamp: new Date(), type: 'TEXT', senderName: null }));
  const { request } = await fixture(t, { db: exportDb(rows) });
  assert.equal((await request('/api/chat-export?account=personal&chat=34600112234%40s.whatsapp.net')).status, 413);
});
test('GET /api/chats/one proyecta una fila y 404 si no está en la vista (#271)', async t => {
  const row = {id:'34600@lid', name:'34600@lid', preview:'hola', previewType:'TEXT', unread:2, isGroup:false, archived:false, timestamp:'2026-09-27T12:00:00.000Z', fromMe:false};
  const calls = [];
  const db = {query: async (sql, args) => { calls.push({sql, args}); return {rows: /FROM conversations c/.test(sql) && args.includes('34600@lid') ? [row] : []}; }};
  const {request} = await fixture(t,{db});
  const body = await (await request('/api/chats/one?account=personal&chat=34600%40lid')).json();
  assert.equal(body.chat.id, '34600@lid');
  assert.equal(body.chat.unread, 2);
  assert.equal(body.chat.avatarUrl, null);
  assert.equal(body.chat.pinned, false);
  const chatCall = calls.find(({sql}) => /FROM conversations c/.test(sql));
  assert.match(chatCall.sql, /AND c\.id = \$3/);
  assert.deepEqual(chatCall.args, ['personal', false, '34600@lid', 2]);
  assert.equal((await request('/api/chats/one?account=personal')).status, 400);
  assert.equal((await request('/api/chats/one?account=personal&chat=no-existe')).status, 404);
});
test('GET /api/chats/archived usa la misma proyección que el listado (#271)', async t => {
  const row = {id:'archivado@lid', name:'archivado@lid', waChatId:'34600@c.us', preview:'adios', previewType:'TEXT', unread:3, isGroup:false, archived:true, timestamp:'2026-09-27T12:00:00.000Z', _sortTimestamp:'2026-09-27 12:00:00.123456', avatar_url:'https://proveedor/foto.jpg'};
  const db = {query: async (sql) => ({rows: /FROM conversations c/.test(sql) ? [row] : []})};
  const {request} = await fixture(t,{db});
  const body = await (await request('/api/chats/archived?account=personal')).json();
  assert.equal(body.archived, true);
  assert.deepEqual(body.chats.map(chat => chat.id), ['archivado@lid']);
  assert.equal(body.chats[0].archived, true);
  assert.equal(body.chats[0].unread, 3);
  assert.equal(body.chats[0].avatarUrl, '/api/chats/archivado%40lid/avatar?account=personal');
  assert.equal('_sortTimestamp' in body.chats[0], false, 'el cursor interno no sale a la vista');
  assert.equal('avatar_url' in body.chats[0], false, 'la URL cruda del proveedor no sale a la vista');
});
