import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../src/config.ts'
import { createPrismaClient } from '../src/db.ts'
import { createPrismaRepos } from '../src/repos/prisma.ts'
import { fetchScimUsers } from '../src/directory/scim.ts'
import { syncDirectory } from '../src/directory/sync.ts'

/**
 * 手动跑一次全量目录同步（首次建目录、排查同步问题时用）。
 * 不参与服务运行；`pnpm --filter @im/server exec tsx scripts/sync-once.ts`。
 *
 * 仓库根目录的 .env 不会自动加载（tsx 不像 `node --env-file`），
 * 这里用 Node 22 自带的 process.loadEnvFile 读一次。
 * 注意它**只补充未设置的键**：shell 里已存在的同名变量优先，不会被 .env 覆盖；
 * 排查「连错库 / 用错令牌」时先确认当前 shell 没有残留的 DATABASE_URL / SSO_* 导出。
 * 注意：不要把令牌或连接串打印出来。
 */
const envPath = fileURLToPath(new URL('../../../.env', import.meta.url))
if (existsSync(envPath)) {
  process.loadEnvFile(envPath)
}

const config = loadConfig(process.env)
const prisma = createPrismaClient(config.databaseUrl)

try {
  const repos = createPrismaRepos(prisma)
  const result = await syncDirectory({
    users: repos.users,
    fetchUsers: () => fetchScimUsers({ baseUrl: config.scimBaseUrl, token: config.scimToken })
  })
  const total = await repos.users.count()

  // 只打印统计数字，不打印任何配置、令牌或人员明细
  console.log(
    `目录同步完成：目录 ${result.total} 人，新增 ${result.created}，更新 ${result.updated}，` +
      `停用 ${result.deactivated}；库内共 ${total} 人`
  )
  process.exitCode = 0
} catch (error) {
  // 同步失败时不要打印堆栈里的请求头（可能含令牌），只留错误信息
  console.error(`目录同步失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  await prisma.$disconnect()
}
