# Web de Sauvage para los admins (INFRA-2497)

Aplicación `apps/sauvage-admin` (Node 22 ESM + `pg`, sin framework). Sirve en
`https://sauvage-admin.e-dani.com` la entrada con Telegram y, en la historia 1,
las pantallas **Hoy**, **Personas** (el repaso de verificados y las personas
sin foto / sin presentación) y **Baneados** (INFRA-2500: quién fue expulsado de
los dos grupos, quién lo echó y cuándo, motivo guardado o suposición de la IA).
Decisiones (INFRA-2502) y problemas de los dos grupos (INFRA-2501) ya están;
las historias siguientes añaden Preguntar (INFRA-2503) y privacidad/acabado
(INFRA-2504).

## Dos procesos, una imagen

| Deployment | Puerto | Qué hace | Secretos |
|---|---|---|---|
| `sauvage-admin` (web) | 3090 | Lo único expuesto a internet (`sauvage-admin.e-dani.com`). Sirve HTML; habla con Postgres y con el worker. | `DB_PASSWORD`, `SAUVAGE_INTERNAL_TOKEN` |
| `sauvage-admin-worker` (interno) | 3092 | Sin entrada desde internet. Verifica la firma del `initData` de la Mini App, consulta `getChatAdministrators` en vivo, refresca los miembros del verificado, pone y quita el botón de menú `web_app` por chat privado (`setChatMenuButton`), baja fotos por los conectores, refresca la instantánea de baneados de los dos grupos y deduce el motivo con LiteLLM cuando no hay motivo guardado. | `DB_PASSWORD`, `SAUVAGE_INTERNAL_TOKEN`, `TELEGRAM_BOT_TOKEN` (bot @SauvagePunisherBot), `CONNECTOR_SHARED_SECRET`, `OPENAI_API_KEY` |

Red (NetworkPolicy, `k8s/base/sauvage-admin.yaml` + exclusión en
`whatsapp-mcp-allow-same-namespace`):

- Web: entra solo desde `traefik-edge` (y kubelet para las probes). Su salida
  es solo DNS, Postgres y el worker: **no llega a los conectores ni a internet**.
- Worker: entra solo la web (y kubelet). Su salida es DNS, Postgres, los dos
  conectores de Telegram (3002), LiteLLM (`litellm:4000`) y HTTPS a internet
  (solo `api.telegram.org`).

La web no lleva `CONNECTOR_SHARED_SECRET` ni `TELEGRAM_BOT_TOKEN`.

## Baneados (historia 2, INFRA-2500)

Rutas con sesión: `GET /baneados` (lista de expulsados de los dos grupos, con
búsqueda `?q` por nombre o @usuario, quién lo echó y el día) y
`GET /baneados?ver=<id>` (ficha: quién lo echó y cuándo por grupo, motivo
guardado o «Motivo no guardado» + suposición de la IA de LiteLLM, últimos
mensajes con enlace `https://t.me/c/<canal>/<tema>/<id>`).

El worker refresca la instantánea cada `SAUVAGE_BANNED_REFRESH_HOURS` (24 por
defecto; ≤0 lo apaga) con `GET /chats/:id/banned` (`chats-banned.v2`, pagina
por `count`, conector `professional` y si no `personal`) de los dos grupos y la
guarda en `sauvage_banned_snapshot`. La deducción de motivo usa LiteLLM local:
`LITELLM_BASE_URL` (por defecto
`http://litellm.litellm.svc.cluster.local:4000/v1`), `SAUVAGE_BANNED_MODEL`
(por defecto `local-flash-uncensored`) y `OPENAI_API_KEY` (solo en el worker;
egress de su NetworkPolicy limitado a `ns litellm:4000`). Si falla el modelo,
la web enseña igualmente la ficha sin suposición.

**Orden de despliegue**: las migraciones `063_sauvage_baneados.sql`,
`065_sauvage_decisiones.sql`, `066_sauvage_problemas.sql` y
`067_sauvage_messages_once.sql` viajan dentro de la
imagen `whatsappmcp-mcp-server` (las aplica el Job PreSync
`whatsapp-mcp-migrate`; la 064 es de MSG-65). Hay que fijar antes (o a la vez)
el pin de `whatsappmcp-mcp-server` con las migraciones nuevas y después el de
`whatsappmcp-sauvage-admin`; si la web llega antes de la 063, `/baneados` da
500, antes de la 065 fallan las decisiones, antes de la 066 el repaso de
problemas falla en blando (Hoy dice que no se hizo) y antes de la 067 fallan
el resumen de ayer, el repaso y los últimos mensajes de la ficha (vista
`sauvage_messages_once`). Para el `/invite-create`
de S4, el pin de `whatsappmcp-telegram-connector` (y professional) va antes que
la web.

**Fotos**: el worker baja la foto con el mismo camino que la pasada
(`professional` por id; si no, `personal` por @usuario y luego por id tras
calentar la lista de participantes). Las peticiones van en una cola espaciada
(`SAUVAGE_PHOTO_MIN_INTERVAL_MS`, 500 por defecto) con reintento ante corte de
red o 5xx y espera corta de un 429. La foto se guarda en memoria del worker
(`SAUVAGE_PHOTO_CACHE_TTL_MINUTES`, 1440 por defecto, 16 MiB/500 entradas) y
se tira cuando la pasada diaria es más nueva o la persona sale del grupo. La
web solo devuelve 404 si ambas cuentas dicen 404; un fallo es 502/403. Las
páginas piden cada foto solo cuando entra en pantalla (IntersectionObserver):
una lista de 200 no lanza 200 peticiones. Nunca se ve el icono roto: un 404
confirmado enseña las iniciales en el hueco; cualquier otro fallo (502/503/403
o red caída) enseña un icono neutro y «No se ha podido cargar la foto» a 16 px
en la fila o tarjeta, y en la ficha. La foto de un baneado de la última
instantánea también se sirve aunque ya no esté en el grupo.

## Problemas de los dos grupos (historia 3, INFRA-2501)

El worker hace un repaso diario de los mensajes de texto del tema general
(`topic_id` nulo) de ayer (00:00–24:00 Europe/Madrid, por `wa_timestamp`) de
los dos grupos y los clasifica con el modelo local por LiteLLM
(`SAUVAGE_PROBLEMS_MODEL`, por defecto `local-flash-uncensored`;
`LITELLM_BASE_URL` y `OPENAI_API_KEY` del worker) con el prompt versionado
`v4` (`apps/sauvage-admin/lib/problems.mjs`). Normas de Dani: hablar de sexo
no es problema; sí lo son insultar o molestar (`insulto_acoso`), publicidad
(`publicidad`), spam (`spam`), otros locales o competencia (`competencia`) y,
en verificados, pedir privado sin permiso cuando alguien se queja
(`privado_sin_permiso`); el resto, `otro`. Los dudosos se guardan como
`dudoso` (señal concreta pero insegura) y la web los pliega como «Para revisar». Excluye admins (lista viva
de `getChatAdministrators` de cada grupo más Luca/Dani), bots, comandos (`/…`)
y mensajes que solo son un enlace interno del propio grupo o de Sauvage.
El repaso corre sobre `sauvage_messages_once` (067): una fila por mensaje de
Telegram y grupo (la clave es grupo + `telegram_message_id`, no `wa_message_id`,
que cambia con la cuenta). Los dos grupos están en las cuentas personal y
professional; se prefiere la fila de professional. Así cada mensaje cuenta una
vez también en el «Resumen de ayer» y en los últimos mensajes de la ficha.

El repaso arranca solo cuando en Madrid pasan de las `SAUVAGE_PROBLEMS_RUN_HOUR`
(0) y 20 minutos, y no repite un día ya hecho; también se puede lanzar a mano
con `POST /internal/problems/run {day?, auto?}` (protegido por
`SAUVAGE_INTERNAL_TOKEN`). Cada ejecución queda en `sauvage_problem_runs`
(estado `ok`/`partial`/`error`, modelo, versión, contadores, error) y los
hallazgos en `sauvage_problem_findings` (día, grupo, mensaje y autor, tipo,
motivo, modelo y versión; únicos por día+grupo+mensaje+tipo). Si el modelo
falla, el día queda `error` o `partial` y Hoy lo dice; sin la 066, falla en
blando. Cada lote espera hasta 180 s (`callProblemsModel`) y hay hasta 3
pasadas: la primera intenta todos los lotes y las siguientes solo reintentan
los que fallan. Topes: `SAUVAGE_PROBLEMS_MAX_MESSAGES` (600 por grupo; si se
corta, el repaso queda `partial`), `SAUVAGE_PROBLEMS_BATCH_SIZE` (10 en
`k8s/base/sauvage-admin.yaml`), `SAUVAGE_PROBLEMS_ENABLED` (por defecto sí).

**Acabado móvil (S6, arreglos tras la prueba de `bot:qa-movil`)**:
- **Barra y zona segura**: `html,body` a `100dvh` (alto real de la pantalla en Safari/Telegram) y `padding-bottom` con `env(safe-area-inset-bottom)`; las pantallas de confirmar (avisar, echar, dejar volver, se quedan todos) no llevan barra de pestañas (`layout({nav:false})`).
- **Letra grande del teléfono**: las letras de `tokens.css` y de los CSS van en `rem`; `html{font-size:100%;font:-apple-system-body}` (Dynamic Type en iOS también dentro de Telegram; escala del navegador en Android). Probado a 200 % y 300 % a 360 px sin desbordes.
- **«Se queda»** sigue siendo un toque, pero el aviso «Hecho» trae **Deshacer** (la misma acción que antes se llamaba «Cambiar»), que devuelve a la persona a Hoy.
- **Lo malo de ayer, arriba**: debajo del título de Hoy, si hubo problemas claros, una línea que se toca («Ayer hubo 1 problema en Sauvage Club. Ver») lleva al bloque `#problemas-ayer`; los dudosos siguen plegados. Las horas de los mensajes llevan fecha y el sello dice «La IA lo revisó el 2 de enero a las 01:30».
- **«Ver el mensaje»**: enlace `t.me/c/<grupo>/<tema>/<mensaje>` (o sin tema). Dentro de la Mini App se abre con `Telegram.WebApp.openTelegramLink` (y `openLink` si falta), no en un navegador aparte.
- **Textos**: «No escribió su presentación» (motivo de echar por presentación) y «Sí, dejar volver» en la confirmación.

**Aviso diario a Luca**: preparado y apagado. Con
`SAUVAGE_PROBLEMS_NOTIFY_LUCA=true` (ausente o false = no envía) el worker
manda un único mensaje al chat `SAUVAGE_PROBLEMS_LUCA_CHAT_ID` (por defecto
670221471) por el conector de Telegram con el resumen de problemas de ayer; si
el envío falla, se registra y no bloquea el repaso. En producción no se envía
nada hasta que el operador lo pida.

En **Hoy** aparece el bloque «Problemas de ayer» con la hora del repaso y la
línea «Lo revisa una IA y se le puede escapar alguno.»: el
título de Hoy y el bloque cuentan solo los **problemas claros** (`problema`),
por grupo (Sauvage Club / Verificados), cada uno con su tipo en palabras
llanas, motivo, autor, mensaje y enlace al original (`https://t.me/c/…`). Los
**dudosos** van plegados al final en una sola línea («N mensajes dudosos.
Ver»), sin cambiar el título, y dentro como «Para revisar». Si solo hay
dudosos, dice «Ayer no hubo problemas claros»; si no hay nada, lo dice; si
el repaso falló o si aún no se hizo, lo dice.

## Base de datos: rol propio `sauvage_admin`

`messages` tiene también los mensajes personales de Dani: la web **no** usa el
rol `whatsappmcp`. La migración `062_sauvage_admin.sql` crea:

- vistas filtradas: `sauvage_messages` (solo los dos grupos de Sauvage:
  verificado `-1003365295248` y abierto `-1003672565710`), `sauvage_verdicts`,
  `sauvage_latest_verdicts`, `sauvage_actions`, `sauvage_pasadas`,
  `sauvage_moderation_audit`;
- tablas propias: `sauvage_admin_sessions`, `sauvage_admin_access_log`,
  `sauvage_admin_audit`, `sauvage_admin_settings`, `sauvage_members_cache`,
  `sauvage_admin_exemptions`.
- la migración `063_sauvage_baneados.sql` (S2) añade `sauvage_banned_snapshot`
  (instantánea diaria de baneados de los dos grupos), con `SELECT`, `INSERT` y
  `DELETE` para el mismo rol si ya existe.
- la `066_sauvage_problemas.sql` (S3) añade `sauvage_problem_runs` y
  `sauvage_problem_findings`, con `SELECT`, `INSERT`, `UPDATE` y `DELETE` y su
  secuencia para el mismo rol si ya existe.
- la `067_sauvage_messages_once.sql` (S3) añade la vista `sauvage_messages_once`
  (una fila por mensaje de Telegram y grupo; `DISTINCT ON` por
  `split_part(conversation_id, 'tg_', 2)` y `telegram_message_id`, prefiriendo
  la cuenta professional), con `SELECT` para el mismo rol si ya existe.

El rol `sauvage_admin` **no lo crea la migración** (el rol de migraciones no
tiene CREATEROLE). Lo crea el operador/security-local una vez, con una
contraseña aleatoria alfanumérica (sin caracteres que haya que escapar en la
URL) que va en el item 1Password `sauvage-admin` como `DB_PASSWORD`.

Orden: primero se crea el rol (y solo `CONNECT`/`USAGE`); después se aplica la
migración 062, cuyo bloque `DO` concede las vistas, tablas y secuencias si el
rol ya existe. Si la 062 se aplicó antes de crear el rol, repite los `GRANT`
de abajo después (son idempotentes).

```sql
-- Como postgres en la base whatsappmcp, ANTES de la migración 062:
CREATE ROLE sauvage_admin LOGIN PASSWORD '<DB_PASSWORD>';
GRANT CONNECT ON DATABASE whatsappmcp TO sauvage_admin;
GRANT USAGE ON SCHEMA public TO sauvage_admin;
```

Si la 062 ya estaba aplicada (o para repetir los permisos), como postgres:

```sql
GRANT SELECT ON
  sauvage_messages, sauvage_messages_once, sauvage_verdicts, sauvage_latest_verdicts,
  sauvage_actions, sauvage_pasadas, sauvage_moderation_audit
TO sauvage_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  sauvage_admin_sessions, sauvage_admin_access_log, sauvage_admin_audit,
  sauvage_admin_settings, sauvage_members_cache, sauvage_admin_exemptions
TO sauvage_admin;
GRANT SELECT, INSERT, DELETE ON sauvage_banned_snapshot TO sauvage_admin;
GRANT USAGE, SELECT ON SEQUENCE
  sauvage_admin_access_log_id_seq, sauvage_admin_audit_id_seq
TO sauvage_admin;
-- Si la 065 ya estaba aplicada (o para repetir sus permisos):
GRANT SELECT, INSERT, UPDATE ON sauvage_admin_decisions TO sauvage_admin;
GRANT USAGE, SELECT ON SEQUENCE sauvage_admin_decisions_id_seq TO sauvage_admin;
-- Si la 066 ya estaba aplicada (o para repetir sus permisos):
GRANT SELECT, INSERT, UPDATE, DELETE ON sauvage_problem_runs, sauvage_problem_findings TO sauvage_admin;
GRANT USAGE, SELECT ON SEQUENCE sauvage_problem_findings_id_seq TO sauvage_admin;
GRANT EXECUTE ON FUNCTION
  sauvage_admin_add_savage_action(text, text, boolean, text),
  sauvage_admin_moderation_open(text, text, text, text, text),
  sauvage_admin_moderation_close(bigint, text, text)
TO sauvage_admin;
```

El rol no recibe permisos sobre `messages`,
`savage_verdicts` ni `savage_actions` directas: solo sobre las vistas y sus
tablas propias. La prueba automática es
`apps/sauvage-admin/test/migration-role.test.mjs` (corre en CI con un Postgres
desechable): con ese rol, `SELECT FROM messages` da `permission denied` y
`sauvage_messages` solo devuelve los dos grupos.

## Secretos (1Password)

Item **`sauvage-admin`** (lo crea `security-local`; no se enseña ni se copia):

| Campo | Qué es |
|---|---|
| `DB_PASSWORD` | contraseña del rol `sauvage_admin` (alfanumérica, ≥ 32) |
| `SAUVAGE_INTERNAL_TOKEN` | token aleatorio ≥ 32 bytes (el código no arranca con menos de 32); autentica web → worker (`Authorization: Bearer`) |

El ExternalSecret `sauvage-admin-secrets` lee además `TELEGRAM_TOKEN` del item
`sauvage-bot` (el bot @SauvagePunisherBot) y el worker toma
`CONNECTOR_SHARED_SECRET` de `whatsapp-mcp-secrets` (existente).

## Entrada con Telegram

Solo hay **Mini App**; no hay Login Widget mientras el bot no tenga un dominio
propio (el dominio de @SauvagePunisherBot ya es `sauvage.e-dani.com`, el de otra
web, y no se toca). En móvil y en ordenador se entra igual: desde el chat
privado del bot, con el botón de menú.

- **Botón de menú por chat (`web_app`).** El proceso interno lo pone con
  `setChatMenuButton` **siempre con `chat_id`**, apuntando a
  `https://sauvage-admin.e-dani.com/` (`SAUVAGE_ADMIN_PUBLIC_URL`), y solo en
  el chat privado de quien puede entrar (con la lista de permitidos de prod,
  solo Dani; la lista manda también sobre Luca). Nunca usa el botón por defecto del bot, que
  lo vería cualquiera. Antes de ponerlo mira con `getChatMenuButton` el botón de
  ese chat y el del bot: si ese chat ya tiene otro botón propio que no es
  nuestro, **no lo pisa** y lo registra como conflicto; si la API dice «chat
  not found», esa persona tiene que abrir antes el bot y queda en `needsStart`.
  Cuando alguien deja de estar autorizado, se le devuelve el botón a
  `default` si el que tenía era el nuestro. Los chats gestionados se guardan en
  `sauvage_admin_settings` (`webapp_menu_chats`); no manda ningún mensaje.
- **Validación del `initData`.** Al cargar `/entrada` dentro de Telegram, la
  página manda el `initData` a `POST /auth/miniapp`; el worker valida la firma
  oficial de Telegram Mini Apps (`HMAC-SHA256("WebAppData", token del bot)`
  sobre las líneas ordenadas `clave=valor` sin `hash` ni `signature`), el
  `auth_date` reciente (máximo 1 h) y el usuario; después aplica quién puede
  entrar. Es la misma validación tanto desde el botón de menú en móvil como en
  Telegram de escritorio.
- **Fuera de Telegram** (`/entrada` sin `initData`): la pantalla dice «Ábrela
  desde Telegram» y lleva a `https://t.me/SauvagePunisherBot`; desde ese chat
  se pulsa el botón de abajo.
- **Quién entra:** si hay lista `SAUVAGE_ADMIN_ALLOWED_IDS`, **manda sobre
  todos, también sobre Luca** (`670221471`): solo entra quien esté en la lista
  y además sea administrador en vivo del grupo verificado
  (`getChatAdministrators` del bot, caché ≤ 45 s en el worker) o Luca. Hasta
  que el operador lo pida, en producción la lista es **solo Dani**
  (`33285833`), así que Luca no entra. Abrirlo a Luca o a otros admins es
  añadir su id a ese valor en `k8s/overlays/prod/patch-sauvage-admin.yaml`,
  sin tocar código. Con la lista vacía entran todos los admins del verificado
  más Luca.
- Si `SAUVAGE_ADMIN_ALLOWED_IDS` viene con un valor no vacío que no produce ningún id válido, no entra nadie (se registra el error al arrancar).
- Falla cerrado: si `getChatAdministrators` falla y la última respuesta válida
  tiene más de 10 minutos, no entra nadie (503). Cada petición con sesión
  revalida con el worker (que cachea ≤ 45 s): quien deja de ser admin pierde la
  sesión en la siguiente petición y se revoca; ve «No puedes entrar con esta
  cuenta… habla con Luca».
- Sesión: token aleatorio en cookie `__Host-sauvage_session` (Secure, HttpOnly,
  SameSite=Lax; en BD solo el sha256), 7 días por defecto
  (`SAUVAGE_ADMIN_SESSION_TTL_HOURS`). CSRF: campo derivado del token de sesión
  en todo POST de formulario.

### Botón de menú: cómo se comprueba

Tras cada refresco de miembros (cada `SAUVAGE_MEMBERS_REFRESH_MINUTES`, 15 min
en prod, y al arrancar), el worker llama a `getChatMenuButton` y
`setChatMenuButton` y devuelve el resumen en `menuButtons` de la respuesta de
`POST /internal/members/refresh` (`set`, `kept`, `reset`, `conflicts`,
`needsStart`, `defaultType`, `error`). El botón por defecto del bot no se toca.

## Rutas HTTP

Públicas (sin sesión): `GET /health`, `GET /robots.txt`,
`GET /estatico/*`, `GET /entrada`, `POST /auth/miniapp`. El antiguo Login
Widget (`GET|POST /auth/widget` y `telegram-widget.js`) se retiró: fuera de
Telegram, `/entrada` remite a `https://t.me/SauvagePunisherBot`.

Con sesión: `GET /hoy`, `GET /personas?filtro=todos|foto|presentacion|queda`,
`GET /personas/baseline` (solo última palabra: Luca o Dani),
`POST /personas/baseline` (confirmación «Se quedan todos los de ahora»; exime en
`sauvage_admin_exemptions` a los miembros actuales sin presentación y apunta
quién lo decidió en `sauvage_admin_audit` y `sauvage_admin_settings`),
`POST /decision/se-queda`, `GET|POST /decision/avisar`, `GET|POST /decision/echar`,
`GET|POST /decision/dejar-volver`, `POST /decision/que-siga-fuera` (historia 4; todas
piden CSRF, salvo el GET de confirmación), `POST /logout`, `GET /foto/:userId` (proxy al worker, solo para miembros de la lista del
grupo verificado, con lista blanca jpeg/png/webp detectada por bytes y CSP
`sandbox`; la foto no sale del cluster).

Identidad visual: el logo oficial de Sauvage (PNG blanco, de la web del club) sale en la cabecera y en `/entrada`, con el favicon del club; se sirven como estáticos (`/estatico/logo-sauvage.png`, `/estatico/favicon.png`). La paleta es la de la web en negro y rojo (`public/tokens.css`, generado de `tokens.json`): fondo `#09090A`, tarjetas `#171517`, texto crema `#F3EEE6`, apoyo `#C5BEB5`, botón principal y sitio donde estás rojo `#C0152F`, rojo suave `#3A1218` y un rojo claro `#F26B70` para enlaces y foco que se leen sobre negro. El nombre de los tokens (`--color-verde`, `--color-rojo`) se conserva para no tocar las piezas.

Límite en memoria por IP solo para lo anónimo: 60/min en `/entrada`, 30/min
en `/auth/miniapp` y 120/min en el resto sin cookie (antes de tocar la BD);
con sesión válida no hay límite (una lista larga de fotos lo agotaría). La IP
del registro sale de `X-Real-IP` (la fija Traefik en el edge), no de
`X-Forwarded-For`.

Worker (`Authorization: Bearer $SAUVAGE_INTERNAL_TOKEN`): `POST
/internal/verify-login` (solo `method: "miniapp"`), `POST
/internal/check-admin`, `POST /internal/members/refresh` (incluye el
`menuButtons` del botón de menú), `POST /internal/decisions/decide`, `POST /internal/problems/run` (repaso diario de problemas; `{day?, auto?}`),
`GET /internal/photo/:userId`. `GET /health` libre.

## Qué enseña la historia 1

- **Hoy**: hora de la última pasada (`savage_pasadas`, cuenta `professional`);
  aviso ámbar si no es de hoy en Europe/Madrid («El repaso de hoy no se ha
  hecho»); tarjetas de las personas con último veredicto `sin_cara` que siguen
  en verificados y sin decisión de «se queda»/expulsión; una línea «N personas
  sin presentación» que lleva a Personas filtrado; si ya hay línea base,
  tarjetas solo para los nuevos sin presentación; resumen de ayer con el número
  de mensajes de cada grupo.
- **Personas**: miembros del verificado con foto (último veredicto), «Con
  presentación» / «No consta presentación» (tema 906 del verificado o tema 3
  del abierto, en cualquiera de las cuentas) y «Se queda porque lo dijo
  <quien>» (de `savage_actions`, única verdad de las decisiones de foto, y de la
  línea base de presentación). Filtros con contador. Botón «Se quedan todos los
  de ahora» solo para Luca o Dani, con página de confirmación.

## Decisiones (historia 4, INFRA-2502)

Nada sale ni se ejecuta sin que un admin toque el botón y lo confirme para esa
persona. La única acción que solo guarda es «Se quedan todos los de ahora».
La migración `065_sauvage_decisiones.sql` crea `sauvage_admin_decisions`
(quién, cuándo, a quién, acción, motivos, texto, grupos, resultado y error) y
tres funciones `SECURITY DEFINER` acotadas a los dos grupos de Sauvage para
que el rol `sauvage_admin` pueda escribir en `savage_actions` y en
`moderation_audit` (nunca acceso directo a las tablas crudas). Cada decisión
se registra también en `sauvage_admin_audit`.

- **Hoy** (`POST /decision/se-queda`, `GET/POST /decision/avisar`,
  `GET/POST /decision/echar`): tarjetas con «Se queda», «Avisar» y «Echar».
  «Se queda» guarda la excepción de foto en `savage_actions` (la única verdad
  de las decisiones de foto) y la de presentación en
  `sauvage_admin_exemptions`; no llama a Telegram y quita la tarjeta entera
  (con todos sus motivos) y baja el número del título. Se puede cambiar con
  «Deshacer» (aviso de resultado y Personas; acción `cambiar_se_queda`): quita
  la excepción/exención y devuelve la persona a Hoy, con permiso. «Avisar» enseña el
  texto exacto y editable antes de confirmar y lo manda por privado desde
  @sauvageadminbot; si no se entrega, dice «No se le ha podido avisar.» y no
  se marca como hecho. Una cuenta eliminada de Telegram no enseña «Avisar».
  «Echar» enseña qué va a pasar, pide un motivo de la lista
  («Sin foto o no se le ve la cara», …) y ofrece «Echar de los dos grupos» sin
  marcar. Tras «Avisar» la tarjeta se esconde 7 días y vuelve con «Se le
  avisó hace 7 días y sigue igual.»; no se avisa sola. Un «Echar» parcial deja
  la tarjeta en Hoy, dice en qué grupo sigue y la confirmación apunta al grupo
  que falta. Una «Se queda» de un admin que no sea Luca/Dani también se puede
  cambiar; el candado va en Personas y la atribución de la exención usa el
  actor real.
- **Baneados** (`GET/POST /decision/dejar-volver`,
  `POST /decision/que-siga-fuera`): la ficha ofrece «Dejar volver» y «Que
  siga fuera». «Dejar volver» explica antes de confirmar que quita el bloqueo
  pero no mete en el grupo ni avisa. El enlace no se crea ni se enseña antes
  de confirmar: tras quitar el bloqueo, el worker pide al conector professional
  `POST /api/v1/chats/:id/invite-create` (enlace secundario, de un solo uso y
  24 h; nunca el fijo del grupo) por cada grupo donde lo quitó y lo guarda en
  la decisión para que la ficha lo muestre copiable; la web no lo envía. Solo
  quita el bloqueo donde consta el baneo, con `moderation_audit` abierto antes
  y cerrado al aceptar el conector. Un resultado parcial dice en qué grupo
  puede volver y en cuál sigue fuera, conserva el enlace bueno y deja «Dejar
  volver» para el que falta; si la persona vuelve a ser expulsada después, la
  ficha muestra los botones otra vez (no «Ya puede volver»). «Que siga fuera»
  solo guarda el no. La ficha muestra el resultado.
- **Última palabra**: si la última decisión relevante es de Luca o Dani, otro
  admin no ve la tarjeta en Hoy y en Personas ve el candado («Lo decidió Luca.
  Solo Luca o Dani pueden cambiarlo.»); el worker rechaza la acción
  (`locked_last_word`). Luca y Dani sí pueden cambiarla. El candado también se
  aplica a las excepciones heredadas de `savage_actions`.
- **Sin dobles**: el worker toma un advisory lock de Postgres por persona y
  acción; dos clics, una recarga o dos admins a la vez se serializan y el
  segundo recibe la decisión del primero (`duplicate: true`) sin volver a
  llamar a Telegram. Un aviso no se repite dentro de los 7 días; un «dejar
  volver» ya hecho no repite unbans ni crea otro enlace aunque la instantánea
  siga vieja; un «echar» parcial reintenta solo el grupo pendiente.
- **Rutas internas del worker** (`POST /internal/problems/run` y `POST /internal/decisions/decide`, con
  `SAUVAGE_INTERNAL_TOKEN`): la web solo manda la petición después del POST
  confirmado; el worker valida permiso, candado, destinatario y campos antes
  de tocar Telegram.

## Pruebas

```bash
cd apps/sauvage-admin && npm ci && npm test
```

En CI, el job `sauvage-admin` de `.github/workflows/ci.yml` levanta un Postgres
desechable y pasa las pruebas unitarias y la del rol. En local:

```bash
MIGRATION_TEST_ADMIN_DSN=postgresql://postgres@127.0.0.1:5432/sauvage_admin_test npm test
```

Nunca apuntes `MIGRATION_TEST_ADMIN_DSN` a producción (la prueba crea el rol y
tablas).

## Despliegue

1. `security-local` crea el item 1Password `sauvage-admin` (`DB_PASSWORD`,
   `SAUVAGE_INTERNAL_TOKEN`) y el rol `sauvage_admin` (LOGIN) con `CONNECT` y
   `USAGE` en la base `whatsappmcp`. Los `GRANT` sobre vistas y tablas propias
   los concede el bloque `DO` de la migración 062 al aplicarse (si el rol es
   anterior; ver arriba). El item `sauvage-bot` ya tiene `TELEGRAM_TOKEN`
   (comprobado: ExternalSecret `sauvage-bot-runtime` en `SecretSynced`).
2. Se fusiona la PR de la historia y se despacha `Release Production` con un
   `image_tag` nuevo (norma del tronco): construye
   `harbor.e-dani.com/homelab/whatsappmcp-sauvage-admin:<tag>` y la migración
   062 la aplica el Job PreSync `whatsapp-mcp-migrate` (va con la imagen de
   mcp-server del mismo release). El overlay prod ya lleva la entrada `images:`
   de `whatsappmcp-sauvage-admin` con ese tag (sin digest hasta que exista la
   imagen); el PR siguiente fija `tag@digest`.
3. Comprobar en ArgoCD que `sauvage-admin` y `sauvage-admin-worker` quedan
   Ready, `ExternalSecret sauvage-admin-secrets` está `SecretSynced` y el
   resumen `menuButtons` del worker no tiene `conflicts` ni errores.
4. Ruta edge en `k8s-infra-pocharlies`:
   `networking/traefik-edge/sauvage-admin-public.yaml` (Service ExternalName a
   `sauvage-admin.whatsapp-mcp.svc.cluster.local:3090` e IngressRoute
   `sauvage-admin.e-dani.com`, external-dns proxied; sin middleware de auth,
   la autenticación es la de Telegram en la app).
5. El botón de menú lo pone solo el worker para el chat de la lista (en prod, solo Dani); si
   sale en `needsStart`, Dani tiene que abrir antes el chat con
   @SauvagePunisherBot y volver a abrirlo tras el siguiente refresco. No hay
   que tocar BotFather ni el dominio (`sauvage.e-dani.com` es de otra web).
   Prueba en vivo con la cuenta de Dani desde el botón del bot (móvil o
   Telegram de escritorio).

Rollback: revertir el fichero de la ruta edge y, si hace falta, llevar los dos
Deployments a `replicas: 0` por PR. Las vistas y tablas de la 062 son aditivas
y no tocan nada existente.

## Retención, borrado y privacidad (S6, INFRA-2504)

Criterio 11 de la épica: sin acceso público, sin indexar, con registro de accesos y borrado de lo antiguo; las fotos y los mensajes no salen del cluster.

**Qué se borra solo** (`lib/retention.mjs`, purga diaria en el worker: `POST /internal/retention/purge`, una vez por día de Madrid; también tras el refresco de baneados). Días configurables por env; `0` apaga la purga de esa tabla (`SAUVAGE_RETENTION_ENABLED=false` la apaga entera):

| Tabla | Plazo | Env |
|---|---|---|
| `sauvage_admin_access_log` (por `at`) | 90 días | `SAUVAGE_RETENTION_ACCESS_DAYS` |
| `sauvage_admin_sessions` caducadas (por `expires_at`) | 7 días | `SAUVAGE_RETENTION_SESSIONS_DAYS` |
| `sauvage_problem_runs` y `sauvage_problem_findings` (por `day`) | 365 días | `SAUVAGE_RETENTION_PROBLEMS_DAYS` |
| `sauvage_banned_snapshot` (por `snapshot_at`) | 90 días | `SAUVAGE_RETENTION_BANNED_DAYS` |

- **No se borran nunca solos**: `sauvage_admin_decisions` (los «se queda», los motivos, quién echó y quién decidió) ni `sauvage_admin_audit`.
- **Instantáneas de baneados**: se conserva siempre la última de cada grupo y todas las filas de quien siga baneado (quién le echó y cuándo). Si la instantánea del día no está fresca (falló, llegó vacía o trae menos del 80 % de personas que la anterior —se toma por incompleta, para no dar por readmitida a quien falta—), no se borra ninguna instantánea ese día; un grupo sin baneados tampoco trae filas, así que ese día la purga de baneados se salta y se reanuda cuando haya instantánea con filas en los dos grupos. Si falta la instantánea o alguna tabla falla, el día no se da por hecho y se reintenta (timer de 6 h o al refrescar baneados).
- **Solo tablas propias de la web**: nunca `messages`, `savage_verdicts`, `savage_actions` ni `moderation_audit`. El rol `sauvage_admin` no tiene `SELECT`, `INSERT`, `UPDATE` ni `DELETE` en ellas (lo prueba `test/migration-role.test.mjs`).
- Borrado por lotes (5000 filas por `ctid`) con tope de lotes; un fallo en una tabla no impide las demás y queda en el log (`retención …`).

**Permisos de punta a punta**: `sauvage_admin` solo lee las vistas filtradas por los dos grupos (`sauvage_messages`, `sauvage_messages_once`, `sauvage_verdicts`, `sauvage_latest_verdicts`, `sauvage_actions`, `sauvage_pasadas`, `sauvage_moderation_audit`) y escribe en sus tablas propias; leer otro chat o una tabla cruda da `permission denied` (prueba en `test/migration-role.test.mjs`, que corre con Postgres en CI). Las fotos viven en una caché en memoria del worker (≤ 16 MiB, 24 h) y el proxy de la web solo sirve jpeg/png/webp con `CSP sandbox`; los mensajes se leen de las vistas.

**Sin indexar**: `X-Robots-Tag: noindex, nofollow, noarchive, nosnippet` en todas las respuestas de la web y `<meta name="robots" content="noindex…">` en todas las páginas que se sirven completas (las de «no encontrado» llevan solo la cabecera), `robots.txt` con `Disallow: /`. Sin caché (`Cache-Control: no-store`).

**Prueba de usabilidad en móvil real (criterio 10)**: la hace `bot:qa-movil` sobre una copia estática de la web con datos inventados (sin Telegram y sin tocar producción). Guion: `docs/sauvage-admin-movil.md` (cinco tareas contadas como situaciones, sin las palabras de los botones: avisar a alguien, decir que alguien se queda, averiguar quién echó a una persona y por qué, dejar volver a alguien y ver qué problemas hubo ayer); la hoja de corrección va aparte, en `docs/sauvage-admin-movil-evaluacion.md`.

**Aviso diario a Luca**: preparado y apagado en producción (`SAUVAGE_PROBLEMS_NOTIFY_LUCA=false`; enviar exige encenderlo por GitOps). Con el aviso encendido manda un único mensaje al día por el conector con el resumen de los problemas claros y dudosos; un fallo se registra y no bloquea; relanzarlo el mismo día no lo repite (`notified_at`).

## Pendiente en historias siguientes

- S5 (`INFRA-2503`): preguntar a la IA (bot «Sauvage web»).
