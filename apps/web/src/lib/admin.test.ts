import { test, expect, vi } from 'vitest'
import {
  AUDIT_EXPORT_MAX,
  AUDIT_EXPORT_PAGE_SIZE,
  AUDIT_PAGE_LIMIT,
  auditCsvFileName,
  auditLogsToCsv,
  buildAuditQuery,
  collectAuditPages,
  csvCell
} from './admin.ts'
import type {
  AdminApp,
  AdminBot,
  AdminOverview,
  AuditFilters,
  AuditLog,
  SyncResult
} from './admin.ts'

// 管理后台前端纯函数：查询串、CSV 导出（防公式注入）、审计分页收集。
// 重点：CSV 字段转义后列结构不被破坏，分页在重复游标/到达上限时一定终止。

const EMPTY_FILTERS: AuditFilters = { action: '', actorId: '', from: '', to: '' }

function makeLog(id: string): AuditLog {
  return {
    id,
    actorId: 'admin-1',
    action: 'admin.sync',
    targetType: 'sync',
    targetId: null,
    detail: null,
    ip: '10.0.0.1',
    createdAt: '2026-12-22T00:00:00.000Z'
  }
}

/** 极简 RFC 4180 CSV 解析器：只用于验证输出字段能被正确还原 */
function parseCsv(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r' && csv[i + 1] === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      i++
    } else {
      field += ch
    }
  }
  row.push(field)
  rows.push(row)
  return rows
}

test('admin types match backend response fields', () => {
  const app: AdminApp = {
    id: 'app-1',
    name: '应用',
    keyPrefix: 'im_abc',
    enabled: true,
    createdBy: 'admin-1',
    createdAt: '2026-12-22T00:00:00.000Z',
    lastUsedAt: null
  }
  const bot: AdminBot = {
    id: 'bot-1',
    userId: 'u-1',
    name: '机器人',
    mode: 'builtin',
    webhookUrl: null,
    webhookSecret: null,
    appId: null,
    enabled: true,
    createdAt: '2026-12-22T00:00:00.000Z'
  }
  const overview: AdminOverview = {
    activeUsers: 1,
    bots: 2,
    apps: 3,
    lastSyncedAt: null
  }
  const sync: SyncResult = { total: 10, created: 1, updated: 2, deactivated: 3 }
  expect([app.keyPrefix, bot.mode, overview.bots, sync.total]).toEqual(['im_abc', 'builtin', 2, 10])
})

test('buildAuditQuery encodes filters and omits empty values', () => {
  expect(AUDIT_PAGE_LIMIT).toBe(50)
  expect(AUDIT_EXPORT_PAGE_SIZE).toBe(100)
  expect(AUDIT_EXPORT_MAX).toBe(1000)

  const query = buildAuditQuery(
    { action: 'admin.sync', actorId: '', from: '', to: '' },
    { cursor: 'a|b', limit: 20 }
  )
  expect(query.startsWith('?')).toBe(false)
  expect(query).toBe('action=admin.sync&cursor=a%7Cb&limit=20')
  expect(query).not.toContain('actorId')
  expect(query).not.toContain('from=')
  expect(query).not.toContain('to=')

  // 中文动作名按 UTF-8 编码
  expect(buildAuditQuery({ ...EMPTY_FILTERS, action: '管理员同步' })).toBe(
    `action=${encodeURIComponent('管理员同步')}&limit=50`
  )

  // 缺省 limit 为 50；cursor 为 null 或空白筛选值不追加
  expect(buildAuditQuery(EMPTY_FILTERS, { cursor: null })).toBe('limit=50')
  expect(buildAuditQuery({ action: '  ', actorId: ' ', from: '', to: '' })).toBe('limit=50')
  expect(buildAuditQuery(EMPTY_FILTERS, { cursor: '  ' })).toBe('limit=50')

  // 全部字段按固定顺序追加并逐项编码（含 + / = 与时间里的冒号）
  const from = '2026-12-22T00:00:00.000Z'
  const to = '2026-12-22T23:59:59.000Z'
  expect(
    buildAuditQuery(
      { action: 'admin.app.create', actorId: 'u 1', from, to },
      { cursor: 'next/cursor+1=' }
    )
  ).toBe(
    `action=admin.app.create&actorId=${encodeURIComponent('u 1')}` +
      `&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` +
      `&cursor=${encodeURIComponent('next/cursor+1=')}&limit=50`
  )
})

test('csvCell neutralizes formula injection and escapes quotes', () => {
  expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`)
  expect(csvCell('+1')).toBe(`"'+1"`)
  expect(csvCell('-2')).toBe(`"'-2"`)
  expect(csvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`)
  expect(csvCell('\t1+1')).toBe(`"'\t1+1"`)
  expect(csvCell('\r1+1')).toBe(`"'\r1+1"`)

  expect(csvCell('张三')).toBe('"张三"')
  expect(csvCell('a,b')).toBe('"a,b"')
  expect(csvCell('第一行\n第二行')).toBe('"第一行\n第二行"')
  expect(csvCell('say "hi"')).toBe('"say ""hi"""')
  // 只有首字符触发中和；中间出现等号不处理
  expect(csvCell('a=b')).toBe('"a=b"')
  expect(csvCell(' =1')).toBe('" =1"')

  expect(csvCell(null)).toBe('""')
  expect(csvCell(undefined)).toBe('""')
  expect(csvCell('')).toBe('""')
  expect(csvCell(0)).toBe('"0"')
  expect(csvCell(false)).toBe('"false"')
  expect(csvCell({ a: 1 })).toBe('"{""a"":1}"')
})

test('auditLogsToCsv starts with BOM and contains header and rows', () => {
  const logs: AuditLog[] = [
    {
      id: 'log-1',
      actorId: 'admin-1',
      action: 'admin.sync',
      targetType: 'sync',
      targetId: 'target,"quoted"\n第二行',
      detail: { note: '含,逗号', text: '第一行\n第二行' },
      ip: '10.0.0.1',
      createdAt: '2026-12-22T01:00:00.000Z'
    },
    {
      id: 'log-2',
      actorId: '=HYPERLINK("http://evil")',
      action: 'admin.app.create',
      targetType: 'app',
      targetId: null,
      detail: null,
      ip: '10.0.0.2',
      createdAt: '2026-12-22T02:00:00.000Z'
    }
  ]
  const csv = auditLogsToCsv(logs)
  expect(csv.charCodeAt(0)).toBe(0xfeff)
  expect(csv.split('\r\n')[0]).toBe('\uFEFF时间,操作者,动作,目标类型,目标ID,详情,IP')
  expect(csv.endsWith('\r\n')).toBe(false)
  // 字段内部的 \n 保留在引号内，不拆成额外行
  expect(csv).toContain('"target,""quoted""\n第二行"')
  expect(csv).toContain(',"","10.0.0.2"')

  const rows = parseCsv(csv.slice(1))
  expect(rows).toHaveLength(3)
  expect(rows[0]).toEqual(['时间', '操作者', '动作', '目标类型', '目标ID', '详情', 'IP'])
  expect(rows[1]).toEqual([
    '2026-12-22T01:00:00.000Z',
    'admin-1',
    'admin.sync',
    'sync',
    'target,"quoted"\n第二行',
    '{"note":"含,逗号","text":"第一行\\n第二行"}',
    '10.0.0.1'
  ])
  expect(rows[2]).toEqual([
    '2026-12-22T02:00:00.000Z',
    '\'=HYPERLINK("http://evil")',
    'admin.app.create',
    'app',
    '',
    '',
    '10.0.0.2'
  ])
  // 以 = 开头的操作者被前置单引号中和（单元格以 "' 开头）
  expect(csv).toContain('"\'=HYPERLINK(""http://evil"")"')

  // 空日志只导出 BOM + 表头
  expect(auditLogsToCsv([])).toBe('\uFEFF时间,操作者,动作,目标类型,目标ID,详情,IP')
})

test('collectAuditPages paginates until cursor ends or max reached', async () => {
  // 3 页、每页 2 条，第 3 页 nextCursor 为 null → 全部收集
  const pages: Record<string, { logs: AuditLog[]; nextCursor: string | null }> = {
    __start: { logs: [makeLog('1'), makeLog('2')], nextCursor: 'c1' },
    c1: { logs: [makeLog('3'), makeLog('4')], nextCursor: 'c2' },
    c2: { logs: [makeLog('5'), makeLog('6')], nextCursor: null }
  }
  const calls: Array<{ cursor: string | null; limit: number }> = []
  const fetchAll = vi.fn(
    async ({ cursor, limit }: { cursor: string | null; limit: number }) => {
      calls.push({ cursor, limit })
      return pages[cursor ?? '__start'] ?? { logs: [], nextCursor: null }
    }
  )
  const all = await collectAuditPages(fetchAll, EMPTY_FILTERS)
  expect(all.map((log) => log.id)).toEqual(['1', '2', '3', '4', '5', '6'])
  expect(calls).toEqual([
    { cursor: null, limit: AUDIT_EXPORT_PAGE_SIZE },
    { cursor: 'c1', limit: AUDIT_EXPORT_PAGE_SIZE },
    { cursor: 'c2', limit: AUDIT_EXPORT_PAGE_SIZE }
  ])

  // max=3：只请求必要页数（2 页凑够 3 条），并截断到 3 条
  const callsForMax: Array<string | null> = []
  const fetchCapped = vi.fn(async ({ cursor }: { cursor: string | null; limit: number }) => {
    callsForMax.push(cursor)
    return pages[cursor ?? '__start'] ?? { logs: [], nextCursor: null }
  })
  const capped = await collectAuditPages(fetchCapped, EMPTY_FILTERS, 3)
  expect(capped.map((log) => log.id)).toEqual(['1', '2', '3'])
  expect(callsForMax).toEqual([null, 'c1'])

  // nextCursor 与当前相同：拿到本页后立即终止，不无限循环
  const repeatCalls: Array<string | null> = []
  const fetchRepeat = vi.fn(
    async ({ cursor }: { cursor: string | null; limit: number }) => {
      repeatCalls.push(cursor)
      if (cursor === null) return { logs: [makeLog('r1')], nextCursor: 'same' }
      return { logs: [makeLog('r2')], nextCursor: 'same' }
    }
  )
  const repeated = await collectAuditPages(fetchRepeat, EMPTY_FILTERS)
  expect(repeated.map((log) => log.id)).toEqual(['r1', 'r2'])
  expect(repeatCalls).toEqual([null, 'same'])

  // 返回空日志立即终止，不再跟随 nextCursor
  const emptyFetch = vi.fn(async () => ({ logs: [] as AuditLog[], nextCursor: 'unexpected' }))
  expect(await collectAuditPages(emptyFetch, EMPTY_FILTERS)).toEqual([])
  expect(emptyFetch).toHaveBeenCalledTimes(1)

  // 默认上限 1000：每页 100 条且游标不结束，第 10 页后截断到 1000 条
  let pageNo = 0
  const endlessFetch = vi.fn(async () => {
    pageNo++
    const logs = Array.from({ length: AUDIT_EXPORT_PAGE_SIZE }, (_, i) =>
      makeLog(`${pageNo}-${i}`)
    )
    return { logs, nextCursor: `page-${pageNo + 1}` }
  })
  const maxed = await collectAuditPages(endlessFetch, EMPTY_FILTERS)
  expect(AUDIT_EXPORT_MAX).toBe(1000)
  expect(maxed).toHaveLength(1000)
  expect(endlessFetch).toHaveBeenCalledTimes(10)
  expect(maxed[0]?.id).toBe('1-0')
  expect(maxed[999]?.id).toBe('10-99')

  // max<=0 时不发起请求
  const neverFetch = vi.fn(async () => ({ logs: [makeLog('x')], nextCursor: null }))
  expect(await collectAuditPages(neverFetch, EMPTY_FILTERS, 0)).toEqual([])
  expect(neverFetch).not.toHaveBeenCalled()

  // 跨页游标成环（A→B→A）也能终止，不会无限请求
  const cycleCalls: Array<string | null> = []
  const fetchCycle = vi.fn(
    async ({ cursor }: { cursor: string | null; limit: number }) => {
      cycleCalls.push(cursor)
      if (cursor === null) return { logs: [makeLog('a')], nextCursor: 'A' }
      if (cursor === 'A') return { logs: [makeLog('b')], nextCursor: 'B' }
      return { logs: [makeLog('c')], nextCursor: 'A' }
    }
  )
  const cycled = await collectAuditPages(fetchCycle, EMPTY_FILTERS)
  expect(cycled.map((log) => log.id)).toEqual(['a', 'b', 'c'])
  expect(cycleCalls).toEqual([null, 'A', 'B'])
})

test('auditCsvFileName formats timestamp', () => {
  expect(auditCsvFileName(new Date(2026, 11, 22, 9, 5))).toBe('im-audit-20261222-0905.csv')
  expect(auditCsvFileName(new Date(2026, 0, 2, 0, 0))).toBe('im-audit-20260102-0000.csv')
  expect(auditCsvFileName(new Date(2027, 11, 31, 23, 59))).toBe('im-audit-20271231-2359.csv')
  expect(auditCsvFileName()).toMatch(/^im-audit-\d{8}-\d{4}\.csv$/)
})
