FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS dependencies
WORKDIR /opt/infra
COPY package*.json ./
RUN npm ci --omit=dev --no-fund --ignore-scripts

# Select only the publisher-verified Node 26 binding for the target CPU.
FROM dependencies AS kafka-amd64
ADD --checksum=sha256:8d279b6cee306baf878b8cfc8f91aacd98b53f272947904404ad93e5d7f2b8c9 https://github.com/confluentinc/confluent-kafka-javascript/releases/download/v1.11.1/confluent-kafka-javascript-v1.11.1-node-v147-linux-glibc-x64.tar.gz /tmp/client.tgz

FROM dependencies AS kafka-arm64
ADD --checksum=sha256:12703f9efc649abdb3a29f1ae57448942350049490a2c356d8f36642ffcb87fa https://github.com/confluentinc/confluent-kafka-javascript/releases/download/v1.11.1/confluent-kafka-javascript-v1.11.1-node-v147-linux-glibc-arm64.tar.gz /tmp/client.tgz

FROM kafka-${TARGETARCH} AS tools
RUN dest=node_modules/@confluentinc/kafka-javascript/build/Release && \
    mkdir -p "$dest" && tar -xzf /tmp/client.tgz --strip-components=1 -C "$dest" && \
    node -p "require('@confluentinc/kafka-javascript').librdkafkaVersion"
COPY *.mjs ./
USER node
CMD ["node", "migrate.mjs"]
