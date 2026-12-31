import { Pool } from 'pg';
import { ConnectorClient, barrerParticipantes } from './connector-client';
import { configComun } from './config';
import { chatInforme, construirInforme, enviarADestinos, nombresDe, reunirInforme } from './informe';

/**
 * Entrada que lanza la sesion de opencode al cerrar la pasada (despues de
 * revisar los casos dudosos): reune los apartados desde el estado de hoy y
 * manda el informe primero a Dani (DM con el bot `professional`,
 * SAUVAGE_REPORT_DANI_CHAT_ID) y despues al chat de la cuenta personal
 * (SAUVAGE_REPORT_CHAT_ID: el grupo de admins en prod) — INFRA-1777.
 *   node --import tsx src/main-informe.ts
 */
async function main(): Promise<void> {
  const cfg = configComun(process.env);
  if (!cfg.connectorSecret) throw new Error('CONNECTOR_SHARED_SECRET vacio');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL vacio');
  const personal = new ConnectorClient({ baseUrl: cfg.connectorPersonalUrl, sharedSecret: cfg.connectorSecret });
  const pro = new ConnectorClient({ baseUrl: cfg.connectorProUrl, sharedSecret: cfg.connectorSecret });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    // Recuento de moderacion (INFRA-1561 C3): quien sigue dentro del grupo. Se
    // pide al conector `professional` (el del grupo); si falla, el informe sale
    // sin el apartado (fallo blando: no tumba el envio a Dani).
    // La misma lista da los nombres visibles y @username del informe (INFRA-1777).
    let enGrupo: Set<string> | undefined;
    let nombres = new Map<string, string>();
    let totalDeclarado: number | undefined;
    let sinControl: Set<string> | undefined;
    try {
      const barrido = await barrerParticipantes(pro, cfg.group);
      enGrupo = new Set(barrido.participantes.map(p => p.id));
      nombres = nombresDe(barrido.participantes);
      totalDeclarado = barrido.total;
      // INFRA-2496: administradores fuera del control de fotos.
      sinControl = new Set(barrido.participantes.filter(p => p.isAdmin).map(p => p.id));
    } catch (e) {
      console.log(`informe: recuento de moderacion omitido (${String(e)})`);
    }
    const datos = await reunirInforme(pool, cfg.account, nombres, enGrupo, totalDeclarado, sinControl);
    const dani = process.env.SAUVAGE_REPORT_DANI_CHAT_ID?.trim();
    await enviarADestinos(
      [
        ...(dani ? [{ cliente: pro, chat: async () => dani }] : []),
        { cliente: personal, chat: () => chatInforme(personal, process.env.SAUVAGE_REPORT_CHAT_ID) },
      ],
      construirInforme(datos)
    );
  } finally {
    await pool.end();
  }
}

main().catch(e => {
  console.error(`informe fallo: ${String(e)}`);
  process.exit(1);
});
