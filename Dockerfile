# Builds the Angular SPA and the Fastify server, then serves both
# from one non-root process (same-origin API + SPA).

FROM node:26-bookworm-slim AS frontend-build
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM node:26-bookworm-slim AS backend-build
WORKDIR /src/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci
COPY backend/ ./
RUN npm run build

FROM node:26-bookworm-slim AS backend-deps
WORKDIR /src/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

FROM node:26-bookworm-slim AS runtime
WORKDIR /app
RUN mkdir -p /app/uploads && chown -R node:node /app
COPY --from=backend-deps --chown=node:node /src/backend/node_modules ./node_modules
COPY --from=backend-build --chown=node:node /src/backend/package.json ./package.json
COPY --from=backend-build --chown=node:node /src/backend/dist ./dist
COPY --from=backend-build --chown=node:node /src/backend/drizzle ./drizzle
COPY --from=frontend-build --chown=node:node /src/frontend/dist/pujalive-frontend/browser ./public
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
