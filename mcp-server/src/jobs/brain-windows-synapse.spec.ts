import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import * as amqp from 'amqplib';
import os from 'node:os';
import path from 'node:path';
import { resetAccountRegistryCache } from '../domain/account-registry';
import { useTestAccounts } from '../domain/test-accounts';
import {
  connectPublisher,
  EventPublisher,
  SynapseEvent,
  UPSERT_BATCH,
  deleteEvents,
  synapseSink,
  tenantForAccount,
  upsertEvents,
} from './brain-windows-synapse';
import { BrainDoc } from './brain-windows-lib';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

/** A fake amqplib connection + confirm channel that records what is published. */
function fakeBroker() {
  const published: string[] = [];
  const ch = Object.assign(new EventEmitter(), {
    published,
    publish: jest.fn((_ex: string, key: string): boolean => published.push(key) > 0),
    waitForConfirms: jest.fn(async () => undefined),
    close: jest.fn(async () => undefined),
  });
  const conn = Object.assign(new EventEmitter(), {
    createConfirmChannel: jest.fn(async () => ch),
    close: jest.fn(async () => undefined),
  });
  (amqp.connect as jest.Mock).mockResolvedValueOnce(conn);
  return { conn, ch };
}

useTestAccounts({
  whatsapp: { personal: 'http://wa', professional: 'http://wa-pro', leila: 'http://wa-leila' },
  // INFRA-554: prod routes the leila namespace to its own brain instance.
  brainInstance: { leila: 'leila' },
});

const doc = (id: string, platform = 'telegram', content = 'hola'): BrainDoc => ({
  source_id: id,
  content,
  metadata: { platform, type: 'conversation_window' },
});

describe('brain-windows-synapse', () => {
  it('maps accounts to Synapse tenants through their brain instance', () => {
    expect(tenantForAccount('personal')).toBe('family');
    expect(tenantForAccount('professional')).toBe('skirmshop');
    // INFRA-554: leila tiene su propia instancia y su propio tenant, no la
    // familia ni la tienda
    expect(tenantForAccount('leila')).toBe('leila');
  });

  it('publishes leila windows on brain_window.leila.* and never on skirmshop (INFRA-554)', () => {
    const ups = upsertEvents('leila', [doc('win:w:1', 'whatsapp')]);
    expect(ups.map(e => e.routingKey)).toEqual(['brain_window.leila.upserted']);
    expect(ups.every(e => e.tenant === 'leila')).toBe(true);
    const dels = deleteEvents('leila', 'whatsapp', 'win:w:1', 1);
    expect(dels.map(e => e.routingKey)).toEqual([
      'brain_window.leila.deleted',
      'brain_window.leila.deleted',
    ]);
    expect(
      [...ups, ...dels].some(e => e.routingKey.includes('skirmshop') || e.tenant === 'skirmshop')
    ).toBe(false);
  });

  it('rejects an account the registry does not know', () => {
    expect(() => tenantForAccount('nobody')).toThrow(/account registry/);
  });

  it('does not fall through to skirmshop when the brain instance has no tenant', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-instance-'));
    const file = path.join(dir, 'accounts.json');
    fs.writeFileSync(
      file,
      JSON.stringify([
        { channel: 'whatsapp', accountId: 'personal', connectorUrl: 'http://wa' },
        {
          channel: 'telegram',
          accountId: 'sauvage',
          connectorUrl: 'http://tg',
          brainInstance: 'sauvage',
        },
      ])
    );
    const previous = process.env.SOCIAL_ACCOUNTS_FILE;
    process.env.SOCIAL_ACCOUNTS_FILE = file;
    resetAccountRegistryCache();
    try {
      expect(() => tenantForAccount('sauvage')).toThrow(/has no tenant/);
    } finally {
      process.env.SOCIAL_ACCOUNTS_FILE = previous;
      resetAccountRegistryCache();
    }
  });

  it('builds one upsert event per batch with adapter, hash and the documents', () => {
    const docs = Array.from({ length: UPSERT_BATCH + 1 }, (_, i) => doc(`win:t:${i}`));
    const evs = upsertEvents('personal', docs);
    expect(evs).toHaveLength(2);
    expect(evs[0].routingKey).toBe('brain_window.family.upserted');
    expect(evs[0].tenant).toBe('family');
    expect(evs[0].body.data.adapter).toBe('telegram');
    expect(evs[0].body.data.source_id).toBe('win:t:0');
    expect(evs[0].body.data.documents).toHaveLength(UPSERT_BATCH);
    expect(evs[1].body.data.documents).toHaveLength(1);
    expect(evs[0].body.data.payload_hash).not.toBe(evs[1].body.data.payload_hash);
    // Same documents → same hash but a fresh message id: a deliberate
    // re-publish (recovery) must not be swallowed by the engine's inbox.
    const again = upsertEvents('personal', docs)[0];
    expect(again.body.data.payload_hash).toBe(evs[0].body.data.payload_hash);
    expect(again.messageId).not.toBe(evs[0].messageId);
    expect(again.messageId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('changes the payload hash when the content changes (e.g. the LLM summary)', () => {
    const a = upsertEvents('professional', [doc('win:w:1', 'whatsapp', 'v1')])[0];
    const b = upsertEvents('professional', [doc('win:w:1', 'whatsapp', 'v2')])[0];
    expect(a.routingKey).toBe('brain_window.skirmshop.upserted');
    expect(a.body.data.adapter).toBe('whatsapp');
    expect(a.body.data.payload_hash).not.toBe(b.body.data.payload_hash);
  });

  it('replaces lone surrogates before publishing', () => {
    const ev = upsertEvents('personal', [doc('win:t:x', 'telegram', 'a\uD83Db')])[0];
    const docs = ev.body.data.documents as BrainDoc[];
    expect(docs[0].content).toBe('a�b');
  });

  it('publishes nothing for an empty push', () => {
    expect(upsertEvents('personal', [])).toEqual([]);
  });

  it('deletes the parent and every #c child, one event each', () => {
    const evs = deleteEvents('personal', 'whatsapp', 'win:w:p', 2);
    expect(evs.map(e => e.body.data.source_id)).toEqual(['win:w:p', 'win:w:p#c1', 'win:w:p#c2']);
    expect(evs.every(e => e.routingKey === 'brain_window.family.deleted')).toBe(true);
    expect(new Set(evs.map(e => e.messageId)).size).toBe(3);
  });

  it('routes the sink through the publisher', async () => {
    const sent: SynapseEvent[] = [];
    const pub: EventPublisher = {
      publish: async evs => {
        sent.push(...evs);
      },
      close: async () => undefined,
    };
    const sink = synapseSink(pub);
    await sink.push('personal', [doc('win:t:1')]);
    await sink.remove('professional', 'telegram', 'win:t:2', 1);
    expect(sent.map(e => e.routingKey)).toEqual([
      'brain_window.family.upserted',
      'brain_window.skirmshop.deleted',
      'brain_window.skirmshop.deleted',
    ]);
  });

  it('propagates a publish failure so the ledger is not written', async () => {
    const sink = synapseSink({
      publish: async () => {
        throw new Error('broker down');
      },
      close: async () => undefined,
    });
    await expect(sink.push('personal', [doc('win:t:1')])).rejects.toThrow('broker down');
  });

  describe('publisher channel lost (SKIRM-870)', () => {
    let exit: jest.SpyInstance;
    beforeEach(() => {
      exit = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    });
    afterEach(() => exit.mockRestore());

    it.each(['channel', 'connection'] as const)(
      'exits non-zero when the broker closes the %s, and the restarted publisher publishes the next window',
      async which => {
        const first = fakeBroker();
        await connectPublisher('amqp://synapse');
        const target = which === 'channel' ? first.ch : first.conn;
        target.emit('error', new Error('CHANNEL_ERROR - second close'));
        target.emit('close');
        // Exit (not a silent zombie): Kubernetes restarts the pod into the
        // cursor pass, which re-pushes what the dead channel never confirmed.
        expect(exit).toHaveBeenCalledWith(1);

        const restarted = fakeBroker();
        await synapseSink(await connectPublisher('amqp://synapse')).push('professional', [
          doc('win:w:next', 'whatsapp'),
        ]);
        expect(restarted.ch.published).toEqual(['brain_window.skirmshop.upserted']);
      }
    );

    it('does not exit when the worker closes the publisher on shutdown', async () => {
      const { ch, conn } = fakeBroker();
      ch.close.mockImplementation(async () => void ch.emit('close'));
      conn.close.mockImplementation(async () => void conn.emit('close'));
      await (await connectPublisher('amqp://synapse')).close();
      expect(exit).not.toHaveBeenCalled();
    });
  });
});
