# Bot de verificación facial del grupo Sauvage (INFRA-745 + INFRA-746 · INFRA-125 · INFRA-1756)

Cada día, a las 06:30 (Europe/Madrid), una sesión de opencode recorre a todos
los miembros del grupo Sauvage verificado (`-1003365295248`), decide con visión
si muestran la cara en su foto de perfil y deja un informe a Dani como artifact
HTML privado: el enlace va solo a su DM con el bot `professional`. La parte B —aviso por DM, alta de candidatos,
seguimiento y readmisión (INFRA-746; desde INFRA-1756 la expulsión solo ocurre
cuando Dani confirma al candidato)— se ejecuta en la misma pasada **detrás de
`SAUVAGE_MODERATION`, que nace `off`**: con la bandera off el bot no escribe a
ningún miembro ni expulsa a nadie; solo informa.

## Cómo se ejecuta

- Planificador: CronJob `sauvage-verificacion-diaria` (ns `whatsapp-mcp`,
  etiqueta `app=sauvage-verificacion`), GitOps desde `k8s/base/sauvage-verificacion.yaml`.
- El job lanza opencode 2 headless (`opencode run --standalone`: servidor privado que
  muere con el run; SKIRM-886) con `local-flash-uncensored` (sigue al perfil
  de cómputo: qwen38 en `llm-tp`, DeepSeek en `llm-ds`; DGX-2328) vía
  LiteLLM (`OPENAI_API_KEY` del pod = clave virtual `socialmedia`, item
  1Password `litellm` campo `SOCIALMEDIA_KEY`). El prompt está en el ConfigMap
  `sauvage-verificacion-prompt`.
- El agente ejecuta los scripts versionados de `sauvage-verificacion/src/`:
  `main-pasada.ts` (barrido + fotos + veredictos), `veredicto.ts` (re-decisión
  de dudosos por la propia sesión), `main-informe.ts` (informe a Dani) y
  `main-moderacion.ts` (parte B, INFRA-746; inerte con `SAUVAGE_MODERATION=off`).
- Con Telegram solo habla por las rutas HTTP del conector: barrido
  `GET /api/v1/chats/:id/participants` y fotos `GET /api/v1/peers/:id/photos?limit=5`
  (INFRA-1655: se prueban en orden, la actual primero, hasta la primera `cara`;
  la cara puede estar en cualquier foto del perfil) por `professional`; informe
  `POST /api/v1/messages/:chatId` por `professional` (el enlace del informe al
  DM de Dani). Todo firmado con
  `CONNECTOR_SHARED_SECRET`. El bot no abre clientes MTProto
  (lo afirma `sauvage-verificacion/src/sin-mtproto.test.ts`).
- Estado: Postgres `whatsappmcp`, tablas `savage_verdicts` / `savage_actions`
  (migración 042, la aplica el Job PreSync `whatsapp-mcp-migrate`). Cada pasada
  arranca con `estado cargado: N veredictos previos`; si un job muere a mitad,
  la siguiente no empieza de cero (no re-audita a quien ya auditó hoy).
  `savage_actions` es el registro de la moderación (`dm`, `candidato`,
  `decision`, `ban`, `unban`, `add`, `link`, `confirmado`, `omitido`,
  `cancelacion`) y la fuente de C3/C4/C7. `candidato` (motivo y fecha) lo
  escribe la pasada; `decision` (confirmed=true/false) la mesa Sauvage tras
  preguntar a Dani (INFRA-1756).
- Evidencia de C1 (cada pasada en su propia sesión): la pasada lee el `ses_`
  que opencode 2 exporta en `OPENCODE_SESSION_ID` y deja una fila en
  `savage_pasadas` (cuenta, `sesion_id`, `pasada_at`; migración 044). El `ses_` del log del pod se lo lleva
  `savage-pod-reaper` a las 2 h del éxito — la fila de la BD es la prueba estable;
  el grep de logs (`pasada-sesion ses=`) sigue valiendo solo el mismo día.
- Veredictos: `cara | sin_cara | dudoso | no_auditar`. El miembro cumple si
  CUALQUIER foto visible muestra la cara (INFRA-1655); si ninguna la da vale el
  veredicto de la principal. INFRA-1950: si el
  bot recibe 404 (sin ninguna foto visible para su cuenta) o un fallo de
  descarga, la pasada y la re-auditoría reintentan por el conector
  **personal**: primero por `@username` (mtcute lo resuelve con
  `contacts.resolveUsername`) y después por id, listando antes una vez los
  participantes del grupo para que ese conector tenga los peers en caché (sin
  eso responde 502). Si ninguna cuenta da foto = `no_auditar` con lo que
  contestó cada una (`bot: …; personal: …`), nunca `dudoso`. Un 403 de
  privacidad del bot (INFRA-1831), un 504 de la descarga (corte del plazo del
  conector), un error del modelo o una salida no parseable = `no_auditar`,
  **nunca** `sin_cara`. La ruta incluye los avatares animados por su jpeg
  estático y, si el álbum no da foto descargable, cae al avatar actual (lo que
  daba `peers-photo.v1`). El log dice `fotos respaldo personal ID= via=` o
  `respaldo personal sin fotos ID= via=: <causa>`. Un 429
  (FLOOD_WAIT de Telegram) se espera lo que dice su `retryAfter` y se repite la
  descarga (SKIRM-890), con 15 min de espera en total por ejecución; el que no
  cabe queda `no_auditar` (`descarga de fallo (status=429)`). El
  texto bruto de cada veredicto queda en `savage_verdicts.raw_text` (marca qué
  foto decidió, p. ej. `foto 2/2:`). La llamada de visión va sin razonamiento
  (`reasoning_effort: none`, SKIRM-887): con el pensamiento por defecto el modelo
  gastaba los 200 tokens de la respuesta razonando y no daba veredicto.

## Moderación: activación y pausa (INFRA-746)

La parte B vive detrás de `SAUVAGE_MODERATION` (fail-closed, patrón
`ENABLE_OUTBOUND`): **cualquier valor que no sea exactamente `on` no toca a
nadie** — `main-moderacion.ts` loggea `moderacion off: ninguna accion` y
termina sin abrir el conector. En `k8s/base` la bandera sale `off`; no hay
nada que apagar en base.

Con `on`, cada pasada, después del informe:

1. **Aviso y candidatos (C3, INFRA-1756)**: la pasada **no expulsa por sí
   sola**. A cada miembro con veredicto actual `sin_cara` que siga dentro se le
   envía la guía (`/sauvage-prompt/guia-dm.md`, ConfigMap
   `sauvage-verificacion-prompt`) por DM de la cuenta `professional`, con el
   vídeo explicativo como media nueva (`SAUVAGE_GUIA_VIDEO_URL`; el grupo tiene
   `CHAT_FORWARDS_RESTRICTED`, así que nunca se reenvía tal cual), y queda
   registrado como **candidato** (`candidato ID=... motivo=sin_cara`; fila
   `candidato` en `savage_actions` con motivo y fecha). El perfil sigue dentro.
   Cada `ban ID=` va precedido de su `dm ID=`; una guía por usuario mientras no
   cumpla. `dudoso` y `no_auditar` **nunca** se expulsan. El fallo de un miembro
   no silencia a los demás (INFRA-1561): cada miembro se procesa aislado, el
   aviso enviado sin expulsión queda registrado como `pendiente` y la pasada
   siguiente lo cierra (lo cierra como `cumplido` si ya cumple). El informe a
   Dani lleva el recuento `moderacion (candidatos=… avisados=… expulsados=…)`
   con los candidatos sin acción listados y la **sección `candidatos`** con
   user_id y motivo de cada uno, para que la mesa Sauvage pregunte a Dani.

   **Decisión de Dani (mesa Sauvage)**: se registra como fila `decision` tras
   el último `candidato` (igual que la cancelación de C7, por SQL contra la BD
   `whatsappmcp`):

   ```sql
   -- confirmar (expulsión en la siguiente pasada):
   INSERT INTO savage_actions (user_id, action, confirmed, motivo)
   VALUES ('<id>', 'decision', true, 'dani');
   -- rechazar (deja de ser candidato, no se expulsa):
   INSERT INTO savage_actions (user_id, action, confirmed, motivo)
   VALUES ('<id>', 'decision', false, 'dani');
   ```

   Con la confirmación registrada, la siguiente pasada expulsa con
   `POST /api/v1/chats/:id/ban` (sin reenviar la guía); con el rechazo, el
   miembro sale de la sección de candidatos y no se expulsa ni se re-registra
   mientras siga el incumplimiento (si cumple y vuelve a incumplir, la pasada
   siguiente lo vuelve a proponer). Una `decision` sin candidato detrás no
   expulsa a nadie.
2. **Seguimiento y readmisión (C4)**: los expulsados se re-auditan cada pasada
   (foto + visión). Si su veredicto pasa a `cara`: `POST /chats/:id/unban` →
   `POST /chats/:id/members`; si el add responde `missing` (la privacidad del
   objetivo lo bloquea) se exporta el enlace con `POST /chats/:id/invite-export`
   y se le manda por DM. La confirmación es **siempre** la lista de
   participantes (`GET /chats/:id/participants`), nunca el retorno del add:
   `confirmado ID=... true` solo si está en la lista.
3. **Anulación manual del dueño (C7)**: prevalece. Si el dueño desbanea o
   readmite a un expulsado a mano, la siguiente pasada emite
   `omitido ID=... motivo=anulacion_manual` y **nunca** repite el ban. Para
   cortarlo de forma explícita y permanente se registra la cancelación:

   ```sql
   INSERT INTO savage_actions (user_id, action, motivo)
   VALUES ('<id>', 'cancelacion', 'dueno');
   ```

   Quien tiene anulación manual tampoco cuenta como candidato en el informe
   (INFRA-1777): aunque su último veredicto siga `sin_cara`, no sale en
   `candidatos`, `avisados` ni `expulsados`.

**Activación** (paso del operador, tras verificar la cadena dm→ban sobre un
caso controlado): PR a `deploy/prod` que añade
`k8s/overlays/prod/patch-sauvage-moderacion-on.yaml` (patrón
`patch-social-pairing-on.yaml`) y lo referencia en `patches:` de
`k8s/overlays/prod/kustomization.yaml`:

```yaml
# patch-sauvage-moderacion-on.yaml
apiVersion: batch/v1
kind: CronJob
metadata: { name: sauvage-verificacion-diaria, namespace: whatsapp-mcp }
spec:
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: sauvage-verificacion
              env:
                - { name: SAUVAGE_MODERATION, value: "on" }
```

**Pausa de la moderación sin rebuild**: el mismo patch a `off` (o quitarlo del
`kustomization.yaml` del overlay) — es config, no imagen; ArgoCD lo aplica en
el siguiente sync. **Corte de emergencia inmediato, sin PR**:
`EMERGENCY_DISABLE_SENDING=true` en el Secret del conector — las tres rutas
nuevas (`chats-ban.v1`, `chats-unban.v1`, `chats-invite-export.v1`) y todos los
envíos responden 403 `disabled_sending` sin tocar Telegram. La pausa de la
pasada entera sigue siendo `suspend`.

Verificación de los criterios (comandos del 00-spec):

```bash
# C3: cada ban con su dm previo (un ID con ban y sin dm es un fallo)
kubectl -n whatsapp-mcp logs -l app=sauvage-verificacion --since=24h \
  | grep -oE '^(dm|ban) ID=[0-9]+' | sort | uniq -c
# C4: cadena de readmisión de un caso real
kubectl -n whatsapp-mcp logs -l app=sauvage-verificacion --since=168h \
  | grep -E '^(unban|add|link|confirmado) ID=<ID>'
# C7: tras una anulación manual, solo omitido motivo=anulacion_manual
kubectl -n whatsapp-mcp logs job/<pasada-siguiente> | grep 'ID=<ID_ANULADO>'
```

## Cómo se pausa

`suspend` es la pausa del operador, por GitOps (nunca `kubectl patch`):

```bash
# editar k8s/base/sauvage-verificacion.yaml -> suspend: true, PR a deploy/prod
```

ArgoCD aplica y el planificador deja de disparar. Los jobs ya terminados se
conservan 7 días (`ttlSecondsAfterFinished`). Reanudar: `suspend: false`.
Corte de emergencia de cualquier envío: `EMERGENCY_DISABLE_SENDING` en el
Secret del conector (el informe sale 403 y nada llega a Telegram).

## Cómo se cambia el criterio

El criterio de visión vive en `k8s/base/sauvage-verificacion/prompt-vision.md`
(ConfigMap de nombre estático, patrón `brain-windows-config`): un PR a
`deploy/prod` lo actualiza y la siguiente pasada lo lee sin rebuild ni
rearranque. El prompt de la pasada completa es
`k8s/base/sauvage-verificacion/prompt-pasada.md`, y el modelo y proveedor de
opencode, `k8s/base/sauvage-verificacion/opencode.json` (formato de opencode 2:
`providers`, `permissions`). Ese modelo declara `capabilities.input` con `image`:
sin eso opencode no le pasa al modelo las fotos que el agente lee con `read`
(SKIRM-885). `websearch: false` deja al agente sin búsqueda web, como con
opencode 1 (opencode 2 la trae activada). La guía del aviso
(`k8s/base/sauvage-verificacion/guia-dm.md`) está en el mismo ConfigMap: se
edita igual, sin rebuild. Cambiar el modelo de visión requiere además que la
clave `socialmedia` de LiteLLM tenga el alias alta (ver abajo).

## Destino del informe (INFRA-1827)

El informe diario es un **artifact HTML autocontenido** (con las fotos) que se
publica en privado en `https://artifacts.e-dani.com/<slug>` (bucket `artifacts`
de OVH, por el portero privado): `u/<slug>/.acl.json` primero y
`u/<slug>/index.html` después, con etiqueta `ttl=<days>` y regla de lifecycle
`ttl-<days>d` (7 días por defecto, `SAUVAGE_ARTIFACT_DAYS`). Usa la misma
credencial S3 del namespace (`socialmedia-s3-ovh`, item
`ovh-object-storage-s3`, la de ofimatica), así que el CronJob no necesita JWT
ni pasar por el AgentGateway. El acceso es solo de Dani (`me@e-dani.com`) y se
comparte desde `/<slug>/admin`.

Al chat privado de Dani (DM con @sauvageadminbot, target `33285833`)
`SAUVAGE_REPORT_DANI_CHAT_ID` — se manda **solo el enlace**, por el conector
`professional` (`POST /api/v1/messages/:chatId`). El grupo de admins
(`-1003863786655`) ya no recibe el informe: no hay ningún mensaje al grupo.
`SAUVAGE_REPORT_CHAT_ID` se retiró. Un fallo al publicar el artifact o al
enviar el DM se registra en el log del Job (`informe: publicacion del artifact
fallo ...` / `informe: envio al DM ... fallo ...` / `informe fallo: ...`) y la
pasada sale con error; si falla la publicación no se envía nada.

El artifact conserva todas las secciones: `incumplidores`, `reingresos`,
`pendientes` (fallos técnicos `no_auditar` con su causa, INFRA-1831),
`ambiguedades` (`dudoso` real, la foto existe y no permite decidir),
`moderacion` (candidatos/avisados/expulsados y candidatos sin acción) y
`candidatos` (con motivo y decisión pendiente o confirmada, INFRA-1756). Por
persona muestra:

- **nombre visible y @username** (`@usuario`), nunca el id numérico como
  identificador; los nombres salen de la lista de participantes del grupo;
- **la foto de perfil en cuestión** (la que motivó el veredicto: `foto i/n`
  de `savage_verdicts.raw_text`), embebida en el HTML como `data:image/jpeg`;
  se reutiliza la que guardó la pasada en `/tmp/sauvage-fotos` y, para quien
  no la tenga en disco (candidatos de días anteriores), se pide al conector
  con el mismo buscador de la pasada;
- **si se le ha enviado notificación, cuál y cuándo**: las acciones `dm`
  (guía por DM) y `link` (enlace de invitación por DM) de `savage_actions`;
- **si nos ha hablado**: mensajes `INBOUND` de Telegram de ese miembro
  (`messages`, `platform='telegram'`, `sender_wa_id` en forma `tg_<id>` o
  `professional:tg_<id>`), con recuento, último y hasta tres textos;
- **el motivo** del veredicto o de la ambigüedad (texto bruto guardado del
  modelo) y, en candidatos, el motivo y la decisión.

`@sauvageadminbot` (8425738595) sigue excluido (`EXCLUIDOS` en `estado.ts`):
la pasada no lo audita y su veredicto antiguo no lo hace incumplidor ni
candidato. El conector lo devuelve con `isBot: false`, así que la exclusión va
por id (INFRA-1777).

La cabecera lleva `total=<miembros> auditados=<veredictos de hoy>`. `total` es
el número de miembros que declara Telegram para el grupo (`total` del contrato
`chats-participants.v2`, con el bot incluido), no el número de veredictos: el
15-12 el informe salió antes de que terminara el barrido y dijo `total=230`
con 344 miembros. Si `auditados` queda por debajo de `total`, el barrido de ese
día no terminó. La lista de participantes se pagina hasta llegar a ese total:
una página corta no la corta. Si lo leído no cuadra con el total declarado, o
si no hay lista, la cabecera añade `· LECTURA INCOMPLETA (leidos=X de Y)` o
`(sin lista de participantes)` en vez de dar la cifra por buena (INFRA-1777).

## Release y pines (condición de vida del CronJob)

1. Fusionar el código a `deploy/prod`.
2. Despachar `release.yml` desde `deploy/prod` con `image_tag` explícito
   (norma de la casa: nunca sin `image_tag`).
3. En el PR de release, en el bloque `images:` de
   `k8s/overlays/prod/kustomization.yaml`: pin `tag@digest` de
   `whatsappmcp-sauvage-verificacion` **y** avance de `whatsappmcp-mcp-server`
   al build que lleve la migración 042 (es ese bloque, no `patch-image.yaml`,
   el que mueve el Job PreSync; sin el avance el CronJob muere con
   «relation savage_verdicts does not exist»).

## Alta del alias de visión (devops)

La clave `socialmedia` de LiteLLM debe tener el alias
`local-flash-uncensored` (item 1Password `litellm`, campo
`SOCIALMEDIA_KEY`). Sin él cada llamada de visión responde 403
`key_model_access_denied` y la pasada termina con todos los miembros en
`no_auditar` (nunca `sin_cara`: el fallo del modelo no es un incumplimiento).
Comprobación:

```bash
curl -s https://litellm.e-dani.com/v1/models -H "Authorization: Bearer $SOCIALMEDIA_KEY"
```

## Pruebas

```bash
pnpm --filter ./sauvage-verificacion test   # 79 casos: veredicto, informe/artifact, estado, firma, sin-MTProto y moderacion (C3/C4/C7)
pnpm --filter ./connectors/telegram test    # rutas de moderacion: 400 antes del gate, 403 disabled_sending, quirks de mtcute
```
