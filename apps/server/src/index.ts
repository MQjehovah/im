import { buildApp } from './app.ts'
import { findUnmatchedAdminSubs } from './auth/admin.ts'
import {
  ORPHAN_ATTACHMENT_MAX_AGE_MS,
  cleanupOrphanAttachments
} from './chat/attachments.ts'
import { cleanupExpiredUploads } from './chat/uploads.ts'
import { loadConfig } from './config.ts'

const config = loadConfig(process.env)
const app = buildApp({ config })

/** 定时全量同步间隔：24 小时；手动同步走 /api/admin/sync */
const SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * 孤儿附件清理间隔：6 小时。
 * 上传后 24 小时仍未绑定消息的附件（用户放弃发送 / 发送失败）连同对象一起删掉，
 * 否则每次上传都会在 MinIO 与附件表里留下一条永远不会被引用的垃圾。
 */
const ATTACHMENT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000

// 优雅关闭：收到信号后先停止接收新请求，再退出进程。
// 用 process.exitCode 而不是 process.exit()，让 pino transport 的缓冲日志有机会落盘。
let closing = false
let closed = false
let syncTimer: NodeJS.Timeout | undefined
let cleanupTimer: NodeJS.Timeout | undefined

/**
 * 执行一次目录同步。
 * 同步失败只记日志：目录数据短暂过期不应该让整个 IM 起不来或退不出去。
 * 返回值只用于启动自检判断「这次到底有没有成功」。
 */
async function runSync(reason: string): Promise<boolean> {
  try {
    const result = await app.runDirectorySync()
    app.log.info(result, `目录同步完成（${reason}）`)
    return true
  } catch (error) {
    app.log.error(error, `目录同步失败（${reason}），等待下次重试`)
    return false
  }
}

/**
 * 管理员白名单自检：配置了 `IM_ADMIN_SUBS`，但同步完成后库里一个工号都对不上，
 * 说明工号写错（或这个人不在目录里），结果就是「配了却永远无效」。
 * 只在同步成功后才检查：同步失败时库是旧数据，报警只会误导排查方向。
 */
async function warnIfAdminWhitelistUnmatched(): Promise<void> {
  if (config.adminSubs.length === 0) return
  const unmatched = await findUnmatchedAdminSubs(app.imRepos.users, config.adminSubs)
  if (unmatched.length < config.adminSubs.length) return
  app.log.warn(
    { adminSubs: config.adminSubs },
    `管理员白名单里的工号在用户表中一个都没找到（${config.adminSubs.join('、')}），请检查 IM_ADMIN_SUBS（工号逐字匹配，注意前导空格）`
  )
}

/**
 * 执行一次孤儿附件清理。
 * 失败只记日志：清理是后台维护动作，不应该影响服务可用性；
 * 单条失败会在下一轮重试（对象没删掉时行也会保留，见 cleanupOrphanAttachments）。
 */
async function runAttachmentCleanup(reason: string): Promise<void> {
  try {
    const result = await cleanupOrphanAttachments(
      { repos: app.imRepos, store: app.imObjectStore },
      { maxAgeMs: ORPHAN_ATTACHMENT_MAX_AGE_MS }
    )
    app.log.info(result, `孤儿附件清理完成（${reason}）`)
    const uploads = await cleanupExpiredUploads({
      repos: app.imRepos,
      store: app.imObjectStore
    })
    app.log.info(uploads, `过期分片上传清理完成（${reason}）`)
  } catch (error) {
    app.log.error(error, `孤儿附件清理失败（${reason}），等待下次重试`)
  }
}

async function closeApp(): Promise<void> {
  if (closed) return
  closed = true
  // 定时器必须在关闭时清掉：否则测试或容器里残留的 timer 会拖住进程
  if (syncTimer !== undefined) {
    clearInterval(syncTimer)
    syncTimer = undefined
  }
  if (cleanupTimer !== undefined) {
    clearInterval(cleanupTimer)
    cleanupTimer = undefined
  }
  await app.close()
}

async function shutdown(signal: string): Promise<void> {
  if (closing) return
  closing = true
  app.log.info(`收到 ${signal}，正在关闭服务`)
  try {
    await closeApp()
  } catch (error) {
    app.log.error(error, '关闭服务失败')
    process.exitCode = 1
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT')
})
process.on('SIGTERM', () => {
  void shutdown('SIGTERM')
})

try {
  // 对象存储必须先就绪：附件功能不可用时启动流程直接失败（最直观的排障入口）。
  // 桶名不合法、MinIO 连不上、权限不足都会在这里抛错，由下方 catch 记日志并退出。
  try {
    await app.imObjectStore.ensureBucket()
  } catch (error) {
    app.log.error(error, '对象存储初始化失败（请检查 MINIO_* 配置与 MinIO 服务状态）')
    throw error
  }

  await app.listen({ port: config.port, host: '0.0.0.0' })

  // 启动后异步跑一次同步，不阻塞也不影响服务可用；定时器同样不阻止进程退出
  void (async () => {
    const synced = await runSync('启动')
    if (synced) {
      await warnIfAdminWhitelistUnmatched().catch((error: unknown) => {
        app.log.error(error, '管理员白名单自检失败')
      })
    }
  })()
  syncTimer = setInterval(() => {
    void runSync('定时')
  }, SYNC_INTERVAL_MS)
  syncTimer.unref()

  // 孤儿附件清理：启动时先跑一次（不阻塞 listen），之后每 6 小时一次；失败只记日志
  void runAttachmentCleanup('启动')
  cleanupTimer = setInterval(() => {
    void runAttachmentCleanup('定时')
  }, ATTACHMENT_CLEANUP_INTERVAL_MS)
  cleanupTimer.unref()
} catch (error) {
  app.log.error(error, '服务启动失败')
  process.exitCode = 1
  await closeApp().catch(() => {})
}
