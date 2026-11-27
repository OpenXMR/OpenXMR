# Deployer image for the devnet. BUILD CONTEXT = REPOSITORY ROOT.
#
#   docker build -f contracts/deploy/Dockerfile -t xmrdex-deployer .
#   docker run --rm --network host -v "$PWD/deploy-out:/out" --env-file contracts/deploy/.env.example \
#     -e RPC_URL=http://127.0.0.1:8545 -e OUT_DIR=/out xmrdex-deployer deploy
#
# Commands (several may be given, they run in order): deploy | deploy-periphery | deploy-stable | deploy-governance |
# deploy-lend | verify. Output on the mounted volume: /out/deployments/<chainId>.json and /out/config.json.
# Everything is read from environment variables (see contracts/deploy/README.md).
#
# Stage 1 installs the Solidity dependencies of contracts/ (OpenZeppelin, Uniswap v2 reference code).
# Stage 2 builds the six Foundry projects with the pinned Foundry release; compiler versions and settings come from
#   each project's foundry.toml, so the bytecode is the one the project tests ran against. The vendored Morpho Blue in
#   contracts/lend is built with the upstream settings its foundry.toml pins; the deployer refuses a Morpho artifact
#   whose creation code does not have the recorded SHA-256 (src/lend.ts).
# Stage 3 (Node) runs the deployer with the compiled artifacts copied in; no compiler is present at run time.

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS solidity-deps
WORKDIR /work/contracts
COPY contracts/package.json contracts/package-lock.json ./
RUN npm ci --ignore-scripts

FROM ghcr.io/foundry-rs/foundry:v1.5.1@sha256:3a70bfa9bd2c732a767bb60d12c8770b40e8f9b6cca28efc4b12b1be81c7f28e AS forge
USER root
WORKDIR /work/contracts
COPY contracts/lib ./lib
COPY --from=solidity-deps /work/contracts/node_modules ./node_modules
COPY contracts/bridge ./bridge
COPY contracts/amm ./amm
COPY contracts/periphery ./periphery
COPY contracts/gov ./gov
COPY contracts/stable ./stable
COPY contracts/lend ./lend
# Stale outputs from the host must never leak into the image.
RUN for p in bridge amm periphery gov stable lend; do rm -rf "$p/out" "$p/cache"; done
# --skip test: the deployer needs only the contracts under src/, not the test contracts.
RUN for p in bridge amm periphery gov stable lend; do (cd "$p" && forge build --skip test) || exit 1; done

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS deployer
ENV NODE_ENV=production
WORKDIR /app/packages/abis
COPY packages/abis/package.json packages/abis/package-lock.json packages/abis/tsconfig.json packages/abis/tsconfig.build.json ./
COPY packages/abis/src ./src
RUN npm ci --include=dev --ignore-scripts && npm run build && npm prune --omit=dev
WORKDIR /app/contracts/deploy
COPY contracts/deploy/package.json contracts/deploy/package-lock.json contracts/deploy/tsconfig.json contracts/deploy/tsconfig.build.json ./
COPY contracts/deploy/src ./src
RUN npm ci --include=dev --ignore-scripts && npm run build && npm prune --omit=dev
COPY --from=forge /work/contracts/bridge/out /app/contracts/bridge/out
COPY --from=forge /work/contracts/amm/out /app/contracts/amm/out
COPY --from=forge /work/contracts/periphery/out /app/contracts/periphery/out
COPY --from=forge /work/contracts/gov/out /app/contracts/gov/out
COPY --from=forge /work/contracts/stable/out /app/contracts/stable/out
COPY --from=forge /work/contracts/lend/out /app/contracts/lend/out
ENV CONTRACTS_DIR=/app/contracts
RUN mkdir -p /out && chown node:node /out
USER node
VOLUME /out
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["deploy"]
