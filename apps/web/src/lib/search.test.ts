import { test, expect } from 'vitest'
import {
  SEARCH_HISTORY_KEY,
  SEARCH_HISTORY_MAX,
  SEARCH_MIN_QUERY_LENGTH,
  buildSearchQuery,
  highlight,
  isSearchQueryReady,
  parseSearchHistory,
  pushSearchHistory,
  searchSnippet,
  timeRangeToQuery
} from './search.ts'

// 消息搜索的前端纯函数：高亮切分、关键字长度判定、结果行文案。
// 重点：多个命中、大小写不敏感、关键字含正则元字符时不能崩。

test('highlight 切出匹配/非匹配片段', () => {
  expect(highlight('下周三的发布会，发布会三点开始', '发布会')).toEqual([
    { text: '下周三的', match: false },
    { text: '发布会', match: true },
    { text: '，', match: false },
    { text: '发布会', match: true },
    { text: '三点开始', match: false }
  ])
})

test('highlight 整段命中时不产生空片段', () => {
  expect(highlight('发布会', '发布会')).toEqual([{ text: '发布会', match: true }])
  expect(highlight('发布会', '发布')).toEqual([
    { text: '发布', match: true },
    { text: '会', match: false }
  ])
})

test('highlight 大小写不敏感，并保留原文大小写', () => {
  expect(highlight('Deploy Pipeline 已跑通', 'deploy pipeline')).toEqual([
    { text: 'Deploy Pipeline', match: true },
    { text: ' 已跑通', match: false }
  ])
})

test('highlight 关键字含正则元字符时按字面量匹配，不会抛错', () => {
  const cases: Array<[string, string, string]> = [
    ['版本(草稿)说明', '(草稿)', '(草稿)'],
    ['完成 100% 了', '100%', '100%'],
    ['星号 * 只出现一次', '*', '*'],
    ['单反斜杠 \\ 只出现一次', '\\', '\\'],
    ['数组 [1,2]', '[1,2]', '[1,2]'],
    ['问号? 与 点.', '?', '?']
  ]
  for (const [text, q, matched] of cases) {
    const segments = highlight(text, q)
    expect(segments.filter((seg) => seg.match).map((seg) => seg.text)).toEqual([matched])
    // 片段拼回去必须与原文完全一致：不丢字、不重复
    expect(segments.map((seg) => seg.text).join('')).toBe(text)
  }

  // 真正的正则里 `(` 单独出现是非法的：这里必须只是「没找到」，而不是抛错
  expect(highlight('没有任何括号', '(')).toEqual([{ text: '没有任何括号', match: false }])
  expect(highlight('星号 * 在这里', '(')).toEqual([{ text: '星号 * 在这里', match: false }])
})

test('highlight 空文本 / 空关键字 / 没命中都返回单段', () => {
  expect(highlight('', '发布')).toEqual([])
  expect(highlight('随便什么', '')).toEqual([{ text: '随便什么', match: false }])
  expect(highlight('随便什么', '   ')).toEqual([{ text: '随便什么', match: false }])
  expect(highlight('随便什么', '发布')).toEqual([{ text: '随便什么', match: false }])
})

test('highlight 关键字首尾空白被忽略（与请求参数同一口径）', () => {
  expect(highlight('搜索 发布会 内容', '  发布会  ')).toEqual([
    { text: '搜索 ', match: false },
    { text: '发布会', match: true },
    { text: ' 内容', match: false }
  ])
})

test('isSearchQueryReady：trim 后至少 2 个字符', () => {
  expect(SEARCH_MIN_QUERY_LENGTH).toBe(2)
  expect(isSearchQueryReady('发')).toBe(false)
  expect(isSearchQueryReady(' 发 ')).toBe(false)
  expect(isSearchQueryReady('')).toBe(false)
  expect(isSearchQueryReady('   ')).toBe(false)
  expect(isSearchQueryReady('发布')).toBe(true)
  expect(isSearchQueryReady(' 发布 ')).toBe(true)
  expect(isSearchQueryReady('ab')).toBe(true)
})

test('searchSnippet：摘要优先，附件名兜底，都空给占位', () => {
  expect(searchSnippet({ text: '正文摘要' })).toBe('正文摘要')
  expect(searchSnippet({ text: '', attachmentName: '季度预算.xlsx' })).toBe(
    '[文件] 季度预算.xlsx'
  )
  expect(searchSnippet({ text: '', attachmentName: '  ' })).toBe('[无文字内容]')
  expect(searchSnippet({ text: '' })).toBe('[无文字内容]')
})

test('timeRangeToQuery returns expected bounds', () => {
  // 用本地时间构造，确保「今日 00:00」按本地时区计算
  const now = new Date(2026, 11, 22, 15, 30, 0, 0)
  const nowMs = now.getTime()
  const dayMs = 24 * 60 * 60 * 1000
  const todayStart = new Date(2026, 11, 22, 0, 0, 0, 0)

  expect(timeRangeToQuery('all', now)).toEqual({})
  expect(timeRangeToQuery('all')).toEqual({})

  expect(timeRangeToQuery('today', now)).toEqual({
    from: todayStart.toISOString(),
    to: now.toISOString()
  })
  expect(timeRangeToQuery('7d', now)).toEqual({
    from: new Date(nowMs - 7 * dayMs).toISOString(),
    to: now.toISOString()
  })
  // now 也支持毫秒时间戳
  expect(timeRangeToQuery('30d', nowMs)).toEqual({
    from: new Date(nowMs - 30 * dayMs).toISOString(),
    to: new Date(nowMs).toISOString()
  })
})

test('buildSearchQuery includes filters only when present', () => {
  const now = new Date(2026, 11, 22, 15, 30, 0, 0)
  const nowMs = now.getTime()
  const dayMs = 24 * 60 * 60 * 1000

  // 最小查询：只有 q 与 limit
  expect(buildSearchQuery({ q: '发布 会', limit: 20, scope: 'all', range: 'all' })).toBe(
    `?q=${encodeURIComponent('发布 会')}&limit=20`
  )

  // 全局搜索忽略 conversationId
  expect(
    buildSearchQuery({
      q: '预算',
      limit: 20,
      scope: 'all',
      conversationId: 'c1',
      range: 'all'
    })
  ).toBe(`?q=${encodeURIComponent('预算')}&limit=20`)

  // 当前会话搜索带上 conversationId，且特殊字符被编码
  expect(
    buildSearchQuery({
      q: '预算',
      limit: 10,
      scope: 'current',
      conversationId: 'c 1&x=1',
      range: 'all'
    })
  ).toBe(
    `?q=${encodeURIComponent('预算')}&limit=10&conversationId=${encodeURIComponent('c 1&x=1')}`
  )

  // 空串 / null 不追加
  expect(
    buildSearchQuery({
      q: '预算',
      limit: 20,
      scope: 'current',
      conversationId: '',
      senderId: null,
      range: 'all',
      cursor: ''
    })
  ).toBe(`?q=${encodeURIComponent('预算')}&limit=20`)

  // senderId / from / to / cursor 全部编码并按固定顺序追加
  const from = new Date(nowMs - 7 * dayMs).toISOString()
  const to = now.toISOString()
  expect(
    buildSearchQuery({
      q: '发布',
      limit: 20,
      scope: 'all',
      senderId: 'u 1',
      range: '7d',
      cursor: 'a+b/c=',
      now
    })
  ).toBe(
    `?q=${encodeURIComponent('发布')}&limit=20` +
      `&senderId=${encodeURIComponent('u 1')}` +
      `&from=${encodeURIComponent(from)}` +
      `&to=${encodeURIComponent(to)}` +
      `&cursor=${encodeURIComponent('a+b/c=')}`
  )
})

test('pushSearchHistory dedupes trims and caps at 10', () => {
  expect(SEARCH_HISTORY_KEY).toBe('im:search-history')
  expect(SEARCH_HISTORY_MAX).toBe(10)

  expect(pushSearchHistory([], '  发布  ')).toEqual(['发布'])
  // 已存在则去重并移到最前
  expect(pushSearchHistory(['发布', '预算'], ' 预算 ')).toEqual(['预算', '发布'])
  expect(pushSearchHistory(['发布', '预算'], ' 发布 ')).toEqual(['发布', '预算'])
  // 空串忽略
  expect(pushSearchHistory(['发布'], '   ')).toEqual(['发布'])
  expect(pushSearchHistory(['发布'], '')).toEqual(['发布'])
  expect(pushSearchHistory([], '   ')).toEqual([])

  let history: string[] = []
  for (let i = 1; i <= 12; i++) history = pushSearchHistory(history, `关键字${i}`)
  expect(history).toHaveLength(10)
  expect(history[0]).toBe('关键字12')
  expect(history[9]).toBe('关键字3')
  expect(history).not.toContain('关键字2')
  expect(history).not.toContain('关键字1')

  // 自定义上限与不修改入参
  expect(pushSearchHistory(['a', 'b'], 'c', 2)).toEqual(['c', 'a'])
  const original = ['a']
  pushSearchHistory(original, 'b')
  expect(original).toEqual(['a'])
})

test('parseSearchHistory tolerates malformed input', () => {
  expect(parseSearchHistory(null)).toEqual([])
  expect(parseSearchHistory('')).toEqual([])
  expect(parseSearchHistory('not json')).toEqual([])
  expect(parseSearchHistory('{')).toEqual([])
  expect(parseSearchHistory('{"a":1}')).toEqual([])
  expect(parseSearchHistory('"发布"')).toEqual([])
  expect(parseSearchHistory('123')).toEqual([])
  expect(parseSearchHistory('null')).toEqual([])
  expect(parseSearchHistory('[1, 2, null, true]')).toEqual([])
  expect(parseSearchHistory('[]')).toEqual([])
  // 非字符串 / 空串 / 首尾空白被过滤，trim 后去重
  expect(parseSearchHistory('["发布", 123, "", "  ", null, " 预算 ", "发布"]')).toEqual([
    '发布',
    '预算'
  ])
  // 超长历史按上限截断
  const many = JSON.stringify(Array.from({ length: 12 }, (_, i) => `词${i}`))
  expect(parseSearchHistory(many)).toEqual(Array.from({ length: 10 }, (_, i) => `词${i}`))
})
