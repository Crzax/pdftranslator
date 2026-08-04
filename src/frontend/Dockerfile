# Frontend image: build the Vite bundle, serve it with nginx and proxy /api.
FROM node:22-alpine AS build

WORKDIR /app

# Install from the lockfile first so source edits reuse the dependency layer.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM nginx:1.27-alpine AS runtime

# Not in the base image; needed to hash the Basic auth password at startup.
RUN apk add --no-cache openssl

# Defaults for a standalone run; Compose overrides MAX_UPLOAD_MB.
ENV MAX_UPLOAD_MB=100 \
    BACKEND_HOST=backend \
    BACKEND_PORT=8000

COPY --from=build /app/dist /usr/share/nginx/html

# Files in this directory are rendered with envsubst by the official image's
# entrypoint before nginx starts, so the config tracks the env vars above.
# Only the listed variables are substituted — nginx's own $host, $uri etc. survive.
COPY nginx.conf.template /etc/nginx/templates/default.conf.template

# Numbered 25 so it runs after the image's own 20-envsubst step.
COPY docker-entrypoint.d/25-basic-auth.sh /docker-entrypoint.d/25-basic-auth.sh
RUN chmod +x /docker-entrypoint.d/25-basic-auth.sh

EXPOSE 80

# Probes a static asset rather than /, which returns 401 once auth is enabled.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD wget --spider -q http://127.0.0.1/healthz || exit 1

CMD ["nginx", "-g", "daemon off;"]
