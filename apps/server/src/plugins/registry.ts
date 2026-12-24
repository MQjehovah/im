import type { FastifyInstance } from 'fastify'
import { calendarPlugin } from './calendar/plugin.ts'
import { drivePlugin } from './drive/plugin.ts'
import { notesPlugin } from './notes/plugin.ts'
import { agentPlugin } from './agent/plugin.ts'
import { dailyPlugin } from './daily/plugin.ts'
import { aiPlugin } from './ai/plugin.ts'
import type { ImPlugin, ImPluginContext } from './types.ts'

/** 内置插件清单：新增后端功能插件只需实现 ImPlugin 并加入此注册表。 */
export function createDefaultPluginRegistry(): ImPlugin[] {
  return [calendarPlugin, drivePlugin, notesPlugin, agentPlugin, dailyPlugin, aiPlugin]
}

/**
 * 按 IM_PLUGINS 配置筛选启用的插件：
 * - 未配置（null）→ 全部启用；
 * - 配置了逗号分隔的 id → 只启用命中项；
 * - 配置了不存在的 id → 由调用方启动时给出告警（不阻断启动）。
 */
export function resolveEnabledPlugins(
  plugins: readonly ImPlugin[],
  enabledIds: readonly string[] | null
): ImPlugin[] {
  if (enabledIds === null) return [...plugins]
  const allow = new Set(enabledIds)
  return plugins.filter((plugin) => allow.has(plugin.id))
}

export function registerImPlugins(
  app: FastifyInstance,
  plugins: readonly ImPlugin[],
  ctx: ImPluginContext
): void {
  for (const plugin of plugins) {
    plugin.register(app, ctx)
    ctx.log({ plugin: plugin.id }, `IM 插件已注册：${plugin.name}`)
  }
  app.get('/api/plugins', async () => ({
    plugins: plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      description: plugin.description
    }))
  }))
}
