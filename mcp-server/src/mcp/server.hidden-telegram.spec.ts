import { SummarizationService } from '../application/summarization.service';
import { UnreadDigestService } from '../application/unread-digest.service';
import { useTestAccounts } from '../domain/test-accounts';
import { MCPServer } from './server';
import { SOCIAL_TOOL_REGISTRY } from './tool-registry';

/**
 * INFRA-2374: BotFather (93372553) is a hidden Telegram chat. The MCP rejects
 * reading it and keeps it out of dialogs, global search, day/week summaries and
 * the unread digest; other chats keep working.
 */
const BOTFATHER = '93372553';
const definition = (name: string) => SOCIAL_TOOL_REGISTRY.find(tool => tool.name === name)!;

function createServer() {
  useTestAccounts({
    telegram: { personal: 'http://tg-personal', professional: 'http://tg-professional' },
    bridge: { personal: 'http://bridge-personal', professional: 'http://bridge-professional' },
  });
  const server = Object.create(MCPServer.prototype) as any;
  server.logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
  server.dbClient = { query: jest.fn(async () => ({ rows: [] })) };
  server.connectorCall = jest.fn(async (_url: string, _method: string, route: string) => {
    if (/botfather/i.test(route)) return { id: BOTFATHER };
    return { success: true, messageId: '1' };
  });
  server.providerGet = jest.fn(async () => ({ dialogs: [] }));
  server.telegramBridgeSecret = 'secret';
  return server;
}

const read = (server: any, name: string, args: Record<string, any>) =>
  server.executeCanonicalTool(definition(name), args);

describe('hidden Telegram chat (BotFather)', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS = BOTFATHER;
    process.env.ENABLE_SENDING = 'true';
    delete process.env.SOCIAL_IDENTITY_BINDING;
    delete process.env.SOCIAL_VETOED_TELEGRAM_BOT_IDS;
    delete process.env.SOCIAL_COMPANY_ACCOUNTS;
  });
  afterAll(() => {
    process.env = env;
  });

  it.each([BOTFATHER, `tg_${BOTFATHER}`, `professional:tg_${BOTFATHER}`, '@BotFather'])(
    'rejects reading %s through list_messages, search, conversation and participants',
    async target => {
      const server = createServer();
      const accountId = target.startsWith('professional:') ? 'professional' : 'personal';
      for (const [tool, extra] of [
        ['social_list_messages', {}],
        ['social_get_conversation', {}],
        ['social_list_participants', {}],
        ['social_search_messages', { query: 'token' }],
      ] as const) {
        await expect(
          read(server, tool, {
            channel: 'telegram',
            accountId,
            target,
            readSource: 'index',
            ...extra,
          })
        ).rejects.toThrow(/hidden Telegram chat/);
      }
      await expect(
        read(server, 'social_summarize', {
          channel: 'telegram',
          accountId,
          target,
          range: 'conversation',
        })
      ).rejects.toThrow(/hidden Telegram chat/);
    }
  );

  it('rejects forwarding from the hidden chat and writing to it', async () => {
    const server = createServer();
    await expect(
      read(server, 'social_forward_message', {
        channel: 'telegram',
        accountId: 'personal',
        fromTarget: BOTFATHER,
        target: '42',
        messageId: '5',
      })
    ).rejects.toThrow(/hidden Telegram chat/);
    await expect(
      read(server, 'social_send_message', {
        channel: 'telegram',
        accountId: 'personal',
        target: `tg_${BOTFATHER}`,
        message: 'hola',
      })
    ).rejects.toThrow(/hidden Telegram chat/);
  });

  it('keeps a legitimate chat readable', async () => {
    const server = createServer();
    server.dbClient.query.mockResolvedValueOnce({ rows: [] });
    await read(server, 'social_list_messages', {
      channel: 'telegram',
      accountId: 'personal',
      target: '42',
      readSource: 'index',
    });
    expect(server.dbClient.query).toHaveBeenCalled();
  });

  it('leaves BotFather out of the dialog list (index and provider)', async () => {
    const server = createServer();
    server.dbClient.query.mockResolvedValueOnce({
      rows: [
        { id: `tg_${BOTFATHER}`, external_id: `tg_${BOTFATHER}`, name: 'BotFather' },
        { id: 'tg_42', external_id: 'tg_42', name: 'Amiga' },
      ],
    });
    const indexed = await read(server, 'social_list_conversations', {
      channel: 'telegram',
      accountId: 'personal',
      readSource: 'index',
    });
    expect(indexed.structuredContent.data.conversations.map((c: any) => c.name)).toEqual(['Amiga']);
    const sql = server.dbClient.query.mock.calls[0][0] as string;
    expect(sql).toContain('NOT (c.id = ANY($2::text[]))');

    server.providerGet.mockResolvedValueOnce({
      dialogs: [
        { id: BOTFATHER, name: 'BotFather' },
        { id: '42', name: 'Amiga' },
      ],
    });
    const provider = await read(server, 'social_list_conversations', {
      channel: 'telegram',
      accountId: 'personal',
      readSource: 'provider',
    });
    expect(provider.structuredContent.data.conversations.map((c: any) => c.name)).toEqual([
      'Amiga',
    ]);
  });

  it('leaves BotFather out of the global Telegram search', async () => {
    const server = createServer();
    server.dbClient.query.mockResolvedValueOnce({
      rows: [
        {
          id: 'm1',
          conversation_id: `tg_${BOTFATHER}`,
          content: 'token',
          wa_timestamp: new Date(),
          metadata: {},
        },
        {
          id: 'm2',
          conversation_id: 'tg_42',
          content: 'token',
          wa_timestamp: new Date(),
          metadata: {},
        },
      ],
    });
    const result = await read(server, 'social_search_messages', {
      channel: 'telegram',
      accountId: 'personal',
      query: 'token',
    });
    expect(result.structuredContent.data.messages.map((m: any) => m.id)).toEqual(['m2']);
    const sql = server.dbClient.query.mock.calls[0][0] as string;
    const params = server.dbClient.query.mock.calls[0][1] as unknown[];
    expect(sql).toContain('NOT (conversation_id = ANY($');
    expect(params).toContainEqual([`tg_${BOTFATHER}`]);
  });

  it('leaves BotFather out of the unread digest', async () => {
    const server = createServer();
    server.unreadDigestService = {
      start: jest.fn(async (_options: unknown, chats: unknown[]) => ({ chats })),
    };
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        dialogs: [
          { id: `tg_${BOTFATHER}`, chatId: BOTFATHER, name: 'BotFather', unread_count: 2 },
          { id: 'tg_42', chatId: '42', name: 'Amiga', unread_count: 1 },
        ],
        total_unread: 3,
        dialogs_with_unread: 2,
      }),
    })) as any;
    try {
      await read(server, 'social_start_digest', {
        channel: 'telegram',
        accountId: 'personal',
      });
    } finally {
      global.fetch = originalFetch;
    }
    const chats = server.unreadDigestService.start.mock.calls[0][1];
    expect(chats.map((c: any) => c.chatId)).toEqual(['tg_42']);
  });

  it('passes the hidden conversation out of day and week summaries', async () => {
    const server = createServer();
    server.summarizationService = {
      summarizeDay: jest.fn(async () => 'resumen'),
      summarizeWeek: jest.fn(async () => 'resumen'),
      summarizeChat: jest.fn(async () => 'resumen'),
    };
    await read(server, 'social_summarize', {
      channel: 'telegram',
      accountId: 'personal',
      range: 'day',
      date: '2026-12-29',
    });
    expect(
      server.summarizationService.summarizeDay.mock.calls[0][3].excludeConversationIds
    ).toEqual([`tg_${BOTFATHER}`]);
    await read(server, 'social_summarize', {
      channel: 'telegram',
      accountId: 'professional',
      range: 'week',
      weekStart: '2026-12-28',
    });
    expect(
      server.summarizationService.summarizeWeek.mock.calls[0][3].excludeConversationIds
    ).toEqual([`professional:tg_${BOTFATHER}`]);
  });
});

describe('SummarizationService excludes hidden conversations', () => {
  it('drops the excluded conversation from day and week summaries', async () => {
    const svc = Object.create(SummarizationService.prototype) as any;
    svc.dbClient = {
      query: jest.fn(async () => ({
        rows: [
          { id: `tg_${BOTFATHER}`, name: 'BotFather' },
          { id: 'tg_42', name: 'Amiga' },
        ],
      })),
    };
    svc.logger = { error: jest.fn() };
    svc.summarizeChat = jest.fn(async () => 'resumen');
    const out = await svc.summarizeDay(new Date('2026-12-29T10:00:00Z'), 'all', 'es', {
      account: 'personal',
      platform: 'telegram',
      excludeConversationIds: [`tg_${BOTFATHER}`],
    });
    expect(svc.summarizeChat).toHaveBeenCalledTimes(1);
    expect(svc.summarizeChat.mock.calls[0][0]).toBe('tg_42');
    expect(out).toContain('Amiga');
    expect(out).not.toContain('BotFather');
    const [sql, params] = svc.dbClient.query.mock.calls[0];
    expect(sql).toContain('ANY($5::text[])');
    expect(params[4]).toEqual([`tg_${BOTFATHER}`]);
  });
});

describe('UnreadDigestService drops hidden chats from persisted sessions', () => {
  it('filters BotFather out of an old session queue and its counters', async () => {
    process.env.SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS = BOTFATHER;
    const svc = Object.create(UnreadDigestService.prototype) as any;
    svc.schemaReady = true;
    svc.dbClient = {
      query: jest.fn(async () => ({
        rows: [
          {
            id: 'd1',
            account: 'personal',
            platforms: ['telegram'],
            chat_queue: [
              {
                platform: 'telegram',
                account: 'personal',
                chatId: `tg_${BOTFATHER}`,
                dbConversationId: `tg_${BOTFATHER}`,
                name: 'BotFather',
                unreadCount: 2,
                isGroup: false,
                source: 'telegram-unread',
              },
              {
                platform: 'telegram',
                account: 'personal',
                chatId: 'tg_42',
                dbConversationId: 'tg_42',
                name: 'Amiga',
                unreadCount: 1,
                isGroup: false,
                source: 'telegram-unread',
              },
            ],
            next_index: 1,
            batch_size: 5,
            message_limit: 30,
            language: 'es',
            partial_summaries: [],
            status: 'in_progress',
            global_summary: null,
            warnings: [],
          },
        ],
      })),
    };
    const response = await svc.status('d1');
    expect(response.totalChats).toBe(1);
    expect(response.processedChats).toBe(0);
    expect(response.remainingChats).toBe(1);
  });
});
