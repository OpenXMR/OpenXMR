# syntax=docker/dockerfile:1
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Vault signer. The build context is the REPOSITORY ROOT, because the signer depends on
# packages/xmr-utils through a file: path:
#
#     docker build -f signer/Dockerfile -t xmrdex/signer:0.1.0 .
#
# signer/Dockerfile.dockerignore keeps everything else out of the context.
ARG NODE_IMAGE=node:24.22.1-trixie-slim@sha256:89c5244bc22a9bc3287d89ebc7e49b9cb5bb84cd40e6175ac3421d5a9f68b95a

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# The address library first: installed, built, then reduced to its runtime dependencies.
COPY packages/xmr-utils/package.json packages/xmr-utils/package-lock.json packages/xmr-utils/
RUN cd packages/xmr-utils && npm ci --ignore-scripts --no-audit --no-fund
COPY packages/xmr-utils/tsconfig.json packages/xmr-utils/tsconfig.build.json packages/xmr-utils/
COPY packages/xmr-utils/src packages/xmr-utils/src
RUN cd packages/xmr-utils && npm run build && npm prune --omit=dev --no-audit --no-fund
# The signer. npm links @xmrdex/xmr-utils to ../packages/xmr-utils; the same layout is kept below.
COPY signer/package.json signer/package-lock.json signer/
RUN cd signer && npm ci --ignore-scripts --no-audit --no-fund
COPY signer/tsconfig.json signer/tsconfig.build.json signer/
COPY signer/src signer/src
RUN cd signer && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="xmrdex-signer" \
      org.opencontainers.image.description="Vault signer: attests Monero deposits and pays withdrawals from the multisig vault" \
      org.opencontainers.image.licenses="GPL-3.0-or-later"
ENV NODE_ENV=production \
    DATA_DIR=/data \
    API_PORT=7100
# The store lives in /data: mount a volume there. It belongs to the unprivileged user the process runs as.
RUN install -d -o node -g node -m 0700 /data
COPY --from=build /src/packages/xmr-utils/package.json /app/packages/xmr-utils/package.json
COPY --from=build /src/packages/xmr-utils/dist /app/packages/xmr-utils/dist
COPY --from=build /src/packages/xmr-utils/node_modules /app/packages/xmr-utils/node_modules
COPY --from=build /src/signer/package.json /app/signer/package.json
COPY --from=build /src/signer/node_modules /app/signer/node_modules
COPY --from=build /src/signer/dist /app/signer/dist
WORKDIR /app/signer
USER node
VOLUME ["/data"]
EXPOSE 7100
HEALTHCHECK --interval=15s --timeout=6s --start-period=30s --start-interval=2s --retries=4 CMD ["node", "dist/cli.js", "healthcheck"]
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["start"]
