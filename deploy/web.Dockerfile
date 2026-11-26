# The site and the HTTPS front door in one image: docker build -f deploy/web.Dockerfile .
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --ignore-scripts
COPY frontend/ ./
# Same origin as the API, so nothing has to be named here.
RUN VITE_API_URL= npm run build

FROM caddy:2.10-alpine
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
