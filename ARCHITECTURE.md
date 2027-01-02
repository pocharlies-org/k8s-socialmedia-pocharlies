# ARCHITECTURE.md — k8s-socialmedia-pocharlies

> `mcp-socialmedia` (el repo GitHub histórico se llama `whatsappmcp`): conectores de WhatsApp, Telegram e Instagram, servidor MCP y
> manifiestos. Guarda mensajes en Postgres+pgvector, caché Redis, ficheros en OVH Object Storage (S3), eventos NATS. **Monorepo código + k8s.**
> Escrito por `architect` (SC-1426).

## 1. Clientes y versiones

| cliente | repositorio / ruta | versión desplegada | cómo se despliega |
|---|---|---|---|
| `whatsapp-connector` (Baileys, :3001), `telegram-connector` (gramjs, :3002), `telegram-sync` (telethon, :3080), `instagram-connector` (:3003) | `connectors/*` | imágenes por `tag@digest` (p. ej. instagram `sha-985a199ea567@sha256:38c14176…`; pool `v1.3.57`) | ArgoCD app `socialmedia` |
| `mcp-server` (:3000) y `mcp-sse` (:3010), superficie en `contracts/socialmedia-tools.json` | `mcp-server/src` | digest del `mcp-server`, compartido con los CronJobs de digest | ídem |
| Puente Synapse (webhook de mensajes y, INFRA-1947, despertar de la mesa `soporte-skirmshop` por `eventos.orca.wake`; lo recuperado tras un corte llega como `whatsapp.MessageReceived` con `offline: true` y solo despierta la mesa) | `connectors/whatsapp-synapse-bridge` | digest | ídem |
| Workers residentes por evento: `brain-windows` (ventanas → `brain_window.*`, despierta con el `pg_notify('brain_windows_changes')` de la migración 045, SC-5926) y `whatsapp-voice-transcribe` (consume `eventos.whatsapp.voice.pending`, DGX-1640) | `mcp-server/src/jobs/brain-windows.ts`, `voice-transcribe-worker.ts`; `k8s/base/manifest.yaml`, `whatsapp-voice.yaml` | el pin de `mcp-server` | ídem (Deployment `replicas: 1`; nada de CronJob que relea por reloj) |
| API de emparejamientos por sub: `social-api` (:3020, imagen `mcp-server`), `whatsapp-pairing` (:3001, imagen del conector, `src/pairing/main.ts`), `telegram-pairing` (:3002) | `k8s/base/social-pairing.yaml` | `social-api`: el `images:` del overlay prod (el pin de `mcp-server`); `whatsapp-pairing` y `telegram-pairing`: sus propias secciones de `k8s/overlays/prod/patch-image.yaml`, que no siguen a los conectores de la casa | ídem |
| `dgx-messages` (consola, ns `messages`) | fuera de este repo | su propia imagen | cliente de `social-api` (`SOCIAL_API_ALLOWED_AZP=dgx-messages,oauth2-proxy`, `networkpolicy-social-pairing.yaml`); lee los adjuntos de `socialmedia-media` (:9000, `networkpolicy.yaml`) |
| `sauvage-admin` (web :3090) y `sauvage-admin-worker` (:3092), misma imagen `whatsappmcp-sauvage-admin` | `apps/sauvage-admin`, `k8s/base/sauvage-admin.yaml`; ruta edge en `k8s-infra-pocharlies` (`sauvage-admin.e-dani.com`) | entrada `images:` del overlay prod (`tag@digest`; nace con tag y el PR siguiente fija el digest) | ArgoCD app `socialmedia` |

`whatsapp-cloud-connector` (:3004, `connectors/whatsapp-cloud`) no está desplegado: CI construye su imagen pero no hay manifiesto en `k8s/` (la Cloud API se
eliminó el 27-05, ver `CLAUDE.md`); su código sigue en el repo y usa `verifyMetaSignature` (§4).

Los clientes de producto (Hermes, Claude, Synapse) consumen el MCP vía AgentGateway `/social`; un cambio de herramienta toca el catálogo
`contracts/socialmedia-tools.json` y el gateway.

## 2. Dependencias, en ambos sentidos

- **Frontera con Synapse (DGX-1982)** — este repo y `dgx-messages` son un producto que se instala sin la plataforma: la regla y
  la tabla «Dónde va cada cosa» viven en `dgx-messages/ARCHITECTURE.md` §«Frontera con Synapse» (fuente única; aquí no se copian).
  Un arreglo de las épicas DGX-1982/1983/1984 que mueva una pieza de aquí actualiza esa tabla en el mismo cambio.
- **Depende de** — Postgres compartido + pgvector, Redis/Valkey, OVH Object Storage (`skirmshop-drive`, legacy `socialmedia-media`), NATS (`whatsapp-mcp-nats.whatsapp-mcp`), LiteLLM, Meta Graph/Cloud
  API, Baileys 7.1.0 parcheado (`patches/@whiskeysockets__baileys@7.1.0.patch` + `patches/protococktail@1.1029496320.1.patch`), Harbor, 1Password/ExternalSecrets.
- **Búsqueda semántica → Hindsight** (banco `personal`, ruta de máquina `/hindsight-personal` de AgentGateway con el principal
  `socialmedia-hindsight` de solo lectura; SC-4304 S8; SC-5827 retiró el Brain y Qdrant). Hacia el otro lado, Hindsight depende de
  `brain-windows` (este repo) para su contenido: publica `brain_window.*` por Synapse y `synapse-adapter-hindsight` lo retiene.
- **Dependen de él** — AgentGateway `/social` (`social_*`), Synapse (eventos `whatsapp.MessageReceived`), Hermes, `auto-reply-worker`
  (tombstone), skirmshop-chatbot. **`CONTRACTS.yaml` con 194 entradas** (`grep -c '^  - id:' CONTRACTS.yaml`) (`http.whatsapp-connector.*`, `http.telegram-connector.*`, `http.telegram-pairing.*`, subjects NATS…,
  más `contracts/socialmedia-tools.json`): nunca renombrar, solo `.vN+1` + `Contract-Change:`.
- **`dgx-messages` consume las opciones de persona de Telegram (MSG-63).** Desde la Ficha de un chat directo de Telegram
  llama a `http.telegram-connector.chats-block.v1` (`GET/POST /chats/:id/block`), `chats-report.v1` (`GET/POST
  /chats/:id/report`), `chats-contact.v1` (`POST /chats/:id/contact`) y `chats-ttl.v1` (`GET/POST /chats/:id/ttl`),
  todas firmadas, bajo `requireSending` y leídas con la cuenta del chat. Las rutas `GET /chats/:id/block` y
  `GET /chats/:id/ttl` también van bajo la puerta de envío (decisión del plan MSG-61: todas las rutas nuevas de la
  historia lo están). La consola tolera al conector viejo con 501 `unsupported_connector` (Express 404 sin
  `failureClass`).
- **`dgx-messages` consume «Vaciar chat» (MSG-64).** `POST /api/v1/chats/clear` (`http.whatsapp-connector.chats-clear.v1`,
  cuerpo firmado `{conversationId, confirm: true, actor?}`) y `POST /api/v1/chats/:id/clear`
  (`http.telegram-connector.chats-clear.v1`, `{confirm: true, actor?}`), las dos bajo la puerta de envío y
  toleradas por la consola con 501 `unsupported_connector` mientras el conector pineado no las tenga. La consola marca
  después `conversations.cleared_at` (migración 061); el conector solo vacía en la red.
- **Consumidor nuevo `sauvage-admin` (INFRA-2497, historia 1 INFRA-2499)** — dos procesos, misma imagen:
  `sauvage-admin` (web :3090, sin `CONNECTOR_SHARED_SECRET` ni token del bot; habla solo con Postgres y el
  worker) y `sauvage-admin-worker` (:3092, interno, solo lo alcanza la web). La web sirve la entrada por
  Mini App y las pantallas Hoy y Personas. El worker verifica el `initData` de la Mini App, pregunta
  `getChatAdministrators` y pone/quita el botón de menú `web_app` por chat privado
  (`getChatMenuButton`/`setChatMenuButton`, siempre con `chat_id`; nunca el botón por defecto) con el token
  de @SauvagePunisherBot; lee `GET /chats/:id/participants` (`chats-participants.v2`, pagina por `total`) y
  `GET /peers/:id/photos` (`peers-photos.v1`, por `professional` y si no `personal`) de los conectores de
  Telegram; en la historia 2 (INFRA-2500) añade la pantalla Baneados: el worker lee
  `GET /chats/:id/banned` (`chats-banned.v2`, por `count`) de los dos grupos hacia `sauvage_banned_snapshot`
  (migración 063) y deduce el motivo con LiteLLM local (`LITELLM_BASE_URL`, `OPENAI_API_KEY` en el worker,
  egress solo a `ns litellm:4000`) cuando no hay motivo guardado; y lee/escribe Postgres `whatsappmcp` con
  el rol propio `sauvage_admin` sobre las vistas filtradas y tablas propias de las migraciones 062, 063 y
  065 (`db.sauvage-admin.v1`; la 063, de INFRA-2500 S2, añade `sauvage_banned_snapshot`; la 064 es de
  MSG-65, `db.ficha-opciones.v1`; la 065, de INFRA-2502 S4, añade `sauvage_admin_decisions` y las funciones acotadas para `savage_actions` y
  `moderation_audit`; la 067, de INFRA-2501 S3, añade la vista `sauvage_messages_once` (un mensaje de
  Telegram por grupo entre las dos cuentas); la 066, de INFRA-2501 S3, añade `sauvage_problem_runs` y
  `sauvage_problem_findings`: el worker clasifica cada día los temas generales de los dos grupos con
  LiteLLM local y Hoy enseña los problemas con enlaces). Secretos por `secretKeyRef`: `sauvage-admin` (`DB_PASSWORD`,
  `SAUVAGE_INTERNAL_TOKEN`), `sauvage-bot/TELEGRAM_TOKEN` y `whatsapp-mcp-secrets/CONNECTOR_SHARED_SECRET`.
  La web no llega a los conectores ni a internet (NetworkPolicy). Contratos: `http.sauvage-admin.web.v1`,
  `http.sauvage-admin.internal-worker.v1`, `db.sauvage-admin.v1`. Runbook: `docs/sauvage-admin.md`.
- **Consumidor nuevo `sauvage-verificacion` (INFRA-745, INFRA-125 A)** — CronJob `sauvage-verificacion-diaria`
  (ns `whatsapp-mcp`, miembro del workspace `sauvage-verificacion/`, imagen `whatsappmcp-sauvage-verificacion`):
  auditoría diaria de la cara visible en la foto de perfil de los miembros del grupo Sauvage verificado e informe a
  Dani. Depende de: rutas HTTP del conector Telegram (`GET /chats/:id/participants`, `GET /peers/:id/photos` por
  `professional`; `POST /messages/:chatId` por `personal`, firma `CONNECTOR_SHARED_SECRET`), LiteLLM con
  `local-flash-uncensored`, el alias que sigue al perfil de cómputo (DGX-2328; `OPENAI_API_KEY` = clave `socialmedia`;
  el alta del alias en la clave es de devops),
  y Postgres `whatsappmcp` (tablas propias de la migración 042). Cero clientes MTProto: la sesión es propiedad del
  proceso del conector (`sauvage-verificacion/src/sin-mtproto.test.ts`). Del Secret `whatsapp-mcp-secrets` recibe solo
  `DB_USER`, `DB_PASSWORD`, `OPENAI_API_KEY` y `CONNECTOR_SHARED_SECRET` por `secretKeyRef`, nunca `envFrom` (SKIRM-888:
  el agente tiene shell; lo guarda `sauvage-verificacion/src/opencode-config.test.ts`). Runbook: `docs/sauvage-verificacion.md`.
- **Quién llama a qué, y con qué firma.** La API de los conectores se firma con una sola clave, `CONNECTOR_SHARED_SECRET`: HMAC-SHA256 de
  `<ts>:<cuerpo JSON>` en `x-connector-timestamp` y `x-connector-signature`, ventana de 5 min. `mcp-sse` (código de `mcp-server`) firma
  sus llamadas al conector de WhatsApp, `providerGet` incluido (un GET no tiene cuerpo: firma `{}`); el conector exige la firma en
  `/api/public/*` (SKIRM-103), en `/api/v2/auth/qr` y en toda ruta de `/api/v1` salvo `/health`, `/manual-open/page` y `GET /auth/qr` (SKIRM-120: `src/api/v1-auth.test.ts` recorre
  la tabla de rutas de `controller.ts` y falla si una nueva queda sin `auth`). Sin firma y sin SSO a propósito: `/qr`, `/qr/page`, `/qr/renew`, `/status` (los hosts `.lan` los cubre `sso-chain`; dgx-infra
  sondea `/status`) y `GET /api/v1/auth/qr` (v1, deprecated hasta 2027-01-31). El conector de Telegram firma igual (SKIRM-111): `/api/v1` y `/api/public/{dialogs,messages/:chatId,send/:chatId}` (`createPublicRouter`).
  Sus consumidores: `mcp-sse` (`providerGet`, dialogs y mensajes), `telegram-sync` (`ConnectorClient.send` firma el JSON compacto que envía, y lo que lee ya iba por `/api/v1` firmado), y desde el host `dgx-infra/services/monitoring/scripts/notify-synapse-monitor.sh` (otro repo; lee la clave de un fichero 0600, nunca del repo ni de `argv`).
  El conector de Instagram exige la misma firma en **toda** ruta de `/api/v1` (SKIRM-112, `connectors/instagram/src/api-gate.ts`; `src/v1-auth.test.ts` recorre la tabla de rutas de `createInstagramApp`);
  quedan fuera `/health`, `/webhook` (firma de Meta, SKIRM-102) y `/oauth/instagram/callback`. `mcp-server` firma en `instagramCall` y el job `src/jobs/instagram-backfill.ts`; `x-user-sub` viaja
  junto a la firma y no la sustituye.
- **ArgoCD** `socialmedia`: repo `pocharlies-org/k8s-socialmedia-pocharlies`, path `k8s/overlays/prod`, tronco **`deploy/prod`**
  (`origin/deploy/prod` = 897435e), sync automático `prune: false`.

## 3. Stack

| pieza | versión | para qué | no se usa en su lugar |
|---|---|---|---|
| Node + pnpm workspace (`pnpm-workspace.yaml`, `connectors/tsconfig.json`) | lockfile | conectores TS, MCP | npm |
| Jest | `mcp-server/jest.config.js` | tests | — |
| Python (telethon) | `connectors/telegram-sync` | ingesta Telegram | — |
| `scripts/render-connectors.py` | PyYAML 6.0.2 | **genera** `generated/connectors.yaml` desde una fuente única | editar el generado a mano |
| Kustomize base + overlays | — | render | Helm |
| Búsqueda semántica de mensajes | Hindsight (banco `personal`, `/hindsight-personal`) | la lectura **ya no usa pgvector ni embeddings de LiteLLM**; sin Hindsight configurado, sin banco para la cuenta o con Hindsight caído contesta Postgres full-text y lo dice (`fallbackReason`); el escritor (`EmbeddingJob` → `message_embeddings`, pgvector) sigue activo y queda como deuda: retirarlo es otro cambio, con el cierre de INFRA-486 | embeber el query en este repo |

## 4. Componentes compartidos

| concepto | pieza canónica | ruta | quién la usa |
|---|---|---|---|
| Manifiestos de conectores | `scripts/render-connectors.py` (+ `--check` en CI) | `scripts/` | `k8s/` |
| Catálogo de tools | `contracts/socialmedia-tools.json` / `.md` | `contracts/` | gateway, Hermes |
| Registro de contratos | `CONTRACTS.yaml` | raíz | todos |
| Doc de la API social | `docs/social-api.md`, ADRs en `docs/adr` | `docs/` | operadores |
| Estado del bot Sauvage (veredictos y acciones de moderación) | tablas `savage_verdicts` (account, user_id, verdict, raw_text, audited_at) y `savage_actions` (user_id, action, at, confirmed, motivo), migración 042; una fila por miembro y pasada, el índice `(account, user_id, audited_at DESC)` da el veredicto actual | `mcp-server/src/infrastructure/database/migrations/042_savage_verificacion.sql` | CronJob `sauvage-verificacion-diaria` (único escritor; la parte B —INFRA-746— escribirá `savage_actions`) y `sauvage-admin` (lectura por las vistas de la 062) |
| Estado de una persona para la web de Sauvage (veredicto de foto, presentación, línea base) | `apps/sauvage-admin/lib/decisions.mjs` — **espejo sin import** de `sauvage-verificacion/src/estado.ts` (JS ESM sin build no puede importar TS): `estadoCandidato`, `anulacionManual`, `photoDecision`, mismo trato de `ban` sin cierre como expulsado y de `decision`/cancelación como `se_queda`; `savage_actions` sigue siendo la única verdad de las decisiones de foto | `apps/sauvage-admin/lib/decisions.mjs` | web de Sauvage (Hoy y Personas); cambiar la regla en una exige cambiar la otra (`apps/sauvage-admin/test/decisions.test.mjs`) |
| ¿Es un primer contacto 1:1? (evidencia de contacto conocido) | `BaileysClient.knownDirectContactEvidence` + `chat-state.ts` `hasInboundHistory` / `hasOutboundHistory` | `connectors/whatsapp-web/src/` | todas las rutas de envío 1:1, vía `guardDirectSend` |
| Estado de un chat que informa el móvil o causa el dueño al leerlo (archivo, no leídos, fijado, silencio) | `setCanonicalChatState`: resuelve la conversación canónica una vez con `resolveCanonicalConversation` y escribe en ella archivo y no leídos (`setConversationState`) y fijado y silencio (`writeChatState`) | `connectors/whatsapp-web/src/chat-state.ts` | `chats.update`, `chats.upsert`, historia y `markAsRead` de `baileys-client.ts` |
| Canales de WhatsApp que sigue la cuenta (memoria de candidatos de `GET /channels`, no la respuesta) | `rememberedChannels` / `rememberChannel` / `forgetChannel` sobre `whatsapp_novedades_channels` (migración 021, PK `(account, channel_jid)`) | `connectors/whatsapp-web/src/channels.ts` | `BaileysClient.listChannels`, `lookupChannel`, `setChannelSubscription` (solo con `ingest`) |
| Búsqueda semántica de mensajes | `mcp-server/src/application/search.service.ts` `SearchService.semanticSearch` | `mcp-server/src/application/` | `MCPServer.handleSearchMessages`; una instancia caída sale como `meta.partialErrors` (`completeness: 'partial'`), no tumba las demás |
| Verificación de `x-hub-signature-256` (firma de los webhooks de Meta) | `verifyMetaSignature(rawBody, header, secrets)` | `shared/src/crypto/meta-signature.ts` | `instagram-connector` (`webhookSignatureGuard`), `whatsapp-cloud`; no es `verifyHMACSignature` (esquema `ts:cuerpo` de los conectores) |
| Puerta HMAC de un router de conector | `createHMACAuth(secret, onReject?)` y `createHMACRejectLog(etiqueta)` (una línea por motivo cada 10 s, sin cabeceras, cuerpo, firma ni query); el esquema compartido es `verifyHMACSignature` | `shared/src/crypto/connector-auth.ts` (`whatsapp-web/src/api/auth.ts` lo reexporta) | `/api/v1`, `/api/public` (`createPublicRouter`) y `/api/v2/auth/qr` de `whatsapp-web`; `/api/v1` de `instagram-connector` (`connectorApiGate`); `/api/public` de `telegram` (`createPublicRouter` en `api/public-routes.ts`; su `/api/v1` conserva el `authMiddleware` de `controller.ts`) |
| Clave HMAC de los conectores: ¿es utilizable? | `requireConnectorSecret(env?, warn?)`: ausente o vacía lanza (el proceso no arranca); el valor por defecto del repositorio registra un error, una vez por proceso, y sigue, salvo con `CONNECTOR_SECRET_STRICT=true`, que lo rechaza (SKIRM-103) | `shared/src/crypto/connector-secret.ts` | `whatsapp-web` (`main.ts`), `telegram` (`main.ts`), `whatsapp-cloud` (`main.ts`), `notifyDashboard` (en cada firma), `mcp-server` (`mcp/index.ts`, `mcp/sse-server.ts`, `jobs/instagram-backfill.ts`) e `instagram-connector` (`api-gate.ts`, que no tumba el proceso: ver §8) |
| Eventos efímeros al dashboard (escribiendo, reacciones entrantes), firmados con la clave del conector | `notifyDashboard(path, payload)` | `shared/src/utils/dashboard-notifier.ts` | `baileys-client.ts` (whatsapp-web) y `telegram-client.ts` |
| Clave opaca por cuenta (`personal` sin prefijo, el resto namespaceadas — migración 002) | `mcp-server/src/domain/account.ts` (`accountKey` / `normalizeAccount`) — **la única con guard**: `accountKey` lanza `Cross-account identifier` si el id ya está namespaced a otra cuenta (SKIRM-107); sin `normalizeAccount` dentro, porque la búsqueda sin cuenta (`inEveryNamespace`, `brainScopes`) recorre también cuentas deshabilitadas | `mcp-server/src/domain/` | MCP y job de embeddings. Dos **espejos sin guard** de la misma regla (no pueden importar TS): `connectors/whatsapp-web/src/db-writer.ts` `accountKey` y `connectors/telegram-sync/sync/db.py` `account_key`. No llevan el guard porque cada proceso escribe solo su cuenta (`CONNECTOR_ACCOUNT`) y los ids vienen del proveedor (un JID nativo no lleva estos prefijos); cambiar la regla en una sin las otras deja mensajes sin embedding |
| Recuperación de medios de Telegram (reintento con espera creciente, estado en `messages.metadata`) | `media_recovery.run` + `db.pending_media` / `db.media_transaction` / `db.media_result` | `connectors/telegram-sync/sync/` | `telegram-sync` (una tarea por cuenta, junto al consumidor NATS y la historia); pide el mensaje exacto a `GET /api/v1/messages/single/:chatId/:msgId` y los bytes a `.../messages/media/...` del conector |
| Reintento acotado de transcripción de audio de Telegram (fallo → espera creciente, máximo 3 intentos, estado en `messages.metadata`) | `transcriber.run` + `db.transcription_due` / `db.get_pending_transcription` / `db.fail_transcription` (`TRANSCRIPTION_MAX_ATTEMPTS`, `TRANSCRIPTION_RETRY_DELAYS`) | `connectors/telegram-sync/sync/` | El mismo barrido de 30 s de `telegram-sync`: reintenta solo la transcripción (no re-descarga la media), al agotar el cupo la fila queda `failed` definitiva y el log nombra la fila abandonada |
| Andamiaje de un puente NATS (dedup, jid propio, helpers de config, `normalizeJid`, suscripción con reconexión) | `DedupCache`, `MeCache`, `requireEnv`/`optionalEnv`/`httpUrl`/`intEnv`/`ConfigError`, `normalizeJid`, `NatsSubscriber` (DGX-1235 B0) | `shared/src/bridge/` | `whatsapp-synapse-bridge`; el filtro, el cliente del gateway y las métricas siguen en cada puente |

## 5. Cómo se construye aquí

Los manifiestos de conectores se generan: cambiar la fuente y regenerar (el CI falla con `--check` si hay deriva). Pins por
`tag@digest`; un CronJob de digest viaja con el digest del `mcp-server` (anotación `contracts.e-dani.com/socialmedia-digest`). Backfill de
reconexión de WhatsApp acotado (`WA_RECONNECT_BACKFILL_*`, INFRA-112). `CLAUDE.md` de la raíz documenta convenciones adicionales.

## 6. Tests y validaciones

```sh
python3 scripts/render-connectors.py --check && python3 -m unittest scripts/test_render_connectors.py
pnpm -r test                                  # jest (mcp-server, conectores)
python -m pytest connectors/telegram-sync/tests   # 40 casos (connector_signing 4, edits 4, insert_message 2, media_backlog_postgres 6, media_recovery 14, voice_unwrap 10)
pnpm --filter ./connectors/telegram test          # 264 casos, node:test con lista explícita de ficheros en package.json
pnpm --filter ./connectors/whatsapp-cloud test    # 1 caso: el arranque con la clave HMAC (`startup-guard.test.ts`)
```
Los tests de telegram-sync con PostgreSQL (`test_edits`, `test_media_backlog_postgres`, la carrera de `test_media_recovery`, `test_transcription_queue_postgres`) se saltan sin
`TELEGRAM_SYNC_TEST_DATABASE_URL`, y un «skipped» no es un pase. Los tests de los conectores TS no son jest ni `supertest`: `tsx --test` sobre una
lista explícita en `connectors/*/package.json` (un test nuevo que no se añade ahí no corre nunca en CI), y las pruebas HTTP arrancan la app y llaman con `fetch`.
Total de casos Jest: **pendiente de medir**.

## 7. CI/CD y despliegue

- `ci.yml` (`ubuntu-latest`, repo público, INFRA-2091; solo el build de imágenes y el aviso de fallo de `standard` siguen en ARC): render-check del generado, tests de Node/Python (el job de `telegram-sync` levanta un PostgreSQL 16 efímero, `TELEGRAM_SYNC_TEST_DATABASE_URL`, y un `nats-server -js` fijado por sha256, `NATS_TEST_URL`); `release.yml` (`workflow_dispatch`) →
  `reusable-release.yml@5cbfd9dd…`; `release-instagram.yml`, `release-telegram-albums.yml`, `promote-telegram-albums.yml`, `deploy-stg.yml`.
- Promoción a producción (dos trampas del dispatch, DGX-1999, 01-12): hay que pasar SIEMPRE `image_tag` explícito (sin ella el workflow intenta usar `deploy/prod` como tag y muere en «Determine image tag»), y un re-dispatch sobre el MISMO head muere en colisión del tag inmutable `sha-<commit>` (el build no es reproducible: otro digest) — ante un fallo, subir el head con un commit nuevo y pedir el siguiente `image_tag` libre (el siguiente libre se ve con `crane ls harbor.lan.e-dani.com/homelab/whatsappmcp-mcp-server | sort -V | tail`; las sesiones liberan tags en paralelo y el contador se pisa).
- Despliegue: build de imagen → PR que sube `tag@digest` en `k8s/overlays/prod` → merge a `deploy/prod` → ArgoCD. **Validación en producción**:
  `social_list_accounts`/`social_validate_account` vía `/social`, un mensaje de prueba, estado de sesión de WhatsApp. Synced ≠ funcionando.
  Pendiente de ejecutar.

## 8. Decisiones y trampas

- **Opciones de persona de Telegram en la Ficha (MSG-63).** `connectors/telegram/src/telegram-client.ts` añade
  `peerBlockState`, `setPeerBlock`, `reportPeer`, `editPeerContact`, `getPeerTtl` y `setPeerTtl`; las rutas viven en
  `connectors/telegram/src/api/controller.ts` (ver `CONTRACTS.yaml`: `chats-block`, `chats-report`, `chats-contact`,
  `chats-ttl`) y su spec es `src/api/ficha-routes.test.ts` (en la lista explícita de `connectors/telegram/package.json`).
  Trampas medidas en mtcute 0.29.7: `getFullUser` da el estado bloqueado (`userFull.blocked`), el TTL del privado
  (`userFull.ttlPeriod`) y el teléfono del contacto (`User.phoneNumber`), y `getFullChat` el TTL de grupo/canal;
  `contacts.addContact` es la vía para editar el nombre (con `phone: ''` si Telegram no lo da); `account.reportPeer`
  recibe un `InputReportReason*` fijo (catálogo `PEER_REPORT_REASONS`, no hay RPC de motivos como en
  `messages.report`); `setChatTtl` (`messages.setHistoryTTL`) acepta 0, 86400, 604800 y 2592000. Tras cada cambio se
  relee el estado para confirmarlo (`confirmed`); un grupo o canal en una ruta de persona responde 400
  `not_a_person` sin tocar Telegram. Bloquear y reportar exigen `confirm: true` (la consola lo pide en su diálogo).
  No añade tablas ni migraciones.
- **Bots vetados a las cuentas de persona (INFRA-1921).** `executeCanonicalTool` rechaza toda herramienta de Telegram con efecto
  `externalWrite`/`destructive` cuyo destino (`target`, `userId`, `members`) sea un bot de `SOCIAL_VETOED_TELEGRAM_BOT_IDS` (hoy solo bots de
  casa; el grupo Hogar no está en la lista, DGX-2483), salvo que la
  cuenta esté en `SOCIAL_COMPANY_ACCOUNTS` (`k8s/base/manifest.yaml`, Deployment `mcp-sse`; vacías en el código). Un destino no numérico lo
  resuelve el conector que lo enviaría y, si no resuelve, se rechaza. Leer no se toca. Un bot nuevo que accione la casa se añade aquí y en
  `empresa.freno.bots_ids` de Hermes. Una herramienta de escritura nueva que nombre su destino con otro argumento tiene que pasar por el mismo veto.
- **Idempotencia de envío de Telegram (DGX-1235 B2).** `connectors/telegram/src/send-idempotency.ts`, gemelo del de WhatsApp para texto, sobre
  `telegram_send_attempts` (migración 040), opt-in por `Idempotency-Key` en las dos rutas de envío de texto. A propósito distinto de WhatsApp:
  con clave y sin almacén (tabla inalcanzable o sin `DATABASE_URL`) responde 503 y **no envía**. El `random_id` del mensaje se deriva de
  (cuenta, clave): medido, `sendText` de mtcute 0.29 admite `randomId` y Telegram rechaza uno repetido (`RANDOM_ID_DUPLICATE`), así que ni una
  carrera puede duplicar el mensaje. Un intento cuyo resultado se desconoce (timeout, 5xx) queda `pending` y responde 409
  `send_outcome_uncertain` sin reenviar; un rechazo RPC de Telegram (4xx) lo deja `failed` y la misma clave vuelve a enviar. El conector de
  Telegram lleva `DATABASE_URL` desde B2 (`render-connectors.py`); sin clave no abre la base. Sin purga todavía (pocas filas: solo respuestas
  de Postia); el seguimiento para extraer el núcleo común de `send-idempotency` a `shared` es del tech-lead (B2.9).
- Nombres heredados: directorio `mcp-socialmedia`, repo `whatsappmcp`, imágenes `whatsappmcp-*`: no renombrar (rompe pins y contratos).
- Hosts `*.lan.e-dani.com` de los conectores de WhatsApp (`whatsapp`, `whatsapp-pro`; IngressRoutes generadas por `render-connectors.py`): `/api/public` va a `connector-public-api-deny`; `/qr` **y el resto del host** (`/api/v1/*`, `/status`) van tras `sso-chain` (ns `keycloak`, SKIRM-110; antes solo `/qr`, y `GET /api/v1/auth/qr` de leila respondía 200 sin credencial en la LAN). Los clientes de máquina no usan esos hosts: llaman al Service interno (`<conector>.whatsapp-mcp.svc.cluster.local:3001`, con el HMAC); un cliente nuevo que apunte a un host `.lan` recibe la redirección a Keycloak.
- WhatsApp Web personal usa sesión persistente: perderla exige re-emparejar (`http.whatsapp-pairing…`).
- **Telegram recupera lo perdido al reiniciar (DGX-2202).** Los conectores de la casa guardan el estado de mtcute (pts/qts/date/seq, peers y
  la auth key) en `/app/persistent-session/mtcute.sqlite` (`node:sqlite`, fichero 0600) sobre su PVC `telegram-session-local-<cuenta>`
  (`local-path-retain`, hostPath `/opt/local-path-provisioner` en sauvage, `Prune=false,Delete=false`) y arrancan con `updates.catchUp`; el
  Secret sigue mandando sobre la clave (`sessionForce` en cada arranque). Una réplica y `Recreate`: nunca dos pods con la misma sesión.
  telegram-sync lee `telegram.MessageReceived`/`MessageEdited` del stream JetStream `telegram` (72 h / 256 MiB, contrato
  `nats.telegram-sync.jetstream-stream.v1`) con durables por cuenta; el backfill de 30 min es la red. **Al desmantelar un conector de
  Telegram** (condición de security, DGX-2202): ArgoCD no borra el PVC ni el PV `Retain`, y la carpeta guarda la auth key en claro: borrar el
  PVC y el PV a mano y, en sauvage, `/opt/local-path-provisioner/pvc-<uid>_whatsapp-mcp_telegram-session-local-<cuenta>`; revocar además la
  sesión en Telegram si la cuenta no vuelve.
- `auto-reply-worker` personal está deshabilitado (tombstone): las respuestas de WhatsApp Business las lleva Synapse.
- `leila` no tiene banco en Hindsight (solo `personal`): su búsqueda semántica contesta la de texto con `fallbackReason`; su `brainInstance` (INFRA-554) solo decide el tenant de Synapse de sus ventanas.
- Envío 1:1 sin tctoken (SKIRM-92): `outbound_history` cuenta cualquier OUTBOUND no fallido de la conversación canónica (enviado desde el móvil del dueño o por el conector tras el guard). Un envío que WhatsApp rechaza con 463 solo deja de contar si `setMessageStatus` (`'failed'`) llega después de que exista la fila; un ack muy temprano la deja contando.
- Duración de audios de Telegram (DGX-2263): `attachments[].durationSeconds` (entero, solo voz y audio; opcional) viaja en
  `telegram.MessageReceived` y en el REST del conector; telegram-sync lo guarda en `attachments.duration_seconds`. Lo ingerido antes queda a `null`.
- Medios de Telegram (SKIRM-101): el estado de reintento vive en `messages.metadata` (`media_status` retry/stored/unavailable/deleted,
  `media_attempts`, `media_next_retry` en epoch), sin tabla ni columna. Cada fallo espera 30 s duplicando por intento hasta 3600 s, o el `Retry-After` de un
  429 si es mayor. La 8.ª falla contada (`MEDIA_RECOVERY_MAX_ATTEMPTS`, 8 por defecto) deja el mensaje `unavailable` y `pending_media` y los elegibles del
  atraso ya no lo eligen (siguen en `total_missing`); un 429 o un 503 del conector espera pero no cuenta. El recuperador corre cada `MEDIA_RECOVERY_INTERVAL_S` (60 s por defecto: sus dos consultas barren `messages` en `personal`, 0,3 a 0,8 s)
  y toma 5 mensajes por ciclo. Tiempo real e historia no cambian: solo el recuperador reintenta; comparten con él `db.media_transaction`
  (`SELECT … FOR UPDATE` del mensaje, que se mantiene durante la descarga y la subida a S3: `idle_in_transaction_session_timeout` debe ser 0 o
  mayor que `CONNECTOR_MEDIA_TIMEOUT`, 150 s). `attachments` de prod solo guarda la clave en `file_url` (no hay `storage_key`). El primer arranque lanza el
  atraso entero. El conector corta una descarga de medio a los 120 s y la foto de perfil a los 20 s (504), un `FLOOD_WAIT` sale como 429 y se conserva
  el `Proxy` de `telegramReadClient`: mtcute pasa `floodSleepThreshold: Infinity` explícito en sus descargas y `withParams()` deja ganar los parámetros explícitos.
  La lectura de historia (`getHistory`, `/messages/:chatId`) no pasa por ahí: sigue como antes.
- Webhook de Instagram (SKIRM-102, `http.instagram-connector.webhook.v1`): `POST /webhook` exige `x-hub-signature-256` (`sha256=` + 64 hex) sobre el cuerpo crudo (`express.json({ verify })` → `req.rawBody`), siempre y cerrado por defecto. Secretos aceptados, lista cerrada (`metaAppSecrets` en `connectors/instagram/src/main.ts`): `FACEBOOK_APP_SECRET`, `INSTAGRAM_LOGIN_APP_SECRET` (son dos apps de Meta y la firma no dice cuál firmó) y el `appSecret` de cada cuenta cargada, descartando los vacíos antes de comparar (una clave vacía firma cualquier cosa); nunca `INSTAGRAM_WEBHOOK_SECRET`, `INSTAGRAM_INTERNAL_API_TOKEN` ni `WEBHOOK_VERIFY_TOKEN`. Sin firma válida 401; sin ningún secreto 503; el 200 sale después de verificar y el cuerpo no se registra. `WEBHOOK_VERIFY_TOKEN` ya no tiene valor por defecto: sin él el GET de verificación responde 503. Meta desactiva una suscripción que falla muchas veces: tras un cambio de secretos se vigilan los rechazos (un `warn` por motivo cada 10 s, con contador).
- `/api/public/*` del conector de WhatsApp (SKIRM-103): `chats`, `history/:chatId` y `backfill-media` exigen la firma HMAC del conector
  (`createPublicRouter` en `connectors/whatsapp-web/src/api/public-routes.ts`; el borde las sigue negando con `connector-public-api-deny`). Un GET firma
  `{}` y `backfill-media` lleva sus parámetros en la query con el cuerpo vacío. **Firma a mano**: `ts=$(date +%s); sig=$(printf '%s:{}' "$ts" | openssl dgst -sha256 -hmac "$CONNECTOR_SHARED_SECRET" -hex | sed 's/^.* //')`
  y las cabeceras `x-connector-timestamp: $ts`, `x-connector-signature: sha256=$sig`. Es el esquema de `/api/v1`: la firma cubre `ts:cuerpo` (no liga método, ruta ni
  query y no hay caché de repetición) y el timestamp tiene que ser numérico y estar dentro de 5 minutos. Cada rechazo deja una línea
  `[public-api] rejected <método> <ruta> ip=… reason=…` (una por motivo cada 10 s; sin cabeceras, cuerpo, firma, query ni el chatId): así se ve en minutos un consumidor no enumerado.
  `/api/v2/auth/qr` es la carga de `GET /api/v1/auth/qr` con firma; la v1 sigue sin firma y deprecated hasta 2027-01-31.
- **Clave HMAC de los conectores (SKIRM-103).** `CONNECTOR_SHARED_SECRET` tiene que ser una clave propia. `requireConnectorSecret()` (`shared`) la comprueba al arrancar en
  `whatsapp-web` (`main.ts`, y `notifyDashboard` en cada firma) y en `mcp-server` (`mcp/index.ts`, `mcp/sse-server.ts`; en el cluster solo `mcp-sse` pasa por ahí:
  el Deployment `mcp-server` es el ingestor y no firma). Ausente o vacía, el proceso no arranca. El valor por defecto del repositorio (`dev-secret-change-in-production`) registra un error,
  una vez por proceso, y arranca; con `CONNECTOR_SECRET_STRICT=true` en el Deployment, lo rechaza y el proceso no arranca. Así un pin de la imagen nunca depende del orden en que se cambia la
  clave, y el estricto se activa donde y cuando la clave propia ya está puesta.
  **Cómo se activa**: por Deployment, igual en `mcp-sse` y en los dos conectores de WhatsApp, en `k8s/overlays/prod` (parche del Deployment, junto al pin de su imagen en
  `patch-image.yaml`), **nunca en `base/`**: una variable nueva en la plantilla del pod reinicia los dos conectores fuera de la ventana (SKIRM-88). Orden: (1) la clave propia en el Secret,
  (2) comprobar por sha256, sin imprimirla, que ya no es el valor por defecto, (3) `mcp-sse`: pin de la imagen de `mcp-server` y el interruptor en el mismo commit, (4) un conector cada vez
  (professional, personal) con su pin y su interruptor en el mismo commit, con `restartCount` estable y la sesión sin re-emparejar. El interruptor se retira cuando el estricto pase a
  ser el valor por defecto (SC-2149). Prueba de cierre: un GET firmado con el valor por defecto a `/api/public/chats` responde 401 en cada conector.
- `/api/public/*` del conector de Telegram (SKIRM-111): `dialogs`, `messages/:chatId` y `send/:chatId` exigen la firma HMAC del conector (`createPublicRouter` en
  `connectors/telegram/src/api/public-routes.ts`, con el `authMiddleware` de `/api/v1`; no hay ruta de Traefik hacia Telegram, llegan los pods del namespace, el dashboard y el host). Un GET firma `{}`;
  `send` firma el cuerpo, `JSON.stringify` del JSON que el conector leyó (telegram-sync firma los mismos bytes que envía). Firma a mano: la receta de `openssl` de arriba (`/api/public/*` de WhatsApp), contra el puerto 3002. La puerta va **antes** de la del envío: sin firma 401, nunca el 403 `disabled_sending`.
  Cada rechazo deja una línea `[public-api] rejected <método> <ruta> ip=… reason=…` (como en WhatsApp, `createHMACRejectLog`), que es como se ve un consumidor no enumerado.
  **Orden de despliegue** (fusionar no despliega nada: las imágenes van por `tag@digest`): (1) los consumidores con la firma: `mcp-sse` y `telegram-sync` (`send`), y el script del host de
  `dgx-infra` con la clave en un fichero 0600 que provisiona `devops`; (2) `telegram-connector` y `telegram-connector-professional`, que ya exigen la firma, vigilando el registro de rechazos hasta que no
  llegue ninguna llamada sin firma; (3) tras cargar la clave propia en el Secret, `CONNECTOR_SECRET_STRICT=true` por Deployment en `k8s/overlays/prod` (nunca en `base/`, mismo motivo que en WhatsApp).
  Prueba de cierre: un GET firmado con el valor por defecto del repositorio a `/api/public/dialogs` responde 401. La firma cubre `ts:cuerpo`, no método, ruta ni query, y no hay caché de repetición (el esquema de `/api/v1`).
- **API del conector de Instagram (SKIRM-112).** Todo `/api/v1` (`/accounts`, `/oauth/instagram/authorize-url`, las rutas `/:account/*`; también un camino que ninguna ruta sirve) pasa por `createHMACAuth` con
  `CONNECTOR_SHARED_SECRET`: sin firma, con otra clave, con la firma de otro cuerpo o fuera de ventana, 401. Un GET firma `{}`. **Cierra sin tumbar el proceso**: el webhook (Meta reintenta y desactiva la suscripción)
  y `/health` (lo sondea el dashboard) tienen que seguir contestando aunque la API no pueda, así que con la clave ausente o vacía, o con el valor por defecto bajo `CONNECTOR_SECRET_STRICT=true`, cada petición
  a `/api/v1` es un 503 y el arranque deja un `warn`; con el valor por defecto sin el interruptor avisa y acepta (la firma con un valor público no protege). Cada rechazo deja una línea
  `[instagram-api] rejected <método> <ruta> ip=… reason=…` (una por motivo cada 10 s; la ruta llega hasta el nombre de la cuenta). El almacén de credenciales por usuario no cambia: la firma identifica al servicio
  que llama y `x-user-sub` sigue diciendo a quién sirve. **Orden**: (1) firman los consumidores (`mcp-server`: `mcp-sse`, los CronJobs de brain y el Job PreSync comparten su pin; un llamante nuevo firma
  como `mcp-server`), (2) después exige el conector; `CONNECTOR_SECRET_STRICT=true` se declara en el overlay con el pin de la imagen, como en WhatsApp, y no antes de que la clave propia esté puesta.
  Firma a mano: la misma receta de `openssl` de arriba, con `/api/v1/accounts` como ruta.
- Estado de chat de WhatsApp (SKIRM-104, SKIRM-105): `archived` y `unread_count` de `chats.update`, `chats.upsert`, la historia y `markAsRead` (`POST /messages/read/:chatId`) se escriben en la
  conversación canónica (`setCanonicalChatState`, que también escribe el fijado y el silencio del mismo evento con una sola resolución), nunca en un tombstone (`merged_into`), que ninguna lista muestra;
  sin conversación para el jid no se escribe nada. El helper no lanza: un fallo de la base queda en un `warn` (también en `markAsRead`, cuyos acuses de lectura ya salieron). El id lleva el prefijo de la cuenta del conector y la resolución filtra por `account_id`, así que una cuenta no escribe sobre la fila de otra. Al reconectar,
  `resyncChatState` pide los parches desde la versión guardada del app-state; no se lee el snapshot completo del app-state (más memoria y más consultas a WhatsApp, SKIRM-88).
  `POST /messages/pins` solo acepta un `conversationId` o `chatId` de tipo string.
- Respuesta a un evento y votos de encuesta (SKIRM-105): la respuesta a un evento se firma con teléfonos, que es como Baileys la descifra. Nuestro número sale de `sock.user`, de `meJid` o, si solo se conoce el LID, de la correspondencia LID a número de Baileys (`ownIdentity` + `withAliases`); sin número propio o sin el del creador, 422 `identity_unavailable` antes de reclamar la `Idempotency-Key` y antes de retransmitir. Los votos y respuestas entrantes se guardan por el remitente de la clave (`participant` o `remoteJid`); que un mismo votante por número y por LID cuente una vez lo pliega la base (013: disparador y vistas `*_current`) y solo cuando `social_contact_aliases` conoce el par.
- Canales de WhatsApp que sigue la cuenta (SKIRM-106, migración 021): Baileys rc13 no puede preguntar a WhatsApp qué canales sigue una cuenta, así que `GET /channels` (`social_list_channels`) parte de candidatos y confirma cada uno con su metadata. `whatsapp_novedades_channels` es la memoria de esos candidatos (una fila `(account, channel_jid)` por canal que el conector vio seguir: la escribe `lookupChannel` o `setChannelSubscription` al confirmarlo y la borra la confirmación contraria, solo con `ingest`); no es la respuesta: cada fila se vuelve a confirmar en cada listado, así que una fila vieja nunca lista un canal que no se sigue. Sin tabla (021 sin aplicar) el conector avisa una vez, no recuerda nada y vuelve a preguntar cada pocos minutos, sin reiniciar: el orden conector / migración no importa. No hay backfill: un canal seguido antes de la 021 se recuerda la próxima vez que se consulte o se siga.
- Identidad de un post de canal de WhatsApp (SKIRM-106): el id de un mensaje de `<id>@newsletter` solo es único dentro de su canal, y `messages.wa_message_id` es una clave por cuenta con `ON CONFLICT DO NOTHING`. `channelPostMessageId` (`connectors/whatsapp-web/src/statuses.ts`) deja el id tal cual salvo que otro canal ya lo tenga: entonces el post se guarda, con su `whatsapp_message_keys`, bajo `<jid del canal>:<id>` (sin migración y sin tocar filas existentes). El ingest y el revoke o la edición que nombran el post usan la misma función, así que llegan a la fila de SU canal; `social_list_channel_posts` devuelve ese `messageId` compuesto. `whatsapp_message_payloads` guarda una copia por id y su `key.id` es el de WhatsApp, así que el payload de un post guardado con id compuesto no se escribe (el del primer canal queda intacto).
- Un borrado que llega antes de su post (SKIRM-106): para un post de canal o un estado, `handleInboundMutation` anota en memoria (`noteRevokeBeforePost` en `statuses.ts`) el revoke que no encontró fila, con clave `<chat>|<id de WhatsApp>` tal como llega (antes de componer el id y sin prefijo de cuenta, así ni el orden de llegada ni el id compuesto dan la tumba a otro canal), y `ingestMessage` la consume (`takeRevokeBeforePost`) justo después de guardar el post y lo marca borrado como cualquier revoke (el contenido se queda y sale `message-update DELETED`). Como mucho 2000 anotaciones (sale la más antigua) y 24 h de vida. **Límite**: no sobrevive a un reinicio y cubre la carrera dentro de un proceso (lote de reconexión, historia); una tumba durable sería una migración 022 aparte. Dos líneas `info` para medirla: «found no post: remembered» y «arrived before its post: applied».
- **Serving por sub (SC-705/SC-1144, WhatsApp por usuario).** Un usuario humano no comparte el proceso del
  conector de casa: cada sesión emparejada se sirve desde SU Deployment nombrado
  (`whatsapp-connector-<accountId>` en ns `whatsapp-mcp`; el único que hubo, el de `leila`, se retiró el 07-12, item 348),
  generado desde `k8s/base/social-accounts.json` con `python3 scripts/render-connectors.py` (única vía a
  `k8s/base/generated/connectors.yaml`; nunca a mano — CI `--check`). La sesión del almacén cifrado
  (`shared/src/session-store/`, tabla `user_channel_credentials` en la DB `whatsappmcp`) se selecciona por
  `CREDENTIAL_SESSION_KEY` = el **sub JWT de Keycloak** del usuario (convención
  `shared/src/session-store/credential-session-key.ts`: `<sub>` o `<sub>:<cuenta>`; el pool de pairing
  estampa siempre el sub del JWT en la fila). Esos dos envs (`CREDENTIAL_STORE_ENABLED=true` +
  `CREDENTIAL_SESSION_KEY=<sub>`) van en `k8s/overlays/prod/patch-credential-store.yaml` — no en el
  registro ni en `generated/` — y el pin de imagen del conector en `k8s/overlays/prod/patch-image.yaml`
  (atomicidad CTO: el flag ON solo viaja con un pin que lleve `payload-crypto`; techo actual del
  whatsapp-connector **v1.3.120**: el tronco del 133+ trae el fail-closed de SC-2092 y
  `CONNECTOR_SHARED_SECRET` sigue placeholder en 1Password — subirlo es trabajo de `security`). La clave
  maestra del store llega por el `envFrom` compartido `whatsapp-mcp-secrets` (patrón SC-1197: cero
  ExternalSecrets nuevos por cuenta). El enrutado por identidad lo decide
  `mcp-server/src/domain/identity-bindings.ts` (`resolveBoundAccount`, `canonicalCode 'forbidden'`) cuando
  `SOCIAL_IDENTITY_BINDING=on` (`k8s/base/manifest.yaml`, Deployment `mcp-sse`), leyendo el ConfigMap
  `social-identity-bindings` generado desde `k8s/base/social-identity-bindings.yaml` (nombre estático a
  propósito: el código relee por mtime, editar un vínculo no reinicia el pod; cambiar el flag sí, es env
  del Deployment). **El mismo sub tiene que coincidir en los tres sitios**: la entrada del CM de bindings,
  el `CREDENTIAL_SESSION_KEY` de su Deployment y el sub del JWT que estampa el AgentGateway (`/social`,
  `x-user-sub`); un sub distinto en cualquiera deja la sesión fail-closed o la fila huérfana. Con la
  bandera OFF el fichero no se lee y el enrutado es el camino legacy byte-idéntico. Los conectores de
  casa (`whatsapp-connector` personal/professional) **no** se encienden al store (decisión 2 del spec:
  sus credenciales siguen en el Secret hasta migrar el canal) y la vía de máquina (service-account
  `agentgateway-mcp`, sub `2379d025-…`) se conserva ligada a las cuentas de casa. El emparejamiento QR es
  un gesto humano fuera de los manifiestos (API de pairing SC-1197; páginas `/qr` tras `sso-chain`).
  Guardrail vivo: `python3 scripts/check-social-isolation.py` (token de máquina por `/social`: las cuentas
  no ligadas al sub devuelven rechazo explícito, nunca datos; rojo con la bandera off, verde tras el flip).
  Prerrequisito de la puerta INFRA-142: cada sub humano necesita el rol de realm
  `agentgateway-read:social` en Keycloak `edani` (imperativo, fuera del repo), o recibe 403 en `/social`.
- **Serving por sub en Telegram (SC-705/SC-1145, P2 del mismo camino).** Mismo patrón que WhatsApp (arriba) con tres
  particularidades. (1) La entrada del registro lleva `deploy.sessionSecretKey: null` **obligado**: por defecto el
  renderizador pediría la clave `TELEGRAM_SESSION_STRING_<ID>` del Secret `whatsapp-mcp-secrets`, que no existe para
  los subs → `CreateContainerConfigError`; el generador emite connector+sync por cuenta (`telegram-connector-<id>` :3002 y
  `telegram-sync-<id>` :3080, los dos en sauvage), y el bloque `deploy` de Telegram **no admite env extra** (a diferencia del de
  WhatsApp): flag, session key y vaciado van en el overlay. (2) **H2 — vaciado `TELEGRAM_SESSION_STRING=""`** en
  `k8s/overlays/prod/patch-credential-store.yaml`: con `sessionSecretKey: null` la sesión de casa entraría por el
  `envFrom` compartido y `resolveCredential` (`connectors/telegram/src/credential-session.ts`) haría
  adopt-on-first-use — crearía la fila del sub con la sesión de casa y serviría la cuenta equivocada (viola la
  decisión 2). `env` manda sobre `envFrom`, por eso el vacío tiene que ser un env fijado, no una ausencia. (3) **H3 —
  CrashLoopBackOff esperado** hasta el gesto de pairing: sin fila en `user_channel_credentials` y sin env, `main.ts`
  loguea «MTProto pairing gesture for this user is still pending» y sale con exit(1); es la señal visible de
  emparejamiento pendiente (ArgoCD lo muestra rojo), no un defecto — con WhatsApp no pasa (sin fila queda arriba
  sirviendo el QR). Pines: `telegram-connector-leila` en `patch-image.yaml` al MISMO digest que la casa
  (v1.3.133@sha256:d21bb7e8…, INFRA-1008); `telegram-sync-*` los mueve el bloque `images:` (v1.3.110) por nombre de
  imagen. El techo H1 (no subir de v1.3.120) es solo de los conectores Baileys. El guardrail
  `scripts/check-social-isolation.py` sondea por par (canal, cuenta) y pasa `channel: telegram` explícito en las
  entradas de Telegram (una cuenta puede vivir en dos canales con el mismo `accountId` — N2).
- [DECISION: k8s-socialmedia-pocharlies: el componente canónico de búsqueda semántica de mensajes es mcp-server/src/application/search.service.ts]

Última verificación contra el código: 2026-10-10 · 523a9e8 (origin/deploy/prod)
- **Acciones de la lista de chats (MSG-34)**: los dos conectores sirven `POST /api/v1/chats/modify` (la consola no
  escribe el estado). «Eliminar» borra en la red (Telegram: en privados solo el historial propio; de grupos y canales se
  sale) y en la base solo marca `conversations.chat_deleted_at` (migración 060): el archivo de mensajes queda y el chat
  vuelve si entra un mensaje posterior. `telegram-sync` copia de Telegram no leído, fijado y silenciado.
- **Vaciar chat, Favoritos y listas (MSG-64)**: migración **061** (`061_chat_cleared_favorites_lists.sql`):
  `conversations.cleared_at TIMESTAMPTZ` y las tablas `conversation_favorites(conversation_id PK)`, `chat_lists(id,
  name, created_at)` y `chat_list_items(list_id, conversation_id, added_at)` (cascada al borrar lista o conversación).
  Esquema dueño de este repo; la consola lo lee y escribe con su pool. «Vaciar chat» no es «Eliminar chat»: el
  conector vacía en la red con `chatModify({clear: true, lastMessages})` de Baileys 7.1.0 (app-state `clearChatAction`,
  `connectors/whatsapp-web/src/baileys-client.ts` `clearChat`) y con `deleteHistory(peer, {mode: 'clear'})` de mtcute
  0.29.7 (`messages.deleteHistory` con `justClear: true`; `connectors/telegram/src/telegram-client.ts` `clearChat`), y
  la consola marca `cleared_at`: las lecturas de mensajes filtran `wa_timestamp > cleared_at` y no se borra ninguna
  fila de `messages`. Favoritos y listas son solo de Messages+ (Baileys 7.1.0 no tiene favorito de chat y sus
  etiquetas son de WhatsApp Business; mtcute 0.29.7 no tiene favorito de chat y sus carpetas no son las listas de la
  consola); la pantalla dice que no se ven en el teléfono. Specs: `connectors/whatsapp-web/src/chat-state.test.ts` y
  `src/api/chats-clear-route.test.ts`, `connectors/telegram/src/api/chats-clear-route.test.ts`;
  `mcp-server/src/infrastructure/database/migration-061.spec.ts`.
