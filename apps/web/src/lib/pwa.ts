/**
 * PWA 配置的纯函数部分：manifest 内容与 Service Worker 注册条件。
 *
 * 两个函数都不碰 `window` / `import.meta.env`，这样：
 * - 单测可以直接传 `/` 与 `/im/` 两种基路径；
 * - 构建脚本（vite.config.ts）也能复用同一份数据生成 dist 里的 manifest。
 */

/** 强调色：与 style.css 里的 `--im-accent` 保持一致 */
export const PWA_THEME_COLOR = '#2563eb'

export interface PwaIcon {
  src: string
  sizes: string
  type: string
  purpose?: string
}

export interface PwaManifest {
  name: string
  short_name: string
  description: string
  start_url: string
  scope: string
  display: string
  theme_color: string
  background_color: string
  lang: string
  icons: PwaIcon[]
}

/**
 * 规整成「以 / 开头、以 / 结尾」的基路径，与 `lib/base.ts` 的规则一致。
 * 这里单独留一份，避免构建脚本（Node 环境）导入依赖 `import.meta.env` 的模块。
 */
function normalizeBase(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '/') return '/'
  const body = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
  return body === '' ? '/' : `/${body}/`
}

/** 站内路径拼基路径（`base` 已保证是「/xxx/」形状） */
function withBase(path: string, base: string): string {
  const prefix = normalizeBase(base)
  if (prefix === '/') return `/${path.replace(/^\/+/, '')}`
  return prefix + path.replace(/^\/+/, '')
}

/**
 * 生成 manifest：`start_url` / `scope` / 图标路径都跟随部署基路径。
 *
 * 例：`pwaManifest('/im/').start_url === '/im/'`，
 * 图标为 `/im/icons/icon-192.png`；根路径部署则保持 `/`。
 */
export function pwaManifest(base: string): PwaManifest {
  const prefix = normalizeBase(base)
  return {
    name: 'Rosiwit Talk',
    short_name: 'Rosiwit Talk',
    description: 'Rosiwit Talk · 企业即时通讯与 AI 工作台',
    start_url: prefix,
    scope: prefix,
    display: 'standalone',
    theme_color: PWA_THEME_COLOR,
    background_color: '#ffffff',
    lang: 'zh-CN',
    icons: [
      {
        src: withBase('icons/icon-192.png', prefix),
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any'
      },
      {
        src: withBase('icons/icon-512.png', prefix),
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any'
      }
    ]
  }
}

/**
 * 是否注册 Service Worker：
 * 只在生产构建 + HTTPS 下注册。本地 `vite dev`（http://127.0.0.1）不注册，
 * 免得开发时缓存住旧页面；正式环境走 `https://` 才有可用的 SW。
 */
export function registerSwCondition(input: { prod: boolean; protocol: string }): boolean {
  return input.prod && input.protocol === 'https:'
}
