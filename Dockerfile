FROM node:22-bookworm-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    TZ=Asia/Shanghai

WORKDIR /app

# Install CJK fonts, CA certificates, and timezone data for offline Chinese card rendering
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ca-certificates \
       fontconfig \
       fonts-noto-cjk \
       tzdata \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./

# Install dependencies and Playwright Chromium + OS deps into shared /ms-playwright
# so the non-root `node` user can read and launch Chromium at runtime.
RUN npm ci \
    && npx playwright install --with-deps chromium \
    && fc-cache -f \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*

COPY tsconfig.json ./
COPY src ./src

RUN npm run build \
    && npm prune --omit=dev \
    && npm cache clean --force \
    && mkdir -p /app/data \
    && chown -R node:node /app/data

ENV NODE_ENV=production \
    NODE_OPTIONS="--disable-warning=ExperimentalWarning"

USER node

VOLUME /app/data

CMD ["node", "dist/index.js"]
