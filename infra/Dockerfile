# ---------------------------------------------------------------------------
# 阶段一：安装依赖并构建
#
# 这一阶段必须装 devDependencies：tsc（服务端构建）、vite / vue-tsc（前端构建）、
# prisma CLI（生成 @prisma/client）都在 devDependencies 里。
# ---------------------------------------------------------------------------
FROM node:24-alpine AS build
WORKDIR /app

# Prisma 的查询引擎是原生二进制，alpine(musl) 上需要系统的 OpenSSL 3；
# 缺了它 prisma generate 会退化到找不到合适的 engine，运行期也会报 engine 加载失败
RUN apk add --no-cache openssl
RUN corepack enable
# corepack 首次使用 packageManager 指定的 pnpm 版本时会尝试下载，关掉交互提示避免 CI 卡住
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# 先只拷清单，让「装依赖」单独占一层缓存：改业务代码不会触发重装
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# schema 必须在 install 之前就位：@im/server 的 postinstall 就是 `prisma generate`，
# pnpm 会为工作区里的项目执行 postinstall，找不到 schema 会让整个 install 直接失败
COPY apps/server/prisma apps/server/prisma
RUN pnpm install --frozen-lockfile

COPY . .

# 生成 Prisma Client。pnpm 的隔离布局下产物落在
# node_modules/.pnpm/@prisma+client@<hash>/node_modules/.prisma（路径带 hash，不能直接 COPY），
# 先收拢到一个稳定路径，运行阶段再放回去。
# 源写成 `<dir>/.`：多版本命中时是合并内容，而不是套一层 .prisma/.prisma
RUN pnpm --filter @im/server exec prisma generate \
 && mkdir -p /app/prisma-client \
 && cp -R /app/node_modules/.pnpm/@prisma+client*/node_modules/.prisma/. /app/prisma-client/

# 前后端一起构建：tsc 输出 apps/server/dist，vite 输出 apps/web/dist
# 镜像部署在 https://ai.xzrobot.com/im/ 子路径下：nginx 剥掉 /im 前缀转发，
# 因此前端构建必须知道基路径，否则 /api 与静态资源会打到域名根（别的服务）。
# 默认 /im/，特殊场景（例如临时部署到根路径）可以 --build-arg IM_WEB_BASE=/ 覆盖。
ARG IM_WEB_BASE=/im/
ENV IM_WEB_BASE=${IM_WEB_BASE}
RUN pnpm -r build

# ---------------------------------------------------------------------------
# 阶段二：运行
#
# 只装生产依赖并跳过生命周期脚本：此时还没有 schema（也不需要），
# 而且 postinstall 要用的 prisma CLI 本身就是 devDependency。
# 所需的生成产物由下面的 COPY 从构建阶段带过来。
# ---------------------------------------------------------------------------
FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

# 运行期加载 Prisma 查询引擎同样依赖 OpenSSL
RUN apk add --no-cache openssl
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
RUN pnpm --filter @im/server install --frozen-lockfile --prod --ignore-scripts

COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=build /app/apps/server/prisma apps/server/prisma
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/prisma-client /app/prisma-client

# 把生成的客户端放回 @prisma/client 的真实路径旁：
# `@prisma/client` 内部是 `require('.prisma/client/default')`，按 node_modules 逐级向上查找；
# 而生成的客户端自己又要 `require('@prisma/client/runtime/*')`。
# 两边同时满足的位置只有一个——.pnpm 里 @prisma/client 所在的那层 node_modules。
# 用通配匹配而不是写死 hash；匹配不到时 set -e 会让构建直接失败，不会产出「启动即崩」的镜像
RUN set -eu; \
    for d in /app/node_modules/.pnpm/@prisma+client*/node_modules; do \
      cp -R /app/prisma-client/. "$d/.prisma" || { echo "prisma 客户端产物的落位失败：$d" >&2; exit 1; }; \
    done; \
    rm -rf /app/prisma-client

# 构建期自检：.prisma 放错位置的话在这里就失败，而不是等容器启动才发现
RUN cd /app/apps/server && node -e "require('@prisma/client'); console.log('prisma client ok')"

# 与 compose 里一致；Dockerfile 显式给出绝对路径，不依赖进程工作目录
ENV WEB_DIST_DIR=/app/apps/web/dist
USER node
EXPOSE 8095
HEALTHCHECK --interval=30s --timeout=5s --retries=5 CMD wget -qO- http://127.0.0.1:8095/healthz || exit 1
CMD ["node", "apps/server/dist/index.js"]
