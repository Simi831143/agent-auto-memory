import { posix } from 'node:path'
import { isMap, parseDocument } from 'yaml'

export const INDEX = 'MEMORY.md'
export const INDEX_MAX_LINES = 200
export const INDEX_MAX_CHARS = 25_000
export const REBUILD_MAX_ENTRIES = 140
export const REBUILD_MAX_CHARS = 17_500

const HEADER = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m
const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference']

function splitHeader(raw: string) {
  const match = HEADER.exec(raw)
  if (match?.index !== 0) return
  const { 1: opening, 2: yaml, 3: closing } = match
  if (opening === undefined || yaml === undefined || closing === undefined) return
  return { opening, yaml, closing, body: raw.slice(match[0].length) }
}

function parsedHeader(raw: string) {
  const frontmatter = splitHeader(raw)
  if (!frontmatter) return
  const doc = parseDocument(frontmatter.yaml)
  if (doc.errors.length || doc.warnings.length || !isMap(doc.contents)) return
  if (doc.has('metadata') && !isMap(doc.get('metadata'))) return
  return { ...frontmatter, doc }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function noteMetadata(raw: string) {
  const header = parsedHeader(raw)
  if (!header) return {}
  return {
    name: stringValue(header.doc.get('name')),
    description: stringValue(header.doc.get('description')),
    type: stringValue(header.doc.getIn(['metadata', 'type']) ?? header.doc.get('type')),
  }
}

/** Preserve unstructured text and user-owned YAML fields while updating valid notes. */
export function stampNote(raw: string, previous: string | undefined, sessionId: string): string {
  if (raw === previous) return raw
  const header = parsedHeader(raw)
  if (!header) return raw
  const { doc } = header
  const type = stringValue(doc.getIn(['metadata', 'type']) ?? doc.get('type'))
  if (!type || !MEMORY_TYPES.includes(type)) return raw
  const previousDoc = previous === undefined ? undefined : parsedHeader(previous)?.doc
  const origin = stringValue(previousDoc?.getIn(['metadata', 'originSessionId']) ?? previousDoc?.get('originSessionId')) ?? sessionId

  const name = stringValue(doc.get('name'))
  if (name) {
    const slug = name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
    if (slug && slug !== name) doc.set('name', slug)
  }
  if (!doc.has('metadata')) doc.set('metadata', doc.createNode({}))
  doc.setIn(['metadata', 'node_type'], 'memory')
  doc.setIn(['metadata', 'type'], type)
  doc.setIn(['metadata', 'originSessionId'], origin)
  doc.setIn(['metadata', 'modified'], new Date().toISOString())

  // Keep legacy fields and custom metadata visible to existing editors.
  const lineEnd = header.opening.endsWith('\r\n') ? '\r\n' : '\n'
  const yaml = doc.toString({ lineWidth: 0 }).replace(/\n/g, lineEnd)
  return header.opening + yaml + header.closing + header.body
}

export function indexText(raw: string): string {
  const body = splitHeader(raw)?.body ?? raw.replace(/^\uFEFF/, '')
  return body.replace(/^[ \t]*<!--(?:(?!-->)[\s\S])*(?:-->[ \t]*(?:\r?\n|$)|$)/gm, '').trim()
}

function cutAtCharacter(text: string, end: number): string {
  return text.slice(0, end).replace(/[\uD800-\uDBFF]$/u, '')
}

export function visibleIndex(raw: string) {
  const visible = indexText(raw)
  const lines = visible ? visible.split(/\r?\n/) : []
  const prefix = lines.slice(0, INDEX_MAX_LINES).join('\n')
  const text = cutAtCharacter(prefix, INDEX_MAX_CHARS)
  let notice = ''
  if (prefix.length > INDEX_MAX_CHARS) {
    const line = text.split('\n').length
    const characters = text.length - text.lastIndexOf('\n') - 1
    notice = `MEMORY.md was truncated after ${characters} characters of line ${line} (${INDEX_MAX_CHARS} character limit).`
  } else if (lines.length > INDEX_MAX_LINES) {
    const omitted = lines[INDEX_MAX_LINES]?.trim() ?? ''
    const preview = omitted.length > 80 ? cutAtCharacter(omitted, 80) + '…' : omitted
    notice = `MEMORY.md was truncated at line ${INDEX_MAX_LINES + 1} of ${lines.length} ("${preview}").`
  }
  return {
    text,
    notice: notice ? notice + ' Use memory_read to view omitted entries.' : '',
    lines: lines.length,
    chars: visible.replace(/\r\n/g, '\n').length,
  }
}

export function indexFeedback(raw: string): string {
  const { lines, chars } = visibleIndex(raw)
  const pressure = Math.max(lines / INDEX_MAX_LINES, chars / INDEX_MAX_CHARS)
  if (pressure < 0.8) return ''
  const usage = `${lines}/${INDEX_MAX_LINES} visible lines, ${chars}/${INDEX_MAX_CHARS} characters`
  return pressure > 1
    ? `Error: MEMORY.md was saved and exceeds its read limit (${usage}). Edit it below 140 lines and 17,500 characters so all entries can load.`
    : `MEMORY.md was saved and is nearing its read limit (${usage}). Aim for fewer than 140 lines and 17,500 characters. Move details to topic files.`
}

export function indexLink(path: string, raw: string): string | undefined {
  if (/[\r\n()[\]]/.test(path)) return
  const { description } = noteMetadata(raw)
  const entry = `- [${posix.basename(path, '.md')}](${path})`
  return description ? entry + ' — ' + cutAtCharacter(description.replace(/\s+/g, ' ').trim(), 150) : entry
}
