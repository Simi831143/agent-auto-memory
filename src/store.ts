import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { mkdir, readdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { INDEX, indexFeedback, indexLink, noteMetadata, REBUILD_MAX_CHARS, REBUILD_MAX_ENTRIES, stampNote } from './markdown.ts'
import { checkedPath, entry, MemoryError, notePath } from './paths.ts'

const fileOptions = { mode: 0o600, dirMode: 0o700 }
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function revision(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function storageError(err: unknown): HarnessError {
  if (err instanceof Error && err.name === 'AbortError') throw err
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (code === 'FILE_LOCK_TIMEOUT') {
    return new MemoryError('Another memory operation holds the file. Read it again and retry.', 'MEMORY_BUSY', { cause: err })
  }
  if (err instanceof HarnessError) return err
  return new MemoryError(
    'Project memory could not complete the file operation. Check the memory directory and permissions, then read the file to verify its state.',
    'MEMORY_IO_ERROR', { cause: err },
  )
}

export class ProjectMemory {
  constructor(readonly root: string, private readonly directoryKey: string, private readonly maxFileBytes: number) {}

  get directory(): string {
    return join(this.root, this.directoryKey)
  }

  private target(path: string): string {
    return checkedPath(this.root, [this.directoryKey, ...notePath(path)], 'file')
  }

  /** Read a bounded raw file for admission or a revision-guarded edit. */
  read(path: string) {
    const file = this.target(path)
    if (!entry(file)) return
    let fd: number
    try {
      fd = openSync(file, 'r')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > this.maxFileBytes) {
        throw new MemoryError('The memory file exceeds the configured file size or is not a regular file.', 'MEMORY_FILE_LIMIT')
      }
      // Reserve one byte beyond the observed size to detect an in-place write.
      const bytes = Buffer.allocUnsafe(stat.size + 1)
      let length = 0
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null)
        if (count === 0) break
        length += count
      }
      if (length !== stat.size) throw new MemoryError('The memory file changed during reading. Read it again.', 'MEMORY_CONFLICT')
      const data = bytes.subarray(0, length)
      let raw: string
      try {
        raw = decoder.decode(data)
      } catch (err) {
        throw new MemoryError('Save this memory file as UTF-8 before reading or editing it.', 'MEMORY_ENCODING', { cause: err })
      }
      return { raw, revision: revision(data) }
    } finally {
      closeSync(fd)
    }
  }

  async list(signal: AbortSignal) {
    const files: { path: string; modified: number }[] = []
    const walk = async (parts: string[]): Promise<void> => {
      signal.throwIfAborted()
      const dir = checkedPath(this.root, [this.directoryKey, ...parts], 'directory')
      if (!entry(dir)) return
      let children
      try {
        children = await readdir(dir, { withFileTypes: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
        throw err
      }
      for (const child of children) {
        signal.throwIfAborted()
        if (child.name.startsWith('.')) continue
        const subpath = [...parts, child.name]
        const relative = subpath.join('/')
        try {
          notePath(child.isDirectory() ? relative + '/note.md' : relative)
        } catch (err) {
          if (err instanceof MemoryError) continue
          throw err
        }
        if (child.isDirectory()) await walk(subpath)
        else if (child.isFile() && relative !== INDEX) {
          const stat = entry(join(dir, child.name))
          if (stat?.isFile() && stat.nlink === 1) files.push({ path: relative, modified: stat.mtimeMs })
        }
      }
    }
    await walk([])
    return files
  }

  async listPage(after: string, signal: AbortSignal) {
    const paths = (await this.list(signal)).map(file => file.path).sort().filter(path => path > after)
    const selected = paths.slice(0, 50)
    const entries = selected.map(path => {
      signal.throwIfAborted()
      try {
        const { name, description, type } = noteMetadata(this.read(path)?.raw ?? '')
        return { path, name: name ?? '', description: description?.slice(0, 200) ?? '', type: type ?? '', error: '' }
      } catch (err) {
        return { path, name: '', description: '', type: '', error: storageError(err).code }
      }
    })
    return { entries, next: paths.length > selected.length ? selected.at(-1) ?? '' : '' }
  }

  async rebuild(writable: boolean, signal: AbortSignal): Promise<string | undefined> {
    if (this.read(INDEX) !== undefined) return
    const files = await this.list(signal)
    files.sort((a, b) => b.modified - a.modified || (a.path < b.path ? -1 : 1))
    const links: string[] = []
    let characters = 0
    for (const { path } of files) {
      signal.throwIfAborted()
      let raw = ''
      try {
        const note = this.read(path)
        if (!note) continue
        raw = note.raw
      } catch (err) {
        if (!(err instanceof MemoryError && ['MEMORY_FILE_LIMIT', 'MEMORY_ENCODING'].includes(err.code))) throw err
      }
      const link = indexLink(path, raw)
      if (!link) continue
      if (characters + link.length + 1 > REBUILD_MAX_CHARS || links.length >= REBUILD_MAX_ENTRIES) break
      links.push(link)
      characters += link.length + 1
    }
    if (!links.length) {
      if (writable) await mkdir(dirname(this.target(INDEX)), { recursive: true, mode: fileOptions.dirMode })
      return
    }
    const rendered = links.join('\n') + '\n'
    if (!writable) return rendered
    await this.mutate(INDEX, signal, async file => {
      if (this.read(INDEX) !== undefined) return
      signal.throwIfAborted()
      await writeFileAtomic(file, rendered, fileOptions)
    })
  }

  write(path: string, content: string, expected: string | null, sessionId: string, signal: AbortSignal) {
    return this.mutate(path, signal, async file => {
      const current = this.expect(path, expected)
      return await this.save(file, path, content, current?.raw, sessionId, signal)
    })
  }

  edit(path: string, oldText: string, newText: string, expected: string, sessionId: string, signal: AbortSignal) {
    return this.mutate(path, signal, async file => {
      const current = this.expect(path, expected)
      if (!current) throw new MemoryError('Read the current file before editing it.', 'MEMORY_CONFLICT')
      const newline = current.raw.includes('\r\n') ? '\r\n' : '\n'
      const normalized = oldText.replace(/\r?\n/g, newline)
      const needle = current.raw.includes(oldText) ? oldText : normalized
      const first = current.raw.indexOf(needle)
      if (!needle || first < 0 || current.raw.indexOf(needle, first + 1) !== -1) {
        throw new MemoryError('Supply text that occurs exactly once in the current file.', 'MEMORY_EDIT_MATCH')
      }
      const replacement = newText.replace(/\r?\n/g, needle.includes('\n') && !needle.includes('\r\n') ? '\n' : newline)
      const content = current.raw.slice(0, first) + replacement + current.raw.slice(first + needle.length)
      return await this.save(file, path, content, current.raw, sessionId, signal)
    })
  }

  delete(path: string, expected: string, signal: AbortSignal) {
    return this.mutate(path, signal, async file => {
      this.expect(path, expected)
      signal.throwIfAborted()
      await unlink(file)
    })
  }

  private expect(path: string, expected: string | null) {
    const current = this.read(path)
    if ((current?.revision ?? null) !== expected) {
      throw new MemoryError('The file already exists or its revision changed. Read its current content and retry.', 'MEMORY_CONFLICT')
    }
    return current
  }

  private async save(file: string, path: string, content: string, before: string | undefined, sessionId: string, signal: AbortSignal) {
    // Match the index limit against the visible view, keeping the literal edit on disk.
    const raw = path === INDEX ? content : stampNote(content, before, sessionId)
    const bytes = Buffer.from(raw)
    if (bytes.length > this.maxFileBytes) {
      throw new MemoryError('The content exceeds the configured memory file size. Shorten it before saving.', 'MEMORY_FILE_LIMIT')
    }
    const savedRevision = revision(bytes)
    const notice = path === INDEX ? indexFeedback(raw) : ''
    signal.throwIfAborted()
    if (raw !== before) await writeFileAtomic(file, bytes, fileOptions)
    return { path, revision: savedRevision, notice }
  }

  private async mutate<T>(path: string, signal: AbortSignal, action: (file: string) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    await mkdir(dirname(this.target(path)), { recursive: true, mode: fileOptions.dirMode })
    const file = this.target(path)
    return await withFileLock(file, async () => {
      signal.throwIfAborted()
      return await action(this.target(path))
    }, { signal })
  }
}
