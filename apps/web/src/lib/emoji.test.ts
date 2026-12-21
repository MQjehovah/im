import { describe, expect, it } from 'vitest'
import {
  EMOJI_CATEGORIES,
  EMOJI_QUICK_REACTIONS,
  MAX_RECENT_EMOJIS,
  filterEmoji,
  insertEmojiAtSelection,
  readRecentEmojis,
  rememberEmoji,
  RECENT_EMOJI_STORAGE_KEY
} from './emoji.ts'

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    }
  }
}

describe('emoji constants', () => {
  it('exposes quick reactions and four populated categories', () => {
    expect(EMOJI_QUICK_REACTIONS).toHaveLength(6)
    expect(EMOJI_QUICK_REACTIONS).toContain('👍')
    expect(EMOJI_CATEGORIES.length).toBeGreaterThanOrEqual(4)
    const ids = EMOJI_CATEGORIES.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const category of EMOJI_CATEGORIES) {
      expect(category.items.length).toBeGreaterThanOrEqual(24)
      for (const item of category.items) {
        expect(item.emoji.trim().length).toBeGreaterThan(0)
        expect(item.label.trim().length).toBeGreaterThan(0)
      }
    }
  })
})

describe('insertEmojiAtSelection', () => {
  it('inserts at caret and replaces selection', () => {
    expect(insertEmojiAtSelection('hello world', '😀', 5, 5)).toEqual({
      text: 'hello😀 world',
      caret: 7
    })
    expect(insertEmojiAtSelection('abc', '👍', 1, 2)).toEqual({ text: 'a👍c', caret: 3 })
  })

  it('clamps out-of-range selection and swaps reversed indices', () => {
    expect(insertEmojiAtSelection('abc', '🎉', 99, 99)).toEqual({ text: 'abc🎉', caret: 5 })
    expect(insertEmojiAtSelection('abc', '🎉', -5, -1)).toEqual({ text: '🎉abc', caret: 2 })
    expect(insertEmojiAtSelection('abcd', '😀', 3, 1)).toEqual({ text: 'a😀d', caret: 3 })
  })
})

describe('recent emoji storage', () => {
  it('reads empty/corrupt/non-array safely', () => {
    const storage = createMemoryStorage()
    expect(readRecentEmojis(storage)).toEqual([])
    storage.setItem(RECENT_EMOJI_STORAGE_KEY, '{bad')
    expect(readRecentEmojis(storage)).toEqual([])
    storage.setItem(RECENT_EMOJI_STORAGE_KEY, JSON.stringify({ a: 1 }))
    expect(readRecentEmojis(storage)).toEqual([])
  })

  it('dedupes, puts newest first and caps at max', () => {
    const storage = createMemoryStorage()
    expect(rememberEmoji('👍', storage)).toEqual(['👍'])
    expect(rememberEmoji('❤️', storage)).toEqual(['❤️', '👍'])
    expect(rememberEmoji('👍', storage)).toEqual(['👍', '❤️'])
    for (let i = 0; i < MAX_RECENT_EMOJIS + 5; i += 1) {
      rememberEmoji(String.fromCodePoint(0x1f600 + i), storage)
    }
    const stored = readRecentEmojis(storage)
    expect(stored).toHaveLength(MAX_RECENT_EMOJIS)
  })
})

describe('filterEmoji', () => {
  it('filters by label and category', () => {
    expect(filterEmoji('笑').some((item) => item.emoji === '😂')).toBe(true)
    const faces = filterEmoji('', 'faces')
    expect(faces.length).toBeGreaterThan(0)
    expect(faces.every((item) => typeof item.emoji === 'string')).toBe(true)
  })
})
