# syntax=docker/dockerfile:1
# 多阶段构建（PRD 17.1）：deps → build(standalone) → runner（非 root）

# ---------- deps ----------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---------- build ----------
FROM node:22-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---------- runner ----------
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# 非 root 运行（PRD 10.1 运维层）
RUN addgroup --system --gid 1001 nodejs && adduser --system --uid 1001 nextjs

# 仅复制 standalone 产物与运行时必需资源
COPY --from=build --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=build --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=build --chown=nextjs:nodejs /app/public ./public
# 运行时系统提示词（src/lib/prompt.ts 按相对路径读取）
COPY --from=build --chown=nextjs:nodejs /app/prompts ./prompts

USER nextjs
EXPOSE 3000
# HEALTHCHECK 指向 readiness（R2/P1-1）：业务不可服务（熔断/成本熔断/维护模式）时返回 503，
# 容器被判定 unhealthy → 编排层可感知。/api/health 是 liveness（永远 200），探它等于没探。
# 维护模式（ANALYZE_ENABLED=false）期间 unhealthy 是预期行为；
# docker-compose 的 restart: unless-stopped 只在进程退出时重启，unhealthy 不会触发重启循环。
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3000/api/ready || exit 1

CMD ["node", "server.js"]
