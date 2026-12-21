/**
 * SCIM 2.0 目录接口的最小只读客户端。
 * SSO 侧只暴露 `GET /scim/v2/Users`（分页），本模块只负责取全量人员，
 * 不做任何字段规范化——映射交给 `map.ts`，写库交给 `sync.ts`。
 */

/** SCIM 企业扩展的 schema URN：工号与部门都在这个扩展里 */
export const SCIM_ENTERPRISE_SCHEMA =
  'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'

/** 企业扩展里本服务关心的字段 */
export interface ScimEnterpriseUser {
  employeeNumber?: string
  department?: string
}

/**
 * 一条 SCIM 用户资源（只声明用到的字段）。
 * `userName` 就是工号；生产数据里存在带前导空格的值，必须逐字保留。
 */
export interface ScimUserResource {
  id?: string
  externalId?: string
  userName: string
  name?: {
    formatted?: string
    givenName?: string
    familyName?: string
  }
  displayName?: string
  active?: boolean
  emails?: Array<{ value: string; type?: string; primary?: boolean }>
  phoneNumbers?: Array<{ value: string; type?: string; primary?: boolean }>
  meta?: { resourceType?: string; created?: string; lastModified?: string; location?: string }
  [SCIM_ENTERPRISE_SCHEMA]?: ScimEnterpriseUser
}

/** SCIM 列表响应：分页字段 + 本次返回的资源 */
export interface ScimListResponse {
  schemas?: string[]
  totalResults: number
  itemsPerPage?: number
  startIndex?: number
  Resources: ScimUserResource[]
}

/** 默认每页取 500 条：316 人的目录一次就够，未来增长也只是多翻几页 */
export const SCIM_PAGE_SIZE = 500

/** 单次请求超时：目录接口卡住时宁可整次同步失败，也不要把进程挂在这里 */
const SCIM_TIMEOUT_MS = 15_000

/** 最多尝试次数（含首次）与首次退避时长；退避按 1s / 2s 指数增长 */
const SCIM_MAX_ATTEMPTS = 3
const SCIM_RETRY_BASE_DELAY_MS = 1000

/** 默认退避实现：测试注入假的 sleep，避免真的等 3 秒 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 带状态码的上游错误：只有这里能拿到 status，用于判断是否值得重试 */
class ScimRequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ScimRequestError'
    this.status = status
  }
}

/**
 * 是否值得重试：429 是限流（等一会儿就好），5xx 是上游临时故障。
 * 401/403/404 等 4xx 是配置问题（令牌错、地址错），重试只会拖长故障发现时间。
 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500
}

/** 错误信息里保留的上游响应体长度上限，避免把整页 HTML 塞进日志 */
const MAX_ERROR_BODY = 500

/** 页大小归一：非正整数一律回落默认值 */
function normalizePageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isInteger(pageSize) || pageSize <= 0) {
    return SCIM_PAGE_SIZE
  }
  return pageSize
}

/** 截断上游错误体；失败响应可能很大，日志与错误信息都只需要开头一段 */
function truncate(text: string): string {
  return text.length <= MAX_ERROR_BODY ? text : `${text.slice(0, MAX_ERROR_BODY)}…（已截断）`
}

/** 取一页并校验响应外形；任何异常都转成中文错误，不把上游原文直接抛给调用方 */
async function fetchPage(
  fetchImpl: typeof fetch,
  url: string,
  token: string
): Promise<ScimListResponse> {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
    // 超时同时覆盖「连不上」与「连上了但不返回」两种情况
    signal: AbortSignal.timeout(SCIM_TIMEOUT_MS)
  })

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new ScimRequestError(
      `SCIM 目录接口返回 HTTP ${response.status}：${truncate(body)}`,
      response.status
    )
  }

  let json: unknown
  try {
    json = await response.json()
  } catch {
    throw new Error('SCIM 目录接口返回体不是合法 JSON')
  }

  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new Error('SCIM 目录接口返回体不是对象')
  }

  const page = json as Partial<ScimListResponse>
  if (!Array.isArray(page.Resources)) {
    throw new Error('SCIM 目录接口返回体缺少 Resources 数组')
  }
  if (typeof page.totalResults !== 'number') {
    // 没有 totalResults 就无法校验「是否取满」：残缺快照比直接失败更危险
    throw new Error('SCIM 目录接口返回体缺少 totalResults，无法校验目录完整性')
  }

  return { totalResults: page.totalResults, Resources: page.Resources }
}

/**
 * 取一页，并对 429 / 5xx 做有界重试（最多 3 次尝试，退避 1s、2s）。
 * 其它错误（401/403/404、JSON 不合法等）立即抛出：配置或接口契约问题重试没有意义。
 */
async function fetchPageWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  sleep: (ms: number) => Promise<void>
): Promise<ScimListResponse> {
  let lastError: unknown

  for (let attempt = 1; attempt <= SCIM_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      // 第 2 次尝试前等 1s，第 3 次前等 2s
      await sleep(SCIM_RETRY_BASE_DELAY_MS * 2 ** (attempt - 2))
    }

    try {
      return await fetchPage(fetchImpl, url, token)
    } catch (error) {
      if (!(error instanceof ScimRequestError) || !isRetryableStatus(error.status)) throw error
      lastError = error
    }
  }

  // 最后一次仍失败：抛出的是带最后状态码与响应体片段的那个错误
  throw lastError
}

/**
 * 取回目录里的全量用户。
 *
 * 翻页从 `startIndex=1` 开始，每次按实际返回条数推进（而不是盲目 `+= count`）。
 * 拉完必须校验「去重后的条数 >= totalResults」：少一条都抛错，绝不把残缺快照当全量返回
 * （残缺快照会让 syncDirectory 把没抓到的人批量判为离职）。这里不重试整轮——
 * 单页的 429/5xx 已在 fetchPageWithRetry 里处理，整轮重试只会放大问题。
 *
 * `sleep` 可注入：测试用假实现避免真的等退避时间。
 */
export async function fetchScimUsers(p: {
  baseUrl: string
  token: string
  pageSize?: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}): Promise<ScimUserResource[]> {
  const fetchImpl = p.fetchImpl ?? fetch
  const sleep = p.sleep ?? defaultSleep
  const count = normalizePageSize(p.pageSize)
  // 基地址末尾的斜杠去掉，避免拼出 `//scim/v2/Users`
  const base = p.baseUrl.replace(/\/+$/, '')

  const users: ScimUserResource[] = []
  let startIndex = 1
  let total = Number.POSITIVE_INFINITY
  // 以**首页**的 totalResults 为基准：后续翻页若报出不同总数，说明上游在翻页期间变了
  // （最典型的是一次「第二页 total=0 但还有数据」），此时既不能当全量、也不能当残缺重试
  let baselineTotal: number | undefined

  while (users.length < total) {
    const url = `${base}/scim/v2/Users?startIndex=${startIndex}&count=${count}`
    const page = await fetchPageWithRetry(fetchImpl, url, p.token, sleep)

    if (baselineTotal === undefined) {
      baselineTotal = page.totalResults
    } else if (page.totalResults !== baselineTotal) {
      throw new Error(
        `SCIM 目录分页结果不稳定（首页 totalResults=${baselineTotal}，本次 ${page.totalResults}），拒绝生成残缺快照`
      )
    }
    total = baselineTotal

    if (page.Resources.length === 0) {
      // 还没取满就遇到空页：上游分页异常。残缺快照绝不能当成全量交给 syncDirectory，
      // 否则没抓到的人会被 markInactiveExcept 整体判为离职（不在这里重试整轮，直接失败）
      if (total === 0) break
      throw new Error(`SCIM 目录返回不完整（拿到 ${users.length} / 期望 ${total}）`)
    }

    users.push(...page.Resources)
    startIndex += page.Resources.length
  }

  if (users.length < total) {
    throw new Error(`SCIM 目录返回不完整（拿到 ${users.length} / 期望 ${total}）`)
  }

  // 上游把同一个人返回多次时，去重后人数会少于 totalResults，同样视为残缺
  const uniqueCount = new Set(users.map((user) => user.userName)).size
  if (uniqueCount < total) {
    throw new Error(`SCIM 目录返回重复用户（去重后 ${uniqueCount} / 期望 ${total}）`)
  }

  return users
}
