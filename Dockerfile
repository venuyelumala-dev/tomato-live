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
CMD ["sh","-ec","case $STORE_TRANSFER in check|drain|apply) node scripts/copy-store.mjs ;; esac; if [ \"$STORE_TRANSFER\" = apply ]; then export DATABASE_URL=\"$STORE_DESTINATION\"; fi; npm run migrate && exec node dist/main.js"]
