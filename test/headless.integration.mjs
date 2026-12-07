import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

const execFile = promisify(execFileCallback)
const plugin = fileURLToPath(new URL('../', import.meta.url))
const entry = process.env.DSH_TEST_CLI_ENTRY
const bundle = process.env.DSH_TEST_PLUGIN_PACKAGE ?? '.'
const title = 'MIGRATION_INDEX_042'
const fact = 'MIGRATION_RULE_761'
const updatedFact = 'MIGRATION_RULE_762'
const index = `- [${title}](feedback_db.md) — review rolling migrations\n`
const note = `---\nname: Migration Review\ndescription: Rolling migration reviews\ntype: feedback\n---\n\n${fact}: verify both versions can write.\n`

function respond(res, answer) {
  const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  send('message_start', { message: {
    id: 'msg_memory_fixture', type: 'message', role: 'assistant', model: 'deepseek-v4-pro',
    content: [], stop_reason: null, usage: { input_tokens: 128, output_tokens: 0 },
  } })
  if (typeof answer === 'string') {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } })
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: answer.id, name: answer.name, input: {} } })
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(answer.args) } })
  }
  send('content_block_stop', { index: 0 })
  send('message_delta', { delta: { stop_reason: typeof answer === 'string' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } })
  send('message_stop')
  res.end()
}

test('installed bundle saves and reads indexed project memory through dsh headless', { skip: !entry, timeout: 420_000 }, async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-auto-memory-e2e-'))
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 5 }))
  const home = join(scratch, 'dsh-home')
  const checkout = join(scratch, 'checkout')
  const sibling = join(scratch, 'sibling')
  const worktree = join(scratch, 'worktree')
  await mkdir(checkout)
  await execFile('git', ['init', '-q'], { cwd: checkout })
  await execFile('git', ['-c', 'user.name=Memory Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '--no-gpg-sign', '-qm', 'initial'], { cwd: checkout })
  await execFile('git', ['worktree', 'add', '-qb', 'topic', worktree], { cwd: checkout })
  await execFile('git', ['clone', '-q', checkout, sibling], { cwd: scratch })

  const requests = []
  const script = []
  const errors = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/messages')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push(body)
      const next = script.shift()
      assert.ok(next, 'Unexpected request: ' + req.url)
      respond(res, typeof next === 'function' ? next(body) : next)
    } catch (error) {
      errors.push(error)
      res.writeHead(400)
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Mock assertion failed' } }))
    }
  })
  await new Promise((done, fail) => server.listen(0, '127.0.0.1', done).once('error', fail))
  t.after(() => { server.closeAllConnections(); server.close() })
  const env = {
    ...process.env, DSH_HOME: home, DEEPSEEK_API_KEY: 'test-memory-key',
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    DSH_PERMISSION_MODE: 'workspace-write',
    DSH_TELEMETRY_DISABLED: '1',
  }
  const cli = (args, cwd = checkout) => execFile(process.execPath, [resolve(entry), ...args], {
    cwd, env, timeout: 115_000, maxBuffer: 8 * 1024 * 1024,
  }).catch(error => {
    throw new Error([error.message, error.stdout, error.stderr, ...errors.map(e => e.stack)].filter(Boolean).join('\n'), { cause: error })
  })
  await cli(['plugin', '--profile', 'headless', 'add', bundle], plugin)
  const composition = await cli(['--profile', 'headless', '--dump-config'])
  assert.match(composition.stdout, /name: dsh-auto-memory/)
  await writeFile(join(home, 'profiles', 'headless', 'cordis.patch.yml'), [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: deepseek-v4-pro',
    '- id: session-title-llm',
    '  disabled: true',
    '',
  ].join('\n'))

  const flow = (...args) => cli(['--profile', 'headless', '--json', ...args])
  const memoryNames = body => body.tools?.map(tool => tool.name).filter(name => name.startsWith('memory_')).sort()
  const payload = body => JSON.stringify(body.messages)
  const write = (path, content, id) => ({ id, name: 'memory_write', args: { path, content, revision: null } })
  const read = (path, id) => ({ id, name: 'memory_read', args: { path } })
  const toolReply = body => body.messages.flatMap(message => message.content).findLast(block => block?.type === 'tool_result')
  const readResult = body => {
    const reply = toolReply(body)
    assert.ok(reply && !reply.is_error, JSON.stringify(reply))
    return JSON.parse(reply.content[0].text)
  }

  script.push(body => {
    assert.match(JSON.stringify(body.system), /<when_to_save>/)
    assert.deepEqual(memoryNames(body), ['memory_delete', 'memory_edit', 'memory_list', 'memory_read', 'memory_write'])
    assert.doesNotMatch(payload(body), new RegExp(title + '|' + fact))
    return write('feedback_db.md', note, 'toolu_memory_1')
  }, body => {
    assert.match(JSON.stringify(toolReply(body)), /Saved feedback_db\.md/)
    return write('MEMORY.md', index, 'toolu_memory_2')
  }, body => {
    assert.match(JSON.stringify(toolReply(body)), /Saved MEMORY\.md/)
    return 'Saved for future project sessions.'
  })
  const saved = await flow('Remember the rolling migration review convention')
  assert.match(saved.stdout, /Saved for future project sessions/)
  assert.equal(script.length, 0)
  const stored = join(home, 'memory', 'projects')
  const projectKey = (await realpath(checkout)).replace(/[^a-zA-Z0-9]/g, '-')
  assert.deepEqual(await readdir(stored), [projectKey])
  const project = join(stored, projectKey)
  assert.equal(await readFile(join(project, 'MEMORY.md'), 'utf8'), index)
  assert.match(await readFile(join(project, 'feedback_db.md'), 'utf8'), /originSessionId:/)

  script.push(body => {
    assert.match(payload(body), new RegExp(title))
    assert.doesNotMatch(payload(body), new RegExp(fact))
    return read('feedback_db.md', 'toolu_memory_3')
  }, body => {
    assert.match(readResult(body).content, new RegExp(fact))
    return 'Check simultaneous writes by both versions.'
  })
  const loaded = await flow('Review database migration 043')
  assert.match(loaded.stdout, /Check simultaneous writes/)
  assert.equal(script.length, 0)

  script.push(body => {
    assert.match(payload(body), new RegExp(title))
    assert.doesNotMatch(payload(body), new RegExp(fact))
    return 'An unrelated question does not need the note.'
  })
  await cli(['--profile', 'headless', 'List the available MCP services'], worktree)

  script.push(body => {
    assert.match(payload(body), new RegExp(title))
    assert.deepEqual(memoryNames(body), ['memory_list', 'memory_read'])
    return 'Read only.'
  })
  await flow('--permission-mode', 'read-only', 'Recall the migration convention')

  script.push(body => {
    assert.doesNotMatch(payload(body), new RegExp(title + '|' + fact))
    return 'Separate project.'
  })
  await cli(['--profile', 'headless', 'Review database migration 043'], sibling)

  script.push(body => {
    assert.match(payload(body), new RegExp(title))
    assert.doesNotMatch(payload(body), new RegExp(fact + '|' + updatedFact))
    return { id: 'toolu_memory_update_list', name: 'memory_list', args: {} }
  }, body => {
    assert.deepEqual(readResult(body).entries, [{
      path: 'feedback_db.md', name: 'migration-review', description: 'Rolling migration reviews', type: 'feedback', error: '',
    }])
    return read('feedback_db.md', 'toolu_memory_update_read')
  }, body => {
    const { content, revision } = readResult(body)
    assert.match(content, new RegExp(fact))
    return { id: 'toolu_memory_update_edit', name: 'memory_edit', args: {
      path: 'feedback_db.md', oldText: fact, newText: updatedFact, revision,
    } }
  }, body => {
    assert.match(JSON.stringify(toolReply(body)), /Saved feedback_db\.md/)
    return 'Updated the existing project note.'
  })
  await flow('Update the previous migration review convention')
  assert.equal(await readFile(join(project, 'MEMORY.md'), 'utf8'), index)
  assert.match(await readFile(join(project, 'feedback_db.md'), 'utf8'), new RegExp(updatedFact))

  script.push(body => {
    assert.match(payload(body), new RegExp(title))
    return read('feedback_db.md', 'toolu_memory_4')
  }, body => {
    const { content, revision } = readResult(body)
    assert.match(content, new RegExp(updatedFact))
    return { id: 'toolu_memory_5', name: 'memory_delete', args: { path: 'feedback_db.md', revision } }
  }, body => {
    assert.match(JSON.stringify(toolReply(body)), /Deleted feedback_db\.md/)
    return read('MEMORY.md', 'toolu_memory_6')
  }, body => {
    const { revision } = readResult(body)
    return { id: 'toolu_memory_7', name: 'memory_edit', args: { path: 'MEMORY.md', oldText: index, newText: '', revision } }
  }, 'Removed the project convention.')
  await flow('Forget the rolling migration convention')
  assert.equal(await readFile(join(project, 'MEMORY.md'), 'utf8'), '')
  assert.deepEqual(await readdir(project), ['MEMORY.md'])

  script.push(body => {
    assert.doesNotMatch(payload(body), new RegExp(title + '|' + fact + '|' + updatedFact))
    return 'No indexed entry.'
  })
  await flow('Review database migration 044')

  const overlay = join(scratch, 'disabled.yml')
  await writeFile(overlay, "- id: auto-memory\n  config:\n    root: !!js dshHomePath('memory', 'projects')\n    access: 'off'\n")
  await writeFile(join(project, 'MEMORY.md'), index)
  await writeFile(join(project, 'feedback_db.md'), note)
  script.push(body => {
    assert.doesNotMatch(JSON.stringify(body.system), /<when_to_save>/)
    assert.doesNotMatch(payload(body), new RegExp('Project memory index|' + title + '|' + fact))
    assert.deepEqual(memoryNames(body), [])
    return 'Memory disabled.'
  })
  await cli(['--profile', 'headless', '--patch', overlay, '--json', 'Review migration 045'])
  assert.deepEqual(errors, [])
  assert.equal(script.length, 0)
  assert.equal(requests.length, 19)
})
