# syntax=docker/dockerfile:1.7

# 经 Docker Hub 2026-12-19 解析的 multi-arch index digest，更新需重新解析
# 可通过 --build-arg NODE_BASE_IMAGE=node:22-slim@sha256:<digest> 覆盖基础镜像摘要
ARG NODE_BASE_IMAGE=node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# ---------- 阶段 1：基础环境 ----------
FROM ${NODE_BASE_IMAGE} AS base
RUN apt-get update && \
    apt-get install -y --no-install-recommends openssl && \
    rm -rf /var/lib/apt/lists/*
WORKDIR /app

# ---------- 阶段 2：依赖安装 (deps) ----------
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts

# ---------- 阶段 3：构建器 (builder) ----------
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1

# npm ci --ignore-scripts 会跳过 @prisma/engines 的 postinstall，此处仅显式为锁定版本的
# @prisma/engines 安装引擎并断言 schema-engine 二进制存在，确保容器启动 prisma migrate deploy 不依赖运行时联网下载。
RUN node node_modules/@prisma/engines/scripts/postinstall.js && \
    test -n "$(ls node_modules/@prisma/engines/schema-engine* 2>/dev/null)"

# 构建必须通过 BuildKit secret 提供真实 .env，禁止使用任何占位配置。
RUN --mount=type=secret,id=app_env,target=/app/.env,required=true \
    npx prisma generate && npm run build && \
    node scripts/copy-runtime-deps.mjs && \
    mkdir -p /app/runtime-src && \
    cp -R src/lib src/services src/config src/types /app/runtime-src/ && \
    find /app/runtime-src -type f \( -name '*.test.ts' -o -name '*.test.tsx' \) -delete

# ---------- 阶段 4：运行时 (runner) ----------
FROM base AS runner
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 --home /home/nextjs nextjs

WORKDIR /app

# 拷贝全量 standalone 产物
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/prisma ./prisma
COPY --from=builder --chown=nextjs:nodejs /app/prisma.config.ts ./prisma.config.ts
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder --chown=nextjs:nodejs /app/node_modules/@prisma ./node_modules/@prisma

# 从 builder 阶段拷贝经 package-lock.json 校验的动态运行时依赖（ws / tsx / prisma）
# 禁止在 runner 阶段以 root 联网执行无锁文件的 npm install
COPY --from=builder --chown=nextjs:nodejs /app/runtime-deps/node_modules ./node_modules

RUN install -d -o nextjs -g nodejs /app/.next/cache

# 拷贝自定义启动脚本（集成 WebSocket 服务器）
COPY --from=builder --chown=nextjs:nodejs /app/start-server.mjs ./start-server.mjs
# 拷贝 WebSocket 服务端及其依赖目录（已排除 *.test.ts 测试文件）
COPY --from=builder --chown=nextjs:nodejs /app/runtime-src/lib ./src/lib
COPY --from=builder --chown=nextjs:nodejs /app/runtime-src/services ./src/services
COPY --from=builder --chown=nextjs:nodejs /app/runtime-src/config ./src/config
COPY --from=builder --chown=nextjs:nodejs /app/runtime-src/types ./src/types
COPY --from=builder --chown=nextjs:nodejs /app/tsconfig.json ./tsconfig.json

USER nextjs

EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

# 运行时真正的 DATABASE_URL 将由 docker-compose 提供
# 使用自定义启动脚本，同时启动 HTTP + WebSocket 服务
CMD ["node", "start-server.mjs"]
