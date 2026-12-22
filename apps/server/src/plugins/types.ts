import type { FastifyInstance } from 'fastify'
import type { Config } from '../config.ts'
import type { RateLimit } from '../lib/ratelimit.ts'
import type { Repos } from '../repos/types.ts'
import type { ObjectStore } from '../storage/s3.ts'

/**
 * IM 插件运行上下文：由 app.ts 统一装配后注入，插件不直接访问进程级单例。
 * 新插件只需实现 ImPlugin 并在 plugins/registry.ts 注册，无需改动核心路由装配。
 */
export interface ImPluginContext {
  config: Config
  repos: Repos
  objectStore: ObjectStore
  /** 未配置 Redis 时不存在：插件应把限流当作可选能力 */
  rateLimit?: RateLimit
  log: (detail: Record<string, unknown>, message: string) => void
}

/** 后端功能插件契约（如 calendar / drive）。 */
export interface ImPlugin {
  /** 插件唯一 id，同时用于 IM_PLUGINS 启停配置 */
  id: string
  /** 展示名称 */
  name: string
  /** 插件说明 */
  description: string
  /** 注册路由/钩子；只应在启动阶段调用一次 */
  register(app: FastifyInstance, ctx: ImPluginContext): void | Promise<void>
}
