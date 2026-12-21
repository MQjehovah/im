import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, type Plugin } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { pwaManifest } from './src/lib/pwa.ts'

/**
 * 构建完成后按当前 base 重写 manifest。
 *
 * `public/manifest.webmanifest` 是根路径部署的版本；子路径部署（`IM_WEB_BASE=/im/`）
 * 必须让 `start_url` / `scope` / 图标路径都带 `/im/`，否则装到桌面后一打开就 404。
 * Vite 会把 public 目录先拷进 dist，`closeBundle` 再覆盖，顺序是安全的。
 */
function pwaManifestPlugin(base: string): Plugin {
  return {
    name: 'im-pwa-manifest',
    apply: 'build',
    closeBundle() {
      const outDir = fileURLToPath(new URL('./dist', import.meta.url))
      mkdirSync(outDir, { recursive: true })
      writeFileSync(
        `${outDir}/manifest.webmanifest`,
        `${JSON.stringify(pwaManifest(base), null, 2)}\n`

      )
    }
  }
}

/**
 * Web 端开发与构建配置。
 * - `/api` 代理到本机服务端，浏览器只访问 5173，cookie 因此是同源的（cookie 不区分端口）
 * - 单测只覆盖纯函数，用 node 环境即可，不引 jsdom
 */
export default defineConfig({
  // 部署基路径：构建产物里资源与前端拼的接口地址都走它。
  // 子路径部署（https://ai.xzrobot.com/im/）构建时传 `IM_WEB_BASE=/im/`；
  // 本地开发 / 根路径部署不传，默认 `'/'`，行为与以前完全一致。
  base: process.env.IM_WEB_BASE ?? '/',
  plugins: [vue(), tailwindcss(), pwaManifestPlugin(process.env.IM_WEB_BASE ?? '/')],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  server: {
    // 固定绑 127.0.0.1：cookie 是 host-only 的，用 localhost 打开会拿不到服务端在 127.0.0.1 上种的 cookie
    host: '127.0.0.1',
    port: 5173,
    // 端口被占时宁可报错，也不要悄悄换到 5174：否则浏览器打开的是别的应用，
    // 表现为「登录跳转没问题但页面不对」，很难排查
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:8095',
      // WS 也要代理：浏览器只访问 5173，`/ws` 不转发会落到 Vite 自己（404/HTML），
      // 握手拿不到 101，表现为「实时连接一直重连」
      '/ws': { target: 'ws://127.0.0.1:8095', ws: true }
    }
  },
  build: {
    outDir: 'dist'
  },
  test: {
    environment: 'node'
  }
})
