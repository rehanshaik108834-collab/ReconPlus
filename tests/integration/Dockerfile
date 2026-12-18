ARG RECONPLUS_IMAGE_TAG=local
FROM reconplus-tools:${RECONPLUS_IMAGE_TAG}
USER root
WORKDIR /work
COPY package*.json ./
COPY apps/ apps/
COPY packages/ packages/
RUN npm ci --ignore-scripts --omit=dev --no-fund
COPY tests/integration/shared.mjs ./
USER node
CMD ["node", "--test", "--test-timeout=90000", "shared.mjs"]
