FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY --chown=node:node . .
RUN npx prisma generate \
    && mkdir -p /data /app/public/uploads \
    && chown -R node:node /app /data

ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_URL=file:/data/rede-acolhe.db

USER node

EXPOSE 3000

# Aplica o schema também no primeiro deploy, quando o volume SQLite está vazio.
CMD ["sh", "-c", "npx prisma db push && npm start"]
