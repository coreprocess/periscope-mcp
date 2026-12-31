# syntax=docker/dockerfile:1.7

FROM node:26.15.1-trixie-slim AS base
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
# Node.js ships no Corepack any more: npm installs pnpm in the version that packageManager names (package.json).
RUN npm install --global "$(node -p "require('./package.json').packageManager")"
COPY patches ./patches

# Production dependencies only, installed from scratch.
FROM base AS deps
RUN pnpm install --prod --frozen-lockfile --ignore-scripts
# Of Microsoft's KQL parser only the two files stay that the Log Analytics guard loads (src/sources/loganalytics/kusto.ts).
RUN find node_modules/.pnpm/@kusto+language-service-next@*/node_modules/@kusto/language-service-next -type f \
        ! -name bridge.min.js ! -name Kusto.Language.Bridge.min.js ! -name package.json -delete

FROM base AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY page ./page
# what writes the notices of third-party software into the build (dist/THIRD-PARTY-NOTICES.txt)
COPY scripts ./scripts
COPY third-party ./third-party
RUN pnpm build

# Oracle Instant Client Basic Light for PERISCOPE_ORACLE_DRIVER=thick (Native Network Encryption), pinned by
# checksum. Only the OCI libraries stay: no JDBC, C++ or tools.
FROM debian:trixie-slim AS oracle
ARG TARGETARCH
ARG INSTANT_CLIENT_RELEASE=2390000
ARG INSTANT_CLIENT_VERSION=23.9.0.25.07
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
        amd64) arch=x64; sha256=664a88e52f04ca787184a78b90ce09d34b1af919830be6973688219550e079b3 ;; \
        arm64) arch=arm64; sha256=6fd71c89bad50c4ccf1cb8c9b4a177776a47ca884935b979eda3b9c7d0d4dc16 ;; \
        *) echo "no Instant Client for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/instantclient.zip \
        "https://download.oracle.com/otn_software/linux/instantclient/${INSTANT_CLIENT_RELEASE}/instantclient-basiclite-linux.${arch}-${INSTANT_CLIENT_VERSION}.zip"; \
    echo "$sha256  /tmp/instantclient.zip" | sha256sum -c -; \
    unzip -q /tmp/instantclient.zip -d /opt/oracle; \
    mv /opt/oracle/instantclient_* /opt/oracle/instantclient; \
    cd /opt/oracle/instantclient; \
    rm -f ./*.jar libocci.so* libocijdbc*.so libtfojdbc*.so adrci genezi uidrvci BASIC_LITE_README

FROM node:26.15.1-trixie-slim
ARG PERISCOPE_VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/coreprocess/periscope-mcp" \
      org.opencontainers.image.description="Read-only MCP server for Postgres, Oracle, SQL Server, Cosmos DB, Blob Storage, Log Analytics, Redis and KIM" \
      org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production \
    PERISCOPE_VERSION=${PERISCOPE_VERSION} \
    TZ=UTC \
    PERISCOPE_TRANSPORT=http \
    PERISCOPE_PORT=8080
WORKDIR /app
# The Instant Client asks for libaio.so.1; Debian 13 ships the library as libaio.so.1t64 only, hence the link beside it.
RUN apt-get update && apt-get install -y --no-install-recommends libaio1t64 && rm -rf /var/lib/apt/lists/* \
    && for lib in /usr/lib/*-linux-gnu/libaio.so.1t64; do ln -s libaio.so.1t64 "${lib%t64}"; done
COPY --from=oracle /opt/oracle/instantclient /opt/oracle/instantclient
RUN echo /opt/oracle/instantclient > /etc/ld.so.conf.d/oracle-instantclient.conf && ldconfig
COPY --from=deps --chown=node:node /app/package.json ./
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
# the server, and beside it the licences of everything it runs with and of what the page is built from
# (dist/THIRD-PARTY-NOTICES.txt)
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node LICENSE ./
# the configuration page, one document that the server hands out (src/configuration/page.ts)
COPY --from=build --chown=node:node /app/page/dist/index.html ./page/dist/index.html
# numeric, so Kubernetes can verify runAsNonRoot (the official image's node user)
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["node", "/app/dist/index.js"]
