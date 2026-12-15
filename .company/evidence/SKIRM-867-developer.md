# SKIRM-867 — evidencia de la entrega de código

Rama: `SKIRM-867-developer` sobre `deploy/prod` (merge dc05f22). Repo: pocharlies-org/k8s-socialmedia-pocharlies.
Runner del repo: `pnpm --filter @mcp-socialmedia/connector test` (`tsx --test`). Todo se ejecutó en este worktree.

## C1 — falla antes de tocar código

Comando (test nuevo, apunta al seam del arreglo):

```bash
cd connectors/whatsapp-web && DATABASE_URL=postgresql://test:test@127.0.0.1:5432/test \
  npx tsx --test --test-name-pattern "al procesar un patch" src/app-state-key-request.test.ts
```

ANTES (código actual, sin `withAppStateKeyRequests`) — `fail 1`:

```
✖ src/app-state-key-request.test.ts (555.170715ms)
ℹ tests 1
ℹ pass 0
ℹ fail 1
SyntaxError: The requested module './app-state-key-request' does not provide an export named 'withAppStateKeyRequests'
```

DESPUÉS (con el arreglo) — `pass 1`:

```
ℹ tests 1
ℹ pass 1
ℹ fail 0
```

Fichero completo (`src/app-state-key-request.test.ts`, 5 tests: los 3 nuevos de SKIRM-867 + los 2 de relay de DGX-1495; los 2 tests del parseo del log mueren con la función que sustituyen):

```
ℹ tests 5
ℹ pass 5
ℹ fail 0
```

## Suite completa del conector (no regresión)

```bash
cd connectors/whatsapp-web && DATABASE_URL=... pnpm test
ℹ tests 1042
ℹ pass 1041
ℹ fail 0
ℹ skipped 1
```

Typecheck: `npx tsc --noEmit -p .` limpio (tras `pnpm --filter @mcp-socialmedia/shared build`).

## C2 — vía estándar citada (Baileys 7.1.0)

- `packages/baileys/src/Utils/app-state.ts` (`applyAppStatePage`): resuelve todos los ids de clave
  que referencia la página con UNA llamada `keys.get('app-state-sync-key', ids)` y si falta alguna
  lanza `Boom('app-state sync key is missing', { data: { isMissingKey: true } })` — sin el id en el
  mensaje. Ese es el seam que envuelve `withAppStateKeyRequests`.
- `packages/baileys/src/Socket/chats.ts`: `resyncAppState(collections, isInitialSync)` (exportada en
  el socket); al aparcar, `if (isMissingKeyError(err)) blockedCollections.add(name)`; y
  `ev.on('creds.update', ({ myAppStateKeyId }) => … resyncAppState(collections, false))` reanuda las
  colecciones aparcadas cuando la clave llega — sin intervención del conector.
- Petición de la clave al dispositivo principal: mensaje de protocolo estándar
  `proto.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST` con `proto.AppStateSyncKeyRequest`
  (WAProto.proto:2194/3318/3342), idéntico a whatsmeow `requestAppStateKeys`
  (appstate.go:526, `SendPeerMessage`). Baileys procesa la respuesta
  (`APP_STATE_SYNC_KEY_SHARE` → «injecting new app state sync keys» → `creds.update`) pero nunca
  envía la petición: por eso el conector la relaya (mecanismo de DGX-1495, intacto).

## Criterios que no cierra esta PR

- C3 (log limpio 2 h), C4 (completeness + archivar chat de prueba) y C5 (profesional sin cambios):
  mediciones en vivo tras imagen + pin; su evidencia va en `50-entrega.md` al cerrar.
- C6 (entrega): `50-entrega.md` + Review, al cerrar el ticket.
