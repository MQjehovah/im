import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

/**
 * 使用部署级 SESSION_SECRET 派生 AES-256-GCM 密钥加密敏感值。
 * 输出格式：`<iv base64>.<tag base64>.<ciphertext base64>`。
 */
function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest()
}

export function encryptSecret(plain: string, secret: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deriveKey(secret), iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`
}

export function decryptSecret(payload: string, secret: string): string {
  const parts = payload.split('.')
  if (parts.length !== 3 || parts.some((part) => part === '')) {
    throw new Error('密文格式不正确')
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string]
  const decipher = createDecipheriv(
    'aes-256-gcm',
    deriveKey(secret),
    Buffer.from(ivB64, 'base64')
  )
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final()
  ])
  return plain.toString('utf8')
}
