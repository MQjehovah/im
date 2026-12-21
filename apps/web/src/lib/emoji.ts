/**
 * 内置 Emoji 清单与纯工具函数（不依赖第三方库，可直接单测）。
 * 只用于输入框插入与消息回应，不引入表情包/贴纸体系。
 */

export interface EmojiItem {
  emoji: string
  /** 中文名称/关键词：用于 aria-label、title 与简单过滤 */
  label: string
}

export interface EmojiCategory {
  id: string
  label: string
  items: EmojiItem[]
}

export const EMOJI_QUICK_REACTIONS: readonly string[] = ['👍', '❤️', '😂', '😮', '😢', '🙏']

export const EMOJI_CATEGORIES: readonly EmojiCategory[] = [
  {
    id: 'common',
    label: '常用',
    items: [
      { emoji: '👍', label: '赞' },
      { emoji: '👌', label: '好的' },
      { emoji: '👏', label: '鼓掌' },
      { emoji: '🙏', label: '感谢' },
      { emoji: '❤️', label: '爱心' },
      { emoji: '🎉', label: '庆祝' },
      { emoji: '🔥', label: '火热' },
      { emoji: '✅', label: '完成' },
      { emoji: '❌', label: '错误' },
      { emoji: '⭐', label: '星标' },
      { emoji: '💡', label: '想法' },
      { emoji: '📌', label: '置顶' },
      { emoji: '📢', label: '公告' },
      { emoji: '🔔', label: '提醒' },
      { emoji: '💯', label: '满分' },
      { emoji: '✨', label: '闪亮' },
      { emoji: '👀', label: '关注' },
      { emoji: '🤝', label: '握手' },
      { emoji: '💪', label: '加油' },
      { emoji: '🙌', label: '举手' },
      { emoji: '💬', label: '评论' },
      { emoji: '📝', label: '记录' },
      { emoji: '📎', label: '附件' },
      { emoji: '🎯', label: '目标' }
    ]
  },
  {
    id: 'faces',
    label: '表情',
    items: [
      { emoji: '😀', label: '笑脸' },
      { emoji: '😃', label: '开心' },
      { emoji: '😄', label: '大笑' },
      { emoji: '😁', label: '咧嘴笑' },
      { emoji: '😆', label: '眯眼笑' },
      { emoji: '😅', label: '汗笑' },
      { emoji: '😂', label: '笑哭' },
      { emoji: '🤣', label: '笑翻' },
      { emoji: '😊', label: '微笑' },
      { emoji: '😇', label: '天使' },
      { emoji: '🙂', label: '轻笑' },
      { emoji: '🙃', label: '倒脸' },
      { emoji: '😉', label: '眨眼' },
      { emoji: '😍', label: '喜欢' },
      { emoji: '🥰', label: '爱心脸' },
      { emoji: '😘', label: '飞吻' },
      { emoji: '😋', label: '好吃' },
      { emoji: '🤔', label: '思考' },
      { emoji: '🤨', label: '疑惑' },
      { emoji: '😐', label: '平静' },
      { emoji: '😑', label: '无语' },
      { emoji: '🙄', label: '白眼' },
      { emoji: '😴', label: '困了' },
      { emoji: '😮', label: '惊讶' },
      { emoji: '😲', label: '吃惊' },
      { emoji: '😢', label: '难过' },
      { emoji: '😭', label: '大哭' },
      { emoji: '😤', label: '生气' },
      { emoji: '😡', label: '愤怒' },
      { emoji: '🥳', label: '派对' },
      { emoji: '😎', label: '酷' },
      { emoji: '🤯', label: '爆炸头' }
    ]
  },
  {
    id: 'gestures',
    label: '手势',
    items: [
      { emoji: '👍', label: '赞' },
      { emoji: '👎', label: '踩' },
      { emoji: '👌', label: 'OK' },
      { emoji: '✌️', label: '胜利' },
      { emoji: '🤞', label: '交叉手指' },
      { emoji: '🤟', label: '爱你' },
      { emoji: '🤘', label: '摇滚' },
      { emoji: '👈', label: '向左' },
      { emoji: '👉', label: '向右' },
      { emoji: '👆', label: '向上' },
      { emoji: '👇', label: '向下' },
      { emoji: '☝️', label: '指上' },
      { emoji: '👋', label: '挥手' },
      { emoji: '🖐️', label: '张开手' },
      { emoji: '✋', label: '举手' },
      { emoji: '👏', label: '鼓掌' },
      { emoji: '🙌', label: '欢呼' },
      { emoji: '🤲', label: '双手' },
      { emoji: '🤝', label: '握手' },
      { emoji: '🙏', label: '感谢' },
      { emoji: '✍️', label: '写字' },
      { emoji: '💪', label: '肌肉' },
      { emoji: '👀', label: '眼睛' },
      { emoji: '🫡', label: '敬礼' }
    ]
  },
  {
    id: 'symbols',
    label: '符号',
    items: [
      { emoji: '✅', label: '完成' },
      { emoji: '❌', label: '错误' },
      { emoji: '❗', label: '感叹' },
      { emoji: '❓', label: '问号' },
      { emoji: '‼️', label: '双感叹' },
      { emoji: '⁉️', label: '疑问感叹' },
      { emoji: '💯', label: '满分' },
      { emoji: '🔥', label: '火' },
      { emoji: '✨', label: '闪亮' },
      { emoji: '⭐', label: '星星' },
      { emoji: '🌟', label: '发光星' },
      { emoji: '💡', label: '灯泡' },
      { emoji: '📌', label: '图钉' },
      { emoji: '📍', label: '定位' },
      { emoji: '🔔', label: '铃铛' },
      { emoji: '📢', label: '喇叭' },
      { emoji: '🎉', label: '礼花' },
      { emoji: '🎊', label: '彩球' },
      { emoji: '🧡', label: '橙心' },
      { emoji: '💛', label: '黄心' },
      { emoji: '💚', label: '绿心' },
      { emoji: '💙', label: '蓝心' },
      { emoji: '💜', label: '紫心' },
      { emoji: '🖤', label: '黑心' },
      { emoji: '🤍', label: '白心' },
      { emoji: '💔', label: '心碎' },
      { emoji: '💯', label: '一百分' },
      { emoji: '🚀', label: '火箭' },
      { emoji: '⚡', label: '闪电' },
      { emoji: '⏰', label: '闹钟' }
    ]
  }
]

export const RECENT_EMOJI_STORAGE_KEY = 'im:recent-emojis'
export const MAX_RECENT_EMOJIS = 16

export interface EmojiSelection {
  text: string
  caret: number
}

/** 在指定选区插入 emoji（UTF-16 下标安全）；越界自动夹紧，start > end 自动交换 */
export function insertEmojiAtSelection(
  text: string,
  emoji: string,
  selectionStart: number,
  selectionEnd: number
): EmojiSelection {
  const length = text.length
  const clamp = (value: number): number => {
    if (!Number.isFinite(value)) return length
    return Math.max(0, Math.min(length, Math.floor(value)))
  }
  let start = clamp(selectionStart)
  let end = clamp(selectionEnd)
  if (start > end) [start, end] = [end, start]
  return {
    text: text.slice(0, start) + emoji + text.slice(end),
    caret: start + emoji.length
  }
}

function storageOf(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): Pick<Storage, 'getItem' | 'setItem'> | null {
  if (storage !== undefined) return storage
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function readRecentEmojis(
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): string[] {
  const target = storageOf(storage)
  if (target === null) return []
  try {
    const raw = target.getItem(RECENT_EMOJI_STORAGE_KEY)
    if (raw === null || raw === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const result: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string' || item.trim() === '') continue
      if (result.includes(item)) continue
      result.push(item)
      if (result.length >= MAX_RECENT_EMOJIS) break
    }
    return result
  } catch {
    return []
  }
}

export function rememberEmoji(
  emoji: string,
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null
): string[] {
  const target = storageOf(storage)
  const clean = emoji.trim()
  if (clean === '') return readRecentEmojis(storage)
  const next = [clean, ...readRecentEmojis(storage).filter((item) => item !== clean)].slice(
    0,
    MAX_RECENT_EMOJIS
  )
  if (target !== null) {
    try {
      target.setItem(RECENT_EMOJI_STORAGE_KEY, JSON.stringify(next))
    } catch {
      // 隐私模式/配额满：只影响最近使用记录，不影响插入
    }
  }
  return next
}

/** 按分类与关键词过滤：query 匹配 emoji 本身或中文 label；categoryId 缺省/不存在则全部 */
export function filterEmoji(query: string, categoryId?: string): EmojiItem[] {
  const category =
    categoryId === undefined ? undefined : EMOJI_CATEGORIES.find((item) => item.id === categoryId)
  const source = category === undefined ? EMOJI_CATEGORIES.flatMap((item) => item.items) : category.items
  const keyword = query.trim().toLowerCase()
  if (keyword === '') return [...source]
  const seen = new Set<string>()
  const matched: EmojiItem[] = []
  for (const item of source) {
    if (seen.has(item.emoji)) continue
    if (item.emoji.includes(keyword) || item.label.toLowerCase().includes(keyword)) {
      seen.add(item.emoji)
      matched.push(item)
    }
  }
  return matched
}
