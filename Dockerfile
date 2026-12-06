FROM node:22-trixie-slim AS builder-base

RUN apt-get update -y && apt-get install -y git fontconfig && rm -rf /var/lib/apt/lists/*

WORKDIR /home/node/app

ENV CI=true

RUN corepack enable

# Install dependencies first so rebuild of these layers is only needed when dependencies change
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents packages/*/package.json ./
COPY patches ./patches
RUN --mount=type=cache,target=/pnpm-store \
	pnpm install --frozen-lockfile --store-dir=/pnpm-store

FROM builder-base AS test

COPY . .
RUN pnpm test


FROM builder-base AS builder

# This is just to make the builder stage depend on the test stage.
COPY --from=test /home/node/app/package.json /dev/null

COPY . .
RUN --mount=type=secret,id=wallet_frontend_envfile,dst=/home/node/app/.env,required=false NODE_OPTIONS=--max-old-space-size=2048 pnpm build


FROM nginx:1.31.10-alpine3.24 AS deploy

# Alpine mirrors don't keep old versions of packages around for so long.
# If pinned dependencies fail to install, check if they still exist.
RUN apk add --no-cache nodejs=~24 npm=~11 fontconfig && npm install -g \
	tsx@^4.21.0 \
	sharp@^0.34.5 \
	jsdom@^28.0.0 \
	zod@^3.23.8 \
	color-convert@^3.1.3

ENV NODE_PATH=/usr/local/lib/node_modules

WORKDIR /usr/share/nginx/

COPY ./nginx/nginx.conf /etc/nginx/conf.d/default.conf
COPY ./nginx/docker-entrypoint.d/ /docker-entrypoint.d/
COPY ./utils/create_custom_branding_resources.sh /home/node/app/

COPY --from=builder --chown=nginx:0 --chmod=0664 /home/node/app/dist/ ./html/
COPY --from=builder --chown=nginx:0 --chmod=0664 /home/node/app/dist/ ./dist/
COPY --from=builder --chown=nginx:0 --chmod=0664 /home/node/app/config/ ./config/
COPY --from=builder --chown=nginx:0 --chmod=0664 /home/node/app/branding/ ./branding/

RUN touch /var/run/nginx.pid && chown nginx:0 /var/run/nginx.pid && chmod g+rw /var/run/nginx.pid && \
	chown -R nginx:0 /usr/share/nginx /var/cache/nginx /etc/nginx/conf.d /home/node/app /docker-entrypoint.d && \
	chmod -R g+rwX /usr/share/nginx /var/cache/nginx /etc/nginx/conf.d /home/node/app /docker-entrypoint.d && \
	find /usr/share/nginx/html /usr/share/nginx/dist /usr/share/nginx/config /usr/share/nginx/branding -type d -exec chmod 0775 {} + && \
	find /usr/share/nginx/html /usr/share/nginx/dist /usr/share/nginx/config /usr/share/nginx/branding -type f -exec chmod 0664 {} +

USER nginx

EXPOSE 8080
