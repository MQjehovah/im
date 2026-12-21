/**
 * 聊天业务错误：自带 HTTP 状态码，路由层只需 `error.status` 映射，不必再判断错误文案。
 *
 * 单独成文件是为了避免「业务层 ← 路由层」的循环引用：
 * `conversations.ts` / `messages.ts` 抛它，`routes.ts` 捕获并映射状态码。
 * 一律用 404 表示「非成员 / 会话不存在」，避免泄露「这个会话存在但你无权访问」。
 */
export class ChatError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ChatError'
    this.status = status
  }
}
