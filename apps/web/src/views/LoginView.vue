<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElButton } from 'element-plus'
import { api, ApiError } from '../api.ts'
import AppIcon from '../components/AppIcon.vue'
import BrandLogo from '../components/BrandLogo.vue'

/** 登录失败原因（已翻译成中文）；缺省表示没有失败提示 */
const props = defineProps<{ errorMessage?: string }>()

interface LocalLoginConfig {
  dingtalkEnabled: boolean
  ssoOrigin: string
  ssoIssuer: string
}

const mode = ref<'password' | 'qr'>('password')
const username = ref('')
const password = ref('')
const showPassword = ref(false)
const submitting = ref(false)
const error = ref('')

const dingtalkEnabled = ref(false)
const ssoOrigin = ref('')
const ssoIssuer = ref('')

const qrUrl = ref<string | null>(null)
const qrLoading = ref(false)
const qrError = ref('')
const qrCompleting = ref(false)

const displayError = computed(() => error.value || props.errorMessage || '')
const resetUrl = computed(() => {
  const base = (ssoIssuer.value || ssoOrigin.value || 'https://auth.xzrobot.com').replace(/\/+$/, '')
  return `${base}/reset`
})

function messageOf(err: unknown, fallback: string): string {
  return err instanceof ApiError ? err.message : fallback
}

/** 登录成功后通过隐藏 iframe 同步 SSO 会话 Cookie，再刷新进入应用 */
function syncSsoSession(url: string): Promise<void> {
  return new Promise((resolve) => {
    const iframe = document.createElement('iframe')
    iframe.style.display = 'none'
    iframe.setAttribute('aria-hidden', 'true')
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      window.setTimeout(() => {
        iframe.remove()
        resolve()
      }, 120)
    }
    iframe.onload = finish
    iframe.onerror = finish
    iframe.src = url
    document.body.appendChild(iframe)
    window.setTimeout(finish, 1500)
  })
}

async function enterApp(bridgeUrl?: string | null): Promise<void> {
  if (typeof bridgeUrl === 'string' && bridgeUrl !== '') {
    await syncSsoSession(bridgeUrl)
  }
  window.location.reload()
}

async function loginWithPassword(): Promise<void> {
  if (submitting.value) return
  const name = username.value.trim()
  if (name === '') {
    error.value = '请输入工号或手机号'
    return
  }
  if (password.value === '') {
    error.value = '请输入密码'
    return
  }
  error.value = ''
  submitting.value = true
  try {
    const result = await api.post<{ ok: boolean; sso_bridge_url?: string }>(
      '/api/auth/local/password',
      { username: name, password: password.value }
    )
    await enterApp(result.sso_bridge_url)
  } catch (err) {
    error.value = messageOf(err, '登录失败，请检查网络后重试')
    submitting.value = false
  }
}

async function startQrLogin(): Promise<void> {
  if (qrLoading.value) return
  qrLoading.value = true
  qrError.value = ''
  qrCompleting.value = false
  qrUrl.value = null
  try {
    const result = await api.post<{ qr_url: string }>('/api/auth/local/dingtalk/start')
    qrUrl.value = result.qr_url
  } catch (err) {
    qrError.value = messageOf(err, '二维码生成失败，请稍后重试')
  } finally {
    qrLoading.value = false
  }
}

function switchMode(next: 'password' | 'qr'): void {
  if (mode.value === next) return
  mode.value = next
  error.value = ''
  if (next === 'qr' && qrUrl.value === null && !qrLoading.value) {
    void startQrLogin()
  }
}

async function onWindowMessage(event: MessageEvent): Promise<void> {
  if (ssoOrigin.value !== '' && event.origin !== ssoOrigin.value) return
  let data: unknown = event.data
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data) as unknown
    } catch {
      return
    }
  }
  if (typeof data !== 'object' || data === null) return
  const record = data as Record<string, unknown>
  if (record.type !== 'rosiwit-sso:qr-complete') return
  const code = typeof record.code === 'string' ? record.code : ''
  const state = typeof record.state === 'string' ? record.state : ''
  if (code === '' || state === '' || qrCompleting.value) return
  qrCompleting.value = true
  qrError.value = ''
  try {
    await api.post('/api/auth/local/dingtalk/complete', { code, state })
    await enterApp()
  } catch (err) {
    qrError.value = messageOf(err, '扫码登录失败，请刷新二维码后重试')
    qrCompleting.value = false
  }
}

onMounted(async () => {
  window.addEventListener('message', onWindowMessage)
  try {
    const config = await api.get<LocalLoginConfig>('/api/auth/local/config')
    dingtalkEnabled.value = config.dingtalkEnabled === true
    ssoOrigin.value = typeof config.ssoOrigin === 'string' ? config.ssoOrigin : ''
    ssoIssuer.value = typeof config.ssoIssuer === 'string' ? config.ssoIssuer : ''
  } catch {
    dingtalkEnabled.value = false
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('message', onWindowMessage)
})
</script>

<template>
  <div class="login">
    <div class="login__shell">
      <section class="login__brand">
        <div class="login__brand-main">
          <BrandLogo :size="76" />
          <div class="login__wordmark">
            <span class="login__wordmark-main">rosiwit</span>
            <span class="login__wordmark-sub">talk</span>
            <span class="login__tm">™</span>
          </div>
          <p class="login__slogan">沟通更简单，工作更智能。</p>
        </div>
        <p class="login__legal">Rosiwit Talk™ · © 2026 Rosiwit. All rights reserved.</p>
      </section>

      <section class="login__panel">
        <div class="login__card">
          <header class="login__card-head">
            <h1 class="login__title">登录 Rosiwit Talk</h1>
            <p class="login__hint">使用企业账号继续</p>
          </header>

          <div v-if="dingtalkEnabled" class="login__tabs" role="tablist" aria-label="登录方式">
            <button
              type="button"
              class="login__tab"
              :class="{ 'is-active': mode === 'password' }"
              role="tab"
              :aria-selected="mode === 'password'"
              @click="switchMode('password')"
            >
              账号密码
            </button>
            <button
              type="button"
              class="login__tab"
              :class="{ 'is-active': mode === 'qr' }"
              role="tab"
              :aria-selected="mode === 'qr'"
              @click="switchMode('qr')"
            >
              钉钉扫码
            </button>
          </div>

          <div v-if="displayError !== ''" class="login__error" role="alert">
            <AppIcon name="warning" :size="16" />
            <p class="login__error-text">{{ displayError }}</p>
          </div>

          <form v-if="mode === 'password'" class="login__form" @submit.prevent="loginWithPassword">
            <label class="login__field">
              <span class="login__label">工号或手机号</span>
              <input
                v-model="username"
                class="login__input"
                type="text"
                name="username"
                autocomplete="username"
                placeholder="请输入工号或手机号"
                :disabled="submitting"
              />
            </label>
            <label class="login__field">
              <span class="login__label">密码</span>
              <span class="login__password">
                <input
                  v-model="password"
                  class="login__input login__input--password"
                  :type="showPassword ? 'text' : 'password'"
                  name="password"
                  autocomplete="current-password"
                  placeholder="请输入密码"
                  :disabled="submitting"
                />
                <button
                  type="button"
                  class="login__eye"
                  :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                  :title="showPassword ? '隐藏密码' : '显示密码'"
                  @click="showPassword = !showPassword"
                >
                  {{ showPassword ? '隐藏' : '显示' }}
                </button>
              </span>
            </label>

            <div class="login__assist">
              <a class="login__link" :href="resetUrl" target="_blank" rel="noopener noreferrer">
                忘记密码？
              </a>
            </div>

            <ElButton
              class="login__submit"
              type="primary"
              size="large"
              native-type="submit"
              :loading="submitting"
            >
              {{ submitting ? '正在登录…' : '登录' }}
            </ElButton>
          </form>

          <div v-else class="login__qr">
            <div class="login__qr-frame">
              <div v-if="qrLoading" class="login__qr-state">
                <span class="login__spinner" aria-hidden="true" />
                <span>正在生成二维码…</span>
              </div>
              <div v-else-if="qrError !== ''" class="login__qr-state login__qr-state--error" role="alert">
                <AppIcon name="warning" :size="18" />
                <span>{{ qrError }}</span>
              </div>
              <div v-else-if="qrCompleting" class="login__qr-state">
                <span class="login__spinner" aria-hidden="true" />
                <span>扫码成功，正在登录…</span>
              </div>
              <iframe
                v-else-if="qrUrl !== null"
                class="login__qr-iframe"
                :src="qrUrl"
                title="钉钉扫码登录"
              />
            </div>
            <p class="login__qr-tip">打开钉钉扫一扫，在手机上确认登录</p>
            <button type="button" class="login__link login__qr-refresh" @click="startQrLogin">
              刷新二维码
            </button>
          </div>

          <p class="login__agreement">
            登录即表示你已阅读并同意企业统一身份认证与安全规范
          </p>
        </div>

        <p class="login__panel-legal">Rosiwit Talk™ · © 2026 Rosiwit. All rights reserved.</p>
      </section>
    </div>
  </div>
</template>

<style scoped>
.login {
  display: flex;
  min-height: 100dvh;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background:
    radial-gradient(circle at 12% 18%, rgba(37, 99, 235, 0.1), transparent 34%),
    radial-gradient(circle at 88% 82%, rgba(14, 165, 233, 0.08), transparent 36%),
    var(--im-bg-app);
}

.login__shell {
  display: flex;
  width: 100%;
  max-width: 1020px;
  min-height: 620px;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: 24px;
  background: var(--im-bg-surface);
  box-shadow: 0 24px 64px -28px rgba(15, 23, 42, 0.28);
}

/* --- 左侧品牌区 --- */
.login__brand {
  position: relative;
  display: flex;
  width: 44%;
  min-width: 340px;
  flex: none;
  flex-direction: column;
  justify-content: space-between;
  padding: 44px 42px 32px;
  overflow: hidden;
  background:
    radial-gradient(circle at 20% 15%, rgba(68, 151, 246, 0.32), transparent 32%),
    radial-gradient(circle at 82% 78%, rgba(37, 99, 235, 0.38), transparent 36%),
    #0b1428;
  color: #ffffff;
}

.login__brand::after {
  content: "";
  position: absolute;
  right: -120px;
  bottom: -150px;
  width: 380px;
  height: 380px;
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 50%;
  box-shadow:
    0 0 0 48px rgba(255, 255, 255, 0.025),
    0 0 0 96px rgba(255, 255, 255, 0.018);
  pointer-events: none;
}

.login__brand-main {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  margin: auto 0;
}

.login__wordmark {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin-top: 22px;
  line-height: 1;
  letter-spacing: -0.035em;
}

.login__wordmark-main {
  font-size: 48px;
  font-weight: 700;
  color: #ffffff;
}

.login__wordmark-sub {
  font-size: 48px;
  font-weight: 300;
  color: #93c5fd;
}

.login__tm {
  align-self: flex-start;
  margin-left: -5px;
  color: rgba(255, 255, 255, 0.65);
  font-size: 13px;
  font-weight: 500;
  letter-spacing: 0;
}

.login__slogan {
  margin-top: 18px;
  color: rgba(255, 255, 255, 0.78);
  font-size: 18px;
  font-weight: 400;
  letter-spacing: 0.04em;
  line-height: 28px;
}

.login__legal {
  position: relative;
  z-index: 1;
  color: rgba(255, 255, 255, 0.42);
  font-size: 11px;
  line-height: 16px;
}

/* --- 右侧登录区 --- */
.login__panel {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 36px 32px 24px;
  background: var(--im-bg-surface);
}

.login__card {
  width: 100%;
  max-width: 360px;
}

.login__card-head {
  margin-bottom: 22px;
}

.login__title {
  color: var(--im-text);
  font-size: 24px;
  font-weight: 700;
  line-height: 32px;
  letter-spacing: -0.01em;
}

.login__hint {
  margin-top: 6px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
}

.login__tabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px;
  margin-bottom: 18px;
  padding: 4px;
  border-radius: var(--im-radius-md);
  background: var(--im-bg-subtle);
}

.login__tab {
  height: 34px;
  border-radius: var(--im-radius-sm);
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease),
    box-shadow var(--im-duration) var(--im-ease);
}

.login__tab:hover {
  color: var(--im-text);
}

.login__tab.is-active {
  background: var(--im-bg-surface);
  color: var(--im-text);
  font-weight: var(--im-weight-semibold);
  box-shadow: var(--im-shadow-xs);
}

.login__error {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 14px;
  padding: 10px 12px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.login__error-text {
  min-width: 0;
  font-size: var(--im-font-13);
  line-height: 19px;
  overflow-wrap: anywhere;
}

.login__form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.login__field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.login__label {
  color: var(--im-text-secondary);
  font-size: var(--im-font-13);
  font-weight: var(--im-weight-medium);
}

.login__input {
  width: 100%;
  height: 42px;
  padding: 0 12px;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-sm);
  outline: none;
  background: var(--im-bg-surface);
  color: var(--im-text);
  font: inherit;
  font-size: var(--im-font-14);
  transition:
    border-color var(--im-duration) var(--im-ease),
    box-shadow var(--im-duration) var(--im-ease);
}

.login__input::placeholder {
  color: var(--im-text-quaternary);
}

.login__input:hover:not(:disabled) {
  border-color: var(--im-gray-300);
}

.login__input:focus {
  border-color: var(--im-accent);
  box-shadow: 0 0 0 3px var(--im-accent-soft);
}

.login__input:disabled {
  background: var(--im-bg-subtle);
  cursor: not-allowed;
}

.login__password {
  position: relative;
  display: block;
}

.login__input--password {
  padding-right: 52px;
}

.login__eye {
  position: absolute;
  top: 50%;
  right: 8px;
  padding: 4px 6px;
  border-radius: 6px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  transform: translateY(-50%);
  transition:
    background-color var(--im-duration) var(--im-ease),
    color var(--im-duration) var(--im-ease);
}

.login__eye:hover {
  background: var(--im-bg-hover);
  color: var(--im-text);
}

.login__assist {
  display: flex;
  justify-content: flex-end;
  margin-top: -6px;
}

.login__link {
  padding: 0;
  color: var(--im-accent);
  font-size: var(--im-font-12);
  text-decoration: none;
  cursor: pointer;
  transition: color var(--im-duration) var(--im-ease);
}

.login__link:hover {
  color: var(--im-accent-hover);
  text-decoration: underline;
}

.login__submit {
  width: 100%;
  height: 44px;
  margin-top: 2px;
  border-radius: var(--im-radius-sm);
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.login__qr {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}

.login__qr-frame {
  display: flex;
  width: 100%;
  min-height: 320px;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 1px solid var(--im-border);
  border-radius: var(--im-radius-md);
  background: var(--im-bg-subtle);
}

.login__qr-iframe {
  width: 100%;
  height: 420px;
  border: 0;
  background: #ffffff;
}

.login__qr-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 28px 20px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
  line-height: 20px;
  text-align: center;
}

.login__qr-state--error {
  color: var(--im-danger);
}

.login__qr-tip {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-13);
}

.login__qr-refresh {
  font-size: var(--im-font-12);
}

.login__spinner {
  width: 22px;
  height: 22px;
  border: 2px solid var(--im-accent-border);
  border-top-color: var(--im-accent);
  border-radius: 50%;
  animation: login-spin 0.8s linear infinite;
}

@keyframes login-spin {
  to {
    transform: rotate(360deg);
  }
}

.login__agreement {
  margin-top: 22px;
  color: var(--im-text-quaternary);
  font-size: 11px;
  line-height: 17px;
  text-align: center;
}

.login__panel-legal {
  display: none;
  margin-top: 22px;
  color: var(--im-text-quaternary);
  font-size: 11px;
  text-align: center;
}

@media (max-width: 860px) {
  .login {
    align-items: flex-start;
    padding: 0;
    background: var(--im-bg-surface);
  }

  .login__shell {
    min-height: 100dvh;
    flex-direction: column;
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }

  .login__brand {
    width: 100%;
    min-width: 0;
    align-items: center;
    padding: 30px 24px 26px;
    text-align: center;
  }

  .login__brand-main {
    align-items: center;
    margin: 0;
  }

  .login__wordmark {
    margin-top: 14px;
  }

  .login__wordmark-main,
  .login__wordmark-sub {
    font-size: 34px;
  }

  .login__slogan {
    margin-top: 10px;
    font-size: 14px;
    line-height: 22px;
  }

  .login__legal {
    display: none;
  }

  .login__panel {
    flex: 1;
    justify-content: flex-start;
    padding: 26px 22px calc(24px + env(safe-area-inset-bottom));
  }

  .login__panel-legal {
    display: block;
  }

  .login__title {
    font-size: 21px;
  }

  .login__input {
    height: 46px;
    font-size: 16px;
  }

  .login__qr-iframe {
    height: 390px;
  }
}
</style>
