/**
 * 头像配色：按 id 哈希出稳定颜色，同一个人永远同一个底色。
 *
 * 只用低饱和底色 + 深一档同色系文字，和现有的冷灰界面能放在一起；
 * 不用品牌强调色，避免一屏头像全在抢注意力。
 */

export interface AvatarTone {
  bg: string
  fg: string
}

/** 8 色低饱和纯色（顺序固定，改顺序会让所有人的颜色变一次） */
export const AVATAR_TONES: readonly AvatarTone[] = [
  { bg: '#dbeafe', fg: '#1d4ed8' }, // 蓝
  { bg: '#dcfce7', fg: '#15803d' }, // 绿
  { bg: '#fef3c7', fg: '#a16207' }, // 黄
  { bg: '#fee2e2', fg: '#b91c1c' }, // 红
  { bg: '#ede9fe', fg: '#6d28d9' }, // 紫
  { bg: '#cffafe', fg: '#0e7490' }, // 青
  { bg: '#fae8ff', fg: '#a21caf' }, // 品红
  { bg: '#e2e8f0', fg: '#475569' } // 灰蓝
]

/** FNV-1a 32 位：短、稳定、无依赖；空串也能落到 0 号色 */
export function hashId(seed: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** 稳定取色下标：同一个 id 永远同一个值 */
export function avatarToneIndex(seed: string): number {
  return hashId(seed) % AVATAR_TONES.length
}

/** 取一组配色；不知道 id 时（还没补齐数据）用中性灰兜底 */
export function avatarTone(seed: string): AvatarTone {
  if (seed === '') return { bg: 'var(--im-bg-avatar)', fg: 'var(--im-text-secondary)' }
  const tone = AVATAR_TONES[avatarToneIndex(seed)]
  return tone ?? { bg: 'var(--im-bg-avatar)', fg: 'var(--im-text-secondary)' }
}

/** 头像首字：姓名可能带空格（"张强 (François)"），先 trim */
export function avatarInitial(name: string): string {
  return name.trim().charAt(0) || '?'
}

/** 群头像四宫格：取前 4 位成员的首字，不够 4 个就留空位 */
export function groupAvatarInitials(names: readonly string[], cells = 4): string[] {
  const initials: string[] = []
  for (let index = 0; index < cells; index += 1) {
    const name = names[index]
    initials.push(name === undefined ? '' : avatarInitial(name))
  }
  return initials
}

/** 在线状态点：本期只做样式，没有 presence 数据，统一按「未知」渲染 */
export type PresenceState = 'online' | 'offline' | 'unknown'

export function presenceClass(state: PresenceState): string {
  return `is-${state}`
}
