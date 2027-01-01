# whatsappmcp — Notas para Claude

## Qué es

Servidor MCP multi-plataforma (WhatsApp + Telegram + Instagram) que expone tools a Claude/LLMs por SSE. Almacena mensajes en Postgres+pgvector, usa Redis (cache), S3 (ficheros: OVH Object Storage en prod, MinIO en el compose local) y NATS (event bus). LLM vía LiteLLM.

## Dónde corre

- **Frontera con Synapse** (DGX-1982): qué va aquí y qué va a un plugin, en `dgx-messages/ARCHITECTURE.md` §«Frontera con Synapse».
- **Producción actual: k8s namespace `whatsapp-mcp`** (sauvage / ubuntu node)
- ArgoCD app: `socialmedia` → repo `pocharlies/k8s-socialmedia-pocharlies`, branch `deploy/prod`, path `k8s/overlays/prod`
- Promoción: workflow_dispatch en `.github/workflows/release.yml` o tag push
- El stack docker-compose viejo en sauvage `~/mcp-socialmedia/` está parado a propósito desde 2026-05-22 (migración a k8s). NO arrancarlo.
- Imágenes en Harbor: `harbor.e-dani.com/homelab/whatsappmcp-*`

## Multi-account (personal / professional / leila)

El MCP enruta cada call a una de dos cuentas de WhatsApp activas (y dos de Telegram):

| Account | Telegram | WhatsApp |
|---|---|---|
| `personal` (**default**) | `telegram-connector` — sesión `paxanguero` | `whatsapp-connector` — Baileys (número personal) |
| `professional` | `telegram-connector-professional` — sesión `sauvageadminbot` (skirmshop) | `whatsapp-connector-professional` — Baileys (número de negocio) |
| `leila` | — (sin conector Telegram; `accountId: 'leila'` + `channel: 'telegram'` = "not configured") | — (retirada 07-12, item 348; ver abajo) |

- **Las cuentas de WhatsApp activas son Baileys (WhatsApp Web)** — `personal` y `professional`, cada una un Deployment con su número, sesión y PVC propia (`leila` retirada 07-12, item 348: nunca emparejó, se apaga su conector). NO se usa Cloud API (eliminado: el usuario no quiere pagar a Meta y quiere contestar a mano desde el móvil; Baileys es un dispositivo vinculado).
- Para indicarle al MCP qué cuenta usar pasa `accountId: 'personal' | 'professional'` en la tool call (`leila` retirada 07-12: ya no es selector válido, `normalizeAccount('leila')` lanza). El parámetro canónico se llama `accountId`; el `account` interno de los handlers se deriva de él.
- Default global: `personal`. Si el chat es claramente de skirmshop/business → pasar `professional`.
- Para agentes/sesiones de Claude/Codex/OpenClaw que NO sean específicamente "hogar"/"familia", la guía es: **siempre `account: 'professional'`** salvo que el chat destino sea familiar/personal.
- Vincular el número professional: escanear el QR en `https://whatsapp-pro.e-dani.com/qr/page`.
- **Leila retirada (07-12, item 348)**: Dani ya no usa ese número. El conector `whatsapp-connector-leila` se retira (nunca llegó a emparejarse; SC-1144 criterio 2 sin efecto). La cuenta queda declarada con `enabled: false` (como telegram:leila, SC-4749): `leila` sale de los namespaces activos pero su prefijo `leila:` histórico sigue decodificándose.

DB scoping (migración 002): los ids de la cuenta `personal` no llevan prefijo (compat con ~449k filas existentes); los de `professional` van prefijados `professional:` y los de `leila` `leila:`. La columna `account` está indexada para filtros rápidos.

### Payloads duraderos de WhatsApp (fase 3 / PR-1, migración 009)

El conector guarda el WAMessage crudo (key + contenido, BufferJSON, sin miniaturas ni material de claves) en `whatsapp_message_payloads` con los mismos ids namespaced que `messages` (`connectors/whatsapp-web/src/durable-message-store.ts`). Lo usan: citar al responder, `/api/v1/messages/forward` (reenvío real `{ forward }`, 404 `message_unavailable` si no hay original) y el `getMessage` de reintentos de Baileys — memoria primero, luego la copia duradera. Ambas copias son el original: citar o reenviar un mensaje editado (`messages.is_edited`) toma el texto/pie **actual** de la fila (`content`) sobre esa copia (clave, contexto y claves de media intactos); sin editar, fila desconocida o BD ilegible → la copia tal cual; solo con `ingest`. Se guarda tráfico vivo y envíos propios; history-sync solo si es más reciente que `DURABLE_PAYLOAD_HISTORY_DAYS` (7 por defecto, 0 = nunca); tope `DURABLE_PAYLOAD_MAX_BYTES` (256 KiB). Sin la tabla (009 sin aplicar) falla en blando: un log y comportamiento en memoria, re-sondea cada 5 min. La pool de emparejamiento (`ingest: false`) nunca la toca. Retención (PR-2): filas con `created_at` de más de `DURABLE_PAYLOAD_RETENTION_DAYS` (90 por defecto, 0 = sin purga) se borran por lotes de 5000, como mucho una vez por hora (`connectors/whatsapp-web/src/retention.ts`).

### Idempotencia de envíos de WhatsApp (fase 3 / PR-2, migración 010)

**Opt-in**: solo con `Idempotency-Key` (cabecera) o `idempotencyKey` (body) en `/api/v1/messages/send`, `/messages/media/send` y `/messages/audio`. **Nunca por `sendToken`**: synapse, dgx-messages y skirmshop-labels reusan un token constante; sin clave las rutas responden exactamente lo de siempre. Con clave (`connectors/whatsapp-web/src/send-idempotency.ts`, tabla `whatsapp_send_attempts`, PK `(account, sha256(clave))`, la clave en claro nunca se guarda): misma clave + misma petición → el resultado grabado con `deduplicated: true` sin reenviar; otra petición → 409 `idempotency_key_reused`; intento en `pending` (caída o timeout tras el envío) → 409 `send_outcome_uncertain` con el `messageId`. El id de WhatsApp sale de (cuenta, clave) (`3EB0…`), así un reintento es el mismo mensaje. Sin la tabla (010 sin aplicar) la clave se ignora y se envía igual. Ventana de 7 días (`WA_SEND_ATTEMPT_RETENTION_DAYS`). El MCP (`social_send_message` con `idempotencyKey`) manda una clave derivada por sub-operación (texto, cada adjunto) además de su idempotencia en Redis. Contrato `http.whatsapp-connector.send-idempotency.v1`.

### Editar y eliminar mensajes de WhatsApp (fase 3 / PR-3, sin migración)

`POST /api/v1/messages/edit` `{chatId, messageId, content, actor?}` (solo texto propio) y `POST /api/v1/messages/delete` `{chatId, messageId, forMe?, actor?}` (`forMe: false` = para todos / revoke; `true` = para mí). Mismo gate que los envíos (`ENABLE_SENDING` + `EMERGENCY_DISABLE_SENDING` → 403). La clave real sale de memoria → `whatsapp_message_payloads` → `whatsapp_message_keys` → fila de `messages` (sobrevive reinicios; el chat sale de la clave, no de la petición). Escribe el conector (`connectors/whatsapp-web/src/message-mutations.ts`), solo con `ingest` (la pool de emparejamiento nunca), por id namespaced + `account_id`, y **nunca destruye**: editar → `content` nuevo, `is_edited`, el texto anterior a `metadata.edit_history` (`[{content, replaced_at, source, actor?}]`); para todos → `is_deleted`, `status='deleted'`, `metadata.deleted_at`, el contenido se queda; para mí → solo `metadata.deleted_for_me` (+`_at`), `is_deleted` intacto. Lo mismo para lo que llega de WhatsApp (edición/revoke de un contacto o desde nuestro móvil; borrar-para-mí sincronizado del móvil); el eco de nuestra propia acción lo deja pasar el handler durante 30 s y lo persiste la llamada explícita cuando WhatsApp la aceptó (un rechazo por ack, p. ej. fuera de la ventana de edición, es 422 `rejected_by_whatsapp`). NATS `whatsapp.MessageUpdated`: `EDITED` (con `newContent`) y `DELETED`, ahora con `account`; borrar-para-mí **no** se publica. `social_delete_message` (MCP) usa `POST /messages/delete`; `DELETE /messages/:chatId/:msgId` sigue como alias. Contratos `http.whatsapp-connector.messages-edit.v1` / `messages-delete.v1`.

### Reacciones de WhatsApp (fase 3 / PR-4, migración 011)

Lo de siempre sigue igual: la reacción entra como mensaje `REACTION` y el trigger `trg_merge_inbound_reaction` (`merge_inbound_reaction()`, versionado en la migración 015, que además resuelve la conversación canónica: antes se perdían las reacciones dirigidas a una conversación fusionada) la pliega en `messages.reactions` del mensaje destino (`{emoji: [reactor|"me"]}`, lo que pinta dgx-messages) y descarta la fila (0 filas `REACTION` en prod). Además, el conector (`connectors/whatsapp-web/src/message-reactions.ts`, solo con `ingest`) guarda cada reacción —de un contacto, de nuestro móvil o enviada por nosotros— en `whatsapp_message_reactions`: una fila actual por (cuenta, mensaje, reactor), cambiar el emoji la actualiza, quitarlo pone `removed` y conserva el último emoji, nada se borra; una reacción más antigua (history sync) no pisa a una más nueva (`reacted_at`). El history sync no trae mensajes `REACTION`: cada mensaje lleva sus reacciones actuales en `WebMessageInfo.reactions`, que se guardan igual (reactor de la clave de la reacción: nosotros si `fromMe`; en un grupo hace falta el `participant`, si no se descarta; texto vacío = quitada; sustituyen a una fila de la 015 sin `reacted_at`). A una `REACTION` no se le escribe fila en `whatsapp_message_keys` (su FK a `messages` fallaba siempre: el trigger nunca crea la fila). El trigger rellena `account_id`, pone la conversación del mensaje destino y archiva un reactor PN (`@c.us`/`@s.whatsapp.net`) bajo su `@lid` si `social_contact_aliases` lo sabe (alias bloqueado o ambiguo → no colapsa); `trg_social_redirect` + merge/unmerge re-declarados como en 009. Lectores: la vista `whatsapp_message_reactions_current` (vuelve a colapsar PN/LID al leer, oculta las quitadas; filtrar por `target_wa_message_id` o `conversation_id`). Sin la tabla (011 sin aplicar) falla en blando: un log, re-sondea cada 5 min. `POST /api/v1/messages/react` `{conversationId, messageId, emoji}`: mismo gate que los envíos (`ENABLE_SENDING` + `EMERGENCY_DISABLE_SENDING` → 403), clave de memoria → payloads → keys → `messages` (sobrevive reinicios), mensaje desconocido → 404 `message_unavailable` (antes 200 sin enviar nada), errores `{error, failureClass}`. Sin evento NATS. Contrato `http.whatsapp-connector.messages-react.v1`. La 015 copia la historia de `messages.reactions` a la tabla (`reacted_at` NULL, `updated_at` = hora del mensaje destino, `"me"` → el jid propio = remitente de la mayoría de sus salientes; nunca pisa una fila viva) y pone `is_deleted` en las revocaciones anteriores a PR-3.

### Archivar, fijar, silenciar y leído/no leído de WhatsApp (fase 3 / PR-5, migración 012)

`POST /api/v1/chats/modify` `{conversationId, action, durationMs?, muteUntil?, actor?}` con `action` ∈ archive, unarchive, pin, unpin, mute, unmute, markRead, markUnread (`connectors/whatsapp-web/src/chat-state.ts` + `modifyChat` en `baileys-client.ts`). Mismo gate que los envíos (`ENABLE_SENDING` + `EMERGENCY_DISABLE_SENDING` → 403). El chat se resuelve a su conversación **canónica** (`account_id` + `external_id`, siguiendo `merged_into`, o `social_contact_aliases` no bloqueado) y el parche de app-state va al jid de la clave de su último mensaje (memoria → payloads → keys → `messages`, sobrevive reinicios), que es también el `lastMessages` que piden archivar y leído. Silenciar manda el `muteEndTimestamp` de WhatsApp (epoch ms absoluto, −1 = siempre; el fork pasaba la duración tal cual). markRead = los acuses de lectura pendientes (lo de `/messages/read`) + la marca de app-state (quita el punto de "no leído"). Sin tabla nueva (la `whatsapp_chat_state` del fork duplicaba `conversations`): 012 añade a `conversations` `pinned_at` (NULL = no fijado), `muted` + `mute_until` (silenciado con `mute_until` NULL = siempre; el efectivo es `muted AND (mute_until IS NULL OR mute_until > now())`, sin `infinity`: psycopg/asyncpg no lo cargan); archivar/leído siguen en `archived`/`unread_count` (no leído = `unread_count ≥ 1`). Escribe solo con `ingest`, en la fila canónica, tras aceptarlo WhatsApp. Lo que hace el móvil llega por `chats.update` (fijar/silenciar, a la canónica; archivar/no leído también por `setCanonicalChatState`, con una sola resolución y sobre la canónica y no sobre una lápida; el mismo helper cierra `POST /messages/read/:chatId`, que deja el badge ≥ 1 con el −1 de "marcar no leído" y ya no lo pone a 0 en un delta solo de archivado). `social_merge_conversation` re-declarada (cuerpo de 011 + la canónica hereda fijado/silenciado de la lápida, como `flagged`); unmerge sin tocar. Sin las columnas (012 sin aplicar) falla en blando: fijar/silenciar salen a WhatsApp con `persisted: false`, un log, re-sondea cada 5 min; archivar/leído igual que siempre. "Destacar" no es de WhatsApp a nivel de chat (WhatsApp destaca mensajes): en dgx-messages es el `flagged` de la consola. Fuera: el snapshot de archivo del fork (`/chats/archive-snapshot/*`, internals de Baileys, escribe en bloque y crea gemelas PN). Tool MCP: `social_set_chat_state`. Contrato `http.whatsapp-connector.chats-modify.v1`.

### Gestión de grupos de WhatsApp (fase 3 / PR-6, sin migración)

Cuatro rutas, ids dentro del cuerpo firmado y solo jids de grupo (`…@g.us`, con o sin prefijo de cuenta; un chat directo, un `@lid` o el prefijo de otra cuenta es 400 antes de nada): `POST /api/v1/groups/state` `{groupId}` (lectura, sin gate), `POST /groups/create` `{subject, participants[], actor?}`, `POST /groups/update` `{groupId, subject?, description?, settings?: {announce?, restrict?}, actor?}` y `POST /groups/participants` `{groupId, action: add|remove|promote|demote, participants[], actor?}` (`connectors/whatsapp-web/src/group-management.ts` + `createGroup` / `updateGroup` / `updateGroupParticipants` / `getGroupState` en `baileys-client.ts`, portado del fork). Las tres que cambian el grupo notifican a gente real: mismo gate que los envíos (`ENABLE_SENDING` + `EMERGENCY_DISABLE_SENDING` → 403), después de validar. Participantes: 1–50 teléfonos (E.164, `00…`, o 9 cifras con `WA_DEFAULT_COUNTRY_CODE`) o jids PN/LID; cualquier entrada que no lo sea rechaza la petición entera. Lo que la cuenta puede hacer sale de **su propia fila de participante** (por PN o LID) en metadatos frescos: asunto/descripción = admin, o miembro si el grupo no está `restrict`; ajustes, quitar, ascender y degradar = admin; añadir = admin o miembro con el modo "todos pueden añadir" → si no, 403 `not_group_admin` / `not_group_member`; comunidades → 422 `community_unsupported`; la propia cuenta en la lista → 422 `self_participant`. Un miembro va con el jid que el grupo conoce (un PN de un miembro LID sale como su LID). WhatsApp contesta por participante y se devuelve cada respuesta (`status` 200/403/408/409…, `reason` `invite_required`, `recently_left`, `already_participant`…): alguno hecho → 200 con `partial`; ninguno → 422 `rejected_by_whatsapp` con los `results`. Crear: Baileys tira los errores por participante de la respuesta, así que `added`/`not_added` sale de si están en los metadatos devueltos. Actualizar no manda lo que ya tiene ese valor, y un fallo a mitad dice qué se aplicó (`applied`). BD (solo con `ingest`): la fila `conversations` del grupo al crearlo (y en `groups.upsert`: grupos nuevos de otros con nosotros dentro; id namespaced + `account_id` + `external_id`, `last_message_at` = creación; una fila viva existente solo recibe nombre y tamaño; y en `group-participants.update` `add` que nombra a esta cuenta, PN o LID: que otro nos añada a un grupo existente no trae `groups.upsert` → metadatos frescos y la misma fila, `last_message_at` = ahora), el asunto nuevo en la canónica (también desde `groups.update`, lo cambie quien lo cambie) y `participant_count` tras cambiar participantes; descripción, ajustes y admins no se guardan — quien los quiera pregunta a `/groups/state`. `GET /groups/:id/info` y `/participants` intactos. Sin evento NATS nuevo. **Invitaciones** (a quien WhatsApp no deja añadir: el 403 de su privacidad): la respuesta de `add` trae además `inviteRequired` `[{participant, jid, privateInvite, inviteExpiresAt}]` (también en los `details` del 422); el código privado que WhatsApp devuelve en `<add_request>` se guarda **solo en memoria** y nunca se devuelve. `POST /groups/invite` `{groupId, participants[] (1–20), text?, actor?}` (opt-in, nada se invita solo): 400 → gate 403 → 503; solo admins (metadatos frescos); a cada persona la tarjeta "unirse al grupo" (`groupInvite`) en su chat canónico, con el código privado de ese add si sigue vivo en el proceso (`invite: private`, se usa una vez) o el código del enlace del grupo (`invite: link`, caduca la tarjeta en 3 días); quien ya está → `already_participant`, sin mensaje; ninguna enviada → 422 `invite_not_sent`. **Foto del grupo**: `POST /groups/photo` `{groupId, fileUrl | imageBase64+mimeType, confirm: true}` fija el icono (SC-3681; Baileys `updateProfilePicture`, que dirige el IQ `w:profile:picture` al target del grupo, y `sharp` re-codifica): la foto exactamente como `profile-me-photo.v1` (jpeg|png|webp ≤ 8 MB, bytes sniffed), validación → gate → 503, solo admins (metadatos frescos; `restrict` también cierra el icono), confirmado por identidad de la foto; sin BD ni NATS (`setPhotoForJid` en `profile-service.ts`, compartida con el perfil propio). Fuera: comunidades. Tools MCP: `social_get_group`, `social_manage_group` (con `action: setPhoto` + `photoUrl`) y `social_invite_to_group`. Contratos `http.whatsapp-connector.groups-{state,create,update,participants,invite,photo}.v1`.

### Encuestas y eventos de WhatsApp (fase 3 / PR-7, migración 013)

Seis rutas, ids en el cuerpo firmado: `POST /api/v1/messages/poll` `{conversationId, name, options[2..12], selectableCount?, actor?}` (0 = cualquier número, 1 = única), `/messages/poll/vote` `{conversationId, messageId, options[], actor?}` (la selección completa; `[]` retira el voto), `/messages/poll/results` `{conversationId, messageId}`, `/messages/event` `{conversationId, name, description?, startTime, endTime?, location?, call?, extraGuestsAllowed?, actor?}`, `/messages/event/respond` `{conversationId, messageId, response: going|not_going|maybe, extraGuestCount?, actor?}` y `/messages/event/results` (`poll-votes.ts`, `event-responses.ts`, `poll-event-store.ts` + `sendPoll` / `sendPollVote` / `getPollResults` / `sendEvent` / `respondToEvent` / `getEventResults` en `baileys-client.ts`, portado del fork). Las cuatro que llegan a gente: validación (400) → mismo gate que los envíos (`ENABLE_SENDING` + `EMERGENCY_DISABLE_SENDING` → 403) → 503 → `Idempotency-Key` opt-in de PR-2; los resultados son lecturas sin gate. Chats: grupo, `@c.us`/`@s.whatsapp.net` o `@lid` (una conversación fusionada envía a su canónica). Antes de PR-7 no había nada: un voto entraba como fila vacía `POLLUPDATEMESSAGE` (296 en prod, indescifrables) y una encuesta como `MESSAGECONTEXTINFO`/`POLLCREATIONMESSAGEV3` sin contenido; esas filas se quedan. Ahora una encuesta / evento es una fila `POLL` / `EVENT` (content = pregunta / nombre, `metadata.poll` / `metadata.event`) y su payload (con el `messageSecret`, que nunca va a `messages`) se guarda sea cual sea su antigüedad. Un voto / respuesta **no** es fila de `messages` (tampoco sale por NATS): se descifra con el secreto de la encuesta (memoria → `whatsapp_message_payloads`) probando cada identidad conocida (PN y LID, de la clave, su alternativa y el mapeo de Baileys; AES-GCM autentica, un par erróneo no da un voto falso) y se guarda en `whatsapp_poll_votes` / `whatsapp_event_responses`: una fila actual por (cuenta, mensaje, persona), cambiar la actualiza, retirar pone `retracted` y conserva la última selección, una respuesta borrada es `unknown`, nada se borra, un voto más antiguo no pisa a uno más nuevo (`voted_at` / `responded_at`). Encuesta desconocida o sin secreto → log y se salta (una encuesta anterior a los payloads de PR-1 no se puede votar ni leer: 422 `poll_secret_unavailable`). En un lote de history sync los votos van después de las encuestas. Nuestro voto se firma con las identidades con que se direcciona el chat (LID salvo que el creador sea un número, regla de whatsmeow); nuestra respuesta a un evento con números (como descifra Baileys): sin el número del creador → 422 `identity_unavailable`. El trigger de 013 pone `account_id`, la conversación de la encuesta y archiva un PN bajo su `@lid` (`social_whatsapp_reactor_lid` de 011); `trg_social_redirect`, merge/unmerge re-declarados (012/011 + las dos tablas) y `pg_notify('message_updated', {id, conversation_id, kind: poll|event})` para refrescar /messages. Lectores: `whatsapp_poll_votes_current` / `whatsapp_event_responses_current`. Sin las tablas (013 sin aplicar): un log, re-sondea cada 5 min, enviar sigue funcionando (`persisted: false`). Solo con `ingest` (la pool de emparejamiento nunca). Tools MCP: `social_send_poll`, `social_vote_poll`, `social_get_poll_results`, `social_send_event`, `social_respond_event` y `social_get_event_results`. Contratos `http.whatsapp-connector.messages-{poll,poll-vote,poll-results,event,event-respond,event-results}.v1`.

### Presencia, privacidad y mensajes temporales de WhatsApp (fase 3 / PR-8, migración 014)

Seis rutas, ids en el cuerpo firmado (`connectors/whatsapp-web/src/presence.ts`, `privacy-settings.ts`, `disappearing.ts` + `sendPresence` / `getPresence` / `getPrivacySettings` / `updatePrivacySetting` / `getDisappearing` / `setDisappearing` en `baileys-client.ts`, portado del fork). Las lecturas no llevan gate; lo que llega a WhatsApp valida (400) → mismo gate que los envíos (`ENABLE_SENDING` + `EMERGENCY_DISABLE_SENDING` → 403) → 503.

- **Presencia.** `POST /api/v1/chats/presence` `{conversationId?, state, actor?}`: `composing` / `recording` / `paused` van como chat-state a ESE chat (el "escribiendo…" del operador; no cambia la disponibilidad de la cuenta; mismo estado al mismo chat en < 3 s no se reenvía). `unavailable` es de toda la cuenta (sin `conversationId`). **Nunca `available` implícito**: estar en línea en un dispositivo vinculado hace que el móvil de la cuenta deje de recibir notificaciones push; `markOnlineOnConnect: false` se queda y un `available` explícito es 403 `presence_available_disabled` salvo `WA_PRESENCE_ALLOW_AVAILABLE=true` (por defecto off; no está puesto en ningún overlay). `POST /chats/presence/read` `{conversationId, participant?}`: lo último que dijo `presence.update`, **solo en memoria** (60 s en línea/desconectado, 8 s escribiendo/grabando, se borra en cada reconexión, sin tabla), buscado bajo el PN y el LID del chat; nada fresco → `unknown` (nunca un "en línea" viejo) y re-suscribe el chat como mucho cada 30 s (`refreshing: true`). Las suscripciones de presencia ahora se limpian al reconectar (antes el `Set` sobrevivía al socket y tras una reconexión no se volvía a suscribir nada). El aviso de "escribiendo…" a dgx-messages (`/_connector/typing`) sigue igual.
- **Privacidad.** `GET /api/v1/privacy` (fresca de WhatsApp) y `POST /privacy` `{setting, value, confirm: true, actor?}`: cambia la CUENTA para todo el mundo, así que nombres y valores exactos de Baileys (lastSeen/profilePicture/status: all|contacts|contact_blacklist|none; online: all|match_last_seen; readReceipts: all|none; groupsAdd: all|contacts|contact_blacklist; call: all|known; messages: all|contacts; defaultDisappearing: 0|86400|604800|7776000), sin `confirm: true` → 400 `confirm_required`; lee el valor actual primero y no manda uno igual. No se guarda nada.
- **Mensajes temporales.** `POST /chats/disappearing` `{conversationId, expiration, actor?}` (solo 0 / 24 h / 7 d / 90 d, en segundos o `off|24h|7d|90d`): grupo → metadatos frescos, miembro y admin si el grupo restringe sus ajustes (la regla `editInfo` de PR-6), `groupToggleEphemeral`; chat directo → el mensaje de temporizador que mandan los clientes oficiales. Un temporizador igual conocido no se reenvía. `POST /chats/disappearing/read` `{conversationId}`: grupo desde metadatos; chat directo desde la BD (WhatsApp no tiene consulta para el temporizador de un 1:1) + `contactDefault` (el USync `disappearing_mode` del contacto = SU valor por defecto para chats nuevos, no el de este chat). 014 añade a `conversations` `ephemeral_expiration` (segundos, 0 = off, **NULL = desconocido**) y `ephemeral_setting_at`; escribe el conector solo con `ingest`, en la fila canónica: nuestro cambio aceptado, y lo que llega por `chats.update` (cambio de cualquiera de los dos lados: Baileys convierte el `EPHEMERAL_SETTING` en `{ephemeralExpiration, ephemeralSettingTimestamp}`) y por los snapshots de history / `chats.upsert` (solo rellenan un NULL). Nunca pisa un temporizador más nuevo. Merge sin re-declarar (la lápida no se escribe; su valor no pasa a la canónica). Sin las columnas (014 sin aplicar): sale a WhatsApp con `persisted: false`, un log, re-sondea cada 5 min, lectura = desconocido. **Envíos a un chat con el temporizador puesto**: texto, media, nota de voz, sticker/GIF, encuesta, evento, tarjeta de contacto, reenvío e invitación a grupo llevan `ephemeralExpiration` de Baileys (→ `contextInfo.expiration`, como los clientes oficiales) cuando el temporizador es conocido y > 0: metadatos del grupo en caché, si no la fila canónica (014). Desconocido, apagado, sin 014, BD fallando o `ingest` off → sale como siempre; nunca bloquea un envío.

Sin evento NATS nuevo. Tools MCP: `social_get_presence` y `social_get_privacy` (lecturas), `social_send_typing` (solo `composing` / `recording` / `paused` en un chat, nunca `available` / `unavailable`), `social_set_privacy` (`confirm: true` en el esquema) y `social_set_disappearing`. Contratos `http.whatsapp-connector.{chats-presence,chats-presence-read,privacy-read,privacy-update,chats-disappearing-read,chats-disappearing}.v1`.

### Empezar chat, stickers/GIFs y contactos de WhatsApp (fase 3 / PR-9, sin migración)

Siete rutas (`connectors/whatsapp-web/src/contacts.ts`, `sticker-gif.ts` + `startChat` / `sendStickerOrGif` / `shareContacts` / `listContacts` / `createContact` en `baileys-client.ts`, portado del fork). Lo que llega a WhatsApp valida (400) → mismo gate que los envíos (403) → 503; los envíos llevan el `Idempotency-Key` opt-in.

- **Empezar chat.** `POST /api/v1/chats/start` `{phone, message?, actor?}` (con gate aunque no haya mensaje: pregunta a WhatsApp por un número y las consultas masivas son lo que restringe cuentas). **Nunca crea un gemelo PN/LID**: primero la conversación que la cuenta YA tiene (el jid de teléfono o su `@lid` por `social_contact_aliases`, lápidas seguidas) sin preguntar a WhatsApp; si no, `onWhatsApp` (no está → 422 `not_on_whatsapp`) y el LID que da WhatsApp, que se busca otra vez (puede haber conversación LID sin alias). Solo si no existe nada, y solo con `ingest`, inserta UNA fila (id con namespace + `account_id` + `external_id`) bajo el LID con el teléfono en `wa_chat_id` (el trigger de 008 apunta el alias), o bajo `digits@c.us` si no hay LID. El primer mensaje va por el camino de `/messages/send` al jid del chat (el LID si lo tiene: el eco cae en esa conversación y no en un gemelo).
- **Stickers y GIFs.** `POST /messages/sticker` `{conversationId, fileUrl, replyTo?}`: WebP (estático o animado, por los bytes `RIFF…WEBP`) ≤ 1 MiB. `POST /messages/gif` `{conversationId, fileUrl, caption?, replyTo?}`: MP4 (`…ftyp`) ≤ 16 MiB como vídeo con `gifPlayback`; un `.gif` es 400 `gif_not_mp4`. **Nada se convierte**: la imagen no lleva sharp ni ffmpeg y no se añaden; convierte quien llama (dgx-messages lo hace en el navegador). Tipo y tamaño se comprueban antes del socket y antes de reclamar la clave. `/messages/media/send` no cambia.
- **Contactos.** `GET /contacts?q&limit` (lectura, sin gate, firma sobre "{}"): participants + conversaciones 1:1 vivas + `social_contact_aliases` (sin `blocked`), una entrada por persona con PN y LID juntos; el teléfono sale solo de un jid de teléfono (**`participants.phone` de una fila `@lid` guarda los dígitos del LID**, 2216 de 2231 en personal). Sin tabla `whatsapp_contacts` del fork. ~70 ms en personal (3583 personas). `POST /contacts/create` (alias `POST /contacts`) `{phone, name, firstName?}`: la mutación de app-state de WhatsApp (`addOrEditContact`, contactAction con `pnJid`, `lidJid`, `saveOnPrimaryAddressbook`; la misma que ya usa `/contacts/seed`), el nombre solo en filas existentes. `POST /contacts/share` `{conversationId, displayName+phone | contacts[1..5]}`: vCard 3.0 con `waid` y escapado RFC 6350. Una tarjeta recibida es fila `CONTACT` con `metadata.contact` (nombres y números, nunca el vCard crudo); un GIF recibido o enviado es `VIDEO` con `metadata.gifPlayback: true`.
- **Bloquear.** `POST /contacts/block` `{phone | conversationId, action: block|unblock, confirm: true}` (`contact-block.ts`, del fork): `confirm: true` obligatorio (el contacto lo nota y sale en todos los dispositivos), 400 antes que el gate, luego gate y conexión. El objetivo se resuelve a la conversación canónica (lápidas, alias PN↔LID). **Baileys rc13 escribe siempre el item bajo el LID y, al bloquear, con `pn_jid`**: los dos salen de su mapeo Signal; si no los tiene → 422 `identity_unresolved` (no se siembra el mapeo desde la BD). La prueba es releer `fetchBlocklist` (409 `block_not_confirmed` si no cuadra); al desbloquear se limpian las dos identidades, LID primero. `GET /contacts/blocklist?fresh=1` (lectura, sin gate; `blocked-contacts.ts`): una entrada por persona con nombres de participants/conversaciones; caché en memoria por socket de 60 s parcheada por `blocklist.update` (rc13 nunca emite `blocklist.set`). Nada se persiste: sin migración.

Sin evento NATS nuevo. Tools MCP: `social_start_chat`, `social_send_sticker` (también Telegram, por su `/messages/media/send` con `sticker: true`), `social_send_gif`, `social_share_contact`, `social_list_contacts`, `social_block_contact` y `social_list_blocked`. Contratos `http.whatsapp-connector.{chats-start,messages-sticker,messages-gif,contacts-list,contacts-create,contacts-share,contacts-block,contacts-blocklist}.v1`.

### Arreglos de la auditoría QA del 02-10 (migración 020)

- **Media que enviamos** (consola/MCP: foto, documento, sticker, GIF, nota de voz): Baileys devuelve el eco de nuestro envío como `messages.upsert` tipo `append` (el mismo tipo que lo entregado estando desconectados), que se ingiere como historia (`metadata.source = baileys_history_sync`, sin evento NATS; desde INFRA-1947 el entrante reciente sí sale, con `offline: true`, y solo despierta la mesa) y por eso nunca se bajaba a MinIO ni a `attachments`. Ahora un `append` de menos de `WA_APPEND_MEDIA_MAX_AGE_HOURS` (24 por defecto) guarda su media como uno en vivo (`ingest-extras.ts appendMediaEligible`); el history sync sigue sin descargar.
- **Nombre del documento**: `/messages/media/send` acepta `fileName` (contrato `messages-media-send-filename.v1`); sin él, el último segmento de la URL **sin** la query del presigned (`attachment` si es una URL `data:`). Con o sin él, solo cuenta el último segmento del nombre (`../informe.pdf` → `informe.pdf`). El MCP pasa el `name` del adjunto.
- **Citas**: toda respuesta (también de media) guarda `reply_to_message_id` y en `metadata` `reply_preview`, `reply_type`, `reply_from_id`, `reply_from` ("Tú" = la cuenta) — contrato `schema.whatsapp-connector.messages-metadata-reply.v1`. Las filas anteriores no tienen nada: se resuelven por `reply_to_message_id` = `messages.wa_message_id` (98 % en WhatsApp). En Telegram un mensaje de un tema "responde" a la raíz del tema (`reply_to` = `metadata.topic_id`): no es una cita.
- **Chats 1:1 con el nombre de la propia cuenta** ("Skirmshop Spain"): el conector enlazaba en `conversation_participants` al remitente de cada mensaje, nosotros incluidos, y dgx-messages nombra un 1:1 (cuyo `conversations.name` es solo el jid) por su mejor participante. Ya no se enlaza la propia cuenta en un chat directo (grupos, estados y canales igual que antes); la 020 quitó los ~221 enlaces viejos y los guarda en `conversation_participants_removed` (reversible, ver la cabecera del fichero). `0@s.whatsapp.net` es la cuenta oficial de WhatsApp (avisos de WhatsApp Business), no basura: se llama "WhatsApp".
- **Fotos de perfil**: Baileys lanza la foto oculta por privacidad como Boom 500 con `data: 401` (`not-authorized`); era un 500 y dgx-messages lo mostraba como 503. Ahora es el 404 "No photo" del contrato `chat-photo.v1`, igual que 403/404.
- **MCP**: `social_search_messages` sin chat hacía un seq scan con `to_tsvector` de todos los mensajes (11,7 s) → índice GIN `idx_messages_content_fts`, creado **CONCURRENTLY** por mcp-sse al arrancar (en segundo plano, conexión propia sin statement timeout, advisory lock, borra un INVALID; `SOCIAL_SEARCH_ENSURE_INDEX=false` lo apaga); límite 1..100. `social_get_conversation` de WhatsApp: el conector solo lista los chats de su último snapshot de historia (10 en prod tras un re-emparejado), así que lo que no esté allí sale del índice (`resolvedFrom: 'index'`, PN/LID y fusiones resueltos). Búsqueda semántica: **en Hindsight** (SC-4304 S8; SC-5827 retiró el Brain y Qdrant, antes INFRA-486/487). `SearchService` no embebe nada: con `SEMANTIC_PROVIDER=hindsight` pide a Hindsight (banco `personal`, ruta de máquina `/hindsight-personal` de AgentGateway, principal `socialmedia-hindsight` de solo lectura) los fragmentos `conversation_chunk` que `brain-windows` publica por Synapse (`synapse-adapter-hindsight` los retiene), recupera de `brain_windows` la ventana de cada uno y resuelve sus `message_ids` contra `messages.wa_message_id`, donde aplica remitente, `mediaType`, borrados y el corte exacto de fechas. Solo `personal` tiene banco: el resto de cuentas, un fallo de Hindsight o un `SEMANTIC_PROVIDER` distinto de `hindsight` contestan la de texto y la respuesta lo dice (`mode`, `fallbackReason`); si una cuenta falla y otra acierta, sale en `meta.partialErrors` con `source.completeness: 'partial'`. Corte de relevancia `HINDSIGHT_MIN_SCORE` (0,02 en prod) sobre `scores.final` de Hindsight, no una similitud 0–1 ni el logit del reranker del brain.

### Vínculos de identidad por usuario (SC-1144 fase 2, bandera OFF)

Un usuario verificado solo puede tocar las cuentas ligadas a su `sub` de Keycloak. La tabla vive en GitOps: `k8s/base/social-identity-bindings.yaml` (misma forma y misma postura fail-closed que `backends/workspace/identity-bindings.yaml` de k8s-agentgateway-pocharlies), montada en el pod `mcp-sse` como ConfigMap de nombre estático en `/identity/` — el código (`mcp-server/src/domain/identity-bindings.ts`) **relee el fichero cuando cambia (stat mtime+size), así editar un vínculo no reinicia el pod**.

- Bandera `SOCIAL_IDENTITY_BINDING` (default **`off`**; el repo la entrega off en base y en prod). Con OFF: cero lecturas del fichero, enrutado byte-idéntico al de siempre. Volcarla a ON es decisión del operador.
- Con ON, el gate único es `applyIdentityBinding` en `executeCanonicalTool` (todas las tools con `accountId` pasan por ahí; `social_list_accounts` no tiene `accountId` y se resuelve por actor en el conector, SC-1256: `GET /health` con flag ON y `x-user-sub` pasa cada cuenta por `resolveInstagramEntry`; un sub sin filas recibe `no_credential` y el MCP omite esas entradas IG — con `channel=instagram` error `no_instagram_credential`, sin canal `partialErrors` en `data`; sin sub o flag OFF, listado legacy intacto; ADR 0001 de SC-1256 (veredicto del arquitecto, punto 4c; no es `docs/adr/0001`): se filtra la vista, no se reestructura el catálogo. El nombre del registro no es el nombre de Instagram: un sub con fila aparece bajo cada nombre de cuenta del registro, por diseño):
  - `sub` ligado + `accountId` pedido fuera de su lista → error explícito nombrando principal y cuentas ligadas.
  - `accountId` omitido → **primera cuenta de su lista** (nunca el default global `personal`).
  - `sub` sin entrada en la tabla, o llamada sin `x-user-sub` → fail-closed, ninguna cuenta.
- El vínculo es **por cuenta, sea el canal que sea**: con ON, Instagram (`skirmshop`/`barbelpapis`) queda fail-closed para todo el mundo hasta que se añadan a la tabla.
- **Riesgo residual declarado**: `x-user-sub` lo estampa el gateway sobrescribiendo al cliente, pero `mcp-sse` es alcanzable por la ruta LAN `mcp-socialmedia.lan.e-dani.com` con el **bearer compartido**, así que quien posea ese token puede forjar la cabecera. Eso lo cierra la **Parte 5 (SC-1146, retirada de la clave compartida)**, no esta historia.

## Almacén de credenciales por usuario (SC-552 + fase 1.5 SC-705)

Decisión CTO 13-09-2026: UN almacén por `sub` del JWT que el AgentGateway verifica en `/social` y reenvía como cabecera `x-user-sub`, con tres adaptadores de canal — no tres almacenes paralelos. Implementación en `shared/src/session-store/` (desde la fase 1.5, 21-09: la consumen DOS runtimes — mcp-server y el conector whatsapp-web —; un solo código que habla con la tabla). Sus specs de regresión corren en el jest de mcp-server (`mcp-server/src/infrastructure/session-store/*.spec.ts`, que compila `shared` antes de testear).

- `credential-store.ts` — tabla `user_channel_credentials` (migración 007, PK `(session_key, channel)`). Persistencia = la DB `whatsappmcp`: sobrevive reinicios del gateway y de los pods. **El payload va CIFRADO en la capa del store** (`put` cifra, `get` descifra; la DB nunca ve texto plano): envelope AES-256-GCM con data-key aleatoria por fila envuelta por la clave maestra `CREDENTIAL_STORE_MASTER_KEY` (base64 de 32 bytes; viaja dentro del item 1Password `whatsapp-mcp` → `envFrom`; formato y justificación del envelope en `payload-crypto.ts`). Fail-closed: sin clave, `put`/`get` lanzan; una fila NO-envelope se rechaza.
- `request-context.ts` — AsyncLocalStorage alrededor de `transport.handleRequest`/`handlePostMessage` en `sse-server.ts` (por POST); expone `x-user-sub`/`x-user-name` al contexto de la tool call. Sin cabecera → contexto vacío. `actorRequestHeaders()` reenvía el actor en las llamadas HTTP del mcp-server a los conectores (SC-705).
- `adapters/` — baileys (directorio multi-file auth-state → `{files: nombre→base64}`), mtcute (session string), instagram (token Graph + ids). Cada canal conserva su formato; el store no lo interpreta.
- `credential-resolver.ts` — `resolveCredential`: (1) cabecera + fila → la fila gana; (2) sin cabecera → ruta legacy exacta, cero lecturas/escrituras; (3) cabecera sin fila → adopt-on-first-use (leer legacy, escribir fila, servir legacy).

**Cableado WhatsApp (fase 1.5, `connectors/whatsapp-web/src/credential-session.ts`)**: un conector por sesión emparejada indexa su sesión por `session_key = <sub>` (o `<sub>:<cuenta>` si un usuario tuviera dos cuentas — convención del tech-lead, el PK ya la soporta). Con `CREDENTIAL_STORE_ENABLED=true` **y** `CREDENTIAL_SESSION_KEY=<sub>`: authDir por sub (`<SESSION_PATH>/by-sub/<key>/baileys-auth`), carga de la fila antes de `connect()` (persistencia tras `rollout restart`, sin QR), write-back OBLIGATORIO de `saveCreds`→`store.put` (debounced, con trailing run) y borrado de la fila en `loggedOut`. Sin `CREDENTIAL_SESSION_KEY` (las cuentas de la casa `personal`/`professional`) o con flag OFF: ruta legacy exacta, cero lecturas/escrituras — criterio de cero regresión.

Despliegue: la migración 007 SÍ aplicada — el Job PreSync `whatsapp-mcp-migrate` está en `k8s/base/manifest.yaml` (re-añadido en el PR 81 de SC-1214; tabla `user_channel_credentials` y ledger `_migrations` verificados en vivo en la puerta del C8); `migrate.ts` lleva ledger `_migrations` (salta lo aplicado, baseline de esquemas previos al ledger, transacción por fichero). Estado vivo del flag `CREDENTIAL_STORE_ENABLED` (`k8s/overlays/prod`): `false` en base y en stg; ON **solo** en `instagram-connector` desde b03f60f (SC-1214 C8, `patch-credential-store.yaml`) y en los pods social-api / whatsapp-pairing / telegram-pairing (`patch-social-pairing-on.yaml`); `whatsapp-connector` con `false` explícito; los conectores telegram y mcp-server/mcp-sse no lo fijan (ausente = OFF). **Post-C10 (12-11, criterio 5 de SC-1214)**: las 5 claves `INSTAGRAM*_ACCESS_TOKEN` del env fueron retiradas del item 1Password `whatsapp-mcp` (Request SC-5392, ejecutada por security; Secret `whatsapp-mcp-secrets` 36→31 claves, `INSTAGRAM*ACCESS_TOKEN` = `[]` medido) y el pod del conector se rodó por GitOps con la anotación `socialmedia.pocharlies/c10-credential-retirement: "2026-11-12"` en su pod template (`k8s/base/manifest.yaml`; `kubectl rollout restart` a mano no: selfHeal revierte). **La única fuente de credenciales IG es el almacén `user_channel_credentials` por `sub`** — los tokens compartidos de env ya no existen. Rollback: reponer los 5 campos desde el item 1Password `whatsapp-mcp-c10-rollback-snapshot` y retirar la anotación (rama de reserva de rollback: PR 124 `SC-1257-rollback-volteo-instagram`, NO fusionar salvo incidente) → Sync. Documento de la operación: runbook C10 (`nota-devops-runbook-c10.md`, adjunto de SC-1194). El callback OAuth de Instagram entra por el edge (netpol `whatsapp-mcp-allow-traefik-instagram`: allowlist /32 por nodo traefik-edge, 8bfa7d1) y por LAN (ruta `lan-instagram-callback` de k8s-infra, 5bcfb28). Pendiente de fase 2: pool multiplexado por `sub` en un solo proceso; inyección de `x-user-sub` en la ruta `/social` del AgentGateway (hoy solo la hacen `/workspace` y `/chat-*` vía `transformations.request.set`).

El mismo `request-context.ts` es la base de los **vínculos de identidad SC-1144 fase 2** (sección "Vínculos de identidad por usuario" arriba): `getRequestActor().sub` alimenta `mcp-server/src/domain/identity-bindings.ts`, gated por `SOCIAL_IDENTITY_BINDING` (default OFF, misma regla de no-regresión: sin cabecera y sin bandera, ruta legacy exacta).

## API de emparejamientos por sub (SC-1197) — topología nueva

Tres Deployment: **`social-api`** (:3020, imagen mcp-server) es la ÚNICA cara y el ÚNICO proceso del repo que verifica el JWT de Keycloak (RS256 via jose, iss `https://auth-next.e-dani.com/realms/edani`, `aud` CONTIENE `social-api`, `azp` ∈ `dgx-messages,oauth2-proxy` (`SOCIAL_API_ALLOWED_AZP` de `k8s/base/social-pairing.yaml`; el default del código es `dgx-messages`), `typ` NO se comprueba — medido 25-09, Keycloak 26.6.2 emite `typ: JWT`); **`whatsapp-pairing`** (:3001, pool baileys por sub) y **`telegram-pairing`** (:3002, pool mtcute por sub) son pools INERTES: nunca ven un JWT, solo a social-api por el HMAC interno de siempre (`CONNECTOR_SHARED_SECRET`, cabeceras `x-connector-*`) y el `sessionKey = sub` viaja DENTRO del cuerpo firmado (todo POST; `/internal/{whatsapp,telegram}/sessions/...`). Persistencia SOLO en el credential store (las pools: emptyDir de memoria, sin PVC, `Recreate`). Rutas: `POST /pairing/{whatsapp,telegram}/start`, `GET /pairing/{whatsapp,telegram}` (QR por POLLING, no SSE), `POST /pairing/telegram/password` (2FA), `GET /me/{whatsapp,telegram}`, `GET /social/status` (siempre 200; estados `paired|expired|unpaired|unavailable`) y `GET /health` sin auth. `x-user-sub` NO es entrada de auth aquí (a diferencia del enrutado MCP). Topes: 10 sesiones concurrentes por pool; por sub 1 start/60 s, 10/día, 5 QR por start. Es el "pool multiplexado por sub" que quedaba pendiente en la fase 2 del almacén.

Flags (todas entregadas INERTES por `k8s/base/social-pairing.yaml`, P3: `replicas: 0`): `SOCIAL_PAIRING_API` (`on` = trim/lowercase; off → 404 salvo /health, en las tres caras), `CREDENTIAL_STORE_ENABLED` (`true` + `CREDENTIAL_STORE_MASTER_KEY` válida, si no 503 `pairing_unavailable`), `SOCIAL_API_ALLOWED_ORIGINS` (vacío por defecto: un `Origin` presente fuera de la lista es 403; nunca se contestan cabeceras CORS) y `SOCIAL_IDENTITY_BINDING` (NO la lee social-api: gatea las tools del MCP; `/social/status` lee los vínculos siempre, fail-closed). El resto del env es el contrato con los manifests P3 (`WHATSAPP_PAIRING_URL`, `TELEGRAM_PAIRING_URL`, `SOCIAL_API_JWT_*`, `SOCIAL_API_ALLOWED_AZP`, `CONNECTOR_SHARED_SECRET`, `DATABASE_URL`, `SOCIAL_ACCOUNTS_FILE`, `SOCIAL_IDENTITY_BINDINGS_FILE`). Detalle, códigos de error y JWT contract: **`docs/social-api.md`**; superficies registradas: `http.social-api.*` en `CONTRACTS.yaml`. Encendido = PR del operador tras el PR2 de SC-705 y el mapper Audience de SC-1198 historia 0. Los QR de la casa (`/api/v1/auth/qr`, `/api/v1/me` de los conectores) son superficie DISTINTA e intacta (diseño D6).

## Reenganche NATS + backfill acotado al reconectar (INFRA-112)

Tres piezas, todas por GitOps (rama `feat/infra-112-p6-integration` → PR → `deploy/prod` → ArgoCD):

- **Catch-up al reconectar (whatsapp-web, INFRA-1665)**: cuando la sesión Baileys se reengancha tras una
  caída, el conector arranca en el mensaje **más nuevo conocido de cada chat** (chats ordenados por
  actividad reciente, no por `conversation_id`) y pagina hacia delante hasta que un lote no trae nada más
  nuevo — sin ventana fija, así un corte de más de 6 h también se cierra. Cada petición re-arma
  `historyBackfillRequestedUntil` (5 min), así que el ingest cubre todo el bucle. Topes por env, con
  defaults seguros: `WA_RECONNECT_BACKFILL_MAX_MESSAGES` (prod: `2000`; 0/negativo = OFF),
  `WA_RECONNECT_BACKFILL_MAX_MINUTES` (prod: `15`; 0/negativo = sin tope de tiempo) y, para la sesión
  muda, `WA_RECONNECT_STALE_MESSAGES_MINUTES` (prod: `120`; conectado sin ningún `messages.upsert` en
  directo durante ese tiempo → sonda: pide 1 mensaje de historial del chat más activo (INFRA-1740); si el
  móvil contesta, la sesión entrega y no se toca; 0/negativo = OFF). INFRA-2201: «contesta» es cualquier
  `messaging-history.set` dentro del timeout de `WA_RECONNECT_BACKFILL_BATCH_TIMEOUT_MS`, aunque venga
  vacío (0 chats, 0 mensajes). El historial lo contesta el móvil primario y puede estar dormido u
  offline: si la sonda no recibe respuesta (timeout o error), no reconecta sola; hace un ping IQ al
  servidor de WhatsApp (`w:p` `<ping/>`, el mismo del keepalive de Baileys) y si el servidor contesta la
  sesión se da por viva (`history probe got no answer from the phone but the server ping answered —
  kept`). Si la sesión lleva ≥ `WA_RECONNECT_SAFETY_MINUTES` (prod: `720` = 12 h; 0/negativo = OFF;
  medido desde el último mensaje en vivo y se reinicia al conectar) sin tráfico en vivo y la sonda solo
  obtiene el ping del servidor, se fuerza la reconexión con su catch-up (`WhatsApp silent for Xm, phone
  unanswered for Yh — forcing safety reconnect`); si el móvil contesta a la sonda, kept aunque pasen las
  12 h. Solo si el websocket está cerrado o el ping al servidor falla se fuerza la reconexión, con su
  catch-up (`neither the probe nor the server ping answered — forcing reconnect`).
  **Gate de downtime (DGX-2122)**: `WA_RECONNECT_BACKFILL_MIN_DOWNTIME_MINUTES` (prod: `15`; techo
  defensivo 120; 0/negativo = sin gate) — un `open` solo pide catch-up si el socket llevaba caído
  ese tiempo: WhatsApp reentrega los microcortes de segundos al reenganchar, y pedir 2000 mensajes
  en cada uno es lo que el móvil ve como «sincronizándose» permanente (medido en el pod personal:
  caídas de ~7 s con backfill completo cada una). El primer `open` del proceso (sin
  `lastDisconnectedAt`) pide siempre; la reconexión del watchdog por sesión muda fuerza el catch-up
  aunque el socket caiga segundos (`forceBackfillOnNextOpen`), porque el agujero real es la ventana
  de silencio. El gate decide CUÁNDO, nunca CUÁNTO: el presupuesto de Dani intacto.
  **Marca de última conexión (MSG-66)**: el conector guarda en `<SESSION_PATH>/last-connected-at` la
  última vez que la sesión estuvo conectada (cada tick del watchdog, al caer y al apagar; no mientras
  corre un catch-up), así que el gate de 15 min vale también para el primer `open` de un proceso: un
  despliegue ya no pide la puesta al día completa y una caída larga pagina desde la marca. Sin fichero
  (primer arranque) se usa el fichero más reciente de `baileys-auth`. Solo la caída de una sesión viva
  mueve el inicio del corte (los reintentos fallidos no). Si el móvil no contesta la primera petición,
  la pasada termina (`stopped=phone_not_answering`): sin respuesta, cada chat costaba 20 s y contaba
  50 mensajes contra el presupuesto hasta `max_messages`. Lo que llega durante un corte corto lo
  entrega WhatsApp al volver (`messages.upsert` tipo `append`).
  Se ingresa con el marcador que ya existía: `source=baileys_history_sync`
  (`connectors/whatsapp-web/src/baileys-client.ts`) — nunca un marcador nuevo.
  Los env se declaran en el registro de cuentas `k8s/base/social-accounts.json` (bloque `deploy.env`
  de las cuentas WhatsApp activas) y viajan a los pods vía `k8s/base/generated/connectors.yaml`
  (renderizado por `scripts/render-connectors.py`; CI falla si está obsoleto con `--check`).
  `WA_HISTORY_SYNC_ON_LOGIN` global sigue SIN activarse: todo histórico queda acotado por estos env.
  Test: `src/reconnect-backfill.test.ts` (topes, orden por actividad, corte de 20 h que llega a "ahora",
  sesión muda que sondea; con respuesta (aunque vacía) o con el servidor contestando al ping no reconecta, y con la sonda y el ping sin respuesta o el websocket cerrado sí; la red de seguridad de 12 h con ping vivo reconecta una vez al alcanzar el umbral y antes lo mantiene, `0` la apaga (INFRA-2201), y el gate de downtime: blip de 30 s no pide nada, corte de 20 min
  sí, `0` apaga el gate y la reconexión muda del watchdog conserva su catch-up).
- **Retén NATS acotado (whatsapp-web + instagram)**: si el publish contra NATS falla, los publishers
  (`connectors/whatsapp-web/src/events/publisher.ts`, `connectors/instagram/src/publisher.ts`) ya NO
  descartan el evento: lo guardan en una cola con tope de entradas y antigüedad y lo republica al
  reengancharse, sin duplicar por id de evento, con backoff `NATS_RECONNECT_BASE_MS`→`NATS_RECONNECT_MAX_MS`
  (2s→30s default). Contadores publicados/recibidos para medir la pérdida.
  Tests: `src/events/publisher.retention.test.ts` y `src/events/publisher.live.test.ts` (whatsapp-web),
  `src/publisher.retention.test.ts` (instagram).
- **Reenganche NATS (telegram)**: el publisher de telegram reintenta `connect()` con el mismo backoff en
  vez de propagar el error; `main.ts` ya no muere con un fallo de NATS en runtime (antes: CrashLoop).
  Test: `connectors/telegram/src/events/publisher.test.ts`.

Subjects NATS y formato de evento: INTACTOS (los consumen mcp-server/telegram-sync).

## NATS: credencial por cliente (INFRA-1758)

Usuarios y permisos por subject en `k8s/base/nats-server.conf`; contraseñas en el item 1Password
`whatsapp-mcp-nats` (ExternalSecret del mismo nombre). Cada cliente lleva `NATS_USER`/`NATS_PASSWORD`
y en TypeScript conecta con `connectNats` de `shared/`. Un subject nuevo se declara en ese fichero o
el servidor lo rechaza, y todo cambio del fichero sube la anotación `nats-config-rev` del Deployment.

## Mensajes borrados en Telegram (INFRA-2285)

Telegram solo manda ids. El conector publica `telegram.MessageDeleted` y `telegram-sync` marca
`is_deleted`/`deleted_at`/`status` (el contenido se conserva). Lo indexado antes se revisa una vez por
chat al terminar el ciclo de backfill (`POST /api/v1/messages/deleted` del conector, espera el
`Retry-After` de un 429; marca en `telegram_sync_deleted_chats`; un chat que falla se reintenta). Los ids y el recuento salen en el log
de `telegram-sync` (`Marked deleted`, `Deleted check:`). Con el conector caído lo recupera `catchUp` (estado mtcute persistido);
con `telegram-sync` caído lo entrega JetStream al volver.

## Veto de destinos y chat oculto de Telegram (INFRA-2374)

- `SOCIAL_VETOED_TELEGRAM_BOT_IDS` (env del deployment `mcp-sse` en `k8s/base/manifest.yaml`): ids numéricos de los bots de casa (8900299624, 9286730690, 1 canario, 8745520218, 8531709820, 8740178240, 8947399406). Una cuenta de persona (cualquiera que no esté en `SOCIAL_COMPANY_ACCOUNTS=professional`) no les escribe ni les pulsa botones; leerlos sí. El grupo Hogar (-1003749364241) NO está vetado (DGX-2483 C2). `rejectVetoedDestination` en `mcp-server/src/mcp/server.ts`.
- `SOCIAL_HIDDEN_TELEGRAM_CHAT_IDS=93372553` (mcp-sse y CronJob `notification-digest`): BotFather. El MCP rechaza cualquier tool con ese destino (`rejectHiddenTelegramChat`) y lo excluye de la lista de diálogos, la búsqueda global de Telegram, `social_summarize` día/semana, el digest de no leídos y el resumen diario. Tests: `mcp-server/src/mcp/server.hidden-telegram.spec.ts` y `server.vetoed-bots.spec.ts`.

## Release Production (norma del tronco, 2026-09-29)

El workflow `release.yml` corre con `workflow_dispatch` y usa `version = image_tag || github.ref_name`.
El tronco `main` **no puede** despacharse sin `image_tag` explícito: intentarlo deja el tag Harbor
inmutable `whatsappmcp-*:main` apuntando al primer digest que lo publicó (medido 29-09: `main` →
`d1bb1da3`, run 36511436174; los builds de los runs 36517053696/36519841473 generan otros digests y
mueren en `Harbor immutable tag collision: main is not attached to …`). Los tags `sha-<commit>`
también colisionan si un run anterior publicó el mismo commit con otro digest (caché de capas: mismo
commit, distinto byte-code).

- **Norma**: despachar SIEMPRE con `image_tag` (secuencial, p. ej. `v1.3.61`), o desde `deploy/prod`
  (el patrón histórico: runs 36477444351/36135670213 verdes).
- **Un run fallido quema tags**: publica `sha-<commit>` y a veces el `image_tag` de algunas imágenes antes
  de morir. Reintentar sobre el mismo commit choca con `sha-<commit>` (medido 30-09: runs 36699101771 →
  36701685011 sobre `aa547dc`). Para reintentar hace falta un commit nuevo en `deploy/prod` (vía PR) y un
  `image_tag` que nadie haya usado. Un despacho sin `image_tag` también publica una versión `vX.Y.Z`
  calculada (medido 30-09: run 36725155383 publicó `v1.3.74` sin input), así que el log no basta:
  comprueba en Harbor que el tag no existe para ninguna imagen antes de despachar
  (`docker manifest inspect harbor.e-dani.com/homelab/whatsappmcp-<imagen>:<tag>` debe fallar).
- La promoción de la rama deploy (`reusable-manifest-release.yml`, push `HEAD:deploy/prod
  --force-with-lease`) exige que main sea ancestro de deploy/prod: tras el merge #104 lo es; si vuelven
  a divergir (p. ej. un hotfix directo sobre deploy/prod), reconciliar main ANTES de soltar desde main.
- El `main` de Harbor es un cadáver inmutable: no borrarlo (protección del registro); ignorarlo como
  referencia de despliegue — el overlay prod fija imágenes por digest, nunca por tag `main`.

## Estructura

Tras el refactor del 2026-05-07 (commit `6791fae`), todo bajo carpetas dedicadas:
- `connectors/{whatsapp-web,telegram,telegram-sync,instagram}/` — `whatsapp-web` (Baileys) sirve ambas cuentas de WhatsApp vía dos Deployments
- `mcp-server/`, `shared/`

## Conectores (estado 2026-05-08)

| Conector | Puerto | Estado | Notas |
|----------|--------|--------|-------|
| WhatsApp Web personal | 3001 | ✅ | Baileys, número personal; sesión en PVC `whatsapp-session-local-personal` (`local-path-retain` en `ubuntu`, INFRA-1702) |
| WhatsApp Web professional | 3001 | ✅ | Baileys, número de negocio; deploy `whatsapp-connector-professional`, PVC `whatsapp-session-local-professional` |
| WhatsApp Web leila | — | ⛔ retirada 07-12 (item 348) | Dani ya no usa el número; deploy/PVC/IngressRoute `whatsapp-connector-leila` fuera (nunca emparejó). Cuenta declarada `enabled: false` (SC-1144 fase 2) |
| Telegram | 3002 | ✅ | gramjs (send + realtime); personal + professional |
| Telegram-sync | 3080 | ✅ | telethon, ingestion → Postgres |
| Instagram | 3003 | ✅ 2 cuentas | skirmshop (~7.135), barbelpapis (~14.949) |
| MCP server (interno) | 3000 | ✅ | |
| MCP SSE (público) | 3010 | ✅ | Bearer token |
| social-api (SC-1197) | 3020 | ⏸ inerte (`replicas: 0`, `SOCIAL_PAIRING_API=off`) | imagen mcp-server; única cara de la API de emparejamientos por `sub`, solo in-cluster desde ns `messages` / `app: dgx-messages` (netpol `whatsapp-mcp-allow-messages-social-api`), sin IngressRoute; verifica el JWT |
| whatsapp-pairing (SC-1197) | 3001 | ⏸ inerte (`replicas: 0`) | imagen whatsapp-connector; pool baileys por `sub`, `Recreate`, `SESSION_PATH` en `emptyDir` de memoria (persistencia solo en el credential store); solo lo alcanza social-api |
| telegram-pairing (SC-1197) | 3002 | ⏸ inerte (`replicas: 0`) | imagen telegram-connector; pool mtcute por `sub`, `Recreate`, `emptyDir` de memoria; solo lo alcanza social-api |

> **WhatsApp Cloud API eliminado (2026-05-27).** Se sustituyó por una segunda cuenta Baileys. Motivo: coste cero (no Meta) y poder contestar a mano desde el móvil.

## Packs de stickers (INFRA-2226)

Telegram lista, muestra, instala y desinstala packs (`/api/v1/stickers/...` del conector); WhatsApp no
lo permite a un dispositivo vinculado y responde `supported: false` / 501. Contrato y errores:
`docs/stickers-api.md`.

## Instagram — DMs bloqueados, resto OK

Estado del conector (puerto 3003, ambas cuentas conectadas):

| Capacidad | Estado | Nota |
|---|---|---|
| Profile / followers | ✅ | |
| Media / posts / reels read | ✅ | |
| Comments read + reply | ✅ | |
| Stories read | ✅ | |
| Publish image / carousel / reel / story | ✅ | Implementado en `instagram-api.ts` |
| Edit caption of published post | ❌ (skirmshop) | `social_update_content` (INFRA-1196) implementada y desplegada, pero **no edita en skirmshop**: la credencial del credential store es IG Login → `graph.instagram.com` responde `{success:true}` como no-op (GET con el EAA confirma el caption intacto, 06-11), y `graph.facebook.com` (EAA válido, app "Skirmshop marketing manager") rechaza el POST de edición sobre media publicado vía IG Login (`Unknown method` code 3). `DELETE /{ig-media-id}` sí funciona por EAA. Sería editable solo si la cuenta se re-onboarda vía Instagram Business API (EAA) y publica por ella |
| Media insights | ✅ | impressions / reach / engagement / saved |
| **Edit profile (bio / website)** | ❌ | NO lo soporta la Graph API: `POST /{ig-user-id}` con `biography` → 400 `GraphMethodException` code 100 subcode 33 (probado 06-11 con skirmshopes `17841444094675941`). Solo a mano en la app de Instagram |
| **DMs (read + send)** | ❌ | Graph API devuelve `data:[]` por permisos |

**Causa del bloqueo de DMs:** los tokens actuales en `.env` (`INSTAGRAM_SKIRMSHOP_ACCESS_TOKEN`, `INSTAGRAM_BARBELPAPIS_ACCESS_TOKEN`) vienen de la app **Skirmshop conector MCP** (`1268684188569802`), que solo tiene `email`+`public_profile`. Sin `instagram_business_manage_messages` Meta no expone conversaciones.

**Solución:** migrar a la app **Skirmshop marketing manager** (`1431837657952463`, Instagram app ID `1869504556900523`), que ya tiene el producto Instagram + Instagram Login.

### Checklist para desbloquear DMs

1. **App Meta — Skirmshop marketing manager (`1431837657952463`)**
   - [ ] Configurar webhook en producto Instagram (URL: `https://<dominio>/api/v1/<account>/webhook`, verify token = `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` del `.env`)
   - [ ] Suscribirse a eventos: `messages`, `messaging_postbacks`, `comments`
2. **Permisos**
   - [ ] `instagram_business_manage_messages` (necesita Advanced Access)
   - [ ] `instagram_business_basic`, `instagram_business_content_publish`, `instagram_business_manage_comments`
   - [ ] Añadir `skirmshopes` y `barbelpapis` como **roles → testers** durante App Review
3. **Tokens**
   - [ ] Generar long-lived user token (60d) vía Instagram Login para cada cuenta
   - [ ] Intercambiar por business token para `INSTAGRAM_<ACCOUNT>_ACCESS_TOKEN`
   - [ ] Actualizar `FACEBOOK_APP_ID` y `FACEBOOK_APP_SECRET` con los de la marketing manager
4. **Despliegue**
   - [ ] Actualizar `.env` (`/home/dibanez/mcp-socialmedia/.env`)
   - [ ] `docker compose restart instagram-connector`
   - [ ] Verificar: `curl http://localhost:3003/api/v1/skirmshop/conversations` ya no debería devolver `data:[]`
5. **App Review (producción real, no solo testers)**
   - [ ] Solicitar Advanced Access para `instagram_business_manage_messages`
   - [ ] Grabar screencast del flujo end-to-end
   - [ ] Pasar app de Development → Live

## LLM

Código migrado a **LiteLLM** (commit `07fa1db`). Ollama **eliminado del proyecto** (2026-04-19):
- Servicio, volumen, imagen, env vars y `config/ollama/` quitados
- Proxy LiteLLM local: container `litellm-router` en puerto 4000
- Env vars activos: `LLM_BASE_URL`, `LLM_CHAT_MODEL`

`README.md` y `DEPLOYMENT.md` reescritos el 2026-05-08 con la realidad actual.

## Comandos útiles

```bash
# Ver estado de todos los conectores
for p in 3002 3003 3010 3080 3090; do curl -s http://localhost:$p/health; echo; done
curl -s http://localhost:3001/status   # WhatsApp personal
curl -s http://localhost:3004/status   # WhatsApp Cloud (diferido)

# Contar mensajes por plataforma
docker exec whatsappmcp-postgres-1 psql -U whatsappmcp -d whatsappmcp \
  -c "select platform, count(*) from messages group by platform;"

# Logs en vivo
docker logs -f whatsappmcp-whatsapp-connector-1
docker logs -f telegram-sync
```

## Pendientes técnicos

- **App Instagram "Skirmshop marketing manager"** — desbloquear DMs (checklist arriba)
- **WhatsApp Cloud** — pendiente de teléfono físico
- **Limpiar `deploy/docker-compose.{lab,prod,base,ollama,whatsapp,telegram,mcp-server}.yml`** y `scripts/setup-ollama.sh` (legacy del modelo lab/prod, ya no se usan; el activo es `docker-compose.yml` + `docker-compose.override.yml`)
- **Quitar `version: '3.8'`** del `docker-compose.yml` si aparece (obsoleto en Compose v2)
