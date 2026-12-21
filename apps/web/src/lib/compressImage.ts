/**
 * 图片压缩与文件大小格式化。
 *
 * 为什么在客户端压：手机直出的图动辄 4–8MB，直接上传既慢又占存储；
 * 聊天气泡里最大也就显示到 ~20rem，长边 1600px 已经足够清晰。
 *
 * `targetSize` / `formatFileSize` 是纯函数（有单测）；`compressImage` 依赖浏览器画布，
 * 只在真正选图后调用，单测不覆盖。
 */

/** 压缩后的长边上限（px） */
export const MAX_IMAGE_EDGE = 1600

/** 重编码为 JPEG 的质量 */
export const JPEG_QUALITY = 0.85

/**
 * 图片压缩字节上限兜底：服务端对 image 的上限是 20MB，
 * 压完仍超过这个数说明画布/编码异常，宁可报错也不要白传一次。
 */
export const MAX_COMPRESSED_BYTES = 20 * 1024 * 1024

export interface ImageSize {
  width: number
  height: number
}

export interface TargetSizeInput extends ImageSize {
  /** 长边上限；<= 0 表示不压缩 */
  max: number
}

/**
 * 按长边等比缩放到 `max` 以内。
 *
 * - 长边本来就 <= max：原样返回（**不放大**，放大只会变糊且变大）；
 * - `max <= 0`、宽高非正数或非有限值：原样返回，避免除零/NaN 传进画布；
 * - 缩放后短边至少保留 1px（极端长图四舍五入可能到 0，画布会直接报错）。
 */
export function targetSize(input: TargetSizeInput): ImageSize {
  const { width, height, max } = input
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width, height }
  }
  if (!Number.isFinite(max) || max <= 0) {
    return { width, height }
  }

  const longest = Math.max(width, height)
  if (longest <= max) {
    return { width, height }
  }

  const scale = max / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  }
}

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/**
 * 人类可读的文件大小：`0 B` / `512 B` / `1.5 KB` / `1.0 MB`。
 * B 用整数（没有 0.5 字节），其余保留一位小数——聊天里看个大概就够。
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'

  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }

  const label = SIZE_UNITS[unit] ?? 'B'
  if (unit === 0) return `${Math.round(value)} ${label}`
  return `${value.toFixed(1)} ${label}`
}

export interface CompressedImage {
  blob: Blob
  width: number
  height: number
}

/** 解码结果：`source` 可直接喂给 drawImage，用完必须 `dispose()` 释放 */
interface DecodedImage {
  source: CanvasImageSource
  width: number
  height: number
  dispose: () => void
}

/** 老浏览器回落到 `<img>` 解码：decoding 完成后 image 才可绘制 */
function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('图片解码失败'))
    image.src = url
  })
}

async function decodeImage(file: Blob): Promise<DecodedImage> {
  // 首选 createImageBitmap：不占 DOM、可以直接丢给 OffscreenCanvas
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file)
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      dispose: () => bitmap.close()
    }
  }

  const url = URL.createObjectURL(file)
  try {
    const image = await loadImageElement(url)
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      // 图片已解码进内存，objectURL 可以立刻释放
      dispose: () => URL.revokeObjectURL(url)
    }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}

/** 透明 PNG 转 JPEG 会变黑：先铺一层白底 */
function drawOn(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, decoded: DecodedImage, size: ImageSize): void {
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, size.width, size.height)
  context.drawImage(decoded.source, 0, 0, size.width, size.height)
}

/** 回落路径：普通 `<canvas>` + `toBlob` */
function encodeWithCanvas(decoded: DecodedImage, size: ImageSize): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (context === null) {
    return Promise.reject(new Error('浏览器不支持画布压缩'))
  }
  drawOn(context, decoded, size)

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob === null) {
          reject(new Error('图片编码失败'))
          return
        }
        resolve(blob)
      },
      'image/jpeg',
      JPEG_QUALITY
    )
  })
}

/**
 * 把用户选的图片压到长边 ≤ 1600 的 JPEG。
 *
 * 返回值里的 `width` / `height` 是**压缩后**的尺寸，直接作为上传的宽高元数据——
 * 气泡按它预留位置，图片加载前也不会跳动。
 */
export async function compressImage(file: Blob): Promise<CompressedImage> {
  const decoded = await decodeImage(file)
  try {
    const size = targetSize({ width: decoded.width, height: decoded.height, max: MAX_IMAGE_EDGE })

    let blob: Blob | null = null
    if (typeof OffscreenCanvas === 'function') {
      const canvas = new OffscreenCanvas(size.width, size.height)
      const context = canvas.getContext('2d')
      if (context !== null) {
        drawOn(context, decoded, size)
        blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY })
      }
    }
    if (blob === null) {
      blob = await encodeWithCanvas(decoded, size)
    }
    if (blob.size > MAX_COMPRESSED_BYTES) {
      throw new Error('图片压缩后仍然过大')
    }

    return { blob, width: size.width, height: size.height }
  } finally {
    decoded.dispose()
  }
}

/** 压缩结果统一是 JPEG：把原文件名换成 .jpg，服务端按收到的名字存 */
export function jpegFileName(original: string): string {
  const base = original.trim().replace(/\.[^./\\]+$/, '')
  return base === '' ? 'image.jpg' : `${base}.jpg`
}
