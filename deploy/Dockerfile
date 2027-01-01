# Сборка: docker build -f deploy/Dockerfile -t noteai .
FROM mirror.gcr.io/library/node:24-slim AS base

FROM base AS build
WORKDIR /src
# Права задаём сами: на сервере файлы могут быть доступны только владельцу.
COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY --chmod=755 . .
ENV NODE_OPTIONS=--max-old-space-size=2048
RUN npm run build && npm run build:tools

FROM base AS app
WORKDIR /app
COPY --from=build /src/.output .output
COPY --from=build /src/drizzle drizzle
COPY --from=build /src/docs/help docs/help
COPY --from=build /src/docs/roadmap.json docs/
COPY --from=build /src/docs/site/architecture.* /src/docs/site/navigation.css /src/docs/site/logo.svg /src/docs/site/onest-* docs/site/
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production HOST=0.0.0.0 NITRO_HOST=0.0.0.0 PORT=3000 NOTEAI_FILES_DIR=/data/files NOTEAI_LOCAL_ACCESS=0
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=4s --start-period=30s --retries=6 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", ".output/server/index.mjs"]
