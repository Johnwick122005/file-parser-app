FROM node:22-bookworm-slim

ENV PORT=3001 \
    HOST=0.0.0.0 \
    NODE_ENV=production \
    XDG_DATA_HOME=/app/.cache \
    XDG_CACHE_HOME=/app/.cache \
    LITEPARSE_MODEL_DIR=/app/.cache/liteparse

# Tesseract (optional fallback) + poppler (PDF rendering) + ca-certificates for HTTPS/model pulls.
RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr poppler-utils ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --include=dev \
    && mkdir -p /app/uploads /app/.cache/liteparse \
    && node -e "import('@llamaindex/liteparse').then(m => m.models.pull('ocria-nano', { quiet: true }))"

COPY tsconfig.json ./
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts

RUN npm run build \
    && npm prune --omit=dev \
    && chown -R node:node /app

USER node

EXPOSE 3001
CMD ["node", "dist/index.js"]
