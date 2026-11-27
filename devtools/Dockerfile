# Devnet-only tooling (GPL-3.0-or-later). Never part of the product; refuses to run outside the devnet.
#
# The build context is the REPO ROOT (the image needs packages/xmr-utils):
#   docker build -f devtools/Dockerfile -t xmrdex/devtools:dev .
# Test image (dev dependencies, unit and integration tests):
#   docker build -f devtools/Dockerfile --target build -t xmrdex/devtools-test:dev .

FROM node:24.22.1-slim AS build
WORKDIR /app

# xmr-utils is a file: dependency; it is already built (dist/) and only needs its runtime dependencies.
COPY packages/xmr-utils/package.json packages/xmr-utils/package-lock.json packages/xmr-utils/tsconfig.json packages/xmr-utils/tsconfig.build.json packages/xmr-utils/
COPY packages/xmr-utils/src packages/xmr-utils/src
RUN cd packages/xmr-utils && npm ci --ignore-scripts && npm run build && npm prune --omit=dev

COPY devtools/package.json devtools/package-lock.json devtools/
RUN cd devtools && npm ci --ignore-scripts
COPY devtools/tsconfig.json devtools/tsconfig.build.json devtools/vitest.config.ts devtools/vitest.integration.config.ts devtools/
COPY devtools/src devtools/src
COPY devtools/test devtools/test
RUN cd devtools && npm run build

FROM build AS prod
RUN cd devtools && npm prune --omit=dev

FROM node:24.22.1-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app/devtools
COPY --from=build --chown=node:node /app/packages/xmr-utils /app/packages/xmr-utils
COPY --from=prod --chown=node:node /app/devtools/node_modules ./node_modules
COPY --from=build --chown=node:node /app/devtools/dist ./dist
COPY --chown=node:node devtools/package.json ./
USER node
EXPOSE 7200
CMD ["node", "dist/src/main.js"]
