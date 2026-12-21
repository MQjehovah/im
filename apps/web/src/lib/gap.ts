/**
 * 历史窗口「空洞」检测的纯函数。
 *
 * 前端只按页拉历史（首屏一页、`beforeSeq` 往前翻），断线重连后也只补最新一页；
 * 于是本地缓存的 seq 集合很容易和真实历史不连续：
 * - 更早的一侧：已加载的最小 seq > 1（比如只缓存了 71–100）；
 * - 中间：两段已加载区间之间断开（比如重连后直接跳到 141–170）；
 * - 更新的一侧：已加载的最大 seq < 会话 lastSeq。
 *
 * 这里只负责「算清楚缺多少、往哪里翻」，不碰网络与状态，方便直接单测。
 */

/** 一条会话的窗口快照 */
export interface GapInput {
  /** 已加载且服务端已确认的 seq；可乱序、可重复，函数内部会去重排序 */
  readonly localSeqs: readonly number[]
  /** 会话最新的 seq（会话列表的 lastSeq 或 WS 推送里的最新值） */
  readonly lastSeq: number
  /** 单页大小，用来估算还要翻几页 */
  readonly pageSize: number
}

/** 缺口统计 */
export interface GapInfo {
  /** 已加载的最小 seq；一条都没加载时是 0 */
  readonly minSeq: number
  /** 已加载的最大 seq；一条都没加载时是 0 */
  readonly maxSeq: number
  /** 去重后的消息条数 */
  readonly loadedCount: number
  /** 比已加载最小 seq 更早、还没加载的条数 */
  readonly missingOlder: number
  /** 已加载区间内部空洞的条数 */
  readonly missingInternal: number
  /** 比已加载最大 seq 更新、还没加载的条数 */
  readonly missingNewer: number
  /** 缺口总数（三段之和） */
  readonly missingTotal: number
  /** 是否还有缺口；一条都没加载时不算缺口（首屏加载由 openConversation 负责） */
  readonly hasGap: boolean
  /** 「加载更多」的游标：`GET ...?beforeSeq=<这个值>` 能补最老的那段缺口；没有缺口时为 null */
  readonly fillBeforeSeq: number | null
  /** 补完所有缺口大约还要几页（按 pageSize 向上取整） */
  readonly missingPages: number
}

/** 大于 0 的整数才算有效 seq；去重并按升序 */
function normalizeSeqs(localSeqs: readonly number[]): number[] {
  const unique = new Set<number>()
  for (const seq of localSeqs) {
    if (Number.isInteger(seq) && seq > 0) unique.add(seq)
  }
  return [...unique].sort((a, b) => a - b)
}

/** 把升序 seq 切成连续区间 */
function toRuns(seqs: readonly number[]): Array<{ min: number; max: number }> {
  const runs: Array<{ min: number; max: number }> = []
  for (const seq of seqs) {
    const last = runs[runs.length - 1]
    if (last !== undefined && seq === last.max + 1) {
      last.max = seq
      continue
    }
    runs.push({ min: seq, max: seq })
  }
  return runs
}

const EMPTY_GAP: GapInfo = {
  minSeq: 0,
  maxSeq: 0,
  loadedCount: 0,
  missingOlder: 0,
  missingInternal: 0,
  missingNewer: 0,
  missingTotal: 0,
  hasGap: false,
  fillBeforeSeq: null,
  missingPages: 0
}

/**
 * 计算窗口缺口。
 *
 * `fillBeforeSeq` 的选取规则：优先补「更早的一侧」（游标 = 已加载最小 seq）；
 * 更早一侧已经补齐时，补最老的那段内部空洞（游标 = 空洞上方那段区间的起点）。
 * 这样只要反复点「加载更多」，缺口会从下往上逐段收敛。
 */
export function computeGap(input: GapInput): GapInfo {
  const seqs = normalizeSeqs(input.localSeqs)
  if (seqs.length === 0) {
    // 还没加载任何消息：不是「窗口有洞」，而是还没开窗（首屏请求正在进行或失败）
    return EMPTY_GAP
  }

  const pageSize =
    Number.isInteger(input.pageSize) && input.pageSize > 0 ? input.pageSize : 30
  const lastSeq =
    Number.isFinite(input.lastSeq) && input.lastSeq > 0 ? Math.floor(input.lastSeq) : 0

  const runs = toRuns(seqs)
  const first = runs[0]
  const last = runs[runs.length - 1]
  if (first === undefined || last === undefined) return EMPTY_GAP

  const minSeq = first.min
  const maxSeq = last.max
  const missingOlder = minSeq - 1

  let missingInternal = 0
  for (let index = 1; index < runs.length; index += 1) {
    const previous = runs[index - 1]
    const current = runs[index]
    if (previous === undefined || current === undefined) continue
    missingInternal += current.min - previous.max - 1
  }

  const missingNewer = Math.max(0, lastSeq - maxSeq)
  const missingTotal = missingOlder + missingInternal + missingNewer

  let fillBeforeSeq: number | null = null
  if (missingOlder > 0) {
    // 往前翻到已加载最小 seq 之前
    fillBeforeSeq = minSeq
  } else if (runs.length > 1) {
    // 更早一侧完整：从最老的空洞上方那段区间的起点往前翻
    fillBeforeSeq = runs[1]?.min ?? null
  }

  return {
    minSeq,
    maxSeq,
    loadedCount: seqs.length,
    missingOlder,
    missingInternal,
    missingNewer,
    missingTotal,
    hasGap: missingTotal > 0,
    fillBeforeSeq,
    missingPages: Math.ceil(missingTotal / pageSize)
  }
}
