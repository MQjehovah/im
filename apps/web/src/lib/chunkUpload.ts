import { api, ApiError } from '../api.ts'
import { withBase } from './base.ts'

export interface UploadPartPlan {
  partNumber: number
  /** start inclusive */
  start: number
  /** end exclusive */
  end: number
  size: number
}

export function planUpload(size: number, partSize: number): UploadPartPlan[] {
  if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(partSize) || partSize <= 0) {
    return []
  }
  const total = Math.ceil(size / partSize)
  const plans: UploadPartPlan[] = []
  for (let partNumber = 1; partNumber <= total; partNumber += 1) {
    const start = (partNumber - 1) * partSize
    const end = Math.min(size, start + partSize)
    plans.push({ partNumber, start, end, size: end - start })
  }
  return plans
}

export function computeUploadProgress(
  size: number,
  completedBytes: number,
  currentLoaded: number
): number {
  if (!Number.isFinite(size) || size <= 0) return 0
  const done = Math.max(0, completedBytes) + Math.max(0, Number.isFinite(currentLoaded) ? currentLoaded : 0)
  return Math.max(0, Math.min(100, Math.round((done / size) * 100)))
}

export function missingPartNumbers(
  partsTotal: number,
  uploadedParts: ReadonlyArray<{ partNumber: number }>
): number[] {
  const uploaded = new Set(uploadedParts.map((item) => item.partNumber))
  const missing: number[] = []
  for (let partNumber = 1; partNumber <= partsTotal; partNumber += 1) {
    if (!uploaded.has(partNumber)) missing.push(partNumber)
  }
  return missing
}

export function isRetryableUploadError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status >= 500 || error.status === 408 || error.status === 429
  }
  if (error instanceof DOMException && error.name === 'AbortError') return false
  // fetch/XHR 网络错误（TypeError）可重试
  return error instanceof TypeError
}

export interface ChunkUploadTransport {
  requestJson<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T>
  putPart(
    urlPath: string,
    blob: Blob,
    onProgress: (loaded: number) => void,
    signal?: AbortSignal
  ): Promise<{ partNumber: number; etag: string }>
}

export interface ChunkUploadOptions {
  file: Blob
  name: string
  mime: string
  existingUploadId?: string
  signal?: AbortSignal
  onProgress?: (percent: number) => void
  onSession?: (session: { uploadId: string; partSize: number; partsTotal: number }) => void
  transport?: ChunkUploadTransport
  /** 单分片可重试次数（仅网络/5xx/429），默认 1 次 */
  maxPartRetries?: number
  /** 测试用重试等待，默认 200ms */
  retryDelayMs?: number
}

interface UploadInitResponse {
  uploadId: string
  partSize: number
  partsTotal: number
  expiresAt: string
}

interface UploadStatusResponse {
  uploadId: string
  status: 'pending' | 'completed' | 'aborted'
  partSize: number
  partsTotal: number
  size: number
  uploadedParts: Array<{ partNumber: number; size: number }>
  attachmentId?: string
}

function putPartWithXhr(
  urlPath: string,
  blob: Blob,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal
): Promise<{ partNumber: number; etag: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', withBase(urlPath))
    xhr.withCredentials = true
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded)
    }
    xhr.onload = () => {
      let body: unknown
      try {
        body = xhr.responseText === '' ? undefined : JSON.parse(xhr.responseText)
      } catch {
        body = undefined
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(body as { partNumber: number; etag: string })
      } else {
        const message =
          typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string'
            ? (body as { error: string }).error
            : '上传失败，请稍后重试'
        reject(new ApiError(xhr.status, message))
      }
    }
    xhr.onerror = () => reject(new TypeError('网络错误'))
    xhr.onabort = () => reject(new DOMException('上传已取消', 'AbortError'))
    const abort = (): void => xhr.abort()
    if (signal !== undefined) {
      if (signal.aborted) {
        reject(new DOMException('上传已取消', 'AbortError'))
        return
      }
      signal.addEventListener('abort', abort, { once: true })
    }
    xhr.send(blob)
  })
}

const defaultTransport: ChunkUploadTransport = {
  requestJson<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
    if (method === 'GET') return api.get<T>(path)
    if (method === 'DELETE') return api.remove<T>(path)
    return api.post<T>(path, body)
  },
  putPart: putPartWithXhr
}

async function wait(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise((resolve) => setTimeout(resolve, ms))
}

export async function uploadFileChunked(options: ChunkUploadOptions): Promise<{ attachmentId: string }> {
  const transport = options.transport ?? defaultTransport
  const size = options.file.size
  const maxRetries = options.maxPartRetries ?? 1
  const retryDelay = options.retryDelayMs ?? 200

  let session: { uploadId: string; partSize: number; partsTotal: number }
  let uploadedParts: Array<{ partNumber: number }> = []

  if (options.existingUploadId !== undefined && options.existingUploadId !== '') {
    try {
      const status = await transport.requestJson<UploadStatusResponse>(
        'GET',
        `/api/uploads/${encodeURIComponent(options.existingUploadId)}`
      )
      if (status.status === 'completed' && typeof status.attachmentId === 'string') {
        return { attachmentId: status.attachmentId }
      }
      if (status.status !== 'pending') {
        throw new ApiError(410, '上传会话已过期，请重新上传')
      }
      session = {
        uploadId: status.uploadId,
        partSize: status.partSize,
        partsTotal: status.partsTotal
      }
      uploadedParts = status.uploadedParts
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 409 || error.status === 410)) {
        session = await startSession(transport, options)
      } else {
        throw error
      }
    }
  } else {
    session = await startSession(transport, options)
  }

  options.onSession?.(session)
  const plans = planUpload(size, session.partSize)
  const uploaded = new Set(uploadedParts.map((item) => item.partNumber))
  let completedBytes = plans
    .filter((plan) => uploaded.has(plan.partNumber))
    .reduce((sum, plan) => sum + plan.size, 0)
  options.onProgress?.(computeUploadProgress(size, completedBytes, 0))

  for (const plan of plans) {
    if (uploaded.has(plan.partNumber)) continue
    if (options.signal?.aborted) {
      throw new DOMException('上传已取消', 'AbortError')
    }
    const blob = options.file.slice(plan.start, plan.end)
    let attempt = 0
    for (;;) {
      try {
        await transport.putPart(
          `/api/uploads/${encodeURIComponent(session.uploadId)}/parts/${plan.partNumber}`,
          blob,
          (loaded) => {
            options.onProgress?.(computeUploadProgress(size, completedBytes, loaded))
          },
          options.signal
        )
        break
      } catch (error) {
        if (
          attempt < maxRetries &&
          isRetryableUploadError(error) &&
          options.signal?.aborted !== true
        ) {
          attempt += 1
          await wait(retryDelay)
          continue
        }
        throw error
      }
    }
    completedBytes += plan.size
    uploaded.add(plan.partNumber)
    options.onProgress?.(computeUploadProgress(size, completedBytes, 0))
  }

  const complete = await transport.requestJson<{ attachmentId: string }>(
    'POST',
    `/api/uploads/${encodeURIComponent(session.uploadId)}/complete`
  )
  return { attachmentId: complete.attachmentId }
}

async function startSession(
  transport: ChunkUploadTransport,
  options: ChunkUploadOptions
): Promise<{ uploadId: string; partSize: number; partsTotal: number }> {
  const created = await transport.requestJson<UploadInitResponse>('POST', '/api/uploads', {
    kind: 'file',
    name: options.name,
    size: options.file.size,
    mime: options.mime === '' ? 'application/octet-stream' : options.mime
  })
  return {
    uploadId: created.uploadId,
    partSize: created.partSize,
    partsTotal: created.partsTotal
  }
}
