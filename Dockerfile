# Single-service TypeScript monolith image: builds the React client
# and Node server, then serves /api/* and the built frontend together.
# Base image is digest-pinned; refresh procedure in docs/DEPLOY.md.

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY . ./
# Staging branch only: binary loading assets live at web/public/ on this
# branch (text-only push tooling cannot move them to public/).
RUN mkdir -p public && cp web/public/loading-girl-v1.mp4 web/public/loading-girl-poster.jpg public/
RUN npm run typecheck && npm run build && npm prune --omit=dev

FROM node:24-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
WORKDIR /app
ENV NODE_ENV=production
ENV FRONTEND_DIST=/app/dist/client
COPY --from=build /build/package.json ./package.json
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist

RUN useradd --create-home --uid 10001 appuser
USER appuser

# Render sets $PORT; the server defaults to 8000 and handles SIGTERM
# with a bounded graceful shutdown. Keep-alive is 75s in the server.
CMD ["node", "dist/server.mjs"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||'8000')+'/api/health').then(async r=>{const d=await r.json();process.exit(d.status==='ok'?0:1)}).catch(()=>process.exit(1))"
