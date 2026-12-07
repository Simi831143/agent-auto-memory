import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { INDEX, indexFeedback, noteMetadata, visibleIndex } from '../dist/markdown.js'
import { canonicalRoot, projectKey } from '../dist/paths.js'
import { ProjectMemory } from '../dist/store.js'

const execFile = promisify(execFileCallback)
const control = AbortSignal.timeout(30_000)
const getLines = count => Array.from({ length: count }, (_, i) => `- row ${i + 1}`).join('\n')

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

test('the index clips visible lines and JS characters and reports write pressure', () => {
  const content = '---\nname: hidden\n---\n<!-- private note\nnone -->\n' + getLines(202)
  const visible = visibleIndex(content)
  assert.equal(visible.lines, 202)
  assert.equal(visible.text, getLines(200))
  assert.match(visible.notice, /line 201 of 202 \("- row 201"\)/)
  assert.doesNotMatch(visible.notice, /row 202/)
  assert.equal(indexFeedback(getLines(159)), '')
  assert.match(indexFeedback(getLines(160)), /fewer than 140 lines/)
  assert.match(indexFeedback(getLines(200)), /nearing/)
  assert.match(indexFeedback(getLines(201)), /^Error:/)
  assert.equal(visibleIndex('界'.repeat(25_001)).text.length, 25_000)
  assert.match(visibleIndex('界'.repeat(25_001)).notice, /25000 characters of line 1/)
  assert.equal(visibleIndex('a'.repeat(24_999) + '🌻').text.length, 24_999)
})

test('Git root, subdirectory and linked worktree share a key while an adjacent clone is isolated', async t => {
  const dir = await scratch(t)
  const repo = join(dir, 'repo')
  const clone = join(dir, 'clone')
  const worktree = join(dir, 'topic')
  const git = (cwd, ...args) => execFile('git', args, { cwd })
  await mkdir(repo)
  await mkdir(join(repo, 'src'))
  await git(repo, 'init', '-q')
  await git(repo, '-c', 'user.name=Memory Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial')
  await git(repo, 'worktree', 'add', '-qb', 'topic', worktree)
  await git(dir, 'clone', '-q', repo, clone)
  assert.equal(projectKey(repo), canonicalRoot(dir).replace(/[^a-zA-Z0-9]/g, '-') + '-repo')
  assert.equal(projectKey(repo), projectKey(join(repo, 'src')))
  assert.equal(projectKey(repo), projectKey(worktree))
  assert.notEqual(projectKey(repo), projectKey(clone))

  const impostor = join(dir, 'impostor')
  await mkdir(impostor)
  const pointer = await readFile(join(worktree, '.git'), 'utf8')
  await writeFile(join(impostor, '.git'), pointer)
  assert.notEqual(projectKey(impostor), projectKey(repo))
})

test('project names use the Claude Code substitutions and long-path suffix', async t => {
  const dir = await scratch(t)
  const readable = join(dir, 'Parent Name', 'Hello_WORLD.v1+中文🚀')
  await mkdir(readable, { recursive: true })
  assert.equal(projectKey(readable), canonicalRoot(dir).replace(/[^a-zA-Z0-9]/g, '-') + '-Parent-Name-Hello-WORLD-v1-----')

  const long = join(dir, 'a'.repeat(90), 'b'.repeat(90))
  const collidingPrefix = long + 'c'
  await mkdir(long, { recursive: true })
  await mkdir(collidingPrefix)
  assert.match(projectKey(long), /^[A-Za-z0-9-]{200}-[a-z0-9]{1,6}$/)
  assert.equal(projectKey(long).slice(0, 200), projectKey(collidingPrefix).slice(0, 200))
  assert.notEqual(projectKey(long), projectKey(collidingPrefix))
})

test('Windows project keys retain the input drive spelling, including in the long-path suffix', { skip: process.platform !== 'win32' }, async t => {
  const dir = await scratch(t)
  const folder = join(dir, 'project')
  const alternate = path => path.replace(/^[A-Z](?=:)/, letter => letter.toLowerCase())
  const long = join(folder, 'a'.repeat(85), 'b'.repeat(85))
  await mkdir(long, { recursive: true })
  assert.equal(projectKey(alternate(folder)), alternate(folder).replace(/[^A-Za-z0-9]/g, '-'))
  assert.notEqual(projectKey(long).slice(201), projectKey(alternate(long)).slice(201))

  const root = canonicalRoot(join(dir, 'memory'))
  const upper = new ProjectMemory(root, projectKey(folder), 1_048_576)
  const lower = new ProjectMemory(root, projectKey(alternate(folder)), 1_048_576)
  await upper.write(INDEX, 'Short path shares this entry.', null, 's1', control)
  const { raw, revision } = lower.read(INDEX)
  assert.equal(raw, 'Short path shares this entry.')
  await lower.write(INDEX, 'The casing alias can update the entry.', revision, 's2', control)
  assert.equal(upper.read(INDEX).raw, 'The casing alias can update the entry.')
})

test('single-file writes preserve the manual index and patch only the requested runs of text', async t => {
  const dir = await scratch(t)
  const project = new ProjectMemory(canonicalRoot(dir), 'project', 1_048_576)
  const initial = '# Team notes\r\n<!-- Manual ordering -->\r\n- [Old](older.md) — useful\r\n'
  const indexWritten = await project.write(INDEX, initial, null, 'session1', control)
  const note = '---\nname: Migration Review\ndescription: Old summary\ntype: project\nmodified: yesterday\ncustom: preserve\nmetadata:\n  type: feedback\n  foo: preserve\n---\n\nOld rule.\nOther fact.\n'
  const created = await project.write('a/old.md', note, null, 'session1', control)
  assert.equal(project.read(INDEX).raw, initial)
  const { revision } = await project.edit('a/old.md', 'Old rule.', 'New rule.', created.revision, 'session2', control)
  const afterEdit = project.read('a/old.md').raw
  assert.equal(noteMetadata(afterEdit).type, 'feedback')
  assert.match(afterEdit, /name: migration-review/)
  assert.match(afterEdit, /originSessionId: session1/)
  assert.match(afterEdit, /modified: \d{4}-\d\d-/)
  assert.match(afterEdit, /custom: preserve/)
  assert.match(afterEdit, /foo: preserve/)
  assert.match(afterEdit, /New rule\.\nOther fact\./)
  assert.notEqual(created.revision, revision)
  await assert.rejects(project.delete('a/old.md', created.revision, control), { code: 'MEMORY_CONFLICT' })
  await project.edit(INDEX, '— useful', '— updated', indexWritten.revision, 'session2', control)
  assert.equal(project.read(INDEX).raw, initial.replace('— useful', '— updated'))

  await project.write('b/old.md', 'Plain Markdown', null, 'session1', control)
  const plain = project.read('b/old.md')
  await project.edit('b/old.md', 'Plain', 'Another', plain.revision, 'session2', control)
  assert.equal(project.read('b/old.md').raw, 'Another Markdown')
  assert.equal(project.read('a/old.md').raw, afterEdit)
})

test('read-only rebuild is ephemeral, while a present empty index always stays empty', async t => {
  const dir = await scratch(t)
  const project = new ProjectMemory(canonicalRoot(dir), 'project', 1_048_576)
  const notes = join(dir, 'project', 'sub')
  await mkdir(notes, { recursive: true })
  const legacy = '---\nname: Historical\ndescription: History\ntype: reference\n---\n\nUntouched text'
  const historicalPath = join(notes, 'with spaces.md')
  await writeFile(historicalPath, legacy)
  await writeFile(join(notes, '.secret.md'), 'PRIVATE')
  await writeFile(join(notes, 'plain.md'), 'plain note')
  await writeFile(join(notes, 'literal#%.md'), 'literal Markdown filename')
  await writeFile(join(notes, 'manual(link).md'), 'Manual link only')
  const temporary = await project.rebuild(false, control)
  assert.match(temporary, /\[with spaces\]\(sub\/with spaces\.md\) — History/)
  assert.match(temporary, /plain.md/)
  assert.match(temporary, /\[literal#%\]\(sub\/literal#%\.md\)/)
  assert.doesNotMatch(temporary, /secret|manual\(link\)/)
  assert.equal(project.read('sub/manual(link).md').raw, 'Manual link only')
  const page = await project.listPage('', control)
  assert.equal(page.entries.find(note => note.path === 'sub/with spaces.md')?.name, 'Historical')
  assert.equal(project.read(INDEX), undefined)

  await Promise.all([project.rebuild(true, control), project.rebuild(true, control)])
  assert.equal(project.read(INDEX).raw, temporary)
  assert.equal(await readFile(historicalPath, 'utf8'), legacy)
  const revision = project.read(INDEX).revision
  await project.write(INDEX, '', revision, 'session1', control)
  await project.rebuild(true, control)
  assert.equal(project.read(INDEX).raw, '')
})

test('competing writers cannot use the same observed revision twice', async t => {
  const dir = await scratch(t)
  const project = new ProjectMemory(canonicalRoot(dir), 'project', 1_048_576)
  const path = 'project_status.md'
  const { revision } = await project.write(path, 'original text', null, 's1', control)
  const results = await Promise.allSettled([
    project.edit(path, 'original', 'one', revision, 's2', control),
    project.edit(path, 'original', 'two', revision, 's3', control),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.find(result => result.status === 'rejected')?.reason.code, 'MEMORY_CONFLICT')
  assert.match(project.read(path).raw, /^(one|two) text$/)
  assert.deepEqual(await readdir(project.directory), [path])
})

test('relative traversal, alternate streams and linked directories are rejected', async t => {
  const dir = await scratch(t)
  const outside = join(dir, 'outside')
  const root = join(dir, 'memory')
  const project = new ProjectMemory(canonicalRoot(root), 'project', 1_048_576)
  await mkdir(project.directory, { recursive: true })
  await mkdir(outside)
  await writeFile(join(outside, 'data.md'), 'outside data')
  await symlink(outside, join(project.directory, 'outside'), process.platform === 'win32' ? 'junction' : 'dir')
  await link(join(outside, 'data.md'), join(project.directory, 'linked.md'))
  for (const path of ['../outside/data.md', 'C:/data.md', 'a.md:secret.md', 'outside/data.md', 'linked.md', 'CON.md', '.hidden.md']) {
    assert.throws(() => project.read(path), { code: 'MEMORY_PATH_DENIED' })
    await assert.rejects(project.write(path, 'overwrite', null, 's1', control), { code: 'MEMORY_PATH_DENIED' })
  }
  assert.equal(await readFile(join(outside, 'data.md'), 'utf8'), 'outside data')
  assert.deepEqual(await project.listPage('', control), { entries: [], next: '' })
})
