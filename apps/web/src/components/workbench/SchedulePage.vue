<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElButton } from 'element-plus'
import { ApiError } from '../../api.ts'
import AppIcon from '../AppIcon.vue'
import EventEditorDialog from './EventEditorDialog.vue'
import {
  addDays,
  eventIsOngoing,
  eventsOnDay,
  formatTimeInput,
  startOfLocalDay,
  startOfWeekMonday,
  weekdayLabel,
  type CalendarEvent
} from '../../lib/workbench.ts'
import { calendarApi } from '../../lib/workbenchApi.ts'

/**
 * 个人日程页：周视图日期条 + 选中日期的日程列表，支持新建 / 编辑 / 删除。
 */
const props = defineProps<{ initialDay?: Date | null }>()

const emit = defineEmits<{ back: [] }>()

const today = startOfLocalDay(new Date())
const selectedDay = ref(startOfLocalDay(props.initialDay ?? new Date()))
const weekStart = ref(startOfWeekMonday(selectedDay.value))
const events = ref<CalendarEvent[]>([])
const loading = ref(false)
const error = ref('')
const editorOpen = ref(false)
const editingEvent = ref<CalendarEvent | null>(null)
const editorInitialStart = ref<Date | null>(null)
let loadSeq = 0

const weekDays = computed(() =>
  Array.from({ length: 7 }, (_, index) => addDays(weekStart.value, index))
)

const monthLabel = computed(
  () => `${selectedDay.value.getFullYear()}年${selectedDay.value.getMonth() + 1}月`
)

const dayEvents = computed(() => eventsOnDay(events.value, selectedDay.value))

const selectedDayTitle = computed(
  () =>
    `${selectedDay.value.getMonth() + 1}月${selectedDay.value.getDate()}日 ${weekdayLabel(
      selectedDay.value
    )}`
)

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

async function load(): Promise<void> {
  const seq = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const from = weekStart.value
    const to = addDays(weekStart.value, 8)
    const list = await calendarApi.listEvents(from, to)
    if (seq !== loadSeq) return
    events.value = list
  } catch (err) {
    if (seq !== loadSeq) return
    error.value = messageOf(err, '日程加载失败，请稍后重试')
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

function countOnDay(day: Date): number {
  return eventsOnDay(events.value, day).length
}

function selectDay(day: Date): void {
  selectedDay.value = startOfLocalDay(day)
}

function moveWeek(delta: number): void {
  weekStart.value = addDays(weekStart.value, delta * 7)
  selectedDay.value = addDays(selectedDay.value, delta * 7)
  void load()
}

function goToday(): void {
  selectedDay.value = startOfLocalDay(new Date())
  const nextWeek = startOfWeekMonday(selectedDay.value)
  const changed = nextWeek.getTime() !== weekStart.value.getTime()
  weekStart.value = nextWeek
  if (changed) void load()
}

function newEventStart(): Date {
  const day = selectedDay.value
  if (sameDay(day, today)) {
    const next = new Date()
    next.setHours(next.getHours() + 1, 0, 0, 0)
    return next
  }
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9, 0, 0, 0)
}

function openCreate(): void {
  editingEvent.value = null
  editorInitialStart.value = newEventStart()
  editorOpen.value = true
}

function openEdit(event: CalendarEvent): void {
  editingEvent.value = event
  editorInitialStart.value = null
  editorOpen.value = true
}

function closeEditor(): void {
  editorOpen.value = false
  editingEvent.value = null
  editorInitialStart.value = null
}

function onSaved(): void {
  closeEditor()
  void load()
}

function timeParts(event: CalendarEvent): { start: string; end: string } {
  if (event.allDay) return { start: '全天', end: '' }
  const start = new Date(event.startAt)
  const end = new Date(event.endAt)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return { start: '', end: '' }
  const sameDayStart =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate()
  return {
    start: formatTimeInput(start),
    end: sameDayStart ? formatTimeInput(end) : `${end.getMonth() + 1}/${end.getDate()} ${formatTimeInput(end)}`
  }
}

onMounted(() => {
  void load()
})
</script>

<template>
  <main class="schedule-page">
    <header class="wb-page-head">
      <button type="button" class="wb-page-back" title="返回" aria-label="返回" @click="emit('back')">
        <AppIcon name="chevron-left" :size="20" />
      </button>
      <div class="wb-page-head__text">
        <h1 class="wb-page-title">日程</h1>
      </div>
      <div class="wb-page-head__actions">
        <ElButton text title="刷新" :disabled="loading" @click="load">
          <AppIcon name="refresh" :size="16" />
          <span class="wb-btn-text">刷新</span>
        </ElButton>
        <ElButton type="primary" @click="openCreate">
          <AppIcon name="plus" :size="16" />
          <span class="wb-btn-text">新建日程</span>
        </ElButton>
      </div>
    </header>

    <div class="schedule-page__calendar">
      <div class="schedule-page__calendar-inner">
        <div class="schedule-page__nav">
          <div class="schedule-page__nav-left">
            <button type="button" class="schedule-page__nav-btn" title="上一周" aria-label="上一周" @click="moveWeek(-1)">
              <AppIcon name="chevron-left" :size="17" />
            </button>
            <button type="button" class="schedule-page__nav-btn" title="下一周" aria-label="下一周" @click="moveWeek(1)">
              <AppIcon name="chevron-right" :size="17" />
            </button>
            <h2 class="schedule-page__month">{{ monthLabel }}</h2>
          </div>
          <button type="button" class="schedule-page__today" @click="goToday">回到今天</button>
        </div>

        <div class="schedule-page__week" role="tablist" aria-label="本周日期">
          <button
            v-for="day in weekDays"
            :key="day.getTime()"
            type="button"
            class="schedule-day"
            :class="{
              'is-selected': sameDay(day, selectedDay),
              'is-today': sameDay(day, today)
            }"
            role="tab"
            :aria-selected="sameDay(day, selectedDay)"
            @click="selectDay(day)"
          >
            <span class="schedule-day__weekday">{{ weekdayLabel(day) }}</span>
            <span class="schedule-day__num im-num">{{ day.getDate() }}</span>
            <span class="schedule-day__dots" aria-hidden="true">
              <span
                v-for="index in Math.min(3, countOnDay(day))"
                :key="index"
                class="schedule-day__dot"
              />
            </span>
          </button>
        </div>
      </div>
    </div>

    <div class="schedule-page__body im-scroll">
      <div class="schedule-page__inner">
        <div v-if="error !== ''" class="wb-banner wb-banner--danger" role="alert">
          <AppIcon name="warning" :size="15" />
          <span class="wb-banner__text">{{ error }}</span>
          <button type="button" class="wb-banner__action" @click="load">重试</button>
        </div>

        <div class="schedule-page__day-head">
          <h3 class="schedule-page__day-title">{{ selectedDayTitle }}</h3>
          <span class="schedule-page__day-count im-num">{{ dayEvents.length }} 项日程</span>
        </div>

        <div v-if="loading && events.length === 0" class="wb-loading">正在加载日程…</div>

        <div v-else-if="dayEvents.length === 0" class="wb-empty">
          <span class="wb-empty__icon"><AppIcon name="calendar" :size="26" /></span>
          <p class="wb-empty__title">这一天还没有日程</p>
          <p class="wb-empty__text">安排会议、提醒或待办事项，保持一天井然有序。</p>
          <ElButton type="primary" @click="openCreate">新建日程</ElButton>
        </div>

        <ul v-else class="schedule-page__list">
          <li
            v-for="event in dayEvents"
            :key="event.id"
            class="schedule-card"
            :class="{ 'is-ongoing': eventIsOngoing(event) }"
          >
            <button type="button" class="schedule-card__main" @click="openEdit(event)">
              <span class="schedule-card__time">
                <span class="schedule-card__start im-num">{{ timeParts(event).start }}</span>
                <span v-if="timeParts(event).end !== ''" class="schedule-card__end im-num">
                  {{ timeParts(event).end }}
                </span>
              </span>
              <span class="schedule-card__bar" aria-hidden="true" />
              <span class="schedule-card__body">
                <span class="schedule-card__title-row">
                  <span class="schedule-card__title im-truncate">{{ event.title }}</span>
                  <span v-if="eventIsOngoing(event)" class="schedule-card__ongoing">进行中</span>
                </span>
                <span v-if="event.location !== ''" class="schedule-card__meta im-truncate">
                  <AppIcon name="building" :size="13" />
                  <span>{{ event.location }}</span>
                </span>
                <span v-if="event.description !== ''" class="schedule-card__desc">{{ event.description }}</span>
              </span>
              <AppIcon name="chevron-right" :size="16" class="schedule-card__arrow" />
            </button>
          </li>
        </ul>
      </div>
    </div>

    <EventEditorDialog
      v-if="editorOpen"
      :event="editingEvent"
      :initial-start="editorInitialStart"
      @close="closeEditor"
      @saved="onSaved"
    />
  </main>
</template>

<style scoped>
.schedule-page {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  background: var(--im-bg-app);
}

.schedule-page__calendar {
  flex: none;
  padding: 10px 20px 12px;
  border-bottom: 1px solid var(--im-border-weak);
  background: var(--im-bg-surface);
}

.schedule-page__calendar-inner {
  max-width: 860px;
  margin: 0 auto;
}

.schedule-page__nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}

.schedule-page__nav-left {
  display: flex;
  align-items: center;
  gap: 4px;
}

.schedule-page__nav-btn {
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-secondary);
  transition: background-color var(--im-duration) var(--im-ease);
}

.schedule-page__nav-btn:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.schedule-page__month {
  margin-left: 6px;
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.schedule-page__today {
  padding: 5px 10px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-full);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  transition:
    border-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.schedule-page__today:hover {
  border-color: var(--im-accent-border);
  color: var(--im-accent);
}

.schedule-page__week {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  gap: 4px;
}

.schedule-day {
  display: flex;
  min-width: 0;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 7px 2px 5px;
  border: 1px solid transparent;
  border-radius: var(--im-radius-md);
  color: var(--im-text-secondary);
  transition:
    background-color var(--im-duration) var(--im-ease),
    border-color var(--im-duration) var(--im-ease);
}

.schedule-day:hover {
  background: var(--im-bg-subtle);
}

.schedule-day__weekday {
  color: var(--im-text-quaternary);
  font-size: 11px;
}

.schedule-day__num {
  display: grid;
  width: 30px;
  height: 30px;
  place-items: center;
  border-radius: 50%;
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-medium);
}

.schedule-day.is-today .schedule-day__num {
  color: var(--im-accent);
  font-weight: var(--im-weight-semibold);
}

.schedule-day.is-selected {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
}

.schedule-day.is-selected .schedule-day__weekday {
  color: var(--im-accent);
}

.schedule-day.is-selected .schedule-day__num {
  background: var(--im-accent);
  color: #ffffff;
}

.schedule-day__dots {
  display: flex;
  height: 5px;
  align-items: center;
  gap: 2px;
}

.schedule-day__dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--im-accent);
}

.schedule-page__body {
  min-height: 0;
  flex: 1;
  padding: 16px 20px 32px;
  overflow-y: auto;
}

.schedule-page__inner {
  display: flex;
  max-width: 860px;
  margin: 0 auto;
  flex-direction: column;
  gap: 10px;
}

.schedule-page__day-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
}

.schedule-page__day-title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.schedule-page__day-count {
  color: var(--im-text-quaternary);
  font-size: var(--im-font-12);
}

.schedule-page__list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.schedule-card {
  border: 1px solid var(--im-border-weak);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-surface);
  transition:
    border-color var(--im-duration) var(--im-ease),
    background-color var(--im-duration) var(--im-ease);
}

.schedule-card:hover {
  border-color: var(--im-accent-border);
  background: var(--im-accent-soft);
}

.schedule-card.is-ongoing {
  border-color: var(--im-accent-border);
}

.schedule-card__main {
  display: flex;
  width: 100%;
  align-items: flex-start;
  gap: 12px;
  padding: 13px 14px;
  text-align: left;
}

.schedule-card__time {
  display: flex;
  width: 58px;
  flex: none;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
  padding-top: 1px;
}

.schedule-card__start {
  color: var(--im-text);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-semibold);
}

.schedule-card__end {
  color: var(--im-text-quaternary);
  font-size: 11px;
}

.schedule-card__bar {
  width: 3px;
  align-self: stretch;
  flex: none;
  border-radius: 2px;
  background: var(--im-accent);
}

.schedule-card__body {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 4px;
}

.schedule-card__title-row {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.schedule-card__title {
  color: var(--im-text);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.schedule-card__ongoing {
  flex: none;
  padding: 1px 6px;
  border-radius: var(--im-radius-full);
  background: var(--im-accent);
  color: #ffffff;
  font-size: 10px;
}

.schedule-card__meta {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
}

.schedule-card__desc {
  display: -webkit-box;
  overflow: hidden;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
  white-space: pre-wrap;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.schedule-card__arrow {
  flex: none;
  margin-top: 2px;
  color: var(--im-text-quaternary);
}

@media (max-width: 767px) {
  .schedule-page__calendar {
    padding: 8px 10px 10px;
  }

  .schedule-page__body {
    padding: 12px 12px 28px;
  }

  .schedule-card__time {
    width: 48px;
  }
}
</style>
