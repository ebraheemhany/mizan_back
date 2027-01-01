# ============ المرحلة 1: البناء ============
FROM node:24-slim AS build
WORKDIR /app

# Prisma محتاج openssl
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

# ملفات المكتبات + prisma الأول (عشان الـ cache، وعشان postinstall بيعمل prisma generate)
COPY package*.json prisma.config.ts ./
COPY prisma ./prisma

# عنوان وهمي للبناء بس: prisma generate مش بيكلم داتابيز، بس الإعدادات بتقرا المتغير
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build
RUN npm ci

# الكود، وبعدين نحوّل TypeScript لـ JavaScript
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# نشيل مكتبات التطوير (typescript, vitest...) قبل ما ننقل node_modules
RUN npm prune --omit=dev

# ============ المرحلة 2: التشغيل ============
FROM node:24-slim
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/* \
    && chown node:node /app

ENV NODE_ENV=production
ENV PORT=4000

COPY --from=build --chown=node:node /app/package*.json /app/prisma.config.ts ./
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://localhost:4000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# يطبّق الـ migrations على الداتابيز، وبعدين يشغّل السيرفر
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/index.js"]
