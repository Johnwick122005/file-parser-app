FROM node:22-bookworm-slim

ENV PORT=3001 \
    HOST=0.0.0.0 \
    NODE_ENV=production

# Tesseract does the actual OCR; poppler renders scanned PDF pages to images.
RUN apt-get update && apt-get install -y --no-install-recommends \
    tesseract-ocr poppler-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --include=dev

COPY tsconfig.json ./
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts

RUN npm run build
RUN npm prune --omit=dev

EXPOSE 3001
CMD ["node", "dist/index.js"]
