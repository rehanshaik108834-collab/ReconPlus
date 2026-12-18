ARG RECONPLUS_IMAGE_TAG=local
FROM reconplus-tools:${RECONPLUS_IMAGE_TAG} AS console
USER root
WORKDIR /build
COPY package*.json ./
COPY apps/console/package.json apps/console/
RUN npm ci --ignore-scripts --no-fund --workspace @reconplus/console
COPY apps/console/ apps/console/
RUN npm run console:build

FROM reconplus-tools:${RECONPLUS_IMAGE_TAG}
USER root
WORKDIR /work
COPY package*.json ./
COPY apps/ apps/
COPY packages/ packages/
COPY infra/events.mjs infra/
COPY infra/tools/argon.mjs infra/tools/
RUN npm ci --omit=dev --ignore-scripts --no-fund --workspace @reconplus/webhook-intake --workspace @reconplus/payments --workspace @reconplus/ledger --workspace @reconplus/reconciliation --workspace @reconplus/ops-api
COPY --from=console /build/apps/console/dist apps/console/dist
USER node
CMD ["node","apps/webhook-intake/src/server.js"]
