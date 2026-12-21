<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElInput } from 'element-plus'
import { api, ApiError } from '../api.ts'
import { useLayout } from '../composables/useLayout.ts'
import { useSessionStore } from '../stores/session.ts'
import AppIcon from '../components/AppIcon.vue'
import UserList from '../components/UserList.vue'
import UserCard from '../components/UserCard.vue'
import {
  departmentGroups,
  filterUsers,
  mergeUsers,
  usersInDepartment,
  UNASSIGNED_DEPT_KEY,
  UNASSIGNED_DEPT_LABEL,
  type UserSummary
} from '../lib/filter.ts'

/**
 * 单次拉取上限：与服务端 `/api/users` 的 MAX_LIMIT 保持一致（apps/server/src/directory/routes.ts）。
 * 真实目录 316 人，500 留出增长余量；等人数接近 500 再上真正的分页，
 * 在那之前「超过上限」必须在界面上明示，不能静默少人。
 */
const DIRECTORY_LIMIT = 500

/** 搜索框防抖：300ms 内连续输入只发一次请求，服务端搜索只是补充，本地过滤是即时的 */
const SEARCH_DEBOUNCE_MS = 300

const session = useSessionStore()
const { mobile } = useLayout()

/** 点「发消息」后由 App 切到聊天页并打开该会话 */
const emit = defineEmits<{ openChat: [conversationId: string] }>()

/** 建会话请求进行中：挡住连点，按钮上给 loading */
const startingChat = ref(false)
/** 建会话失败提示，显示在名片按钮下方 */
const chatError = ref('')

/** 已加载的通讯录（首屏一次拉取，本地过滤基于它） */
const directory = ref<UserSummary[]>([])
/** 部门统计，来自 `/api/departments`（只含在职人员） */
const departments = ref<Array<{ dept: string; count: number }>>([])
/** 服务端搜索结果；null 表示当前没有搜索 */
const searchResults = ref<UserSummary[] | null>(null)

const q = ref('')
/** null = 全部同事 */
const selectedDept = ref<string | null>(null)
const selectedUser = ref<UserSummary | null>(null)

const loading = ref(true)
const searching = ref(false)
const error = ref('')

/** 左栏分组：空部门固定叫「未分配部门」并排在最后 */
const groups = computed(() => departmentGroups(departments.value))

/** 目录总人数：`/api/departments` 的人数求和，只统计在职人员，与 `/api/users` 同一口径 */
const directoryTotal = computed(() =>
  departments.value.reduce((sum, item) => sum + item.count, 0)
)

/**
 * 当前要展示的人：
 * 1. 有关键字时，本地即时命中加上服务端命中（服务端能覆盖尚未加载的人）；
 * 2. 再按左栏选中的部门过滤。
 */
const visibleUsers = computed<UserSummary[]>(() => {
  const keyword = q.value.trim()
  const matched =
    keyword === ''
      ? directory.value
      : mergeUsers(filterUsers(directory.value, keyword), searchResults.value ?? [])

  const dept = selectedDept.value
  return dept === null ? matched : usersInDepartment(matched, dept)
})

/** 当前视图是否顶到单次上限（真的超过 500 人时才会为 true） */
const cappedByLimit = computed(() => visibleUsers.value.length === DIRECTORY_LIMIT)

const selectedDeptLabel = computed<string | null>(() => {
  const dept = selectedDept.value
  if (dept === null) {
    return null
  }
  if (dept === UNASSIGNED_DEPT_KEY) {
    return UNASSIGNED_DEPT_LABEL
  }
  return groups.value.find((group) => group.key === dept)?.label ?? dept
})

const emptyText = computed(() => {
  if (error.value !== '') {
    // 加载失败时上方已有红色提示，列表里不要再写一句「还没有同事」
    return ''
  }
  if (searching.value) {
    return '搜索中…'
  }
  return q.value.trim() !== '' || selectedDept.value !== null
    ? '没有匹配的同事'
    : '通讯录里还没有同事'
})

/** 401 说明会话过期：直接回到登录门，而不是在通讯录里显示一句看不懂的报错 */
function handleError(err: unknown): void {
  if (err instanceof ApiError && err.status === 401) {
    session.user = null
    return
  }
  error.value =
    err instanceof ApiError ? err.message : '加载通讯录失败，请检查网络后重试'
}

/**
 * 打开与同事的单聊。
 * 服务端 `createDirect` 幂等：已经建过就返回同一个会话，所以不需要先查列表。
 */
async function startDirect(user: UserSummary): Promise<void> {
  if (startingChat.value) return
  startingChat.value = true
  chatError.value = ''
  try {
    const result = await api.post<{ conversation: { id: string } }>(
      '/api/conversations/direct',
      { userId: user.id }
    )
    emit('openChat', result.conversation.id)
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      session.user = null
      return
    }
    chatError.value = err instanceof ApiError ? err.message : '无法创建会话，请检查网络后重试'
  } finally {
    startingChat.value = false
  }
}

function selectUser(user: UserSummary): void {
  selectedUser.value = user
  // 换人时旧的错误提示不该跟着走
  chatError.value = ''
}

/** 手机：名片是从右侧滑出的整屏面板，返回箭头收起 */
function closeDetail(): void {
  selectedUser.value = null
  chatError.value = ''
}

async function loadDirectory(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const [users, deptStats] = await Promise.all([
      api.get<{ users: UserSummary[] }>(`/api/users?limit=${DIRECTORY_LIMIT}`),
      api.get<{ departments: Array<{ dept: string; count: number }> }>('/api/departments')
    ])
    directory.value = users.users
    departments.value = deptStats.departments
  } catch (err) {
    handleError(err)
  } finally {
    loading.value = false
  }
}

/** 只让最后一次搜索的结果落地：用户可能已经又改了关键字 */
let searchSeq = 0

async function runSearch(): Promise<void> {
  const keyword = q.value.trim()
  if (keyword === '') {
    searchResults.value = null
    return
  }

  const seq = ++searchSeq
  searching.value = true
  try {
    const result = await api.get<{ users: UserSummary[] }>(
      `/api/users?q=${encodeURIComponent(keyword)}&limit=${DIRECTORY_LIMIT}`
    )
    if (seq === searchSeq) {
      searchResults.value = result.users
      // 搜索成功说明接口是通的：把上一次加载失败的红条收掉
      error.value = ''
    }
  } catch (err) {
    if (seq === searchSeq) {
      handleError(err)
    }
  } finally {
    if (seq === searchSeq) {
      searching.value = false
    }
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined

watch(q, () => {
  // 关键字一改就把上一轮的服务端结果丢掉，避免「输入 a 显示 b 的结果」这种错位：
  // 新的服务端响应回来之前，列表只反映本地即时过滤
  searchResults.value = null
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    void runSearch()
  }, SEARCH_DEBOUNCE_MS)
})

onMounted(() => {
  void loadDirectory()
})

onBeforeUnmount(() => {
  clearTimeout(searchTimer)
})
</script>

<template>
  <main
    class="contacts"
    :class="{
      'contacts--mobile': mobile,
      'contacts--detail-open': mobile && selectedUser !== null
    }"
  >
    <!-- 左栏：部门筛选 -->
    <aside class="contacts__depts">
      <header class="contacts__depts-head">
        <h2 class="contacts__depts-title">通讯录</h2>
        <span class="contacts__depts-total im-num">{{ directoryTotal }} 人</span>
      </header>

      <div class="contacts__dept-list im-scroll">
        <button
          type="button"
          class="dept"
          :class="{ 'is-active': selectedDept === null }"
          @click="selectedDept = null"
        >
          <span class="dept__label im-truncate">全部同事</span>
          <span class="dept__count im-num">{{ directory.length }}</span>
        </button>

        <!-- 空部门在最后（departmentGroups 保证），组内就是那 315 人 -->
        <button
          v-for="group in groups"
          :key="group.key"
          type="button"
          class="dept"
          :class="{ 'is-active': selectedDept === group.key }"
          @click="selectedDept = group.key"
        >
          <span class="dept__label im-truncate">{{ group.label }}</span>
          <span class="dept__count im-num">{{ group.count }}</span>
        </button>
      </div>

      <p class="contacts__depts-foot">只统计在职人员</p>
    </aside>

    <!-- 中栏：搜索 + 成员列表 -->
    <section class="contacts__list">
      <div class="contacts__search">
        <ElInput v-model="q" placeholder="搜索姓名或工号" clearable>
          <template #prefix>
            <AppIcon name="search" :size="15" />
          </template>
        </ElInput>
        <p class="contacts__status">
          <span v-if="selectedDeptLabel">{{ selectedDeptLabel }} · </span>
          <span v-if="q.trim() !== ''">匹配 {{ visibleUsers.length }} 位</span>
          <span v-else>共 {{ visibleUsers.length }} 位</span>
          <span v-if="searching"> · 搜索中…</span>
        </p>
      </div>

      <div v-if="error !== ''" class="notice" role="alert">
        <AppIcon name="warning" :size="15" />
        <span class="notice__text im-break">{{ error }}</span>
        <button type="button" class="notice__action" @click="loadDirectory">重试</button>
      </div>

      <UserList
        :users="visibleUsers"
        :selected-id="selectedUser?.id ?? null"
        :loading="loading"
        :empty-text="emptyText"
        @select="selectUser"
      />

      <!-- 顶到单次上限时给一句明示：将来真超过 500 人，不能静默少人 -->
      <p v-if="cappedByLimit" class="contacts__capped">
        已显示前 {{ DIRECTORY_LIMIT }} 位，请用搜索精确查找
      </p>
    </section>

    <!-- 右栏：成员名片（手机上是整屏滑入面板） -->
    <section class="contacts__detail">
      <header class="contacts__detail-head">
        <button
          v-if="mobile"
          type="button"
          class="contacts__detail-back"
          title="返回通讯录"
          aria-label="返回通讯录"
          @click="closeDetail"
        >
          <AppIcon name="chevron-left" :size="22" />
        </button>
        <h2 class="contacts__detail-title">同事名片</h2>
      </header>
      <UserCard
        :user="selectedUser"
        :starting="startingChat"
        :error-text="chatError"
        @message="startDirect"
      />
    </section>
  </main>
</template>

<style scoped>
.contacts {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
}

/* --- 部门栏 --- */
.contacts__depts {
  display: flex;
  width: 200px;
  flex: none;
  flex-direction: column;
  border-right: 1px solid var(--im-border);
  background: var(--im-bg-subtle);
}

.contacts__depts-head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-2);
  padding: 0 14px;
  border-bottom: 1px solid var(--im-border-weak);
}

.contacts__depts-title {
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.contacts__depts-total {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.contacts__dept-list {
  min-height: 0;
  flex: 1;
  padding: 6px;
}

.dept {
  display: flex;
  width: 100%;
  height: 34px;
  align-items: center;
  justify-content: space-between;
  gap: var(--im-space-3);
  padding: 0 10px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  text-align: left;
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.dept:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.dept:active {
  background: var(--im-gray-100);
}

.dept.is-active {
  background: var(--im-accent-soft);
  color: var(--im-accent);
  font-weight: var(--im-weight-medium);
}

.dept__label {
  min-width: 0;
}

.dept__count {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-regular);
}

.contacts__depts-foot {
  flex: none;
  padding: 10px 16px;
  border-top: 1px solid var(--im-border-weak);
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

/* --- 成员列表 --- */
.contacts__list {
  display: flex;
  width: 320px;
  flex: none;
  flex-direction: column;
  border-right: 1px solid var(--im-border);
  background: var(--im-bg-surface);
}

.contacts__search {
  flex: none;
  padding: 10px 12px;
  border-bottom: 1px solid var(--im-border-weak);
}

.contacts__status {
  margin-top: 6px;
  padding: 0 2px;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
  line-height: 16px;
}

.notice {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--im-space-2);
  padding: 6px 12px;
  border-bottom: 1px solid var(--im-danger-border);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-12);
}

.notice__text {
  min-width: 0;
  flex: 1;
}

.notice__action {
  flex: none;
  padding: 0 6px;
  border: 1px solid currentColor;
  border-radius: var(--im-radius-sm);
  font-size: var(--im-font-12);
  line-height: 17px;
}

.notice__action:hover {
  background: var(--im-wash-strong);
}

.contacts__capped {
  flex: none;
  padding: 8px 12px;
  border-top: 1px solid var(--im-warning-border);
  background: var(--im-warning-soft);
  color: var(--im-warning);
  font-size: var(--im-font-12);
}

/* --- 名片栏 --- */
.contacts__detail {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
  overflow: hidden;
}

.contacts__detail-head {
  display: flex;
  height: var(--im-header-height);
  flex: none;
  align-items: center;
  gap: var(--im-space-3);
  padding: 0 16px;
  border-bottom: 1px solid var(--im-border);
  background: var(--im-bg-surface);
}

.contacts__detail-title {
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}


.contacts__detail :deep(.card) {
  min-height: 0;
  flex: 1;
}

/* 手机：部门栏收起，名片从右侧滑出整屏，不居中也不留半屏缝隙 */
@media (max-width: 767px) {
  .contacts__depts {
    display: none;
  }

  .contacts__list {
    width: 100%;
    flex: 1;
  }

  .contacts__detail {
    position: fixed;
    inset: 0;
    z-index: var(--im-z-dialog);
    visibility: hidden;
    background: var(--im-bg-app);
    transform: translateX(100%);
    transition:
      transform 220ms var(--im-ease),
      visibility 220ms var(--im-ease);
  }

  .contacts--detail-open .contacts__detail {
    visibility: visible;
    transform: translateX(0);
  }

  .contacts__detail-head {
    align-items: center;
    padding: 0 8px;
  }

  .contacts__detail-back {
    display: grid;
    width: 44px;
    height: 44px;
    flex: none;
    place-items: center;
    border-radius: var(--im-radius-sm);
    color: var(--im-text-secondary);
  }

  .contacts__detail-back:active {
    background: var(--im-bg-hover);
  }

  .contacts__search {
    padding: 10px 12px 6px;
  }
}
</style>
