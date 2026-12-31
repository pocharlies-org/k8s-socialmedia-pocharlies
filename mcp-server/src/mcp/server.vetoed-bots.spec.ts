import * as fs from 'node:fs';
import * as path from 'node:path';
import { useTestAccounts } from '../domain/test-accounts';
import { MCPServer } from './server';
import { SOCIAL_TOOL_REGISTRY } from './tool-registry';

/**
 * INFRA-1921: a person's account never sends to (or taps) a vetoed bot.
 * 777000111 is a made-up id; @casa_bot is its username.
 */
const BOT = '777000111';
const definition = (name: string) => SOCIAL_TOOL_REGISTRY.find(tool => tool.name === name)!;

function createServer() {
  const server = Object.create(MCPServer.prototype) as any;
  useTestAccounts({
    telegram: { personal: 'http://tg-personal', professional: 'http://tg-professional' },
  });
  server.logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
  server.dbClient = { query: jest.fn(async () => ({ rows: [] })) };
  server.connectorCall = jest.fn(async (_url: string, method: string, route: string) => {
    if (method !== 'GET') return { success: true, messageId: '1' };
    // Message 5 lives in chat 42; no other (chat, message) pair exists.
    if (route.startsWith('/api/v1/messages/single/')) {
      if (route.endsWith('/42/5')) return { message: {} };
      throw new Error('Connector error 404: Message not found');
    }
    if (/casa_bot/i.test(route)) return { id: BOT };
    if (/amiga/i.test(route)) return { id: '42' };
    throw new Error('Connector error 500: not found');
  });
  return server;
}

const writes = (server: any) =>
  server.connectorCall.mock.calls.filter((call: unknown[]) => call[1] !== 'GET');

const send = (target: string, accountId = 'personal') => ({
  channel: 'telegram',
  accountId,
  target,
  message: 'hola',
});

describe('vetoed Telegram bots', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.ENABLE_SENDING = 'true';
    process.env.SOCIAL_VETOED_TELEGRAM_BOT_IDS = BOT;
    process.env.SOCIAL_COMPANY_ACCOUNTS = 'professional';
    delete process.env.SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS;
  });
  afterAll(() => {
    process.env = env;
  });

  const forms = [BOT, `000${BOT}`, `tg_${BOT}`, `personal:tg_${BOT}`, '@casa_bot', 'casa_bot'];

  it.each(forms)('refuses a send from a person account to %s', async target => {
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_send_message'), send(target))
    ).rejects.toMatchObject({ message: expect.stringContaining('vetoed destination') });
    expect(writes(server)).toEqual([]);
  });

  it.each(forms)('refuses a button tap from a person account on %s', async target => {
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_click_interaction'), {
        channel: 'telegram',
        accountId: 'personal',
        target,
        messageId: 5,
        data: 'disarm',
      })
    ).rejects.toMatchObject({ message: expect.stringContaining('vetoed destination') });
    expect(writes(server)).toEqual([]);
  });

  it('compares a numeric target without calling the connector at all', async () => {
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_send_message'), send(`00${BOT}`))
    ).rejects.toThrow(/vetoed destination/);
    expect(server.connectorCall).not.toHaveBeenCalled();
  });

  it('refuses a forward into the bot and adding it to a group', async () => {
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_forward_message'), {
        channel: 'telegram',
        accountId: 'personal',
        fromTarget: '42',
        messageId: '5',
        target: '@casa_bot',
      })
    ).rejects.toThrow(/vetoed destination/);
    await expect(
      server.executeCanonicalTool(definition('social_manage_forum'), {
        channel: 'telegram',
        accountId: 'personal',
        action: 'createGroup',
        title: 'x',
        members: [BOT],
      })
    ).rejects.toThrow(/vetoed destination/);
    expect(writes(server)).toEqual([]);
  });

  it('fails closed on a destination it cannot turn into a number', async () => {
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_send_message'), send('@nadie'))
    ).rejects.toThrow(/could not be resolved/);
    expect(writes(server)).toEqual([]);
  });

  it.each(['42', '@amiga', '-1009998887776'])('still writes to %s', async target => {
    const server = createServer();
    const result = await server.executeCanonicalTool(
      definition('social_send_message'),
      send(target)
    );
    expect(result.structuredContent).toMatchObject({ ok: true });
    expect(writes(server)).toHaveLength(1);
  });

  it('taps a button only when its message is in the named chat', async () => {
    const server = createServer();
    const tap = (messageId: number) =>
      server.executeCanonicalTool(definition('social_click_interaction'), {
        channel: 'telegram',
        accountId: 'personal',
        target: '42',
        messageId,
        data: 'disarm',
      });
    await expect(tap(9)).rejects.toThrow(/could not be confirmed in chat/);
    expect(writes(server)).toEqual([]);
    await tap(5);
    expect(writes(server)).toHaveLength(1);
  });

  it('refuses a personal write to a vetoed group id', async () => {
    process.env.SOCIAL_VETOED_TELEGRAM_BOT_IDS = `${BOT},-1005556667778`;
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_send_message'), send('-1005556667778'))
    ).rejects.toThrow(/vetoed destination/);
    expect(writes(server)).toEqual([]);
  });

  it('lets a company account through', async () => {
    const server = createServer();
    await server.executeCanonicalTool(definition('social_send_message'), send(BOT, 'professional'));
    expect(writes(server)).toHaveLength(1);
  });

  it('treats every account as a person when none is declared as company', async () => {
    delete process.env.SOCIAL_COMPANY_ACCOUNTS;
    const server = createServer();
    await expect(
      server.executeCanonicalTool(definition('social_send_message'), send(BOT, 'professional'))
    ).rejects.toThrow(/vetoed destination/);
  });

  it('still lets a vetoed chat be read', async () => {
    const server = createServer();
    server.dispatchCanonicalTool = jest.fn(async () => ({
      content: [{ type: 'text', text: '{}' }],
    }));
    await server.executeCanonicalTool(definition('social_list_messages'), {
      channel: 'telegram',
      accountId: 'personal',
      target: BOT,
    });
    expect(server.dispatchCanonicalTool).toHaveBeenCalled();
  });

  it('keeps a message id from walking the delete path into another chat', async () => {
    const server = createServer();
    server.classifiedConnectorCall = jest.fn(async () => ({}));
    await server.executeCanonicalTool(definition('social_delete_message'), {
      channel: 'telegram',
      accountId: 'personal',
      target: '42',
      messageId: `../${BOT}/5`,
    });
    expect(server.classifiedConnectorCall).toHaveBeenCalledWith(
      'http://tg-personal',
      'DELETE',
      `/api/v1/messages/42/..%2F${BOT}%2F5`
    );
  });
});

describe('deployed veto list', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '../../../k8s/base/manifest.yaml'), 'utf8');
  const value = (name: string) =>
    manifest.match(new RegExp(`name: ${name}, value: "([^"]*)"`))?.[1] ?? '';

  it('is filled in the manifest with numeric ids, and only professional is a company', () => {
    const ids = value('SOCIAL_VETOED_TELEGRAM_BOT_IDS').split(',');
    ids.forEach(id => expect(id).toMatch(/^-?[1-9]\d*$/));
    for (const id of [
      '8900299624',
      '9286730690',
      '1',
      '8745520218',
      '8531709820',
      '8740178240',
      '8947399406',
    ]) {
      expect(ids).toContain(id);
    }
    // DGX-2483 C2: the Hogar group is not vetoed.
    expect(ids).not.toContain('-1003749364241');
    expect(value('SOCIAL_COMPANY_ACCOUNTS')).toBe('professional');
    expect(value('SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS')).toBe('93372553');
  });
});
