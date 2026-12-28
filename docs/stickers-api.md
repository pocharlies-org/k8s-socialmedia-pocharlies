# Packs de stickers en los conectores (INFRA-2226)

Rutas bajo `/api/v1` de cada conector, con la firma HMAC de siempre (`x-connector-signature` /
`x-connector-timestamp`; en `GET` y `DELETE` sin cuerpo se firma `{}`).

## Qué permite cada plataforma

| Acción | Telegram | WhatsApp |
|---|---|---|
| Listar packs instalados | sí | no (`supported: false`) |
| Ver los stickers de un pack | sí (instalado o no) | no |
| Instalar / desinstalar un pack | sí | no |
| Crear o editar packs propios | no expuesto | no |
| Recientes | los saca la consola de los mensajes guardados | igual |

WhatsApp: un dispositivo vinculado (Baileys 7.0.0-rc13) no tiene llamada para listar ni
administrar packs. Las rutas de lista, detalle e instalación existen para que la app distinga
«no soportado» de un 404; las de portada y ficheros no existen en WhatsApp.

## Rutas

| Método y ruta | Respuesta |
|---|---|
| `GET /stickers/packs` | `{platform, supported, packs: [Pack]}` (WhatsApp añade `reason` y `packs: []`) |
| `GET /stickers/packs/:id` | `Pack` + `stickers: [{id, emoji, mimeType, width, height, thumbnailId}]` |
| `GET /stickers/packs/:id/icon` | bytes de la portada |
| `GET /stickers/files/:fileId` | bytes del sticker o miniatura (`id` / `thumbnailId`) |
| `POST /stickers/packs/:id/install` | `{id, installed: true}` |
| `DELETE /stickers/packs/:id/install` | `{id, installed: false}` |

`Pack` = `{id, title, count, type, installed, archived, official}`; `id` es el nombre corto del pack
(el de `t.me/addstickers/<id>`).

El `Content-Type` de los bytes dice cómo pintarlos: `image/webp` o `image/jpeg` (imagen fija),
`application/x-tgsticker` (Lottie en gzip), `video/webm` (vídeo).

**Enviar un sticker de un pack:** `POST /messages/media/send` con
`{chatId, filePath: <sticker.id>, sticker: true}`. El id caduca con la referencia de Telegram: se
usa el de una lectura reciente del pack.

## Errores (`{error, failureClass}`)

| Estado | `failureClass` | Cuándo |
|---|---|---|
| 400 | `invalid_request` | id de pack o de sticker mal formado |
| 403 | `disabled_sending` | instalar o desinstalar con el envío apagado |
| 404 | `not_found` | pack inexistente o vacío |
| 501 | `unsupported` | WhatsApp |
| 503 | — | conector sin conexión |

Otros errores de Telegram (p. ej. `FLOOD_WAIT`) siguen el mismo mapa que la moderación.

## GIF (Giphy / Tenor)

La búsqueda de GIF vive en `dgx-messages`, que lee `GIPHY_API_KEY` o `TENOR_API_KEY`. La clave es un
secreto: va en 1Password y llega por ExternalSecret, nunca en git.
