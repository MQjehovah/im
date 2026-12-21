/**
 * 事务内绑定附件失败：条件更新（本人 + 未绑定）影响行数不为 1。
 *
 * 抛出它会中止 `appendWithAttachment` 的事务——刚插入的消息与自增的 `lastSeq`
 * 一起回滚，不会留下「消息在、附件没绑」的半截状态。
 * 业务层负责把它映射成 400（文案见 `message`）。
 */
export class AttachmentBindError extends Error {
  readonly attachmentId: string

  constructor(attachmentId: string) {
    super('附件已被使用，请重新上传')
    this.name = 'AttachmentBindError'
    this.attachmentId = attachmentId
  }
}
