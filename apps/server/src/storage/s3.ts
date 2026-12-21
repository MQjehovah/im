import { randomUUID } from 'node:crypto'
import type { Readable } from 'node:stream'
import { Client } from 'minio'

/**
 * 对象存储的最小封装：只暴露附件模块真正需要的能力。
 * 业务层不直接碰 minio 客户端，测试用 fake 替换，绝不连云。
 */
export interface ObjectStore {
  /** 建桶（幂等）：桶已存在时不报错 */
  ensureBucket(): Promise<void>
  /**
   * 以流的方式写入对象。
   *
   * `size` **必须精确等于** body 的实际字节数：minio 用它决定单次 PUT 还是分片上传、
   * 以及每个分片的长度；传小了会在中途丢数据，传大了会读到流结束仍不足，
   * 最终都由 SDK 抛出一句和「上传」看起来没什么关系的底层错误，很难排查。
   */
  put(key: string, body: NodeJS.ReadableStream, opts: { size: number; contentType: string }): Promise<void>
  /**
   * 打开对象读取流。
   *
   * **流契约**：调用方必须消费完整个流；一旦出错或客户端中途断开，必须主动 `destroy()`，
   * 否则底层 HTTP 连接会一直挂着，逐步耗尽连接池。
   * 对象不存在（minio 的 `NoSuchKey`）通常不会在 promise 上抛，而是在流的 `error` 事件里
   * 才出现；调用方必须在写响应头之前先拿到第一块数据/错误，并把它映射成 **404** 而不是 500。
   */
  get(key: string): Promise<NodeJS.ReadableStream>
  remove(key: string): Promise<void>
  /** 以下为分片上传 / Range 下载能力（旧测试 fake 可不实现） */
  createMultipart?(key: string, contentType: string): Promise<{ uploadId: string }>
  uploadPart?(
    key: string,
    uploadId: string,
    partNumber: number,
    body: Buffer,
    size: number
  ): Promise<{ etag: string }>
  listParts?(
    key: string,
    uploadId: string
  ): Promise<Array<{ partNumber: number; size: number; etag: string }>>
  completeMultipart?(
    key: string,
    uploadId: string,
    parts: ReadonlyArray<{ partNumber: number; etag: string }>
  ): Promise<void>
  abortMultipart?(key: string, uploadId: string): Promise<void>
  getRange?(key: string, start: number, endInclusive: number): Promise<NodeJS.ReadableStream>
}

export interface ObjectStoreParams {
  endPoint: string
  port: number
  useSSL: boolean
  accessKey: string
  secretKey: string
  bucket: string
}

/**
 * 生成对象 key：`<yyyy>/<mm>/<uuid>`。
 * 只由服务端调用，客户端传来的文件名永远不参与拼 key，避免路径穿越与相互覆盖。
 */
export function createObjectKey(now: Date = new Date()): string {
  const year = String(now.getFullYear()).padStart(4, '0')
  const month = String(now.getMonth() + 1).padStart(2, '0')
  return `${year}/${month}/${randomUUID()}`
}

/** 基于官方 minio SDK 的对象存储实现 */
export function createObjectStore(params: ObjectStoreParams): ObjectStore {
  const client = new Client({
    endPoint: params.endPoint,
    port: params.port,
    useSSL: params.useSSL,
    accessKey: params.accessKey,
    secretKey: params.secretKey
  })
  const bucket = params.bucket

  return {
    async ensureBucket(): Promise<void> {
      // 启动时与每次上传前都可能调用，必须幂等：已存在就什么都不做
      if (await client.bucketExists(bucket)) return
      try {
        await client.makeBucket(bucket)
      } catch (error) {
        // 并发调用时对方可能刚好建好桶：再查一次，存在即视为成功
        if (await client.bucketExists(bucket)) return
        throw new Error(`创建对象存储桶 ${bucket} 失败`, { cause: error })
      }
    },

    async put(key, body, opts): Promise<void> {
      // 对外只承诺 NodeJS.ReadableStream（可接任何可读流），minio 需要具体 stream.Readable
      await client.putObject(bucket, key, body as unknown as Readable, opts.size, {
        'Content-Type': opts.contentType
      })
    },

    async get(key): Promise<NodeJS.ReadableStream> {
      return client.getObject(bucket, key)
    },

    async remove(key): Promise<void> {
      await client.removeObject(bucket, key)
    },

    async createMultipart(key, contentType): Promise<{ uploadId: string }> {
      const uploadId = await client.initiateNewMultipartUpload(bucket, key, {
        'Content-Type': contentType
      })
      return { uploadId }
    },

    async uploadPart(key, uploadId, partNumber, body, size): Promise<{ etag: string }> {
      const result = await client.uploadPart(
        {
          bucketName: bucket,
          objectName: key,
          uploadID: uploadId,
          partNumber,
          headers: {}
        },
        body
      )
      // size 由调用方精确校验；SDK 返回值以 etag 为主
      void size
      return { etag: result.etag }
    },

    async listParts(key, uploadId): Promise<Array<{ partNumber: number; size: number; etag: string }>> {
      // minio SDK 的 listParts 在类型层是 protected，但运行时方法存在；通过结构化接口调用
      const raw = client as unknown as {
        listParts(
          bucketName: string,
          objectName: string,
          uploadId: string
        ): Promise<
          Array<{ partNumber?: number; part?: number; size?: number; etag?: string }>
        >
      }
      const parts = await raw.listParts(bucket, key, uploadId)
      return parts.map((part) => ({
        partNumber: part.partNumber ?? part.part ?? 0,
        size: part.size ?? 0,
        etag: part.etag ?? ''
      }))
    },

    async completeMultipart(key, uploadId, parts): Promise<void> {
      await client.completeMultipartUpload(
        bucket,
        key,
        uploadId,
        parts.map((part) => ({ part: part.partNumber, etag: part.etag }))
      )
    },

    async abortMultipart(key, uploadId): Promise<void> {
      await client.abortMultipartUpload(bucket, key, uploadId)
    },

    async getRange(key, start, endInclusive): Promise<NodeJS.ReadableStream> {
      const length = endInclusive - start + 1
      return client.getPartialObject(bucket, key, start, length)
    }
  }
}
