FROM oven/bun:1.3.13@sha256:87416c977a612a204eb54ab9f3927023c2a3c971f4f345a01da08ea6262ae30e AS build

WORKDIR /app

COPY package.json bun.lock bunfig.toml ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM oven/bun:1.3.13@sha256:87416c977a612a204eb54ab9f3927023c2a3c971f4f345a01da08ea6262ae30e AS html-run

RUN groupadd --system --gid 10001 slate \
  && useradd --system --uid 10001 --gid slate --home-dir /app --shell /usr/sbin/nologin slate
WORKDIR /app
COPY --from=build --chown=slate:slate /app/apps/server/dist/html-run-server.js ./html-run-server.js
ENV HOST=0.0.0.0 PORT=8789
USER slate
EXPOSE 8789
CMD ["bun", "html-run-server.js"]

FROM oven/bun:1.3.13@sha256:87416c977a612a204eb54ab9f3927023c2a3c971f4f345a01da08ea6262ae30e AS runtime

RUN mv --version >/dev/null \
  && mv --help | grep -q -- '--no-copy' \
  && mv --help | grep -q -- '--exchange' \
  && groupadd --system --gid 10001 slate \
  && useradd --system --uid 10001 --gid slate --home-dir /app --shell /usr/sbin/nologin slate \
  && mkdir -p /app/apps/server/dist /app/apps/web/dist /vault /state \
  && chown -R slate:slate /app /vault /state

WORKDIR /app

COPY --from=build --chown=slate:slate /app/apps/server/dist ./apps/server/dist
COPY --from=build --chown=slate:slate /app/apps/web/dist ./apps/web/dist

ENV HOST=0.0.0.0 \
  PORT=8787 \
  SLATE_ALLOWED_ORIGIN=http://127.0.0.1:8787 \
  SLATE_STATE_ROOT=/state \
  SLATE_VAULT_ROOT=/vault \
  SLATE_VERSION=0.1.0 \
  SLATE_WEB_ROOT=/app/apps/web/dist

USER slate

EXPOSE 8787
VOLUME ["/vault", "/state"]

CMD ["bun", "apps/server/dist/index.js"]
