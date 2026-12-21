import type { FastifyRequest } from 'fastify'
import type { Repos } from './repos/types.ts'

/**
 * 审计日志（设计文档 §6.4：群成员变更、文件导出/下载、管理员操作要留痕）。
 *
 * ## 记什么、不记什么
 *
 * 只记**关键操作**：群成员增删/退群/改名、附件下载、管理员目录同步、登录/登出。
 * 普通消息收发**不进审计表**——那会把审计表变成第二份聊天记录，
 * 既放大泄露面（审计表通常给运维/管理端看），也让「审计」这个词失去意义。
 *
 * `detail` 只放元数据：id、数量、文件名、群名这类。**绝不放消息正文、附件内容、令牌**。
 *
 * ## 写失败不能影响主流程
 *
 * 审计是旁路：主操作（踢人、下载、登录）已经成功，审计写失败只告警。
 * 反过来做（审计失败就 500）会让「数据库连接池抖动」变成「用户踢不掉人」，
 * 而且客户端重试时主操作早已完成，只会得到一个更莫名的错误。
 */

/** 一条待写入的审计记录 */
export interface AuditEntry {
  /** 操作者用户 id（登录前不存在时用空串，例如 SSO 回调失败这类不记） */
  actorId: string
  /** 动作名：`conversation.member_add` 这类稳定的点号命名，便于按动作过滤 */
  action: string
  /** 目标类型：conversation / attachment / user / directory */
  targetType: string
  /** 目标 id；没有具体目标（例如目录同步）时留空 */
  targetId?: string | null
  /** 元数据；不得包含消息正文 */
  detail?: unknown
  /** 请求来源 IP（IPv4/IPv6 原样，不做匿名化：审计就是为了能追溯） */
  ip: string
}

/** 审计写入端口；实现方只负责落库，不负责吞异常（见 `recordAudit`） */
export interface AuditLogger {
  record(entry: AuditEntry): Promise<void>
}

/** 什么都不做的审计（未注入且没有仓储时的兜底，保证路由代码不需要到处判空） */
export const NOOP_AUDIT: AuditLogger = {
  async record(): Promise<void> {
    // 有意为空：审计不是主流程的一部分
  }
}

/**
 * 基于仓储的审计写入。
 * 这里再兜一层 try/catch：即便仓储实现抛错（数据库连接断开、字段超长），
 * 也不会把异常抛回业务路由。
 */
export function createAuditLogger(p: {
  repos: Pick<Repos, 'audit'>
  onError?: (error: unknown) => void
}): AuditLogger {
  return {
    async record(entry: AuditEntry): Promise<void> {
      try {
        await p.repos.audit.append({
          actorId: entry.actorId,
          action: entry.action,
          targetType: entry.targetType,
          targetId: entry.targetId ?? null,
          detail: entry.detail,
          ip: entry.ip
        })
      } catch (error) {
        p.onError?.(error)
      }
    }
  }
}

/**
 * 写一条审计，**永远不抛**。
 *
 * 路由里直接 `await recordAudit(...)` 即可：审计未装配（undefined）时是空操作，
 * 装配了但写失败时只调用 onError 记日志。这样「审计组件本身出问题」与
 * 「审计仓储出问题」两种情况都不会把 200 变成 500。
 */
export async function recordAudit(
  audit: AuditLogger | undefined,
  entry: AuditEntry,
  onError?: (error: unknown) => void
): Promise<void> {
  if (audit === undefined) return
  try {
    await audit.record(entry)
  } catch (error) {
    onError?.(error)
  }
}

/** 取请求来源 IP：直接信 Fastify 的 request.ip（未开 trustProxy 时就是 socket 地址） */
export function requestIp(request: FastifyRequest): string {
  return request.ip
}
