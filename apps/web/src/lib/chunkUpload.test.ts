import { describe, expect, it } from 'vitest'
import { ApiError } from '../api.ts'
import {
  computeUploadProgress,
  missingPartNumbers,
  planUpload,
  uploadFileChunked,
  type ChunkUploadTransport
} from './chunkUpload.ts'

const MB = 1024 * 1024

function createFile(size: number): Blob {
  return new Blob([new Uint8Array(size)], { type: 'application/octet-stream' })
}

function createTransport(options: { failOncePart?: number; statusUploaded?: number[]; completed?: boolean } = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const puts: number[] = []
  let failed = false
  const transport: ChunkUploadTransport = {
    async requestJson<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
      calls.push({ method, path, body })
      if (method === 'POST' && path === '/api/uploads') {
        const payload = body as { size: number }
        const partSize = 8 * MB
        return {
          uploadId: 'up-1',
          partSize,
          partsTotal: Math.ceil(payload.size / partSize),
          expiresAt: new Date().toISOString()
        } as T
      }
      if (method === 'GET') {
        return {
          uploadId: 'up-1',
          status: options.completed ? 'completed' : 'pending',
          partSize: 8 * MB,
          partsTotal: 3,
          size: 20 * MB,
          uploadedParts: (options.statusUploaded ?? []).map((partNumber) => ({
            partNumber,
            size: 8 * MB
          })),
          ...(options.completed ? { attachmentId: 'att-done' } : {})
        } as T
      }
      if (method === 'POST' && path.endsWith('/complete')) {
        return { attachmentId: 'att-1' } as T
      }
      return {} as T
    },
    async putPart(urlPath, blob, onProgress) {
      const partNumber = Number(urlPath.split('/').pop())
      calls.push({ method: 'PUT', path: urlPath })
      if (options.failOncePart === partNumber && !failed) {
        failed = true
        throw new ApiError(500, '服务器错误')
      }
      puts.push(partNumber)
      onProgress(blob.size)
      return { partNumber, etag: `e-${partNumber}` }
    }
  }
  return { transport, calls, puts }
}

describe('chunk upload helpers', () => {
  it('plans parts and progress', () => {
    const plans = planUpload(20 * MB, 8 * MB)
    expect(plans.map((plan) => plan.size)).toEqual([8 * MB, 8 * MB, 4 * MB])
    expect(plans.reduce((sum, plan) => sum + plan.size, 0)).toBe(20 * MB)
    expect(plans[0]).toEqual({ partNumber: 1, start: 0, end: 8 * MB, size: 8 * MB })
    expect(planUpload(0, 8 * MB)).toEqual([])
    expect(computeUploadProgress(100, 40, 20)).toBe(60)
    expect(computeUploadProgress(100, 200, 0)).toBe(100)
    expect(computeUploadProgress(0, 0, 0)).toBe(0)
    expect(missingPartNumbers(3, [{ partNumber: 1 }, { partNumber: 3 }])).toEqual([2])
  })
})

describe('uploadFileChunked', () => {
  it('uploads all parts in order and completes', async () => {
    const { transport, puts, calls } = createTransport()
    const progress: number[] = []
    const sessions: unknown[] = []
    const result = await uploadFileChunked({
      file: createFile(20 * MB),
      name: 'a.bin',
      mime: 'application/octet-stream',
      transport,
      onProgress: (value) => progress.push(value),
      onSession: (value) => sessions.push(value)
    })
    expect(result).toEqual({ attachmentId: 'att-1' })
    expect(puts).toEqual([1, 2, 3])
    expect(sessions).toEqual([{ uploadId: 'up-1', partSize: 8 * MB, partsTotal: 3 }])
    expect(progress[progress.length - 1]).toBe(100)
    expect(calls.some((call) => call.path === '/api/uploads/up-1/complete')).toBe(true)
  })

  it('resumes with existing uploadId and skips uploaded parts', async () => {
    const { transport, puts } = createTransport({ statusUploaded: [1] })
    await uploadFileChunked({
      file: createFile(20 * MB),
      name: 'a.bin',
      mime: 'application/octet-stream',
      existingUploadId: 'up-1',
      transport
    })
    expect(puts).toEqual([2, 3])
  })

  it('returns attachmentId directly when existing session already completed', async () => {
    const { transport, puts } = createTransport({ completed: true })
    const result = await uploadFileChunked({
      file: createFile(20 * MB),
      name: 'a.bin',
      mime: 'application/octet-stream',
      existingUploadId: 'up-old',
      transport
    })
    expect(result).toEqual({ attachmentId: 'att-done' })
    expect(puts).toEqual([])
  })

  it('starts a new session when existing uploadId returns 410', async () => {
    const { transport, puts, calls } = createTransport()
    const original = transport.requestJson
    transport.requestJson = async (method, path, body) => {
      if (method === 'GET') throw new ApiError(410, '上传会话已过期，请重新上传')
      return original(method, path, body)
    }
    await uploadFileChunked({
      file: createFile(20 * MB),
      name: 'a.bin',
      mime: 'application/octet-stream',
      existingUploadId: 'up-expired',
      transport
    })
    expect(puts).toEqual([1, 2, 3])
    expect(calls.some((call) => call.method === 'POST' && call.path === '/api/uploads')).toBe(true)
  })

  it('retries a retryable part failure once', async () => {
    const { transport, puts } = createTransport({ failOncePart: 2 })
    const result = await uploadFileChunked({
      file: createFile(20 * MB),
      name: 'a.bin',
      mime: 'application/octet-stream',
      transport,
      retryDelayMs: 0
    })
    expect(result.attachmentId).toBe('att-1')
    expect(puts).toEqual([1, 2, 3])
  })

  it('rejects aborted uploads', async () => {
    const { transport } = createTransport()
    const controller = new AbortController()
    transport.putPart = async () => {
      controller.abort()
      throw new DOMException('上传已取消', 'AbortError')
    }
    await expect(
      uploadFileChunked({
        file: createFile(20 * MB),
        name: 'a.bin',
        mime: 'application/octet-stream',
        transport,
        signal: controller.signal,
        retryDelayMs: 0
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})
