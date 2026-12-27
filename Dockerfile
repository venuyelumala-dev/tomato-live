FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY prisma prisma
RUN npm ci
COPY src src
COPY tsconfig.json ./
COPY scripts scripts
COPY public public
RUN npm run build
USER node
EXPOSE 3000
CMD ["sh","-c","npm run migrate || exit 1; if [ \"${RELEASE_CHECK_UNTIL:-0}\" != 0 ]; then node scripts/render-check.mjs & fi; exec node dist/main.js"]
