import {
  createCallEngineRegistry,
  type CallEngine,
  type CallEngineCallbacks,
  type CallEngineFactory
} from './callEngine.ts'
import { createLiveKitEngine } from './livekitEngine.ts'

/**
 * Web 端通话引擎注册入口：内置 LiveKit 引擎，其它提供方可在应用启动时 register。
 * store 只调用 `createEngine(provider, callbacks)`，不认识具体 SDK。
 */
const registry = createCallEngineRegistry()
registry.register('livekit', createLiveKitEngine)

export function registerCallEngine(provider: string, factory: CallEngineFactory): void {
  registry.register(provider, factory)
}

export function createEngine(provider: string, callbacks: CallEngineCallbacks): CallEngine {
  return registry.create(provider, callbacks)
}
