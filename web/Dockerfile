# Static build of the web app, served by nginx on port 8080.
# The app depends on ../packages/xmr-utils, passed as a named build context:
#   docker build --build-context xmrutils=../packages/xmr-utils -t xmrdex-web web
#   docker run --rm -p 8080:8080 \
#     -e CSP_CONNECT_SRC="https://rpc.example.org https://signer1.example.org" \
#     -v ./config.json:/usr/share/nginx/html/config.json:ro xmrdex-web
FROM node:24-alpine AS build
WORKDIR /packages/xmr-utils
COPY --from=xmrutils package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts
COPY --from=xmrutils src ./src
RUN npm run build

WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.app.json tsconfig.node.json vite.config.ts index.html ./
COPY nginx ./nginx
COPY public ./public
COPY src ./src
# A development config.json must never be baked into the image: it is mounted at run time.
RUN rm -f public/config.json && npm run build

FROM nginxinc/nginx-unprivileged:stable-alpine
ENV CSP_CONNECT_SRC=""
COPY nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
