import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildContentDisposition } from '../src/chat/attachments.ts'
import {
  normalizeUploadMime,
  parseRangeHeader,
  resolvePreviewMime
} from '../src/chat/preview.ts'

test('parseRangeHeader handles valid single ranges', () => {
  assert.deepEqual(parseRangeHeader(undefined, 100), { kind: 'none' })
  assert.deepEqual(parseRangeHeader('bytes=0-9', 100), { kind: 'range', start: 0, end: 9 })
  assert.deepEqual(parseRangeHeader('bytes=90-', 100), { kind: 'range', start: 90, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=-10', 100), { kind: 'range', start: 90, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=90-200', 100), { kind: 'range', start: 90, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=-500', 100), { kind: 'range', start: 0, end: 99 })
  assert.deepEqual(parseRangeHeader('bytes=0-0', 1), { kind: 'range', start: 0, end: 0 })
})

test('parseRangeHeader rejects malformed/multi/out-of-bounds/empty ranges', () => {
  for (const header of [
    'bytes=10-5',
    'bytes=0-1,3-4',
    'bytes=abc',
    'items=0-1',
    'bytes=-0',
    'bytes=100-',
    'bytes=',
    'bytes=0-1-2'
  ]) {
    assert.deepEqual(parseRangeHeader(header, 100), { kind: 'invalid' }, header)
  }
  assert.deepEqual(parseRangeHeader('bytes=0-0', 0), { kind: 'invalid' })
  assert.deepEqual(parseRangeHeader('bytes=0-0', -1), { kind: 'invalid' })
})

test('preview MIME resolution uses whitelist then safe extension mapping only for empty/octet-stream', () => {
  assert.equal(resolvePreviewMime('application/pdf', 'a.bin'), 'application/pdf')
  assert.equal(resolvePreviewMime('application/octet-stream', '合同.PDF'), 'application/pdf')
  assert.equal(resolvePreviewMime('', 'notes.md'), 'text/markdown')
  assert.equal(resolvePreviewMime('application/octet-stream', 'clip.mp4'), 'video/mp4')
  assert.equal(resolvePreviewMime('audio/mpeg; charset=x', 'a'), 'audio/mpeg')
  assert.equal(resolvePreviewMime('text/html', 'x.html'), null)
  assert.equal(resolvePreviewMime('image/svg+xml', 'x.svg'), null)
  assert.equal(resolvePreviewMime('application/octet-stream', 'page.html'), null)
  assert.equal(resolvePreviewMime('', 'evil.svg'), null)
  assert.equal(resolvePreviewMime('application/octet-stream', 'photo.JPG'), 'image/jpeg')
})

test('normalizeUploadMime fills safe type only when empty/octet-stream', () => {
  assert.equal(normalizeUploadMime('', 'a.pdf'), 'application/pdf')
  assert.equal(normalizeUploadMime('application/octet-stream', 'b.mp4'), 'video/mp4')
  assert.equal(normalizeUploadMime('application/pdf', 'a.pdf'), 'application/pdf')
  assert.equal(normalizeUploadMime('', 'evil.html'), 'application/octet-stream')
  assert.equal(normalizeUploadMime('image/svg+xml', 'x.svg'), 'image/svg+xml')
})

test('buildContentDisposition respects override and never inlines svg', () => {
  assert.ok(buildContentDisposition('file', 'report.pdf', 'inline').startsWith('inline;'))
  assert.ok(buildContentDisposition('file', 'x.svg', 'inline').startsWith('attachment;'))
  assert.ok(buildContentDisposition('file', 'report.pdf').startsWith('attachment;'))
  assert.ok(buildContentDisposition('image', 'a.png').startsWith('inline;'))
})
