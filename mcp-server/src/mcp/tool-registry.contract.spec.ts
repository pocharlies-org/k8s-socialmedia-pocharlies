import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  SOCIAL_TOOL_REGISTRY,
  SocialAuthScope,
  SocialEffect,
  SocialToolDefinition,
  publicToolDefinition,
} from './tool-registry';

const EXPECTED_TOOL_NAMES = [
  'social_approve_draft',
  'social_block_contact',
  'social_click_interaction',
  'social_continue_digest',
  'social_create_draft',
  'social_delete_message',
  'social_deliver_current_chat',
  'social_discover_business',
  'social_edit_message',
  'social_forward_message',
  'social_get_community',
  'social_get_conversation',
  'social_get_digest',
  'social_get_event_results',
  'social_get_forum',
  'social_get_group',
  'social_get_insights',
  'social_get_media',
  'social_get_my_profile',
  'social_get_poll_results',
  'social_get_presence',
  'social_get_privacy',
  'social_get_profile',
  'social_get_reactions',
  'social_invite_to_group',
  'social_list_accounts',
  'social_list_banned_members',
  'social_list_blocked',
  'social_list_channel_posts',
  'social_list_channels',
  'social_list_comments',
  'social_list_communities',
  'social_list_contacts',
  'social_list_content',
  'social_list_conversations',
  'social_list_drafts',
  'social_list_mentions',
  'social_list_messages',
  'social_list_participants',
  'social_list_pinned',
  'social_list_starred',
  'social_list_statuses',
  'social_lookup_channel',
  'social_manage_channel_subscription',
  'social_manage_chat',
  'social_manage_comment',
  'social_manage_community',
  'social_manage_forum',
  'social_manage_group',
  'social_manage_notifications',
  'social_manage_session',
  'social_mark_read',
  'social_moderate_members',
  'social_pin_message',
  'social_publish_content',
  'social_publish_status',
  'social_react_message',
  'social_read_current_chat',
  'social_resolve_target',
  'social_respond_event',
  'social_search_messages',
  'social_send_current_chat',
  'social_send_draft',
  'social_send_event',
  'social_send_gif',
  'social_send_message',
  'social_send_poll',
  'social_send_sticker',
  'social_send_typing',
  'social_set_chat_state',
  'social_set_disappearing',
  'social_set_privacy',
  'social_share_contact',
  'social_star_message',
  'social_start_chat',
  'social_start_digest',
  'social_summarize',
  'social_update_content',
  'social_update_my_profile',
  'social_validate_account',
  'social_vote_poll',
] as const;

const EXPECTED_EFFECTS: Record<(typeof EXPECTED_TOOL_NAMES)[number], SocialEffect> = {
  social_approve_draft: 'internalWrite',
  social_block_contact: 'destructive',
  social_click_interaction: 'externalWrite',
  social_continue_digest: 'internalWrite',
  social_create_draft: 'internalWrite',
  social_delete_message: 'destructive',
  social_deliver_current_chat: 'externalWrite',
  social_discover_business: 'read',
  social_edit_message: 'externalWrite',
  social_forward_message: 'externalWrite',
  social_get_community: 'read',
  social_get_conversation: 'read',
  social_get_digest: 'read',
  social_get_event_results: 'read',
  social_get_forum: 'read',
  social_get_group: 'read',
  social_get_insights: 'read',
  social_get_media: 'read',
  social_get_my_profile: 'read',
  social_get_poll_results: 'read',
  social_get_presence: 'read',
  social_get_privacy: 'read',
  social_get_profile: 'read',
  social_get_reactions: 'read',
  social_invite_to_group: 'externalWrite',
  social_list_accounts: 'read',
  social_list_banned_members: 'read',
  social_list_blocked: 'read',
  social_list_channel_posts: 'read',
  social_list_channels: 'read',
  social_list_comments: 'read',
  social_list_communities: 'read',
  social_list_contacts: 'read',
  social_list_content: 'read',
  social_list_conversations: 'read',
  social_list_drafts: 'read',
  social_list_mentions: 'read',
  social_list_messages: 'read',
  social_list_participants: 'read',
  social_list_pinned: 'read',
  social_list_starred: 'read',
  social_list_statuses: 'read',
  social_lookup_channel: 'read',
  social_manage_channel_subscription: 'externalWrite',
  social_manage_chat: 'externalWrite',
  social_manage_comment: 'destructive',
  social_manage_community: 'destructive',
  social_manage_forum: 'destructive',
  social_manage_group: 'destructive',
  social_manage_notifications: 'internalWrite',
  social_manage_session: 'externalWrite',
  social_mark_read: 'externalWrite',
  social_moderate_members: 'destructive',
  social_pin_message: 'externalWrite',
  social_publish_content: 'externalWrite',
  social_publish_status: 'destructive',
  social_react_message: 'externalWrite',
  social_read_current_chat: 'read',
  social_resolve_target: 'read',
  social_respond_event: 'externalWrite',
  social_search_messages: 'read',
  social_send_draft: 'externalWrite',
  social_send_event: 'externalWrite',
  social_send_gif: 'externalWrite',
  social_send_current_chat: 'internalWrite',
  social_send_message: 'externalWrite',
  social_send_poll: 'externalWrite',
  social_send_sticker: 'externalWrite',
  social_send_typing: 'externalWrite',
  social_set_chat_state: 'externalWrite',
  social_set_disappearing: 'externalWrite',
  social_set_privacy: 'destructive',
  social_share_contact: 'externalWrite',
  social_star_message: 'externalWrite',
  social_start_chat: 'externalWrite',
  social_start_digest: 'internalWrite',
  social_summarize: 'compute',
  social_update_content: 'externalWrite',
  social_update_my_profile: 'destructive',
  social_validate_account: 'read',
  social_vote_poll: 'externalWrite',
};

const EXPECTED_AUTH_SCOPES: Record<(typeof EXPECTED_TOOL_NAMES)[number], SocialAuthScope> =
  Object.fromEntries(
    EXPECTED_TOOL_NAMES.map(name => [
      name,
      name === 'social_start_digest' || name === 'social_continue_digest'
        ? 'social.read'
        : EXPECTED_EFFECTS[name] === 'read' || EXPECTED_EFFECTS[name] === 'compute'
          ? 'social.read'
          : 'social.write',
    ])
  ) as Record<(typeof EXPECTED_TOOL_NAMES)[number], SocialAuthScope>;

const EXPECTED_ANNOTATIONS: Record<
  (typeof EXPECTED_TOOL_NAMES)[number],
  SocialToolDefinition['annotations']
> = {
  social_approve_draft: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_block_contact: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_click_interaction: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_continue_digest: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  social_create_draft: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  social_delete_message: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_discover_business: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_edit_message: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_forward_message: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_get_community: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_conversation: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_digest: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_get_event_results: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_forum: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_group: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_insights: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_media: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_my_profile: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_poll_results: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_presence: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_privacy: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_profile: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_get_reactions: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_invite_to_group: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_list_accounts: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_list_banned_members: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_blocked: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_channel_posts: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_channels: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_comments: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_communities: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_contacts: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_list_content: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_conversations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_drafts: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_list_mentions: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_messages: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_participants: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_pinned: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_starred: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_list_statuses: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_lookup_channel: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_manage_channel_subscription: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_read_current_chat: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_manage_chat: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_manage_comment: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_manage_community: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_manage_forum: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_manage_group: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_manage_notifications: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_manage_session: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_mark_read: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_moderate_members: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_pin_message: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_publish_content: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_publish_status: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_react_message: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_resolve_target: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_respond_event: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_search_messages: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_send_draft: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_send_event: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_send_gif: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_send_current_chat: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_deliver_current_chat: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_send_message: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_send_poll: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_send_sticker: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_send_typing: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_set_chat_state: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_set_disappearing: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_set_privacy: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_share_contact: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_star_message: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_start_chat: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_start_digest: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  social_summarize: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  social_update_content: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_update_my_profile: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_validate_account: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  social_vote_poll: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
};

const LEGACY_PUBLIC_NAMES = new Set([
  'create_draft',
  'get_chat',
  'get_me',
  'get_unread_chats',
  'list_conversations',
  'mark_as_read',
  'messaging_status',
  'search_messages',
  'search_users',
  'send_draft',
  'socialmedia_download_media',
  'socialmedia_fetch_chat_live',
  'socialmedia_get_chat',
  'socialmedia_get_me',
  'socialmedia_list_chats',
  'socialmedia_list_chats_live',
  'socialmedia_mark_as_read',
  'socialmedia_resolve_chat',
  'socialmedia_search_messages',
  'socialmedia_search_users',
  'socialmedia_send',
  'socialmedia_status',
  'socialmedia_unread',
  'socialmedia_unread_digest',
  'summarize_chat',
  'telegram_send_message',
  'unread_digest',
  'whatsapp_send_message',
]);

interface ContractManifest {
  schemaVersion: string;
  service: string;
  digestAlgorithm: string;
  digest: string;
  tools: Array<Omit<SocialToolDefinition, 'handler'>>;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson(object[key])}`)
      .join(',')}}`;
  }
  const rendered = JSON.stringify(value);
  if (rendered === undefined) {
    throw new TypeError('Contract values must be JSON serializable');
  }
  return rendered;
}

function requiredFields(tool: SocialToolDefinition): string[] {
  const required = tool.inputSchema.required;
  return Array.isArray(required)
    ? required.filter((value): value is string => typeof value === 'string')
    : [];
}

function assertBasicObjectSchema(schema: Record<string, unknown>, schemaName: string): void {
  expect(schema.type).toBe('object');
  expect(schema.properties).toEqual(expect.any(Object));

  const properties = schema.properties as Record<string, unknown>;
  if (schema.required !== undefined) {
    expect(Array.isArray(schema.required)).toBe(true);
    for (const field of schema.required as unknown[]) {
      expect(typeof field).toBe('string');
      expect(properties).toHaveProperty(String(field));
    }
  }

  expect(Object.keys(properties).length).toBeGreaterThan(0);
  expect(schemaName).not.toHaveLength(0);
}

describe('Socialmedia v2 tool contract', () => {
  const manifestPath = resolve(__dirname, '../../../contracts/socialmedia-tools.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ContractManifest;

  it('contains exactly the 81 canonical tools in deterministic order', () => {
    const names = SOCIAL_TOOL_REGISTRY.map(tool => tool.name);

    expect(names).toEqual(EXPECTED_TOOL_NAMES);
    expect(new Set(names).size).toBe(81);
    expect(manifest.tools.map(tool => tool.name)).toEqual(EXPECTED_TOOL_NAMES);
  });

  it('declares valid schemas, effects, scopes and MCP annotations', () => {
    for (const tool of SOCIAL_TOOL_REGISTRY) {
      const name = tool.name as (typeof EXPECTED_TOOL_NAMES)[number];

      expect(tool.title.trim()).not.toHaveLength(0);
      expect(tool.description.trim()).not.toHaveLength(0);
      expect(tool.capability.trim()).not.toHaveLength(0);
      expect(tool.handler.trim()).not.toHaveLength(0);
      assertBasicObjectSchema(tool.inputSchema, `${tool.name}.inputSchema`);
      assertBasicObjectSchema(tool.outputSchema, `${tool.name}.outputSchema`);

      expect(tool.effect).toBe(EXPECTED_EFFECTS[name]);
      expect(tool.authScope).toBe(EXPECTED_AUTH_SCOPES[name]);
      expect(tool.annotations).toEqual(EXPECTED_ANNOTATIONS[name]);
    }
  });

  it('requires explicit selectors on generic writes and a capability on current-chat send', () => {
    const writes = SOCIAL_TOOL_REGISTRY.filter(
      tool => tool.effect !== 'read' && tool.effect !== 'compute'
    );

    expect(writes).toHaveLength(43);
    // SC-1143 (SC-1194 P1): pairing is the one write whose account does not
    // exist yet — startPairing is reached before any Instagram credential is
    // stored, so it cannot carry an accountId. Every other action of the same
    // tool (renewQr, repairGroup) still requires it, enforced conditionally
    // below; all other write tools keep requiring it unconditionally.
    for (const tool of writes) {
      if (tool.name === 'social_deliver_current_chat') {
        expect(requiredFields(tool)).toEqual(['capability']);
        continue;
      }
      if (tool.name === 'social_send_current_chat') {
        expect(requiredFields(tool)).toEqual(['capability', 'text', 'idempotencyKey']);
        continue;
      }
      if (tool.name === 'social_manage_session') continue;
      // DGX-1999: la política de notificaciones va por conversationId (que ya lleva el prefijo de
      // cuenta cuando lo hay); channel/accountId serían redundantes.
      if (tool.name === 'social_manage_notifications') continue;
      expect(requiredFields(tool)).toEqual(expect.arrayContaining(['channel', 'accountId']));
    }

    const manageSession = SOCIAL_TOOL_REGISTRY.find(tool => tool.name === 'social_manage_session');
    expect(manageSession).toBeDefined();
    expect(requiredFields(manageSession!)).toEqual(expect.arrayContaining(['channel', 'action']));
    const branches = (manageSession!.inputSchema.allOf ?? []) as Array<{
      if: { properties: { action: { const: string } } };
      then: { required?: string[] };
    }>;
    const requiredByAction = new Map(
      branches.map(branch => [branch.if.properties.action.const, branch.then.required ?? []])
    );
    expect(requiredByAction.get('renewQr')).toContain('accountId');
    expect(requiredByAction.get('repairGroup')).toContain('accountId');
    expect(requiredByAction.get('startPairing') ?? []).not.toContain('accountId');
  });

  it('keeps the generated manifest byte-contract aligned with the registry digest', () => {
    const generatedTools = SOCIAL_TOOL_REGISTRY.map(({ handler: _handler, ...tool }) => tool);
    const computedDigest = `sha256:${createHash('sha256')
      .update(stableJson(generatedTools))
      .digest('hex')}`;

    expect(manifest.schemaVersion).toBe('2.0');
    expect(manifest.service).toBe('socialmedia');
    expect(manifest.digestAlgorithm).toBe('sha256');
    expect(manifest.tools).toEqual(generatedTools);
    expect(manifest.digest).toBe(computedDigest);
  });

  it('C1 (INFRA-278): social_manage_chat accepts deleteChat and leaveChat beside the four existing actions', () => {
    const tool = SOCIAL_TOOL_REGISTRY.find(t => t.name === 'social_manage_chat');
    expect(tool).toBeDefined();
    expect((tool!.inputSchema.properties as any).action.enum).toEqual([
      'setTitle',
      'setDescription',
      'setPhoto',
      'setForumEnabled',
      'deleteChat',
      'leaveChat',
    ]);
  });

  it('publishes no legacy tool names', () => {
    const publicNames = SOCIAL_TOOL_REGISTRY.map(tool => publicToolDefinition(tool)).map(
      tool => tool.name
    );

    expect(publicNames).toEqual(EXPECTED_TOOL_NAMES);
    for (const name of publicNames) {
      expect(LEGACY_PUBLIC_NAMES.has(name)).toBe(false);
      expect(name).not.toMatch(/^(?:whatsapp|telegram|instagram|socialmedia)_/);
    }
  });
});
