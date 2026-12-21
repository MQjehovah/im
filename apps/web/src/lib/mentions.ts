/**
 * @ 提及相关的纯函数（不依赖 Vue/Pinia，可直接单测）。
 *
 * 设计取舍：发送时不维护一份「mention 列表对象」，而是在提交前用
 * `extractMentions` 从**最终文本**里重新扫一遍 `@姓名`。
 * 这样「删掉 @张三」「撤销输入」「整段粘贴」都不需要额外同步逻辑，
 * 文本就是唯一真相；服务端仍会再按会话成员过滤一次（防脏数据）。
 */

/** @ 选择器需要的成员字段：姓名用于插入与匹配，工号用于过滤 */
export interface MentionMember {
  id: string
  name: string
  /** 工号；老接口/缓存里可能没有，缺失时只按姓名过滤 */
  ssoSub?: string
  dept?: string
}

/** 渲染分段：连续普通文本合成一段，被 @ 的名字单独一段 */
export interface MentionSegment {
  text: string
  mention: boolean
}

/** 名字后面还跟着这些字符时不算「说完了」，避免「张三」误匹配「张三丰」 */
const NAME_TAIL = /[\p{L}\p{N}_]/u

/** 输入框里的 @ 查询串（`start` 是 `@` 的下标） */
export interface ActiveMentionQuery {
  start: number
  query: string
}

/** 名字按字符数降序：同一位置优先匹配最长名字 */
function sortByLongestName(members: readonly MentionMember[]): MentionMember[] {
  return [...members]
    .filter((member) => member.name.trim() !== '')
    .sort((x, y) => Array.from(y.name).length - Array.from(x.name).length)
}

function hasNameBoundary(text: string, end: number): boolean {
  if (end >= text.length) return true
  return !NAME_TAIL.test(text.charAt(end))
}

/**
 * 输入 `@` 后继续打字时的查询串：光标前最近一个 `@` 到光标之间的内容。
 *
 * 返回 null 的情况：没有 `@`、跨行、出现第二个 `@`、或以空白结尾
 * （选中成员后我们插入的是 `@姓名 `，尾随空格让 token 立刻结束，
 * 否则选择器会刚选完又弹出来）。
 */
export function activeMentionQuery(text: string, caret: number): ActiveMentionQuery | null {
  const end = Math.max(0, Math.min(Math.floor(caret), text.length))
  if (end === 0) return null
  const start = text.lastIndexOf('@', end - 1)
  if (start === -1) return null

  const query = text.slice(start + 1, end)
  if (query.includes('\n') || query.includes('\r')) return null
  // 尾随空白 = token 已经结束（例如刚插入的 `@张三 `）
  if (query !== '' && /\s$/.test(query)) return null
  // 查询串不允许无限长：超过名字上限的输入只当普通文字
  if (Array.from(query).length > 30) return null
  return { start, query }
}

/** 按姓名或工号过滤候选成员（大小写不敏感）；`limit` 控制浮层最多显示几行 */
export function filterMentionMembers(
  members: readonly MentionMember[],
  query: string,
  limit = 8
): MentionMember[] {
  const keyword = query.trim().toLowerCase()
  const matched =
    keyword === ''
      ? [...members]
      : members.filter(
          (member) =>
            member.name.toLowerCase().includes(keyword) ||
            (member.ssoSub ?? '').toLowerCase().includes(keyword)
        )
  return matched.slice(0, Math.max(0, limit))
}

/**
 * 从最终文本里还原被 @ 的 userId 列表（按出现顺序去重）。
 *
 * 只认成员表里的名字：文本里的 `@随便什么` 不会变成一次提醒。
 * 名字长的优先匹配，因此「@张三丰」不会同时把「张三」算进去；
 * 名字后面必须是标点/空白/结尾，否则视为名字的一部分（同样是为了避免前缀误伤）。
 */
export function extractMentions(
  text: string,
  members: readonly MentionMember[]
): string[] {
  if (text === '' || members.length === 0) return []
  const sorted = sortByLongestName(members)
  const ids: string[] = []
  const seen = new Set<string>()

  let index = 0
  while (index < text.length) {
    const at = text.indexOf('@', index)
    if (at === -1) break

    let matched = false
    for (const member of sorted) {
      const name = member.name.trim()
      if (!text.startsWith(name, at + 1)) continue
      if (!hasNameBoundary(text, at + 1 + name.length)) continue
      if (!seen.has(member.id)) {
        seen.add(member.id)
        ids.push(member.id)
      }
      index = at + 1 + name.length
      matched = true
      break
    }
    if (!matched) index = at + 1
  }
  return ids
}

/**
 * 编辑输入框后同步待发送的 mentions：只保留文本里仍然存在的 `@姓名`。
 *
 * 例如把 `@张三 你好` 里的 `@张三` 删掉后，张三就不该再收到提醒。
 * 用重新扫描而不是监听删除范围：粘贴/撤销/全选替换都走同一条判断。
 */
export function removeMentionAfterEdit(
  text: string,
  mentions: readonly string[],
  members: readonly MentionMember[]
): string[] {
  const present = new Set(extractMentions(text, members))
  return [...new Set(mentions)].filter((id) => present.has(id))
}

/**
 * 把消息正文切成「普通文本 / @姓名」两段，供渲染层用强调色高亮。
 * 没有可用姓名（例如成员缓存还没加载）时整段当普通文本，不乱拆。
 */
export function splitMentionText(text: string, names: readonly string[]): MentionSegment[] {
  if (text === '') return []
  const sorted = [...new Set(names.map((name) => name.trim()).filter((name) => name !== ''))].sort(
    (x, y) => Array.from(y).length - Array.from(x).length
  )
  if (sorted.length === 0) return [{ text, mention: false }]

  const segments: MentionSegment[] = []
  let plain = ''
  let index = 0
  while (index < text.length) {
    if (text.charAt(index) !== '@') {
      plain += text.charAt(index)
      index += 1
      continue
    }

    const matched = sorted.find(
      (name) => text.startsWith(name, index + 1) && hasNameBoundary(text, index + 1 + name.length)
    )
    if (matched === undefined) {
      plain += '@'
      index += 1
      continue
    }
    if (plain !== '') {
      segments.push({ text: plain, mention: false })
      plain = ''
    }
    segments.push({ text: `@${matched}`, mention: true })
    index += 1 + matched.length
  }
  if (plain !== '') segments.push({ text: plain, mention: false })
  return segments
}
