# INFRA-2508 — evidencia de la entrega de código

Rama: `INFRA-2508-developer` sobre `deploy/prod`. PR #838. Repo: pocharlies-org/k8s-socialmedia-pocharlies.

## C1 — causa raíz (código + logs del pod)

Pod `whatsapp-connector-76c4b6bb84-qzp5j`, ns `whatsapp-mcp`, imagen v1.3.311, 2027-01-01.

### Medido en vivo antes del arreglo

`kubectl -n whatsapp-mcp logs whatsapp-connector-76c4b6bb84-qzp5j --timestamps` (UTC):

- `2027-01-01T02:12:43Z` arranque; `02:13:00Z` `connection.update open`; `02:13:00.774Z`
  `resyncAppState (connection-open)`.
- `02:13:01.2Z`–`02:13:02.1Z`: **112** líneas `app-state key X requested from the primary device`
  (p. ej. `AAAAAAvO`, `AAAAAAAvU`, `ACIAAAv9`…). Ninguna respuesta: no aparece `injecting new
  app state sync keys` ni se guarda `app-state-sync-key`.
- `02:13:01Z`: 8 × `app-state page failed` con `err.message = "app-state sync key is missing"`,
  `data.isMissingKey = true`, `name` ∈ `critical_unblock_low|regular_high|regular_low|regular`,
  `attempts=2`, `version=0`. Se repite cada ~10 min (394 eventos en el log del contenedor;
  296 `app-state sync key is missing` en 6 h).
- `02:13:04Z` `Archive snapshot sync failed: failed to find key "AAAAAAtd" to decode mutation`
  (misma falta de clave).
- HIST-257: `AppStateProcessingError: patch version mismatch: expected 421, got 473` es la
  misma cadena: la colección aparcada no avanza su `app-state-sync-version` (421) y el servidor
  ya solo sirve parches desde la 473; Baileys reintenta con snapshot y ese snapshot falla por
  la clave ausente.
- Fijar/silenciar/leído-no leído van por `chatModify` (patch de app-state) y devuelven 422
  `rejected_by_whatsapp` porque no hay `myAppStateKeyId` con el que cifrar el patch.

### Dos fallos en el código

1. `connectors/whatsapp-web/src/app-state-key-request.ts` (v1.3.311): `appStateSyncKeyRequest.keyIds`
   se construía como `[Buffer.from(id, 'base64')]` en vez de `[{ keyId: Buffer }]`. Medido con
   `proto.Message.encode(generateWAMessageFromContent(...))` → `{"keyIds":[{}]}` (AppStateSyncKeyId
   sin `keyId`). Las pruebas solo miraban el objeto en memoria y no el mensaje codificado.
2. `@whiskeysockets/baileys@7.1.0` `lib/Socket/messages-send.js` `relayMessage()`:
   `createParticipantNodes(meRecipients, meMsg || message, extraAttrs)` envolvía en
   `deviceSentMessage` los mensajes `category=peer`, incluida la petición de app-state keys.
   El dispositivo primario ignora o rechaza las peticiones peer envueltas en DSM
   (upstream WhiskeySockets/Baileys#3177, fusionado 2026-12-17; #3289, 2026-12-22, añade
   además la petición propia de Baileys y la forma `push_priority: 'high'` + `<meta appdata="default">`).

### Arreglo en la PR #838

- `keyIds` como `{ keyId: Buffer }`; todos los ids pendientes en una sola
  `APP_STATE_SYNC_KEY_REQUEST` con `additionalAttributes: { category: 'peer', push_priority: 'high' }`
  y `additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }]`.
- `patches/@whiskeysockets__baileys@7.1.0.patch`: hunk de upstream #3177 — `category=peer` se cifra
  sin `deviceSentMessage`; las copias 1:1 propias conservan el DSM. `pnpm-lock.yaml` con el
  `patch_hash` nuevo (`pnpm patch-commit`).

## Pruebas ejecutadas (worktree, 2027-01-01)

```bash
cd connectors/whatsapp-web
node --import tsx --test src/app-state-key-request.test.ts
# tests 6, pass 6, fail 0 — incluye round-trip protobuf (keyIds reales), lote en una petición,
# push_priority y nodo meta.

DATABASE_URL=postgresql://test:test@127.0.0.1:5432/test pnpm --filter @mcp-socialmedia/connector test
# tests 1069, pass 1068, fail 0, skipped 1

pnpm --filter @mcp-socialmedia/connector lint   # 0 errores (1347 warnings preexistentes)
cd connectors/whatsapp-web && npx tsc --noEmit -p .   # limpio
```

Verificado en `node_modules` que el patch aplicado contiene la rama peer:
`grep -n "additionalAttributes?.\\['category'\\] === 'peer' ? message" node_modules/.pnpm/@whiskeysockets+baileys@7.1.0_patch_hash=*/node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js`.

## Pendiente al desplegar (va en 50-entrega.md)

- C2: 0 errores `app-state sync key is missing` / `patch version mismatch` en una ventana tras el
  rollout, claves guardadas y acciones de chat sin 422 en el WhatsApp personal.
- C3: aviso a mesa messages y actualización de MSG-66 / HIST-257.
