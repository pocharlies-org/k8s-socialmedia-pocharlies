import type { GroupParticipant } from '@whiskeysockets/baileys';

// Same token the readers use (dgx-messages `_MENTION_RE`): `@<digits>` not glued to a word, an email or a URL.
const MENTION_RE = /(?<![\w@/])@(\d{8,20})\b/g;

const userPart = (jid?: string | null): string => (jid || '').split('@')[0].split(':')[0];

/**
 * DGX-2241: a group text that names a participant as `@<digits>` — the user part of
 * their LID or phone jid, which is what WhatsApp's own clients write in the text —
 * carries that participant in `mentions`, so WhatsApp shows the name and notifies.
 * Only members of the group count; any other `@digits` stays plain text.
 */
export function groupMentionJids(text: string, participants: GroupParticipant[]): string[] {
  const tokens = new Set(Array.from(text.matchAll(MENTION_RE), m => m[1]));
  if (!tokens.size) return [];
  return participants
    .filter(p => [p.id, p.lid, p.phoneNumber].some(jid => jid && tokens.has(userPart(jid))))
    .map(p => p.id);
}
