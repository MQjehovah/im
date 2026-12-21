/**
 * 管理后台前端纯函数（不依赖 Vue/Pinia/DOM，可直接单测）。
 *
 * 包含：审计查询串构造、CSV 导出（UTF-8 BOM、CRLF、公式注入中和）、
 * 审计日志按游标连续翻页收集与导出文件名生成。
 */

// ---------------------------------------------------------------------------
// 类型：与后端管理接口响应字段保持一致（日期均为 ISO 字符串）
// ---------------------------------------------------------------------------

/** 应用列表项：列表永不返回 key 明文或 keyHash，只给前缀 */
export interface AdminApp {
  id: string
  name: string
  keyPrefix: string
  enabled: boolean
  createdBy: string
  createdAt: string
  lastUsedAt: string | null
}

/** 机器人配置项 */
export interface AdminBot {
  id: string
  userId: string
  name: string
  mode: 'external' | 'builtin'
  webhookUrl: string | null
  webhookSecret: string | null
  appId: string | null
  enabled: boolean
  createdAt: string
}

/** 管理后台概览指标 */
export interface AdminOverview {
  activeUsers: number
  bots: number
  apps: number
  lastSyncedAt: string | null
}

/** 审计日志行 */
export interface AuditLog {
  id: string
  actorId: string
  action: string
  targetType: string
  targetId: string | null
  detail: unknown
  ip: string
  createdAt: string
}

/** 审计筛选条件：from/to 为 ISO 串或空串 */
export interface AuditFilters {
  action: string
  actorId: string
  from: string
  to: string
}

/** 组织架构同步结果 */
export interface SyncResult {
  total: number
  created: number
  updated: number
  deactivated: number
}

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 审计日志列表页默认每页条数（与服务端默认一致） */
export const AUDIT_PAGE_LIMIT = 50

/** 导出时每页拉取的条数 */
export const AUDIT_EXPORT_PAGE_SIZE = 100

/** 单次导出最多收集的审计日志条数 */
export const AUDIT_EXPORT_MAX = 1000

// ---------------------------------------------------------------------------
// 审计查询串
// ---------------------------------------------------------------------------

/** 追加一个非空查询参数（trim 后为空则忽略，值做 encodeURIComponent） */
function appendQueryParam(
  parts: string[],
  key: string,
  value: string | null | undefined
): void {
  if (value === null || value === undefined) return
  const trimmed = value.trim()
  if (trimmed === '') return
  parts.push(`${key}=${encodeURIComponent(trimmed)}`)
}

/**
 * 构造 `/api/admin/audit` 的查询串（不带 `?`，不含路径）。
 * 按 action、actorId、from、to、cursor 顺序只追加非空项，始终追加 limit
 * （缺省为 AUDIT_PAGE_LIMIT）。
 */
export function buildAuditQuery(
  filters: AuditFilters,
  options: { cursor?: string | null; limit?: number } = {}
): string {
  const parts: string[] = []
  appendQueryParam(parts, 'action', filters.action)
  appendQueryParam(parts, 'actorId', filters.actorId)
  appendQueryParam(parts, 'from', filters.from)
  appendQueryParam(parts, 'to', filters.to)
  appendQueryParam(parts, 'cursor', options.cursor)
  const limit = options.limit ?? AUDIT_PAGE_LIMIT
  parts.push(`limit=${encodeURIComponent(String(limit))}`)
  return parts.join('&')
}

// ---------------------------------------------------------------------------
// CSV 导出
// ---------------------------------------------------------------------------

/** 公式注入危险首字符：= + - @、制表符、回车 */
const FORMULA_LEADING = /^[=+\-@\t\r]/

/**
 * 把任意值转成合法的 CSV 单元格：
 * - null/undefined → 空串（最终输出 `""`）；对象走 JSON.stringify；其它 String；
 * - 首字符为 `= + - @`、`\t`、`\r` 时前置单引号 `'` 中和公式注入；
 * - 内部双引号双写，整体包在双引号中；字段里的换行原样保留在引号内。
 */
export function csvCell(value: unknown): string {
  let text: string
  if (value === null || value === undefined) {
    text = ''
  } else if (typeof value === 'object') {
    text = JSON.stringify(value) ?? ''
  } else {
    text = String(value)
  }
  if (FORMULA_LEADING.test(text)) text = `'${text}`
  return `"${text.replaceAll('"', '""')}"`
}

/** 审计 CSV 表头（固定列顺序） */
const AUDIT_CSV_HEADER = '时间,操作者,动作,目标类型,目标ID,详情,IP'

/**
 * 把审计日志转成可下载的 CSV 文本：
 * 以 UTF-8 BOM（`\uFEFF`）开头，CRLF 换行，表头固定，每格经 csvCell 处理。
 */
export function auditLogsToCsv(logs: readonly AuditLog[]): string {
  const lines = [AUDIT_CSV_HEADER]
  for (const log of logs) {
    const detail = log.detail === null || log.detail === undefined ? '' : JSON.stringify(log.detail)
    const cells = [
      log.createdAt,
      log.actorId,
      log.action,
      log.targetType,
      log.targetId ?? '',
      detail,
      log.ip
    ]
    lines.push(cells.map((cell) => csvCell(cell)).join(','))
  }
  return `\uFEFF${lines.join('\r\n')}`
}

// ---------------------------------------------------------------------------
// 审计分页收集与文件名
// ---------------------------------------------------------------------------

/**
 * 按游标连续翻页收集审计日志（收集器本身不拼 query，筛选条件由调用方闭包绑定）。
 *
 * 从 `cursor=null` 起以 `limit=AUDIT_EXPORT_PAGE_SIZE` 拉取，直到：
 * - `nextCursor` 为 null/空串；
 * - 当前页返回空日志；
 * - 收集数量达到 `max`（缺省 AUDIT_EXPORT_MAX），超出部分截断；
 * - `nextCursor` 与当前游标相同或指向已请求过的游标（防止死循环）。
 */
export async function collectAuditPages(
  fetchPage: (input: {
    cursor: string | null
    limit: number
  }) => Promise<{ logs: AuditLog[]; nextCursor: string | null }>,
  _filters: AuditFilters,
  max?: number
): Promise<AuditLog[]> {
  const rawCap = max ?? AUDIT_EXPORT_MAX
  const cap = Number.isFinite(rawCap) ? Math.max(0, Math.floor(rawCap)) : AUDIT_EXPORT_MAX
  if (cap <= 0) return []

  const collected: AuditLog[] = []
  const seenCursors = new Set<string>()
  let cursor: string | null = null

  while (collected.length < cap) {
    const page = await fetchPage({ cursor, limit: AUDIT_EXPORT_PAGE_SIZE })
    if (page.logs.length === 0) break
    for (const log of page.logs) {
      collected.push(log)
      if (collected.length >= cap) break
    }
    if (collected.length >= cap) break

    const next = page.nextCursor
    if (next === null || next === '') break
    // 游标没有前进（与当前相同或指回已请求过的游标）：立即中断，避免死循环
    if (next === cursor || seenCursors.has(next)) break
    seenCursors.add(next)
    cursor = next
  }

  return collected
}

/** 两位补零 */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 生成审计导出文件名：`im-audit-YYYYMMDD-HHmm.csv`（本地时间）。
 */
export function auditCsvFileName(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0')
  const month = pad2(now.getMonth() + 1)
  const day = pad2(now.getDate())
  const hour = pad2(now.getHours())
  const minute = pad2(now.getMinutes())
  return `im-audit-${year}${month}${day}-${hour}${minute}.csv`
}
