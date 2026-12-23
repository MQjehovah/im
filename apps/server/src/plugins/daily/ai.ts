import type { ImPluginContext } from '../types.ts'

export interface DailyAiMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/**
 * 每日工作台直连平台模型网关（OpenAI 兼容 `/chat/completions`）。
 * 不走零号员工 Agent：Agent 每个用户只有一个串行 worker，每日简报自动分析一旦卡住
 * 会阻塞用户后续的 AI 助手对话，造成「Agent 思考超时」。
 */
export async function callDailyAi(
  ctx: ImPluginContext,
  messages: readonly DailyAiMessage[],
  options: { maxTokens: number; timeoutMs?: number }
): Promise<string> {
  const { baseUrl, apiKey, model } = ctx.config.dailyAi
  if (apiKey === null || apiKey.trim() === '') {
    throw new Error('未配置每日工作台模型密钥')
  }
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  let response: Response
  try {
    response = await ctx.fetchImpl(url, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: options.maxTokens,
        temperature: 0.2,
        stream: false
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 45_000)
    })
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('模型调用超时')
    }
    throw new Error('模型服务连接失败')
  }
  const text = await response.text().catch(() => '')
  let parsed: unknown = null
  try {
    parsed = text.trim() === '' ? null : (JSON.parse(text) as unknown)
  } catch {
    parsed = null
  }
  if (!response.ok) {
    const message = response.status === 401 || response.status === 403 ? '模型授权失败' : `模型请求失败（${response.status}）`
    throw new Error(message)
  }
  const record =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  const choices = record?.choices
  const first = Array.isArray(choices) ? choices[0] : undefined
  const message =
    typeof first === 'object' && first !== null ? (first as Record<string, unknown>).message : undefined
  const content =
    typeof message === 'object' && message !== null
      ? (message as Record<string, unknown>).content
      : undefined
  if (typeof content !== 'string' || content.trim() === '') {
    throw new Error('模型未返回有效内容')
  }
  return content.trim()
}
