/**
 * 未接通话快捷回复相关的纯函数（不依赖 Vue/Pinia，可直接单测）。
 */

export interface QuickReplyPreset {
  id: string
  label: string
  text: string
}

/** 快捷回复预设：第一条作为「回复」按钮的默认文案 */
export const QUICK_REPLIES: readonly QuickReplyPreset[] = [
  { id: 'later', label: '稍后回你', text: '刚在忙，没接到电话，稍后联系你。' },
  { id: 'callback', label: '马上回电', text: '看到了，马上给你回电。' },
  { id: 'busy', label: '现在不方便', text: '现在不方便接电话，晚点联系你。' }
]

/** 默认快捷回复文案：取第一条预设 */
export function defaultQuickReplyText(): string {
  return QUICK_REPLIES[0]?.text ?? ''
}

/** 只有单聊且关联到有效会话的通话记录才允许快捷回复 */
export function canQuickReply(item: { kind: string; conversationId: string | null }): boolean {
  return item.kind === 'direct' && typeof item.conversationId === 'string' && item.conversationId !== ''
}

/**
 * 决定打开会话时是否应用预设文案：
 * 已有非空草稿（trim 后非空）时保留原草稿且不覆盖；否则才应用预设文案。
 */
export function pickDraftForChat(input: {
  existingDraft: string
  presetText: string
}): { apply: boolean; text: string } {
  if (input.existingDraft.trim() !== '') {
    return { apply: false, text: input.existingDraft }
  }
  return { apply: true, text: input.presetText }
}
