# telegram-peers-photos-403 (INFRA-1831)

- Antes: `GET /api/v1/peers/:id/photos` (http.telegram-connector.peers-photos.v1) solo devolvía las fotos del álbum de mtcute `getProfilePhotos`, saltaba los avatares animados y respondía 404 cuando no quedaba ninguna descarga; el bot Sauvage contaba ese 404 como dudoso «sin fotos visibles».
- Ahora: los avatares animados se descargan por su jpeg estático (nunca el mp4), si el álbum no da foto descargable se devuelve el avatar actual (peers-photo.v1) y un rechazo por privacidad de Telegram (`USER_PRIVACY_RESTRICTED`) responde 403 `{error: 'Photos not visible (privacy)'}`, que la pasada registra como `no_auditar` con texto «fotos de perfil no visibles por privacidad (403)». El 404 queda para «sin foto visible».
- Quién se mueve: solo `sauvage-verificacion`, que ya consumía la ruta; los dudosos por 404 bajan y los casos privados dejan de contarse como «sin fotos visibles».
- Decidido en: INFRA-1831 `00-spec.md` (criterios 2 y 3).
