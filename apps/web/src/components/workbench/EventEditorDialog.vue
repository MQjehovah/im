<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElButton, ElMessageBox } from 'element-plus'
import { ApiError } from '../../api.ts'
import AppIcon from '../AppIcon.vue'
import {
  REMIND_OPTIONS,
  addDays,
  formatDateInput,
  formatTimeInput,
  parseLocalDateTime,
  type CalendarEvent
} from '../../lib/workbench.ts'
import { calendarApi } from '../../lib/workbenchApi.ts'

/**
 * 日程新建 / 编辑弹窗：日期与时间分开输入，避免 datetime-local 在部分浏览器/时区上的兼容问题。
 */
const props = defineProps<{
  event?: CalendarEvent | null
  initialStart?: Date | null
}>()

const emit = defineEmits<{ close: []; saved: [] }>()

const isEditing = computed(() => props.event !== undefined && props.event !== null)

function defaultStart(): Date {
  if (props.initialStart !== undefined && props.initialStart !== null) {
    return new Date(props.initialStart)
  }
  const next = new Date()
  next.setHours(next.getHours() + 1, 0, 0, 0)
  return next
}

const source = props.event ?? null
const start = source === null ? defaultStart() : new Date(source.startAt)
const endSource = source === null ? addDays(start, 0) : new Date(source.endAt)
if (source === null) endSource.setHours(start.getHours() + 1, start.getMinutes(), 0, 0)

const title = ref(source?.title ?? '')
const description = ref(source?.description ?? '')
const location = ref(source?.location ?? '')
const allDay = ref(source?.allDay ?? false)
const startDate = ref(formatDateInput(start))
const startTime = ref(formatTimeInput(start))
const endDate = ref(formatDateInput(endSource))
const endTime = ref(formatTimeInput(endSource))
const remindChoice = ref(
  source === null ? '15' : source.remindMinutes === null ? 'none' : String(source.remindMinutes)
)
const saving = ref(false)
const error = ref('')

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

async function save(): Promise<void> {
  if (saving.value) return
  const trimmedTitle = title.value.trim()
  if (trimmedTitle === '') {
    error.value = '请输入日程标题'
    return
  }
  const startAt = allDay.value
    ? parseLocalDateTime(startDate.value, '00:00')
    : parseLocalDateTime(startDate.value, startTime.value)
  const endAt = allDay.value
    ? parseLocalDateTime(endDate.value, '23:59')
    : parseLocalDateTime(endDate.value, endTime.value)
  if (startAt === null || endAt === null) {
    error.value = '请选择有效的开始与结束时间'
    return
  }
  if (endAt.getTime() < startAt.getTime()) {
    error.value = '结束时间不能早于开始时间'
    return
  }
  const remindMinutes =
    remindChoice.value === 'none' ? null : Number(remindChoice.value)
  const payload = {
    title: trimmedTitle,
    description: description.value.trim(),
    location: location.value.trim(),
    startAt: startAt.toISOString(),
    endAt: endAt.toISOString(),
    allDay: allDay.value,
    remindMinutes
  }
  saving.value = true
  error.value = ''
  try {
    if (source === null) {
      await calendarApi.createEvent(payload)
    } else {
      await calendarApi.updateEvent(source.id, payload)
    }
    emit('saved')
  } catch (err) {
    error.value = messageOf(err, '保存失败，请稍后重试')
  } finally {
    saving.value = false
  }
}

async function remove(): Promise<void> {
  if (source === null || saving.value) return
  try {
    await ElMessageBox.confirm(`确定删除「${source.title}」吗？`, '删除日程', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning'
    })
  } catch {
    return
  }
  saving.value = true
  error.value = ''
  try {
    await calendarApi.deleteEvent(source.id)
    emit('saved')
  } catch (err) {
    error.value = messageOf(err, '删除失败，请稍后重试')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      class="wb-dialog"
      role="dialog"
      aria-modal="true"
      :aria-label="isEditing ? '编辑日程' : '新建日程'"
      @click.self="saving ? undefined : emit('close')"
    >
      <div class="wb-dialog__panel">
        <header class="wb-dialog__head">
          <h2 class="wb-dialog__title">{{ isEditing ? '编辑日程' : '新建日程' }}</h2>
          <button
            type="button"
            class="im-icon-btn"
            title="关闭"
            aria-label="关闭"
            :disabled="saving"
            @click="emit('close')"
          >
            <AppIcon name="close" :size="18" />
          </button>
        </header>

        <form class="wb-dialog__body" @submit.prevent="save">
          <div v-if="error !== ''" class="wb-dialog__error" role="alert">
            <AppIcon name="warning" :size="15" />
            <span>{{ error }}</span>
          </div>

          <label class="wb-field">
            <span class="wb-field__label">标题</span>
            <input
              v-model="title"
              class="wb-input"
              type="text"
              maxlength="200"
              placeholder="日程标题"
              autofocus
            />
          </label>

          <label class="wb-check">
            <input v-model="allDay" type="checkbox" />
            <span>全天日程</span>
          </label>

          <div class="wb-field">
            <span class="wb-field__label">开始</span>
            <div class="wb-datetime">
              <input v-model="startDate" class="wb-input" type="date" aria-label="开始日期" />
              <input
                v-if="!allDay"
                v-model="startTime"
                class="wb-input wb-datetime__time"
                type="time"
                aria-label="开始时间"
              />
            </div>
          </div>

          <div class="wb-field">
            <span class="wb-field__label">结束</span>
            <div class="wb-datetime">
              <input v-model="endDate" class="wb-input" type="date" aria-label="结束日期" />
              <input
                v-if="!allDay"
                v-model="endTime"
                class="wb-input wb-datetime__time"
                type="time"
                aria-label="结束时间"
              />
            </div>
          </div>

          <label class="wb-field">
            <span class="wb-field__label">提醒</span>
            <select v-model="remindChoice" class="wb-input">
              <option v-for="option in REMIND_OPTIONS" :key="String(option.value)" :value="String(option.value ?? 'none')">
                {{ option.label }}
              </option>
            </select>
          </label>

          <label class="wb-field">
            <span class="wb-field__label">地点</span>
            <input
              v-model="location"
              class="wb-input"
              type="text"
              maxlength="200"
              placeholder="可选，例如：3 楼会议室"
            />
          </label>

          <label class="wb-field">
            <span class="wb-field__label">描述</span>
            <textarea
              v-model="description"
              class="wb-input wb-textarea"
              rows="3"
              maxlength="5000"
              placeholder="可选，补充议程或备注"
            />
          </label>

          <footer class="wb-dialog__foot">
            <ElButton
              v-if="isEditing"
              text
              type="danger"
              :disabled="saving"
              @click="remove"
            >
              删除
            </ElButton>
            <span class="wb-dialog__spacer" />
            <ElButton text :disabled="saving" @click="emit('close')">取消</ElButton>
            <ElButton type="primary" native-type="submit" :loading="saving">保存</ElButton>
          </footer>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.wb-dialog {
  position: fixed;
  inset: 0;
  z-index: 1900;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.42);
}

.wb-dialog__panel {
  display: flex;
  width: 100%;
  max-width: 520px;
  max-height: calc(100dvh - 40px);
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-lg);
  background: var(--im-bg-surface);
  box-shadow: var(--im-shadow-lg);
}

.wb-dialog__head {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px 10px 20px;
}

.wb-dialog__title {
  color: var(--im-text);
  font-size: var(--im-font-16);
  font-weight: var(--im-weight-semibold);
}

.wb-dialog__body {
  display: flex;
  min-height: 0;
  flex-direction: column;
  gap: 12px;
  padding: 4px 20px 18px;
  overflow-y: auto;
}

.wb-dialog__error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
  font-size: var(--im-font-13);
}

.wb-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.wb-field__label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
}

.wb-input {
  width: 100%;
  min-height: 38px;
  padding: 7px 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  outline: none;
  background: var(--im-bg-surface);
  color: var(--im-text);
  font: inherit;
  font-size: var(--im-font-14);
  transition: border-color var(--im-duration) var(--im-ease);
}

.wb-input:focus {
  border-color: var(--im-accent);
  box-shadow: 0 0 0 3px var(--im-accent-soft);
}

.wb-textarea {
  resize: vertical;
  line-height: 1.6;
}

.wb-datetime {
  display: flex;
  gap: 8px;
}

.wb-datetime__time {
  width: 120px;
  flex: none;
}

.wb-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  cursor: pointer;
}

.wb-check input {
  width: 16px;
  height: 16px;
  accent-color: var(--im-accent);
}

.wb-dialog__foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 4px;
}

.wb-dialog__spacer {
  flex: 1;
}

@media (max-width: 480px) {
  .wb-dialog {
    align-items: flex-end;
    padding: 0;
  }

  .wb-dialog__panel {
    max-width: none;
    max-height: 92dvh;
    border-radius: var(--im-radius-lg) var(--im-radius-lg) 0 0;
  }
}
</style>
