<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { ElButton } from 'element-plus'
import AppIcon from '../components/AppIcon.vue'
import { withBase } from '../lib/base.ts'
import { isDesktop, startBrowserLogin } from '../lib/desktop.ts'

/** 登录失败原因（已翻译成中文）；缺省表示没有失败提示 */
defineProps<{ errorMessage?: string }>()

/** 桌面端优先走系统浏览器：企业 SSO 的密码管理器/MFA/客户端证书在浏览器里才完整 */
const desktop = isDesktop()
const browserWaiting = ref(false)
/** 60 秒内没等到 loopback 回调（浏览器被关、端口被占、防火墙拦截）时给出排查提示 */
const loginTimedOut = ref(false)
let timeoutTimer: number | undefined

function clearTimeoutTimer(): void {
  if (timeoutTimer !== undefined) {
    window.clearTimeout(timeoutTimer)
    timeoutTimer = undefined
  }
}

/**
 * 桌面端：主进程起 127.0.0.1:8095 回环服务并用系统浏览器走 SSO；
 * 浏览器里保持原来的整页跳转。
 */
function login(): void {
  if (!desktop) {
    // 子路径部署时跳 `/im/api/auth/login`；服务端拿到的仍是 `/api/auth/login`
    window.location.href = withBase('/api/auth/login')
    return
  }
  browserWaiting.value = true
  loginTimedOut.value = false
  startBrowserLogin()
  clearTimeoutTimer()
  timeoutTimer = window.setTimeout(() => {
    loginTimedOut.value = true
  }, 60_000)
}

onBeforeUnmount(clearTimeoutTimer)
</script>

<template>
  <div class="login">
    <!-- 左：说明这是什么系统、登录后能做什么 -->
    <section class="login__brand">
      <div class="login__brand-top">
        <span class="login__mark" aria-hidden="true">
          <AppIcon name="chat" :size="18" />
        </span>
        <span class="login__brand-name">企业即时通讯</span>
      </div>

      <div class="login__pitch">
        <h1 class="login__headline">找同事开聊，不用先发一封邮件。</h1>
        <p class="login__lead">
          单聊、群聊、图片与文件、语音消息都在同一个窗口里。通讯录按部门同步，输入姓名或工号就能发起会话。
        </p>

        <ul class="login__features">
          <li class="login__feature">
            <span class="login__feature-icon"><AppIcon name="check" :size="14" /></span>
            消息实时到达，未读与历史会话自动保留
          </li>
          <li class="login__feature">
            <span class="login__feature-icon"><AppIcon name="check" :size="14" /></span>
            图片、文件、语音直接发，不用另开网盘
          </li>
          <li class="login__feature">
            <span class="login__feature-icon"><AppIcon name="check" :size="14" /></span>
            按部门浏览通讯录，名片上就能发起会话
          </li>
        </ul>
      </div>

      <p class="login__brand-foot">公司统一身份认证 · 本系统不保存你的密码</p>
    </section>

    <!-- 右：只有一个动作 -->
    <section class="login__form">
      <div class="login__form-inner">
        <p class="login__eyebrow">账号登录</p>
        <h2 class="login__title">登录你的工作账号</h2>
        <p class="login__hint">
          <template v-if="desktop">
            将打开系统默认浏览器完成公司统一登录。桌面端不内嵌登录窗口，密码管理器、MFA
            和客户端证书都能正常工作。
          </template>
          <template v-else>
            使用公司统一账号登录。登录后会进入消息页，未读和历史会话都还在。
          </template>
        </p>

        <!-- 登录失败提示：给原因 + 「重新登录」入口，避免把用户丢在白页上 -->
        <div
          v-if="errorMessage !== undefined && errorMessage !== ''"
          class="login__error"
          role="alert"
        >
          <AppIcon name="warning" :size="16" />
          <p class="login__error-text">{{ errorMessage }}</p>
        </div>

        <ElButton class="login__submit" type="primary" size="large" @click="login">
          {{
            desktop
              ? browserWaiting
                ? '重新打开浏览器登录'
                : '使用系统浏览器登录'
              : '使用公司账号登录'
          }}
        </ElButton>

        <p v-if="desktop && browserWaiting" class="login__waiting" role="status">
          <span class="login__waiting-dot" aria-hidden="true" />
          已在浏览器中打开登录页，完成认证后会自动回到桌面客户端…
        </p>

        <p v-if="desktop && loginTimedOut" class="login__timeout" role="alert">
          登录未完成？请检查本地 8095 端口是否被占用或被防火墙拦截，然后点上方按钮重试。
        </p>

        <p class="login__footnote">
          <template v-if="desktop">
            登录会打开系统默认浏览器；完成后自动回到这里，无需手动复制密码。
          </template>
          <template v-else>
            将跳转到公司统一认证页完成登录；认证通过后自动回到这里。
          </template>
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.login {
  display: flex;
  height: 100dvh;
  overflow: hidden;
  background: var(--im-bg-app);
}

/* --- 品牌区 --- */
.login__brand {
  display: flex;
  width: 44%;
  max-width: 560px;
  min-width: 380px;
  flex: none;
  flex-direction: column;
  justify-content: space-between;
  gap: var(--im-space-8);
  padding: 44px 48px;
  background: #0f172a;
  color: #ffffff;
}

.login__brand-top {
  display: flex;
  align-items: center;
  gap: 10px;
}

.login__mark {
  display: grid;
  width: 36px;
  height: 36px;
  place-items: center;
  border-radius: 10px;
  background: var(--im-accent);
  color: #ffffff;
}

.login__brand-name {
  font-size: 14px;
  font-weight: var(--im-weight-semibold);
  letter-spacing: 0.04em;
}

.login__pitch {
  max-width: 420px;
}

.login__headline {
  font-size: 32px;
  font-weight: var(--im-weight-bold);
  line-height: 1.28;
  letter-spacing: -0.02em;
  text-wrap: balance;
}

.login__lead {
  margin-top: 16px;
  max-width: 400px;
  color: #cbd5e1;
  font-size: 14px;
  line-height: 24px;
  text-wrap: pretty;
}

.login__features {
  display: flex;
  margin-top: 26px;
  flex-direction: column;
  gap: 12px;
}

.login__feature {
  display: flex;
  align-items: center;
  gap: 10px;
  color: #e2e8f0;
  font-size: 13px;
  line-height: 20px;
}

.login__feature-icon {
  display: grid;
  width: 22px;
  height: 22px;
  flex: none;
  place-items: center;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.1);
  color: #93c5fd;
}

.login__brand-foot {
  color: #64748b;
  font-size: var(--im-font-12);
  line-height: var(--im-leading-12);
}

/* --- 表单区 --- */
.login__form {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  justify-content: center;
  padding: 40px 32px;
}

.login__form-inner {
  width: 100%;
  max-width: 380px;
}

.login__eyebrow {
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  font-weight: var(--im-weight-semibold);
  letter-spacing: 0.06em;
}

.login__title {
  margin-top: 8px;
  font-size: 24px;
  font-weight: var(--im-weight-bold);
  line-height: 32px;
  letter-spacing: -0.02em;
}

.login__hint {
  margin-top: 10px;
  color: var(--im-text-secondary);
  font-size: var(--im-font-14);
  line-height: 22px;
}

.login__error {
  display: flex;
  align-items: flex-start;
  gap: var(--im-space-3);
  margin-top: 18px;
  padding: 10px 12px;
  border: 1px solid var(--im-danger-border);
  border-radius: var(--im-radius-sm);
  background: var(--im-danger-soft);
  color: var(--im-danger);
}

.login__error-text {
  min-width: 0;
  flex: 1;
  font-size: var(--im-font-13);
  line-height: var(--im-leading-13);
  overflow-wrap: anywhere;
}

.login__submit {
  width: 100%;
  height: 42px;
  margin-top: 24px;
  font-size: var(--im-font-14);
  font-weight: var(--im-weight-semibold);
}

.login__footnote {
  margin-top: 16px;
  color: var(--im-text-tertiary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.login__waiting {
  display: flex;
  align-items: center;
  gap: var(--im-space-2);
  margin-top: var(--im-space-4);
  color: var(--im-text-secondary);
  font-size: var(--im-font-12);
  line-height: 18px;
}

.login__waiting-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: var(--im-accent);
  animation: login-pulse 1.2s ease-in-out infinite;
}

@keyframes login-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.4;
    transform: scale(0.75);
  }
}

.login__timeout {
  margin-top: var(--im-space-3);
  padding: 9px 10px;
  border: 1px solid var(--im-warning-border, #f0c36d);
  border-radius: var(--im-radius-sm);
  background: var(--im-warning-soft, #fdf6e3);
  color: var(--im-warning, #8a6d3b);
  font-size: var(--im-font-12);
  line-height: 18px;
}

@media (max-width: 900px) {
  .login {
    height: auto;
    min-height: 100dvh;
    flex-direction: column;
    overflow-y: auto;
  }

  .login__brand {
    width: 100%;
    max-width: none;
    min-width: 0;
    gap: var(--im-space-7);
    padding: 28px 24px;
  }

  .login__headline {
    font-size: 26px;
    line-height: 1.3;
  }

  .login__lead {
    margin-top: 12px;
    font-size: var(--im-font-13);
    line-height: 21px;
  }

  .login__features {
    margin-top: 18px;
    gap: 8px;
  }

  .login__brand-foot {
    display: none;
  }

  .login__form {
    align-items: flex-start;
    padding: 28px 24px 40px;
  }

  .login__form-inner {
    max-width: 420px;
  }

  .login__title {
    font-size: 22px;
    line-height: 30px;
  }
}
</style>
