import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { generateHMACSignature } from '@mcp-socialmedia/shared';
import { createRouter } from './controller';
import { TelegramClientWrapper } from '../telegram-client';

/**
 * Poll routes (DGX-2081): live results, vote and create. The fake mtcute client
 * records the raw `messages.*` calls so the test proves the connector really
 * reaches Telegram (getPollResults / votePoll / sendMedia) and not just its own
 * bookkeeping.
 */

const SECRET = 'test-connector-secret';
const CHAT = -1001234567890;

type RawCall = { _: string; [k: string]: unknown };

function pollMedia(overrides: Record<string, unknown> = {}) {
  return {
    type: 'poll',
    id: { toString: () => '12345' },
    question: '¿Fiesta?',
    answers: [
      { text: 'Sí', data: Uint8Array.from([0]), voters: 0, chosen: false },
      { text: 'No', data: Uint8Array.from([1]), voters: 0, chosen: false },
    ],
    isMultiple: false,
    isClosed: false,
    // results undefined = counts not viewable in the message itself.
    ...overrides,
  };
}

class FakeMtcute {
  media: Record<string, unknown> = pollMedia();
  calls: RawCall[] = [];
  getPollResultsError: Error | null = null;
  async resolvePeer(chatId: number) {
    return chatId;
  }
  async getMessages() {
    return [{ id: 42, isService: false, chat: { id: CHAT }, media: this.media }];
  }
  async call(request: RawCall) {
    this.calls.push(request);
    if (request._ === 'messages.getPollResults') {
      if (this.getPollResultsError) throw this.getPollResultsError;
      return [
        {
          results: [
            { option: Uint8Array.from([0]), voters: 3, flags: 1 },
            { option: Uint8Array.from([1]), voters: 1, flags: 0 },
          ],
          totalVoters: 4,
        },
      ];
    }
    if (request._ === 'messages.votePoll') return { _: 'messages.MessageVotes' };
    if (request._ === 'messages.sendMedia') return { messages: [{ id: 999 }] };
    throw new Error(`unexpected raw call ${request._}`);
  }
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
  delete process.env.ENABLE_SENDING;
  delete process.env.EMERGENCY_DISABLE_SENDING;
});

async function serve(fake = new FakeMtcute()) {
  const wrapper = new TelegramClientWrapper({ apiId: 1, apiHash: 'x', sessionString: 's' });
  const internals = wrapper as unknown as { client: unknown; connected: boolean };
  internals.client = fake;
  internals.connected = true;
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createRouter(wrapper, SECRET, { publishMessageEdited: () => true }));
  const server: Server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  open.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  return { base, fake };
}

function signed(body: unknown, method = 'POST'): RequestInit {
  const ts = Math.floor(Date.now() / 1000);
  return {
    method,
    headers: {
      'content-type': 'application/json',
      'x-connector-timestamp': String(ts),
      'x-connector-signature': generateHMACSignature(body, ts, SECRET),
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  };
}

/** Reads the response body exactly once (undici refuses a second read). */
async function call(res: Response): Promise<{ status: number; body: any; text: string }> {
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}

test('GET /poll/results returns the live recuento merged by option bytes', async () => {
  const { base } = await serve();
  const r = await call(
    await fetch(`${base}/poll/results?chatId=${CHAT}&msgId=42`, signed({}, 'GET'))
  );
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.question, '¿Fiesta?');
  assert.deepEqual(r.body.options, [
    { text: 'Sí', voters: 3, chosen: true },
    { text: 'No', voters: 1, chosen: false },
  ]);
  assert.equal(r.body.totalVoters, 4);
  assert.equal(r.body.multiple, false);
  assert.equal(r.body.closed, false);
});

test('GET /poll/results falls back to the snapshot when getPollResults fails', async () => {
  const fake = new FakeMtcute();
  fake.getPollResultsError = new Error('POLL_RESULTS_INVALID');
  fake.media = pollMedia({
    results: {}, // snapshot present
    voters: 2,
    answers: [
      { text: 'Sí', data: Uint8Array.from([0]), voters: 2, chosen: true },
      { text: 'No', data: Uint8Array.from([1]), voters: 0, chosen: false },
    ],
  });
  const { base } = await serve(fake);
  const r = await call(
    await fetch(`${base}/poll/results?chatId=${CHAT}&msgId=42`, signed({}, 'GET'))
  );
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    r.body.options.map((o: { voters: number }) => o.voters),
    [2, 0]
  );
  assert.equal(r.body.totalVoters, 2);
});

test('GET /poll/results reports null counts when neither live nor snapshot has them', async () => {
  const fake = new FakeMtcute();
  fake.getPollResultsError = new Error('POLL_RESULTS_INVALID');
  const { base } = await serve(fake);
  const r = await call(
    await fetch(`${base}/poll/results?chatId=${CHAT}&msgId=42`, signed({}, 'GET'))
  );
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(
    r.body.options.map((o: { voters: number | null }) => o.voters),
    [null, null]
  );
  assert.equal(r.body.totalVoters, null);
});

test('GET /poll/results rejects a bad chatId or msgId without calling Telegram', async () => {
  const { base, fake } = await serve();
  for (const q of ['chatId=ab&msgId=42', `chatId=${CHAT}&msgId=0`, `chatId=${CHAT}&msgId=x`]) {
    const r = await call(await fetch(`${base}/poll/results?${q}`, signed({}, 'GET')));
    assert.equal(r.status, 400, q);
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.equal(fake.calls.length, 0);
});

test('GET /poll/results on a non-poll message is a 422 not_a_poll', async () => {
  const fake = new FakeMtcute();
  fake.media = { type: 'text' };
  const { base } = await serve(fake);
  const r = await call(
    await fetch(`${base}/poll/results?chatId=${CHAT}&msgId=42`, signed({}, 'GET'))
  );
  assert.equal(r.status, 422);
  assert.equal(r.body.failureClass, 'not_a_poll');
});

test('POST /poll/vote sends the chosen indices and reports a retraction for []', async () => {
  const { base, fake } = await serve();
  const ok = await call(
    await fetch(`${base}/poll/vote`, signed({ chatId: CHAT, messageId: 42, options: [1] }))
  );
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.body, { voted: true, retracted: false });
  const vote = fake.calls.find(c => c._ === 'messages.votePoll');
  assert.ok(vote);
  assert.deepEqual(vote!.options, [1]);

  fake.calls.length = 0;
  const back = await call(
    await fetch(`${base}/poll/vote`, signed({ chatId: CHAT, messageId: 42, options: [] }))
  );
  assert.equal(back.status, 200);
  assert.equal(back.body.retracted, true);
  assert.deepEqual(fake.calls.find(c => c._ === 'messages.votePoll')!.options, []);
});

test('POST /poll/vote rejects malformed selections before any Telegram call', async () => {
  const { base, fake } = await serve();
  for (const body of [
    { chatId: CHAT, messageId: 42, options: 'Sí' },
    { chatId: CHAT, messageId: 42, options: [1, 1] },
    { chatId: CHAT, messageId: 42, options: [-1] },
    { chatId: CHAT, messageId: 42, options: [1.5] },
    { chatId: CHAT, options: [0] },
    { chatId: 'ab', messageId: 42, options: [0] },
  ]) {
    const r = await call(await fetch(`${base}/poll/vote`, signed(body)));
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.equal(fake.calls.length, 0);
});

test('POST /poll sends an inputMediaPoll with option bytes equal to the index', async () => {
  const { base, fake } = await serve();
  const r = await call(
    await fetch(
      `${base}/poll`,
      signed({ chatId: CHAT, question: ' ¿Fiesta? ', options: ['Sí', 'No'], multiple: true })
    )
  );
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body, { sent: true, messageId: '999' });
  const send = fake.calls.find(c => c._ === 'messages.sendMedia')!;
  assert.equal((send.media as { _: string })._, 'inputMediaPoll');
  const poll = (send.media as { poll: Record<string, any> }).poll;
  assert.equal(poll.question.text, '¿Fiesta?');
  assert.equal(poll.multipleChoice, true);
  assert.deepEqual(
    poll.answers.map((a: { text: { text: string }; option: Uint8Array }) => [
      a.text.text,
      [...a.option],
    ]),
    [
      ['Sí', [0]],
      ['No', [1]],
    ]
  );
});

test('POST /poll rejects a bad question or option list before any Telegram call', async () => {
  const { base, fake } = await serve();
  for (const body of [
    { chatId: CHAT, question: '', options: ['a', 'b'] },
    { chatId: CHAT, question: 'q', options: ['a'] },
    { chatId: CHAT, question: 'q', options: ['a', 'a'] },
    { chatId: CHAT, question: 'q', options: Array.from({ length: 13 }, (_, i) => String(i)) },
    { chatId: 'ab', question: 'q', options: ['a', 'b'] },
  ]) {
    const r = await call(await fetch(`${base}/poll`, signed(body)));
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.failureClass, 'invalid_request');
  }
  assert.equal(fake.calls.length, 0);
});

test('a disabled sending gate refuses vote and create with 403', async () => {
  process.env.EMERGENCY_DISABLE_SENDING = 'true';
  const { base, fake } = await serve();
  const vote = await call(
    await fetch(`${base}/poll/vote`, signed({ chatId: CHAT, messageId: 42, options: [0] }))
  );
  assert.equal(vote.status, 403);
  assert.equal(vote.body.failureClass, 'disabled_sending');
  const send = await call(
    await fetch(`${base}/poll`, signed({ chatId: CHAT, question: 'q', options: ['a', 'b'] }))
  );
  assert.equal(send.status, 403);
  assert.equal(fake.calls.length, 0);
});
