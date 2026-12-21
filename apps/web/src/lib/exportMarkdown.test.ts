import { describe, expect, test } from 'vitest'
import {
  MAX_EXPORT_MESSAGES,
  escapeMarkdown,
  exportFilename,
  formatExportDate,
  formatExportDateTime,
  toMarkdown
} from './exportMarkdown.ts'
import type { Message } from './messageGroup.ts'

// 导出 Markdown 的纯函数测试：逐段断言（含转义），与服务端 chat/export.ts 的格式一致。
// 时间都用「本地时间」构造再转 ISO，断言里的日期时间与运行机器时区无关。

/** 本地墙上时间 → ISO（Message.createdAt 是服务端给的 ISO 串） */
function iso(month: number, day: number, hour: number, minute: number): string {
  return new Date(2026, month - 1, day, hour, minute).toISOString()
}

/** 只关心导出用到的字段，其余补默认值 */
function message(overrides: Partial<Message> & Pick<Message, 'seq' | 'type'>): Message {
  return {
    id: `m-${overrides.seq}`,
    senderId: 'u-1',
    sender: { id: 'u-1', name: '张三' },
    content: { text: '' },
    createdAt: iso(12, 1, 14, 32),
    revokedAt: null,
    ...overrides
  }
}

describe('toMarkdown', () => {
  test('完整文档逐行比对：正文 / 引用 / 图片 / 卡片 / 已撤回', () => {
    const messages: Message[] = [
      message({
        seq: 1,
        type: 'text',
        sender: { id: 'u-1', name: '张三' },
        createdAt: iso(12, 1, 14, 32),
        content: { text: '这是消息正文', replyTo: { messageId: 'q', seq: 0, senderName: '王五', preview: '这是被引用的内容' } }
      }),
      message({
        seq: 2,
        type: 'image',
        sender: { id: 'u-2', name: '李四' },
        createdAt: iso(12, 1, 14, 35),
        attachment: {
          id: 'a-1',
          kind: 'image',
          name: '文件名.png',
          size: 1024,
          mime: 'image/png',
          width: 100,
          height: 100,
          duration: null
        }
      }),
      message({
        seq: 3,
        type: 'card',
        sender: { id: 'u-1', name: '张三' },
        createdAt: iso(12, 1, 14, 38),
        content: {
          text: '',
          card: {
            title: '对账提醒',
            fields: [
              { label: '金额', value: '¥1200' },
              { label: '状态', value: '待确认' }
            ]
          }
        }
      }),
      message({
        seq: 4,
        type: 'text',
        sender: { id: 'u-2', name: '李四' },
        createdAt: iso(12, 1, 14, 40),
        revokedAt: iso(12, 1, 14, 41),
        content: { text: '' }
      })
    ]

    const markdown = toMarkdown(messages, {
      conversationName: '知识库项目组',
      exportedAt: new Date(2026, 11, 1, 14, 32)
    })

    const expected = [
      '# 知识库项目组',
      '',
      '> 导出自 IM，共 4 条消息，2026-12-01',
      '',
      '**张三** 2026-12-01 14:32',
      '这是消息正文',
      '',
      '> 引用：这是被引用的内容',
      '',
      '**李四** 2026-12-01 14:35',
      '[图片] 文件名.png',
      '',
      '**张三** 2026-12-01 14:38',
      '[卡片] 对账提醒',
      '金额: ¥1200',
      '状态: 待确认',
      '',
      '**李四** 2026-12-01 14:40',
      '[已撤回]',
      ''
    ].join('\n')

    expect(markdown).toBe(expected)
  })

  test('导出顺序按 seq 升序：勾选顺序不影响文档顺序', () => {
    const first = message({
      seq: 1,
      type: 'text',
      sender: { id: 'u-1', name: '甲' },
      content: { text: '先发的' }
    })
    const second = message({
      seq: 2,
      type: 'text',
      sender: { id: 'u-2', name: '乙' },
      content: { text: '后发的' }
    })

    const markdown = toMarkdown([second, first], {
      conversationName: '测试群',
      exportedAt: new Date(2026, 11, 1, 0, 0)
    })

    expect(markdown.indexOf('先发的')).toBeLessThan(markdown.indexOf('后发的'))
    // 入参不能被就地排序
    expect([second, first].map((item) => item.seq)).toEqual([2, 1])
  })

  test('正文里的 Markdown 特殊字符被转义', () => {
    const markdown = toMarkdown(
      [
        message({
          seq: 1,
          type: 'text',
          content: { text: '# 免职通知 *重要* _请勿外传_ `rm -rf`' }
        })
      ],
      { conversationName: '安全组', exportedAt: new Date(2026, 11, 1, 9, 5) }
    )

    const lines = markdown.split('\n')
    expect(lines[5]).toBe('\\# 免职通知 \\*重要\\* \\_请勿外传\\_ \\`rm -rf\\`')
    expect(lines[5]?.startsWith('\\# ')).toBe(true)
    expect(escapeMarkdown('a*b_c`d#e\\f')).toBe('a\\*b\\_c\\`d\\#e\\\\f')
  })

  test('代码块原样保留，围栏外照常转义', () => {
    const code = '看这段：\n```ts\nconst a = 1 * 2 // #注释\n```\n结尾 *强调*'
    const escaped = escapeMarkdown(code)

    expect(escaped).toContain('const a = 1 * 2 // #注释')
    expect(escaped.endsWith('结尾 \\*强调\\*')).toBe(true)
    expect(escapeMarkdown('行内 `code`')).toBe('行内 \\`code\\`')
  })

  test('附件占位符：文件与语音', () => {
    const markdown = toMarkdown(
      [
        message({
          seq: 1,
          type: 'file',
          createdAt: iso(12, 1, 10, 0),
          content: { text: '附件说明' },
          attachment: {
            id: 'a-2',
            kind: 'file',
            name: '对账结果.xlsx',
            size: 2048,
            mime: 'application/vnd.ms-excel',
            width: null,
            height: null,
            duration: null
          }
        }),
        message({
          seq: 2,
          type: 'voice',
          createdAt: iso(12, 1, 10, 1),
          attachment: {
            id: 'a-3',
            kind: 'voice',
            name: 'voice.webm',
            size: 4096,
            mime: 'audio/webm',
            width: null,
            height: null,
            duration: 7
          }
        })
      ],
      { conversationName: '测试群', exportedAt: new Date(2026, 11, 1, 0, 0) }
    )

    expect(markdown).toContain('[文件] 对账结果.xlsx\n附件说明')
    expect(markdown).toContain('[语音] 7 秒')
  })

  test('会话名里的元字符也被转义（避免标题结构被用户输入破坏）', () => {
    const markdown = toMarkdown([], {
      conversationName: '#研发*组',
      exportedAt: new Date(2026, 11, 1, 0, 0)
    })
    expect(markdown.split('\n')[0]).toBe('# \\#研发\\*组')
    expect(markdown.split('\n')[2]).toBe('> 导出自 IM，共 0 条消息，2026-12-01')
  })

  test('文件名与时间格式', () => {
    expect(formatExportDate(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05')
    expect(formatExportDateTime(new Date(2026, 11, 1, 8, 7))).toBe('2026-12-01 08:07')
    expect(exportFilename('知识库项目组', new Date(2026, 11, 1, 0, 0))).toBe(
      '知识库项目组-2026-12-01.md'
    )
    expect(MAX_EXPORT_MESSAGES).toBe(200)
  })
})
