FROM node:24-bookworm
WORKDIR /app
COPY package*.json ./
COPY prisma prisma
RUN npm ci
COPY src src
COPY tsconfig.json ./
COPY scripts scripts
RUN npm run build
USER node
EXPOSE 3000
CMD ["sh","-c","npm run migrate && exec node dist/main.js"]
