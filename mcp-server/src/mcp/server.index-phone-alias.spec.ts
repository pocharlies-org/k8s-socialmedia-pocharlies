import { fakeSocialDb } from '../infrastructure/database/fake-social-db';
import { useTestAccounts } from '../domain/test-accounts';
import { MCPServer } from './server';
import { SOCIAL_TOOL_REGISTRY } from './tool-registry';

/** INFRA-2246: index reads with a phone jid whose alias is only @s.whatsapp.net. */

const lid = 'professional:999000111@lid';

function server() {
  const db = fakeSocialDb(
    [
      { id: lid, account_id: 'whatsapp:professional', external_id: '999000111@lid' },
      // The same phone on the personal number must not hide the professional alias.
      {
        id: '34600000001@s.whatsapp.net',
        account_id: 'whatsapp:personal',
        external_id: '34600000001@s.whatsapp.net',
      },
    ],
    ['34600000001@s.whatsapp.net', '34600000002@c.us'].map(alias => ({
      account_id: 'whatsapp:professional',
      alias_external_id: alias,
      canonical_external_id: '999000111@lid',
      evidence: 'wa_chat_id',
    }))
  );
  useTestAccounts({
    whatsapp: { personal: 'http://wa-personal', professional: 'http://wa-professional' },
  });
  const instance = Object.create(MCPServer.prototype) as MCPServer;
  const search = jest.fn(async () => ({ results: [], mode: 'text' }));
  Object.assign(instance as unknown as Record<string, unknown>, {
    dbClient: { query: db.query },
    searchService: { searchDetailed: search },
    logger: { error: jest.fn() },
  });
  const drafts = {
    listDrafts: jest.fn(async () => []),
    createDraft: jest.fn(async () => ({ id: 'd1', content: 'x', status: 'DRAFT' })),
  };
  Object.assign(instance as unknown as Record<string, unknown>, { draftService: drafts });
  const run = (name: string, args: Record<string, unknown>) =>
    (instance as any).executeCanonicalTool(
      SOCIAL_TOOL_REGISTRY.find(tool => tool.name === name),
      JSON.parse(
        JSON.stringify({
          channel: 'whatsapp',
          accountId: 'professional',
          readSource: 'index',
          ...args,
        })
      )
    ) as Promise<{ isError?: boolean; structuredContent: Record<string, any> }>;
  const messageReads = () =>
    db.calls.filter(([sql]) => /FROM messages/.test(sql)).map(([, params]) => params[0]);
  return { run, search, drafts, messageReads };
}

describe('WhatsApp index reads by phone', () => {
  it.each(['34600000001@c.us', '34600000001@s.whatsapp.net', '34600000002@c.us'])(
    'reads the @lid thread for %s',
    async target => {
      const { run, messageReads } = server();
      const out = await run('social_get_conversation', { target });
      expect(out.isError).toBeFalsy();
      expect(JSON.stringify(out.structuredContent)).toContain(lid);
      await run('social_list_messages', { target });
      expect(messageReads()).toEqual([lid, lid]);
    }
  );

  it('filters the search by that thread', async () => {
    const { run, search } = server();
    await run('social_search_messages', { query: 'hola', target: '34600000001@c.us' });
    expect(search).toHaveBeenCalledWith('hola', expect.objectContaining({ chatId: lid }));
  });

  it('lists and creates drafts on that thread', async () => {
    const { run, drafts } = server();
    const target = '34600000001@c.us';
    await run('social_list_drafts', { target });
    expect(drafts.listDrafts).toHaveBeenCalledWith(lid, undefined);
    await run('social_create_draft', { target, readSource: undefined });
    expect(drafts.createDraft).toHaveBeenCalledWith(lid, expect.anything(), undefined, undefined);
  });

  it('is not_found for an unknown phone and for another account', async () => {
    const { run } = server();
    for (const args of [
      { target: '34600000009@c.us' },
      { target: '34600000002@c.us', accountId: 'personal' },
      { target: lid, accountId: 'personal' },
    ]) {
      const out = await run('social_get_conversation', args);
      expect(out.isError).toBe(true);
    }
  });
});
