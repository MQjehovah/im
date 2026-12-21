import { describe, expect, it } from 'vitest'
import { isMyReaction, normalizeReactions, toggleReactionOp } from './reaction.ts'

describe('normalizeReactions', () => {
  it('filters invalid shapes and defaults to empty', () => {
    expect(normalizeReactions(undefined)).toEqual([])
    expect(normalizeReactions('bad')).toEqual([])
    expect(
      normalizeReactions([
        'bad',
        { emoji: '👍', userIds: ['u1', 'u1', 3] },
        { emoji: '', userIds: ['u1'] },
        { emoji: '🎉', userIds: 'bad' },
        { emoji: '🔥', userIds: [] }
      ])
    ).toEqual([{ emoji: '👍', userIds: ['u1'] }])
  })
})

describe('reaction helpers', () => {
  it('detects own reaction and chooses toggle op', () => {
    const reactions = [{ emoji: '👍', userIds: ['u1', 'u2'] }]
    expect(isMyReaction(reactions, '👍', 'u2')).toBe(true)
    expect(isMyReaction(reactions, '👍', 'u3')).toBe(false)
    expect(isMyReaction(undefined, '👍', 'u1')).toBe(false)
    expect(toggleReactionOp(reactions, '👍', 'u2')).toBe('remove')
    expect(toggleReactionOp(reactions, '👍', 'u3')).toBe('add')
  })
})
