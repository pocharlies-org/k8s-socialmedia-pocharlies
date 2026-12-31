import { readFileSync } from 'fs';
import { join } from 'path';

const sql = readFileSync(
  join(__dirname, 'migrations/061_chat_cleared_favorites_lists.sql'),
  'utf8'
);
const body = sql.replace(/^\s*--.*$/gm, '');

describe('061_chat_cleared_favorites_lists.sql (MSG-64)', () => {
  test('añade conversations.cleared_at y no toca chat_deleted_at (060)', () => {
    expect(body).toMatch(
      /ALTER TABLE conversations ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ;/
    );
    expect(body).not.toMatch(/chat_deleted_at/);
    expect(body).not.toMatch(/\bDROP\b/i);
  });

  test('crea favoritos, listas y sus chats con claves y cascada', () => {
    expect(body).toMatch(
      /CREATE TABLE IF NOT EXISTS conversation_favorites \(\s*conversation_id TEXT PRIMARY KEY REFERENCES conversations\(id\) ON DELETE CASCADE/
    );
    expect(body).toMatch(
      /CREATE TABLE IF NOT EXISTS chat_lists \(\s*id\s+TEXT PRIMARY KEY,\s*name\s+TEXT NOT NULL/
    );
    expect(body).toMatch(
      /CREATE TABLE IF NOT EXISTS chat_list_items \(\s*list_id\s+TEXT NOT NULL REFERENCES chat_lists\(id\) ON DELETE CASCADE,\s*conversation_id TEXT NOT NULL REFERENCES conversations\(id\) ON DELETE CASCADE/
    );
    expect(body).toMatch(/PRIMARY KEY \(list_id, conversation_id\)/);
  });

  test('es expand only e idempotente: sin DELETE ni DROP de datos', () => {
    expect(body).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(body).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(body).toMatch(/CREATE INDEX IF NOT EXISTS idx_chat_list_items_conversation/);
  });
});
