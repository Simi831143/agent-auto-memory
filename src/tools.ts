import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { MemoryError } from './paths.ts'
import { ProjectMemory, storageError } from './store.ts'

interface Access {
  memory(agent: Agent | undefined): ProjectMemory | undefined
  writable(agent: Agent): boolean
  run<T>(signal: AbortSignal, operation: (signal: AbortSignal) => T | Promise<T>): Promise<T>
}

const path = { type: 'string', required: true, description: 'Path relative to this project’s memory folder, using forward slashes and a .md extension.' } as const
const revision = { type: 'string', required: true, description: 'Revision returned by memory_read for the current file.' } as const
const string = { type: 'string' } as const

function text(value: string) {
  return [{ type: 'text' as const, text: value }]
}

export function registerTools(ctx: Context, access: Access) {
  function run<T>(exec: ToolRunContext, write: boolean, fn: (memory: ProjectMemory, agent: Agent, signal: AbortSignal) => T | Promise<T>) {
    return access.run(exec.signal, async signal => {
      const { agent } = exec
      const project = access.memory(agent)
      if (!agent || !project) throw new ToolContextUnavailableError('Project memory requires an available local project.')
      if (write && !access.writable(agent)) throw new MemoryError('This session has read-only access to project memory.', 'MEMORY_READ_ONLY')
      return await fn(project, agent, signal)
    }).catch((error: unknown) => {
      const failure = storageError(error)
      if (failure.code === 'MEMORY_IO_ERROR') {
        const cause = failure.cause
        ctx.logger('auto-memory').warn('Memory tool %s failed (%s)', exec.name, (cause as NodeJS.ErrnoException | undefined)?.code ?? (cause instanceof Error ? cause.name : 'unknown'))
      }
      throw failure
    })
  }

  const saved = {
    schema: { type: 'object', properties: { path: { ...string, required: true }, revision, notice: { ...string, required: true } }, additionalProperties: false },
    render: (_args: object, value: { path: string; revision: string; notice: string }) =>
      text([`Saved ${value.path} (revision ${value.revision}).`, value.notice].filter(Boolean).join('\n')),
  } as const

  const readRegistration = { when: ({ agent }: { agent: Agent }) => access.memory(agent) !== undefined }
  const writeRegistration = { when: ({ agent }: { agent: Agent }) => access.memory(agent) !== undefined && access.writable(agent) }

  ctx.effect(function* () {
    yield ctx.tools.register(defineTool({
      name: 'memory_read',
      description: 'Read a project memory note or the index, with its current revision.',
      parameters: {
        path,
        offset: { type: 'integer', description: 'Character offset for continuing a partial read. Defaults to the start.' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => text(JSON.stringify(value)),
      },
      execute: ({ path, offset = 0 }, exec) => run(exec, false, project => {
        if (!Number.isSafeInteger(offset) || offset < 0) throw new ToolArgsError(['offset must be a nonnegative integer'])
        const file = project.read(path)
        if (!file) throw new MemoryError(`Memory file ${path} is missing.`, 'MEMORY_NOT_FOUND')
        const end = Math.min(offset + 12_000, file.raw.length)
        const content = file.raw.slice(offset, end).replace(/[\uD800-\uDBFF]$/u, '')
        return { path, revision: file.revision, content, nextOffset: end < file.raw.length ? offset + content.length : null }
      }),
    }), readRegistration)

    yield ctx.tools.register(defineTool({
      name: 'memory_list',
      description: 'List project memory paths, topic names, and brief descriptions, including notes absent from MEMORY.md.',
      parameters: {
        after: { type: 'string', description: 'To continue, pass the previous result’s next path.' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => text(JSON.stringify(value)),
      },
      execute: ({ after = '' }, exec) => run(exec, false, (project, _agent, signal) => project.listPage(after, signal)),
    }), readRegistration)

    yield ctx.tools.register(defineTool({
      name: 'memory_write',
      description: 'Create a project memory file or replace its entire contents after reading it.',
      parameters: {
        path,
        content: { type: 'string', required: true, description: 'Complete Markdown file contents.' },
        revision: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          required: true,
          description: 'Use null only to create a new file. To replace it, pass the revision from memory_read.',
        },
      },
      output: saved,
      execute: ({ path, content, revision }, exec) => run(exec, true, (project, agent, signal) =>
        project.write(path, content, revision, agent.session.id, signal)),
    }), writeRegistration)

    yield ctx.tools.register(defineTool({
      name: 'memory_edit',
      description: 'Replace one exact passage in a project memory note or its index, preserving the surrounding text.',
      parameters: {
        path,
        revision,
        oldText: { type: 'string', required: true, description: 'Existing nonempty passage that occurs exactly once.' },
        newText: { type: 'string', required: true, description: 'Replacement text. Use an empty string to remove the passage.' },
      },
      output: saved,
      execute: ({ path, oldText, newText, revision }, exec) => run(exec, true, (project, agent, signal) =>
        project.edit(path, oldText, newText, revision, agent.session.id, signal)),
    }), writeRegistration)

    yield ctx.tools.register(defineTool({
      name: 'memory_delete',
      description: 'Permanently delete an entire project memory file after reading it.',
      parameters: { path, revision },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => text(`Deleted ${value}.`),
      },
      execute: ({ path, revision }, exec) => run(exec, true, async (project, _agent, signal) => {
        await project.delete(path, revision, signal)
        return path
      }),
    }), writeRegistration)
  })
}
