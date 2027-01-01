# INFRA-2497 — web de Sauvage para admins (una imagen, dos procesos: server.mjs
# y worker.mjs). Base node:22-alpine fijada por digest como el resto de la casa.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
ENV NODE_ENV=production TZ=Europe/Madrid
WORKDIR /app
# CVE-2026-124709 (openssl) y CVE-2026-140044 (busybox): mismo upgrade que apps/whatsapp.
# hadolint ignore=DL3018
RUN apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh ssl_client
COPY package.json package-lock.json ./
# El npm que trae la base arrastra HIGHs arreglables; en runtime no se usa.
RUN npm ci --omit=dev && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY server.mjs worker.mjs ./
COPY lib ./lib
COPY public ./public
COPY icons ./icons
# DL3066: USER numérico (el usuario node de la base es 1000:1000).
USER 1000:1000
EXPOSE 3090
CMD ["node", "server.mjs"]
