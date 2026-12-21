import { createApp } from 'vue'
import { createPinia } from 'pinia'
import 'element-plus/dist/index.css'
import './style.css'
import App from './App.vue'
import { withBase } from './lib/base.ts'
import { registerSwCondition } from './lib/pwa.ts'

createApp(App).use(createPinia()).mount('#app')

/**
 * 只在「生产构建 + HTTPS」下注册 Service Worker。
 * 本地 dev（http://127.0.0.1）不注册，免得开发时被旧缓存绊住。
 * 路径与 scope 都走基路径：子路径部署时是 `/im/sw.js` + scope `/im/`。
 */
if (
  registerSwCondition({ prod: import.meta.env.PROD, protocol: window.location.protocol }) &&
  'serviceWorker' in navigator
) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register(withBase('sw.js'), { scope: withBase('') })
      .catch(() => {
        // 注册失败不影响使用（比如浏览器禁用了 SW），静默降级
      })
  })
}
