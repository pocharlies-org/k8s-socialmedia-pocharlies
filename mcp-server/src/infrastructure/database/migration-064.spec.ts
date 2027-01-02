import { readFileSync } from 'fs';
import { join } from 'path';

const sql = readFileSync(join(__dirname, 'migrations/064_ficha_opciones.sql'), 'utf8');
const body = sql.replace(/^\s*--.*$/gm, '');

describe('064_ficha_opciones.sql (MSG-65)', () => {
  test('crea las tablas de la Ficha completa con sus claves y cascada', () => {
    for (const tabla of ['chat_styles', 'conversation_save_to_photos', 'conversation_chat_limited',
      'message_highlights', 'dispositivos_restringidos', 'dispositivo_credenciales', 'dispositivo_sesiones']) {
      expect(body).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${tabla} \\(`));
    }
    expect(body).toMatch(/conversation_id TEXT PRIMARY KEY REFERENCES conversations\(id\) ON DELETE CASCADE/);
    // message_id toma el tipo de messages.id (uuid o bigint según la instalación).
    expect(body).toMatch(/message_id\s+%s NOT NULL REFERENCES messages\(id\) ON DELETE CASCADE/);
    expect(body).toMatch(/format_type\(a\.atttypid, a\.atttypmod\)[\s\S]*attname = 'id'/);
    expect(body).toMatch(/PRIMARY KEY \(dispositivo_id, conversation_id\)/);
    expect(body).toMatch(/PRIMARY KEY \(dispositivo_id, credential_id\)/);
    expect(body).toMatch(/token_hash\s+TEXT PRIMARY KEY/);
  });

  test('es expand only e idempotente: sin DELETE ni DROP de datos', () => {
    expect(body).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(body).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(body).not.toMatch(/\bALTER TABLE\b/i);
    expect(body).toMatch(/CREATE INDEX IF NOT EXISTS idx_message_highlights_conversation/);
    expect(body).toMatch(/CREATE INDEX IF NOT EXISTS idx_dispositivos_restringidos_conversation/);
  });
});
