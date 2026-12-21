/**
 * 文件名中间省略。
 *
 * 文件气泡固定宽 240px，长文件名换行会把整行撑高、把大小挤到看不见；
 * 只做尾部省略又会把扩展名吃掉（`季度…` 看不出是什么文件）。
 * 所以按字符数在中间截断，保留扩展名与开头若干个字。
 */

/** 扩展名最长按这么多字符算（`.tar.gz` 这种复合扩展名也够用） */
const MAX_EXTENSION_LENGTH = 10

/** 文件名分成「主干 + 扩展名」；隐藏文件（`.gitignore`）不算扩展名 */
export function splitExtension(name: string): { base: string; extension: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return { base: name, extension: '' }
  const extension = name.slice(dot)
  if (extension.length > MAX_EXTENSION_LENGTH) return { base: name, extension: '' }
  return { base: name.slice(0, dot), extension }
}

/**
 * 超过 `maxChars` 时在中间插省略号，结果长度不超过 `maxChars`（能放下的话）。
 * 例：`2026 年第四季度华东区销售数据汇总.xlsx` → `2026 年第四…数据汇总.xlsx`
 */
export function middleEllipsize(name: string, maxChars = 26): string {
  const trimmed = name.trim()
  if (trimmed === '') return ''
  if (trimmed.length <= maxChars) return trimmed
  if (maxChars <= 1) return '…'

  const { base, extension } = splitExtension(trimmed)
  // 扩展名自己就占满预算时，退化成尾部省略，至少还能看出是什么文件
  const budget = maxChars - extension.length - 1
  if (budget < 2) {
    return `…${trimmed.slice(-(maxChars - 1))}`
  }

  const head = Math.ceil(budget * 0.6)
  const tail = budget - head
  const headText = base.slice(0, head)
  const tailText = tail > 0 ? base.slice(-tail) : ''
  return `${headText}…${tailText}${extension}`
}
