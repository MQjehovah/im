<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElButton, ElMessage, ElMessageBox } from 'element-plus'
import { ApiError } from '../../api.ts'
import AppIcon from '../AppIcon.vue'
import { formatFileSize } from '../../lib/compressImage.ts'
import { formatMessageTime } from '../../lib/messageTime.ts'
import {
  DRIVE_MAX_FILE_BYTES,
  type DriveItem,
  type DriveListing
} from '../../lib/workbench.ts'
import { driveApi } from '../../lib/workbenchApi.ts'

/**
 * 个人云盘页：文件夹浏览、上传（单文件 ≤200MB）、下载、新建文件夹、重命名、删除与回收站。
 */
const emit = defineEmits<{ back: [] }>()

const folderId = ref<string | null>(null)
const listing = ref<DriveListing | null>(null)
const loading = ref(false)
const error = ref('')
const busyItemId = ref<string | null>(null)
const downloadingId = ref<string | null>(null)
const uploadingName = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
let loadSeq = 0

const showTrash = ref(false)
const trashItems = ref<DriveItem[]>([])
const trashLoading = ref(false)
const trashError = ref('')
const trashBusyId = ref<string | null>(null)

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

async function load(parentId: string | null = folderId.value): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const next = await driveApi.listItems(parentId)
    if (seq !== loadSeq) return
    listing.value = next
    folderId.value = next.parent?.id ?? null
  } catch (err) {
    if (seq !== loadSeq) return
    error.value = messageOf(err, '云盘加载失败，请稍后重试')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

async function openFolder(id: string | null): Promise<void> {
  if (busyItemId.value !== null) return
  await load(id)
}

async function createFolder(): Promise<void> {
  let name = ''
  try {
    const result = await ElMessageBox.prompt('请输入文件夹名称', '新建文件夹', {
      confirmButtonText: '创建',
      cancelButtonText: '取消',
      inputPlaceholder: '文件夹名称',
      inputValidator: (value: string) => {
        const text = value.trim()
        if (text === '') return '名称不能为空'
        if (Array.from(text).length > 120) return '名称不能超过 120 个字符'
        return true
      }
    })
    name = String(result.value).trim()
  } catch {
    return
  }
  if (name === '') return
  try {
    await driveApi.createFolder(name, folderId.value)
    await load()
  } catch (err) {
    ElMessage.error(messageOf(err, '新建文件夹失败'))
  }
}

async function renameItem(item: DriveItem): Promise<void> {
  if (busyItemId.value !== null) return
  let name = ''
  try {
    const result = await ElMessageBox.prompt('请输入新的名称', '重命名', {
      confirmButtonText: '保存',
      cancelButtonText: '取消',
      inputValue: item.name,
      inputValidator: (value: string) => {
        const text = value.trim()
        if (text === '') return '名称不能为空'
        if (Array.from(text).length > 120) return '名称不能超过 120 个字符'
        return true
      }
    })
    name = String(result.value).trim()
  } catch {
    return
  }
  if (name === '' || name === item.name) return
  busyItemId.value = item.id
  try {
    await driveApi.renameItem(item.id, name)
    await load()
  } catch (err) {
    ElMessage.error(messageOf(err, '重命名失败'))
  } finally {
    busyItemId.value = null
  }
}

async function deleteItem(item: DriveItem): Promise<void> {
  if (busyItemId.value !== null) return
  try {
    await ElMessageBox.confirm(
      item.kind === 'folder'
        ? `文件夹「${item.name}」及其中内容会移入回收站，确定删除吗？`
        : `「${item.name}」会移入回收站，确定删除吗？`,
      '删除',
      { confirmButtonText: '移入回收站', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return
  }
  busyItemId.value = item.id
  try {
    await driveApi.deleteItem(item.id)
    await load()
  } catch (err) {
    ElMessage.error(messageOf(err, '删除失败'))
  } finally {
    busyItemId.value = null
  }
}

function triggerUpload(): void {
  if (uploadingName.value !== '') return
  const input = fileInput.value
  if (input === null) return
  input.value = ''
  input.click()
}

async function onFilesSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const files = input.files === null ? [] : Array.from(input.files)
  input.value = ''
  if (files.length === 0 || uploadingName.value !== '') return
  let uploadedAny = false
  for (const file of files) {
    if (file.size > DRIVE_MAX_FILE_BYTES) {
      ElMessage.error(`${file.name} 超过 200MB 大小限制`)
      continue
    }
    uploadingName.value = file.name
    try {
      await driveApi.uploadFile(file, folderId.value)
      uploadedAny = true
    } catch (err) {
      ElMessage.error(`${file.name} 上传失败：${messageOf(err, '请稍后重试')}`)
    } finally {
      uploadingName.value = ''
    }
  }
  if (uploadedAny) await load()
}

async function downloadItem(item: DriveItem): Promise<void> {
  if (item.kind !== 'file' || downloadingId.value !== null) return
  downloadingId.value = item.id
  try {
    const blob = await driveApi.downloadItem(item.id)
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = item.name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (err) {
    ElMessage.error(messageOf(err, '下载失败，请稍后重试'))
  } finally {
    downloadingId.value = null
  }
}

async function openTrash(): Promise<void> {
  showTrash.value = true
  trashLoading.value = true
  trashError.value = ''
  try {
    trashItems.value = await driveApi.listTrash()
  } catch (err) {
    trashError.value = messageOf(err, '回收站加载失败，请稍后重试')
  } finally {
    trashLoading.value = false
  }
}

async function reloadTrash(): Promise<void> {
  trashLoading.value = true
  trashError.value = ''
  try {
    trashItems.value = await driveApi.listTrash()
  } catch (err) {
    trashError.value = messageOf(err, '回收站加载失败，请稍后重试')
  } finally {
    trashLoading.value = false
  }
}

async function restoreItem(item: DriveItem): Promise<void> {
  if (trashBusyId.value !== null) return
  trashBusyId.value = item.id
  try {
    await driveApi.restoreItem(item.id)
    await reloadTrash()
  } catch (err) {
    ElMessage.error(messageOf(err, '恢复失败'))
  } finally {
    trashBusyId.value = null
  }
}

async function purgeItem(item: DriveItem): Promise<void> {
  if (trashBusyId.value !== null) return
  try {
    await ElMessageBox.confirm(
      `彻底删除后无法恢复，确定删除「${item.name}」吗？`,
      '彻底删除',
      { confirmButtonText: '彻底删除', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return
  }
  trashBusyId.value = item.id
  try {
    await driveApi.purgeItem(item.id)
    await reloadTrash()
  } catch (err) {
    ElMessage.error(messageOf(err, '彻底删除失败'))
  } finally {
    trashBusyId.value = null
  }
}

function goBack(): void {
  if (showTrash.value) {
    showTrash.value = false
    void load()
    return
  }
  emit('back')
}

function itemSubtitle(item: DriveItem): string {
  if (item.kind === 'folder') return '文件夹'
  const size = formatFileSize(item.size)
  const time = item.updatedAt ?? item.createdAt
  return time === null ? size : `${size} · ${formatMessageTime(time)}`
}

function breadcrumbLabel(id: string): string {
  const crumbs = listing.value?.breadcrumbs ?? []
  return crumbs.find((crumb) => crumb.id === id)?.name ?? '文件夹'
}

onMounted(() => {
  void load(null)
})
</script>

<template>
  <main class="drive-page">
    <header class="wb-page-head">
      <button type="button" class="wb-page-back" title="返回" aria-label="返回" @click="goBack">
        <AppIcon name="chevron-left" :size="20" />
      </button>
      <div class="wb-page-head__text">
        <h1 class="wb-page-title">{{ showTrash ? '回收站' : '云盘' }}</h1>
        <p v-if="!showTrash && listing !== null" class="wb-page-subtitle im-num">
          已用 {{ formatFileSize(listing.usedBytes) }} · {{ listing.totalItems }} 个项目
        </p>
      </div>
      <div class="wb-page-head__actions">
        <template v-if="!showTrash">
          <ElButton text :disabled="loading" @click="createFolder">
            <AppIcon name="folder" :size="16" />
            <span class="wb-btn-text">新建文件夹</span>
          </ElButton>
          <ElButton text :disabled="uploadingName !== ''" @click="triggerUpload">
            <AppIcon name="upload" :size="16" />
            <span class="wb-btn-text">{{ uploadingName !== '' ? '上传中…' : '上传文件' }}</span>
          </ElButton>
          <ElButton text :disabled="loading" @click="openTrash">
            <AppIcon name="trash" :size="16" />
            <span class="wb-btn-text">回收站</span>
            <span v-if="(listing?.trashCount ?? 0) > 0" class="drive-page__badge im-num">
              {{ (listing?.trashCount ?? 0) > 99 ? '99+' : listing?.trashCount }}
            </span>
          </ElButton>
          <ElButton text title="刷新" :disabled="loading" @click="load()">
            <AppIcon name="refresh" :size="16" />
          </ElButton>
        </template>
        <template v-else>
          <ElButton text title="刷新回收站" :disabled="trashLoading" @click="reloadTrash">
            <AppIcon name="refresh" :size="16" />
            <span class="wb-btn-text">刷新</span>
          </ElButton>
        </template>
      </div>
    </header>

    <input
      ref="fileInput"
      class="drive-page__file-input"
      type="file"
      multiple
      tabindex="-1"
      aria-hidden="true"
      @change="onFilesSelected"
    />

    <template v-if="!showTrash">
      <div class="drive-page__bar">
        <div class="drive-page__bar-inner">
          <nav class="drive-crumbs" aria-label="当前位置">
            <button
              type="button"
              class="drive-crumbs__item"
              :class="{ 'is-current': folderId === null }"
              @click="openFolder(null)"
            >
              云盘
            </button>
            <template v-for="crumb in listing?.breadcrumbs ?? []" :key="crumb.id">
              <AppIcon name="chevron-right" :size="13" class="drive-crumbs__sep" />
              <button
                type="button"
                class="drive-crumbs__item"
                :class="{ 'is-current': crumb.id === folderId }"
                @click="openFolder(crumb.id)"
              >
                {{ breadcrumbLabel(crumb.id) }}
              </button>
            </template>
          </nav>
          <span v-if="uploadingName !== ''" class="drive-page__upload" role="status">
            <span class="drive-page__spinner" aria-hidden="true" />
            <span class="im-truncate">正在上传 {{ uploadingName }}…</span>
          </span>
          <span v-else class="drive-page__hint">单文件不超过 200MB</span>
        </div>
      </div>

      <div class="drive-page__body im-scroll">
        <div class="drive-page__inner">
          <div v-if="error !== ''" class="wb-banner wb-banner--danger" role="alert">
            <AppIcon name="warning" :size="15" />
            <span class="wb-banner__text">{{ error }}</span>
            <button type="button" class="wb-banner__action" @click="load()">重试</button>
          </div>

          <div v-if="loading && listing === null" class="wb-loading">正在加载云盘…</div>

          <div v-else-if="listing !== null && listing.items.length === 0 && error === ''" class="wb-empty">
            <span class="wb-empty__icon"><AppIcon name="cloud" :size="28" /></span>
            <p class="wb-empty__title">{{ folderId === null ? '云盘还是空的' : '文件夹是空的' }}</p>
            <p class="wb-empty__text">上传文件或新建文件夹，随时在手机和电脑间访问。</p>
            <div class="drive-page__empty-actions">
              <ElButton type="primary" :disabled="uploadingName !== ''" @click="triggerUpload">
                <AppIcon name="upload" :size="16" />
                <span>上传文件</span>
              </ElButton>
              <ElButton @click="createFolder">
                <AppIcon name="folder" :size="16" />
                <span>新建文件夹</span>
              </ElButton>
            </div>
          </div>

          <ul v-else-if="listing !== null" class="drive-list">
            <li
              v-for="item in listing.items"
              :key="item.id"
              class="drive-row"
              :class="{ 'is-busy': busyItemId === item.id }"
            >
              <button
                type="button"
                class="drive-row__main"
                :title="item.kind === 'folder' ? `打开 ${item.name}` : `下载 ${item.name}`"
                @click="item.kind === 'folder' ? openFolder(item.id) : downloadItem(item)"
              >
                <span class="drive-row__icon" :class="item.kind === 'folder' ? 'is-folder' : 'is-file'">
                  <AppIcon :name="item.kind === 'folder' ? 'folder' : 'file'" :size="20" />
                </span>
                <span class="drive-row__body">
                  <span class="drive-row__name im-truncate">{{ item.name }}</span>
                  <span class="drive-row__sub im-num">{{ itemSubtitle(item) }}</span>
                </span>
              </button>
              <div class="drive-row__actions">
                <button
                  v-if="item.kind === 'file'"
                  type="button"
                  class="drive-row__action"
                  title="下载"
                  :aria-label="`下载 ${item.name}`"
                  :disabled="downloadingId === item.id"
                  @click="downloadItem(item)"
                >
                  <AppIcon name="download" :size="16" />
                </button>
                <button
                  type="button"
                  class="drive-row__action"
                  title="重命名"
                  :aria-label="`重命名 ${item.name}`"
                  :disabled="busyItemId !== null"
                  @click="renameItem(item)"
                >
                  <AppIcon name="edit" :size="16" />
                </button>
                <button
                  type="button"
                  class="drive-row__action drive-row__action--danger"
                  title="删除"
                  :aria-label="`删除 ${item.name}`"
                  :disabled="busyItemId !== null"
                  @click="deleteItem(item)"
                >
                  <AppIcon name="trash" :size="16" />
                </button>
              </div>
            </li>
          </ul>
        </div>
      </div>
    </template>

    <template v-else>
      <div class="drive-page__body im-scroll">
        <div class="drive-page__inner">
          <div v-if="trashError !== ''" class="wb-banner wb-banner--danger" role="alert">
            <AppIcon name="warning" :size="15" />
            <span class="wb-banner__text">{{ trashError }}</span>
            <button type="button" class="wb-banner__action" @click="reloadTrash">重试</button>
          </div>

          <div v-if="trashLoading && trashItems.length === 0" class="wb-loading">正在加载回收站…</div>

          <div v-else-if="trashItems.length === 0 && trashError === ''" class="wb-empty">
            <span class="wb-empty__icon"><AppIcon name="trash" :size="26" /></span>
            <p class="wb-empty__title">回收站是空的</p>
            <p class="wb-empty__text">删除的文件和文件夹会先进入这里，可以恢复或彻底删除。</p>
          </div>

          <ul v-else class="drive-list">
            <li
              v-for="item in trashItems"
              :key="item.id"
              class="drive-row"
              :class="{ 'is-busy': trashBusyId === item.id }"
            >
              <span class="drive-row__main drive-row__main--static">
                <span class="drive-row__icon" :class="item.kind === 'folder' ? 'is-folder' : 'is-file'">
                  <AppIcon :name="item.kind === 'folder' ? 'folder' : 'file'" :size="20" />
                </span>
                <span class="drive-row__body">
                  <span class="drive-row__name im-truncate">{{ item.name }}</span>
                  <span class="drive-row__sub im-num">
                    {{ item.kind === 'folder' ? '文件夹' : formatFileSize(item.size) }}
                    <template v-if="item.deletedAt !== null">
                      · 删除于 {{ formatMessageTime(item.deletedAt) }}
                    </template>
                  </span>
                </span>
              </span>
              <div class="drive-row__actions">
                <button
                  type="button"
                  class="drive-row__action drive-row__action--text"
                  :disabled="trashBusyId !== null"
                  @click="restoreItem(item)"
                >
                  恢复
                </button>
                <button
                  type="button"
                  class="drive-row__action drive-row__action--text drive-row__action--danger"
                  :disabled="trashBusyId !== null"
                  @click="purgeItem(item)"
                >
                  彻底删除
                </button>
              </div>
            </li>
          </ul>
        </div>
      </div>
    </template>
  </main>
</template>

<style scoped>
.drive-page {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.drive-page__file-input {
  display: none;
}

.drive-page__badge {
  display: inline-grid;
  min-width: 16px;
  height: 16px;
  place-items: center;
  margin-left: 3px;
  padding: 0 4px;
  border-radius: var(--im-radius-full);
  background: var(--im-danger);
  color: #ffffff;
  font-size: 10px;
  line-height: 16px;
}

.drive-page__bar {
  flex: none;
  padding: 9px 20px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.drive-page__bar-inner {
  display: flex;
  max-width: 960px;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 0 auto;
}

.drive-crumbs {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 2px;
  overflow: hidden;
}

.drive-crumbs__item {
  max-width: 180px;
  overflow: hidden;
  padding: 4px 7px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: background-color var(--im-duration) var(--im-ease);
}

.drive-crumbs__item:hover {
  background: var(--im-bg-hover);
}

.drive-crumbs__item.is-current {
  color: var(--im-text);
  font-weight: var(--im-weight-medium);
}

.drive-crumbs__sep {
  flex: none;
  color: var(--im-text-quaternary);
}

.drive-page__hint {
  flex: none;
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.drive-page__upload {
  display: flex;
  min-width: 0;
  flex: 0 1 auto;
  align-items: center;
  gap: 7px;
  color: var(--im-accent);
  font-size: var(--im-font-12);
}

.drive-page__spinner {
  width: 13px;
  height: 13px;
  flex: none;
  border: 2px solid var(--im-accent-border);
  border-top-color: var(--im-accent);
  border-radius: 50%;
  animation: drive-spin 0.8s linear infinite;
}

@keyframes drive-spin {
  to {
    transform: rotate(360deg);
  }
}

.drive-page__body {
  min-height: 0;
  flex: 1;
  padding: 16px 20px 32px;
  overflow-y: auto;
}

.drive-page__inner {
  display: flex;
  max-width: 960px;
  margin: 0 auto;
  flex-direction: column;
  gap: 10px;
}

.drive-page__empty-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}

.drive-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.drive-row {
  display: flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease),
    opacity var(--im-duration) var(--im-ease);
}

.drive-row:hover {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
}

.drive-row.is-busy {
  opacity: 0.65;
}

.drive-row__main {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  gap: 11px;
  padding: 11px 6px 11px 12px;
  text-align: left;
}

.drive-row__main--static {
  cursor: default;
}

.drive-row__icon {
  display: grid;
  width: 38px;
  height: 38px;
  flex: none;
  place-items: center;
  border-radius: var(--im-radius-sm);
}

.drive-row__icon.is-folder {
  background: var(--im-warning-soft);
  color: var(--im-warning);
}

.drive-row__icon.is-file {
  background: var(--im-accent-soft);
  color: var(--im-accent);
}

.drive-row__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.drive-row__name {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.drive-row__sub {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.drive-row__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 2px;
  padding-right: 8px;
}

.drive-row__action {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.drive-row__action:hover:not(:disabled) {
  background: var(--im-bg-surface);
  color: var(--im-accent);
}

.drive-row__action--danger:hover:not(:disabled) {
  color: var(--im-danger);
}

.drive-row__action--text {
  width: auto;
  padding: 0 9px;
  color: var(--im-accent);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
}

.drive-row__action--text.drive-row__action--danger {
  color: var(--im-danger);
}

.drive-row__action:disabled {
  opacity: 0.45;
  cursor: default;
}

@media (max-width: 767px) {
  .drive-page__bar {
    padding: 8px 12px;
  }

  .drive-page__hint {
    display: none;
  }

  .drive-page__upload {
    max-width: 45%;
  }

  .drive-page__body {
    padding: 12px 12px 28px;
  }

  .drive-row__actions {
    padding-right: 4px;
  }
}
</style>
