FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=3000

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .
RUN mkdir -p /var/lib/ku-portal/data /var/lib/ku-portal/files \
    && chown -R node:node /var/lib/ku-portal

USER node
EXPOSE 3000
CMD ["node", "server.js"]

FROM runtime AS migrate
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client \
    && rm -rf /var/lib/apt/lists/*
USER node
