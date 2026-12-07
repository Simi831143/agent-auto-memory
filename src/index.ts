import { isAbsolute, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import { INDEX, visibleIndex } from './markdown.ts'
import { canonicalRoot, projectKey } from './paths.ts'
import { INDEX_CONTEXT, PAUSED_CONTEXT, readGuidance, writeGuidance } from './prompt.ts'
import { ProjectMemory, storageError } from './store.ts'
import { registerTools } from './tools.ts'

/** Cordis plugin entry for the default project-memory index mode. */
export const name = 'auto-memory'
export const inject = ['tools', 'systemPrompt', 'sandboxPolicy']

export interface Config {
  root: string
  access: 'off' | 'read-only' | 'read-write'
  loadingMode: 'index'
  maxFileBytes: number
}

export const Config: Schema<Config> = Schema.object({
  root: Schema.string().required().description('Absolute storage path for project memory directories.'),
  access: Schema.union(['off', 'read-only', 'read-write'] as const).default('read-write'),
  loadingMode: Schema.const('index').default('index'),
  maxFileBytes: Schema.natural().min(25_000).max(16_777_216).default(1_048_576),
})

interface IndexState {
  text?: string | undefined
  proposal?: string | undefined
  recovered?: string | undefined
  checkpoint?: string | undefined
  reload?: boolean
}

function isMemorySection(value: unknown): value is { text: string } {
  return typeof value === 'object' && value !== null
    && 'name' in value && value.name === INDEX_CONTEXT && 'text' in value && typeof value.text === 'string'
}

function acceptEvent(state: IndexState, event: SessionEvent) {
  if (event.type === 'user/message') {
    const source = event.data.source
    if (source.kind === 'compact-checkpoint' && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace') {
      state.checkpoint = source.compactionId
    } else if (String(source.kind) === 'runtime-context' && 'form' in source && source.form === 'snapshot') {
      const text = 'sections' in source && Array.isArray(source.sections) ? source.sections.find(isMemorySection)?.text : undefined
      if (text !== undefined) {
        state.text = text
        state.reload = false
        state.recovered = undefined
      } else if (state.text !== '') {
        state.text = undefined
      }
    }
  } else if (event.type === 'compaction/end' && event.data.compactionId === state.checkpoint) {
    if (event.data.error === undefined) {
      state.reload = true
      state.recovered = undefined
      state.proposal = undefined
    }
    state.checkpoint = undefined
  } else if (event.type === 'request/header' && state.proposal !== undefined) {
    // Empty or identical index text need not produce a new context event.
    state.text = state.proposal
    state.proposal = undefined
    state.reload = false
  }
}

function indexReminder(raw: string, directory: string): string {
  const { text, notice } = visibleIndex(raw)
  return text ? [`Project memory index (${join(directory, INDEX)})`, text, notice].filter(Boolean).join('\n\n') : ''
}

/**
 * Mount local-project memory tools and a logged runtime index snapshot.
 * @param ctx - Cordis context carrying the runtime's tool and prompt registries.
 * @param config - resolved bundle settings.
 */
export function apply(ctx: Context, config: Config): void {
  if (!isAbsolute(config.root)) throw new Error('auto-memory: root must be an absolute path')
  const root = config.access === 'off' ? config.root : canonicalRoot(config.root)
  const projects = new WeakMap<Session, ProjectMemory>()
  const indexStates = new WeakMap<Session, IndexState>()
  const shutdown = new AbortController()
  const active = new Set<Promise<unknown>>()

  function run<T>(signal: AbortSignal | undefined, action: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
    const control = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal
    const operation = Promise.resolve().then(() => {
      control.throwIfAborted()
      return action(control)
    })
    active.add(operation)
    const retire = () => { active.delete(operation) }
    void operation.then(retire, retire)
    return operation
  }

  function memory(agent: Agent | undefined): ProjectMemory | undefined {
    if (!agent || config.access === 'off') return
    const { session } = agent
    if (session.header.origin === 'subagent' || !session.header.cwd) return
    const known = projects.get(session)
    if (known) return known
    try {
      const project = new ProjectMemory(root, projectKey(session.header.cwd), config.maxFileBytes)
      projects.set(session, project)
      return project
    } catch (error) {
      ctx.logger('auto-memory').warn('Cannot resolve local project memory: %s', storageError(error).code)
    }
  }

  const writable = (agent: Agent): boolean => config.access === 'read-write'
    && (agent.ctx.get('sandboxPolicy') ?? ctx.sandboxPolicy).resolve({ session: agent.session }).mode !== 'read-only'

  ctx.effect(() => async () => {
    shutdown.abort()
    await Promise.allSettled(active)
  }, 'auto-memory operations')

  ctx.inject(['commands'], scope => {
    scope.effect(() => scope.commands.register({
      name: 'memory',
      description: 'Show this project’s memory location and access mode',
      handler: ({ agent }) => {
        if (config.access === 'off') return { kind: 'success', text: '项目记忆已关闭。' }
        const project = memory(agent)
        if (!project) return { kind: 'error', text: '当前会话无法定位本机项目记忆。' }
        return {
          kind: 'success',
          text: `项目记忆${writable(agent) ? '可读写' : '只读'}\n目录 ${project.directory}\n索引 ${INDEX}`,
        }
      },
    }))
  })

  if (config.access === 'off') return
  registerTools(ctx, { memory, writable, run })

  function stateOf(session: Session): IndexState {
    const known = indexStates.get(session)
    if (known) return known
    const state: IndexState = {}
    for (const event of session.snapshotEvents()) acceptEvent(state, event)
    indexStates.set(session, state)
    return state
  }

  ctx.on('session/event', (session, event) => {
    const state = indexStates.get(session)
    if (state) acceptEvent(state, event)
  })

  ctx.on('system-prompt/assemble', async (_assembly, { agent, signal }, next) => {
    const assembly = await next()
    const project = memory(agent)
    if (!agent || !project) return assembly
    const state = stateOf(agent.session)
    if (state.text !== undefined || state.recovered !== undefined) return assembly
    try {
      state.recovered = await run(signal, control => project.rebuild(writable(agent), control))
    } catch (error) {
      if (signal?.aborted || shutdown.signal.aborted) return assembly
      ctx.logger('auto-memory').warn('Cannot restore the project memory index: %s', storageError(error).code)
    }
    return assembly
  })

  ctx.effect(function* () {
    yield ctx.systemPrompt.section({
      name: 'auto-memory:guidance',
      order: 1600,
      interpolate: false,
      text: ({ agent }) => {
        const project = memory(agent)
        if (!agent || !project) return ''
        return readGuidance(project.directory) + '\n\n' + (writable(agent) ? writeGuidance : 'Project memory is read-only for this session.')
      },
    })
    yield ctx.systemPrompt.context({
      name: INDEX_CONTEXT,
      order: 1600,
      required: true,
      interpolate: false,
      text: (context: AssembleContext) => {
        const { agent } = context
        const project = memory(agent)
        if (!agent || !project) return ''
        const state = stateOf(agent.session)
        if (state.text !== undefined && !state.reload) return state.text
        // An assembly can be rejected or followed by a same-step retry. Read the
        // current index only in the subsequent request-admission refresh.
        if (context.toolSet !== undefined) return ''
        try {
          state.proposal = indexReminder(project.read(INDEX)?.raw ?? state.recovered ?? '', project.directory)
        } catch (error) {
          ctx.logger('auto-memory').warn('Cannot load the project memory index: %s', storageError(error).code)
          state.proposal = PAUSED_CONTEXT
        }
        return state.proposal
      },
    })
  })
}
