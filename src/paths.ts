import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { HarnessError } from '@deepseek-ai/dsh-error'

export class MemoryError extends HarnessError {}

function sameWindowsSpelling(path: string, resolved: string): boolean {
  return process.platform === 'win32' && path.toLowerCase() === resolved.toLowerCase()
}

export function entry(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function canonicalRoot(path: string): string {
  const missing: string[] = []
  let current = resolve(path)
  while (!entry(current)) {
    const parent = dirname(current)
    if (parent === current) {
      throw new MemoryError('The storage volume for the configured memory root is unavailable.', 'MEMORY_PATH_DENIED')
    }
    missing.unshift(basename(current))
    current = parent
  }
  const canonical = realpathSync.native(current)
  if (!lstatSync(canonical).isDirectory()) {
    throw new MemoryError('The configured memory root must be a directory.', 'MEMORY_PATH_DENIED')
  }
  return join(canonical, ...missing)
}

function smallFile(path: string): string | undefined {
  const stat = entry(path)
  return stat?.isFile() && stat.size <= 8_192 ? readFileSync(path, 'utf8').trimEnd() : undefined
}

/**
 * Accept a linked worktree only when its administrative directory belongs to the
 * common repository and its gitdir record points back to this checkout.
 */
function linkedCommonDir(gitFile: string): string | undefined {
  const pointer = smallFile(gitFile)
  if (!pointer?.startsWith('gitdir: ')) return
  const adminPath = resolve(dirname(gitFile), pointer.slice('gitdir: '.length))
  if (!entry(adminPath)?.isDirectory()) return
  const admin = realpathSync.native(adminPath)
  const commonRef = smallFile(join(admin, 'commondir'))
  const checkoutRef = smallFile(join(admin, 'gitdir'))
  if (!commonRef || !checkoutRef) return
  const commonPath = resolve(admin, commonRef)
  const checkoutPath = resolve(admin, checkoutRef)
  if (!entry(commonPath)?.isDirectory() || !entry(checkoutPath)?.isFile()) return
  const common = realpathSync.native(commonPath)
  if (dirname(admin) !== join(common, 'worktrees') || realpathSync.native(checkoutPath) !== realpathSync.native(gitFile)) return
  return common
}

function projectRoot(cwd: string): string {
  const spelling = resolve(cwd)
  const physical = realpathSync.native(spelling)
  const original = sameWindowsSpelling(spelling, physical) ? spelling : physical
  let directory = original
  while (true) {
    const git = join(directory, '.git')
    const stat = entry(git)
    if (stat?.isDirectory()) return directory
    if (stat?.isFile()) {
      const common = linkedCommonDir(git)
      return common && basename(common) === '.git' ? dirname(common) : common ?? directory
    }
    const parent = dirname(directory)
    if (parent === directory) return original
    directory = parent
  }
}

const MAX_PROJECT_NAME_PREFIX = 200

/** Derive the readable Claude Code project name from the original checkout. */
export function projectKey(cwd: string): string {
  const path = projectRoot(cwd)
  const visible = path.replace(/[^a-zA-Z0-9]/g, '-')
  if (visible.length <= MAX_PROJECT_NAME_PREFIX) return visible

  let hash = 0
  for (let i = 0; i < path.length; i++) hash = (Math.imul(hash, 31) + path.charCodeAt(i)) | 0
  return `${visible.slice(0, MAX_PROJECT_NAME_PREFIX)}-${Math.abs(hash).toString(36)}`
}

export function notePath(input: string): string[] {
  const parts = input.split('/')
  if (!parts.at(-1)?.endsWith('.md') || parts.some(part =>
    !part || part.startsWith('.') || /[<>:"\\|?*\x00-\x1f]|[. ]$/u.test(part)
    || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part))) {
    throw new MemoryError('Use a relative Markdown path within project memory, such as feedback_db.md.', 'MEMORY_PATH_DENIED')
  }
  if (parts.length === 1 && input.toLowerCase() === 'memory.md' && input !== 'MEMORY.md') {
    throw new MemoryError('Use the exact index name MEMORY.md.', 'MEMORY_PATH_DENIED')
  }
  return parts
}

/** Reject symlinks, junctions, and non-regular entries on every memory path. */
export function checkedPath(root: string, parts: readonly string[], leaf: 'file' | 'directory'): string {
  let current = root
  const rootEntry = entry(root)
  if (rootEntry ? !rootEntry.isDirectory() || realpathSync.native(root) !== root : canonicalRoot(root) !== root) {
    throw new MemoryError('The configured memory root has changed. Recheck the configured path.', 'MEMORY_PATH_DENIED')
  }
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const expectedDirectory = index !== parts.length - 1 || leaf === 'directory'
    const stat = entry(current)
    if (stat && !(expectedDirectory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)) {
      throw new MemoryError('The memory path contains a link or an unsupported file type.', 'MEMORY_PATH_DENIED')
    }
    if (stat) {
      const resolved = realpathSync.native(current)
      // Project names preserve the session's casing, even on a case-insensitive volume.
      if (index === 0 && sameWindowsSpelling(current, resolved)) current = resolved
      if (resolved !== current) {
        throw new MemoryError('The memory path resolves outside its exact directory or has noncanonical spelling.', 'MEMORY_PATH_DENIED')
      }
    }
  }
  return current
}
