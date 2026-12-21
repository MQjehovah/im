import { describe, expect, it } from 'vitest'
import { canTextPreview, previewKind, TEXT_PREVIEW_MAX_BYTES } from './attachmentPreview.ts'

describe('previewKind', () => {
  it('classifies safe preview types', () => {
    expect(previewKind({ mime: 'application/pdf', name: 'a.pdf' })).toBe('pdf')
    expect(previewKind({ mime: 'application/octet-stream', name: '合同.PDF' })).toBe('pdf')
    expect(previewKind({ mime: '', name: 'notes.txt' })).toBe('text')
    expect(previewKind({ mime: 'video/mp4', name: 'x' })).toBe('video')
    expect(previewKind({ mime: 'audio/mpeg', name: 'a.mp3' })).toBe('audio')
    expect(previewKind({ mime: 'image/png', name: 'a.png' })).toBe('image')
  })

  it('rejects executable/script types', () => {
    expect(previewKind({ mime: 'text/html', name: 'x.html' })).toBe('none')
    expect(previewKind({ mime: 'image/svg+xml', name: 'x.svg' })).toBe('none')
    expect(previewKind({ mime: '', name: 'photo.svg' })).toBe('none')
    expect(previewKind({ mime: 'application/octet-stream', name: 'run.js' })).toBe('none')
  })

  it('checks text preview size limit', () => {
    expect(canTextPreview(TEXT_PREVIEW_MAX_BYTES)).toBe(true)
    expect(canTextPreview(TEXT_PREVIEW_MAX_BYTES + 1)).toBe(false)
  })
})
