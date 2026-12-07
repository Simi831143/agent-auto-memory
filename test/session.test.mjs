import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SandboxPolicyService } from '@deepseek-ai/dsh-sandbox-policy'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as autoMemory from '../dist/index.js'
import { projectKey } from '../dist/paths.js'

class Adapter extends LlmAdapter {
  requests = []
  script = []
  contextWindow = 1_000_000

  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: this.contextWindow } }
  }

  async *stream(options) {
    this.requests.push(options)
    const response = this.script.shift() ?? 'Reviewed'
    if (response === 'overflow') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'Input exceeds context' } } }
      return
    }
    if (typeof response !== 'string') {
      const { name, args, id } = response
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: response } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class Compaction extends BasicCompactionEngine {
  async summarize(input) {
    this.input = input
    return { summary: [{ type: 'text', text: 'Summary of older conversation.' }], provider: 'memory-test', model: 'memory-test' }
  }
}

async function setup(t, overrides = {}, customAdapter) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-session-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const checkout = join(dir, 'project')
  const root = join(dir, 'memory')
  await mkdir(checkout)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: checkout })
  await ctx.plugin(autoMemory, { root, ...overrides })
  const harness = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(TokenMeter)
  const adapter = customAdapter ?? new Adapter()
  ctx.llm.registerAdapter(['memory-test'], adapter)
  const agent = id => harness.create(id, { provider: 'memory-test', model: 'memory-test' }, { cwd: checkout })
  return { agent, adapter, ctx, directory: join(root, projectKey(checkout)) }
}

async function send(agent, prompt) {
  agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }))
  await agent.whenIdle()
  const end = agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')
  assert.equal(end?.data.reason.kind, 'completed', JSON.stringify(end))
}

const indexText = version => `- [Index ${version}](review.md) — migration checks\n`
const BODY = 'MIGRATION_RULE_761: verify both versions can write.'
const messages = request => JSON.stringify(request.messages)
const call = (id, name, args) => ({ id, name, args })

test('a new session receives index entries and opens the selected topic through a logged tool', async t => {
  const { agent, adapter } = await setup(t)
  const first = await agent('session-a')
  adapter.script.push(
    call('a1', 'memory_write', { path: 'review.md', content: `---\nname: Migration Review\ndescription: Rolling migrations\ntype: feedback\n---\n\n${BODY}`, revision: null }),
    call('a2', 'memory_write', { path: 'MEMORY.md', content: indexText('V1'), revision: null }),
    'Saved',
  )
  await send(first, 'Remember the review convention.')
  assert.equal(adapter.requests.length, 3)
  assert.match(messages(adapter.requests[1]), /Saved review\.md/)
  assert.match(messages(adapter.requests[2]), /Saved MEMORY\.md/)

  const second = await agent('session-b')
  adapter.script.push(call('b1', 'memory_read', { path: 'review.md' }), 'Check concurrent writes.')
  await send(second, 'Review database migration 043.')
  assert.equal(adapter.requests.length, 5)
  const opening = messages(adapter.requests[3])
  assert.match(opening, /Index V1/)
  assert.match(opening, /<when_to_save>/)
  assert.doesNotMatch(opening, /MIGRATION_RULE_761/)
  assert.match(messages(adapter.requests[4]), /MIGRATION_RULE_761/)
  assert.match(messages(adapter.requests[4]), /originSessionId: session-a/)
  assert.match(JSON.stringify(second.session.snapshotEvents()), /auto-memory:index/)
  assert.match(JSON.stringify(second.session.deriveMessages()), /MIGRATION_RULE_761/)
})

test('successful compaction reloads the live index and the log retains the previous snapshot', async t => {
  const { agent, adapter, ctx, directory } = await setup(t)
  const compact = new Compaction(ctx, { auto: false, retainTokens: 0 })
  const subject = await agent('session-compact')
  await mkdir(directory, { recursive: true })
  const index = join(directory, 'MEMORY.md')
  await writeFile(index, indexText('V1'))
  await send(subject, 'Previous work. '.repeat(200))
  await writeFile(index, indexText('V2'))
  await send(subject, 'Continue before the summary.')
  assert.match(messages(adapter.requests[1]), /Index V1/)
  assert.doesNotMatch(messages(adapter.requests[1]), /Index V2/)

  assert.ok(await compact.compactNow(subject, new AbortController().signal))
  assert.match(JSON.stringify(compact.input), /Index V1/)
  assert.doesNotMatch(JSON.stringify(compact.input), /Index V2/)
  await send(subject, 'Continue after the summary.')
  assert.match(messages(adapter.requests[2]), /Index V2/)
  assert.doesNotMatch(messages(adapter.requests[2]), /Index V1/)
  await writeFile(index, indexText('V3'))
  await send(subject, 'Continue without a new summary.')
  assert.match(messages(adapter.requests[3]), /Index V2/)
  assert.doesNotMatch(messages(adapter.requests[3]), /Index V3/)
  const snapshots = subject.session.snapshotEvents().flatMap(event => {
    if (event.type !== 'user/message' || event.data.source.kind !== 'runtime-context') return []
    return event.data.source.sections.filter(section => section.name === 'auto-memory:index').map(section => section.text)
  })
  assert.equal(snapshots.length, 2)
  assert.match(snapshots[0], /Index V1/)
  assert.match(snapshots[1], /Index V2/)
})

test('an absent or empty index sends no reminder until a new session or a successful compaction', async t => {
  const { agent, adapter, ctx, directory } = await setup(t)
  const compact = new Compaction(ctx, { auto: false, retainTokens: 0 })
  const subject = await agent('empty-index')
  const index = join(directory, 'MEMORY.md')
  await send(subject, 'Earlier project discussion. '.repeat(200))
  assert.doesNotMatch(messages(adapter.requests[0]), /Project memory index/)
  assert.deepEqual(await readdir(directory), [])

  await writeFile(index, indexText('V2'))
  await send(subject, 'Continue before reloading the project index.')
  assert.doesNotMatch(messages(adapter.requests[1]), /Project memory index|Index V2/)

  await send(await agent('new-index'), 'Read the new project index.')
  assert.match(messages(adapter.requests[2]), /Index V2/)
  assert.ok(messages(adapter.requests[2]).includes(index) || messages(adapter.requests[2]).includes(JSON.stringify(index).slice(1, -1)))

  assert.ok(await compact.compactNow(subject, new AbortController().signal))
  await send(subject, 'Continue after the summary.')
  assert.match(messages(adapter.requests[3]), /Index V2/)

  await writeFile(index, '')
  await send(await agent('present-empty-index'), 'Start with an empty project index.')
  assert.doesNotMatch(messages(adapter.requests[4]), /Project memory index|Index V2/)
})

test('a disabled plugin sends neither index nor tools even when the project has notes', async t => {
  const { agent, adapter, directory } = await setup(t, { access: 'off' })
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'MEMORY.md'), indexText('OFF'))
  await send(await agent('session-off'), 'Review the next migration.')
  const [opening] = adapter.requests
  assert.doesNotMatch(messages(opening), /Index OFF|<when_to_save>/)
  assert.ok(!opening.tools?.some(tool => tool.name.startsWith('memory_')))
})

test('a rejected first step leaves the index unread for the next admitted request', async t => {
  const { agent, adapter, ctx, directory } = await setup(t)
  const subject = await agent('session-rejected')
  await mkdir(directory, { recursive: true })
  const index = join(directory, 'MEMORY.md')
  await writeFile(index, indexText('V1'))
  const stop = ctx.on('agent/pre-step', async (_proposal, next) => {
    await next()
    return { kind: 'reject' }
  })
  subject.followup(createUserMessage({
    content: [{ type: 'text', text: 'Rejected proposal.' }], source: { kind: 'user' },
  }))
  await subject.whenIdle()
  assert.equal(adapter.requests.length, 0)
  assert.doesNotMatch(JSON.stringify(subject.session.snapshotEvents()), /auto-memory:index/)
  stop()

  await writeFile(index, indexText('V2'))
  await send(subject, 'Accepted prompt.')
  assert.match(messages(adapter.requests[0]), /Index V2/)
  assert.doesNotMatch(messages(adapter.requests[0]), /Index V1/)
})

test('an overflow inside an admitted step reloads the index before retrying that step', async t => {
  const { agent, adapter, ctx, directory } = await setup(t)
  const compact = new Compaction(ctx, {
    thresholdRatio: 1, headroomTokens: 0, retainTokens: 100, maxTokens: 64, maxOverflowRetries: 1,
  })
  const subject = await agent('session-overflow')
  await mkdir(directory, { recursive: true })
  const index = join(directory, 'MEMORY.md')
  await writeFile(index, indexText('V1'))
  await send(subject, 'Older migration discussion. '.repeat(300))
  await send(subject, 'Recent discussion.')
  await writeFile(index, indexText('V2'))

  adapter.script.push('overflow', 'Reviewed after retry')
  await send(subject, 'Continue the review.')
  assert.equal(adapter.requests.length, 4)
  assert.match(messages(adapter.requests[2]), /Index V1/)
  assert.match(JSON.stringify(compact.input), /Index V1/)
  assert.match(messages(adapter.requests[3]), /Index V2/)
  assert.doesNotMatch(messages(adapter.requests[3]), /Index V1/)
  const events = subject.session.snapshotEvents()
  const steps = events.filter(event => event.type === 'step/start' && event.data.turn === 3)
  assert.equal(steps.length, 1)
  assert.ok(events.some(event => event.type === 'compaction/end' && event.data.turn === 3 && !event.data.error))
})
