import { test, expect } from 'vitest'
import {
  activeMentionQuery,
  extractMentions,
  filterMentionMembers,
  removeMentionAfterEdit,
  splitMentionText,
  type MentionMember
} from './mentions.ts'

// @ 提及的纯函数：输入选择器查询串、发送前从文本还原 userId、删除后同步、渲染分段。

const members: MentionMember[] = [
  { id: 'u-zhang', name: '张三', ssoSub: 'A001', dept: '研发部' },
  { id: 'u-zhangsf', name: '张三丰', ssoSub: 'A002', dept: '研发部' },
  { id: 'u-li', name: '李四', ssoSub: 'B002', dept: '产品部' },
  { id: 'u-zhangqiang', name: '张强 (François)', ssoSub: 'C003', dept: '运营部' }
]

test('extractMentions 从最终文本里还原 userId，按出现顺序去重', () => {
  expect(extractMentions('@李四 看下，@张三 也看下', members)).toEqual(['u-li', 'u-zhang'])
  expect(extractMentions('@张三 你好 @张三 再来一次', members)).toEqual(['u-zhang'])
  expect(extractMentions('没有提到任何人', members)).toEqual([])
  expect(extractMentions('', members)).toEqual([])
  expect(extractMentions('@张三', [])).toEqual([])
})

test('extractMentions 最长匹配：@张三丰 不会同时算上张三', () => {
  expect(extractMentions('@张三丰 在吗', members)).toEqual(['u-zhangsf'])
})

test('extractMentions 支持名字里带空格，且名字后必须断开', () => {
  expect(extractMentions('@张强 (François) 你好', members)).toEqual(['u-zhangqiang'])
  // 后面紧跟字母/数字时视为更长名字的一部分，不认成「张三」
  expect(extractMentions('@张三丰丰 你好', [members[0]!])).toEqual([])
})

test('extractMentions 忽略文本里不存在的「@某某」', () => {
  expect(extractMentions('@王五 在吗', members)).toEqual([])
  // 邮箱里的 @ 不构成提及（域名不在成员表里）
  expect(extractMentions('a@b.com', members)).toEqual([])
})

test('removeMentionAfterEdit 删掉 @张三 后 mentions 里不再有张三', () => {
  const textBefore = '@张三 帮我看下这个'
  expect(extractMentions(textBefore, members)).toEqual(['u-zhang'])

  const textAfter = ' 帮我看下这个'
  expect(removeMentionAfterEdit(textAfter, ['u-zhang'], members)).toEqual([])
  // 还剩另一个人时只保留还在文本里的那个
  expect(removeMentionAfterEdit('@李四 帮我看下', ['u-zhang', 'u-li'], members)).toEqual(['u-li'])
  // 原 mentions 里的重复 id 会被去重
  expect(removeMentionAfterEdit('@李四 在吗', ['u-li', 'u-li'], members)).toEqual(['u-li'])
})

test('activeMentionQuery 只认光标前最近的 @，选中后尾随空格即结束', () => {
  expect(activeMentionQuery('你好 @张', 6)).toEqual({ start: 3, query: '张' })
  expect(activeMentionQuery('@', 1)).toEqual({ start: 0, query: '' })
  // 名字里允许空格：查询串可以带空格，但不能以空白结尾
  expect(activeMentionQuery('@张强 (Fr', 7)).toEqual({ start: 0, query: '张强 (Fr' })
  expect(activeMentionQuery('@张三 ', 4)).toBeNull()
  expect(activeMentionQuery('你好', 2)).toBeNull()
  expect(activeMentionQuery('@张\n三', 4)).toBeNull()
  expect(activeMentionQuery(`@${'很'.repeat(31)}`, 32)).toBeNull()
})

test('filterMentionMembers 按姓名与工号过滤，并限制返回条数', () => {
  expect(filterMentionMembers(members, '张').map((m) => m.id)).toEqual([
    'u-zhang',
    'u-zhangsf',
    'u-zhangqiang'
  ])
  expect(filterMentionMembers(members, 'b002').map((m) => m.id)).toEqual(['u-li'])
  expect(filterMentionMembers(members, '  ').length).toBe(members.length)
  expect(filterMentionMembers(members, '不存在的名字')).toEqual([])
  expect(filterMentionMembers(members, '', 1).length).toBe(1)
})

test('splitMentionText 把 @姓名 切成高亮段，前缀误匹配不会高亮', () => {
  expect(splitMentionText('@张三 你好', ['张三'])).toEqual([
    { text: '@张三', mention: true },
    { text: ' 你好', mention: false }
  ])
  expect(splitMentionText('@张三丰 你好', ['张三'])).toEqual([
    { text: '@张三丰 你好', mention: false }
  ])
  expect(splitMentionText('普通文本', [])).toEqual([{ text: '普通文本', mention: false }])
  expect(splitMentionText('', ['张三'])).toEqual([])
})
