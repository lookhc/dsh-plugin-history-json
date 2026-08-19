import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentStatus } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as historyJson from '../src/index.ts'

interface Harness {
  ctx: Context
  agent: Agent
  session: Session
  cwd: string
  plugin: Awaited<ReturnType<Context['plugin']>>
}

interface HarnessOptions {
  defaultEnabled?: boolean
  cwd?: string
  id?: string
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A minimal adapter that emits one text block, usage, and a stop finish. */
class StubAdapter extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: provider }
  }

  override async *stream(): AsyncIterable<StreamChunk> {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
    yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Build a live idle agent over a store-owned session, as an app's spine does. */
function stubAgent(ctx: Context, id: string, cwd: string): { agent: Agent; session: Session } {
  const session = ctx.sessions.create(SessionId(id), { meta: { cwd } })
  const inbox = new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} })
  let status: AgentStatus = 'idle'
  const agent: Agent = {
    id: session.id,
    options: {},
    session,
    inbox,
    ctx: new Context(),
    get status() { return status },
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel() { status = 'idle' },
    runMaintenance: task => task(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  }
  return { agent, session }
}

/** Mount the services, this plugin, a stub adapter, and one agent/session. */
async function harness(options: HarnessOptions = {}): Promise<Harness> {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['mock'], new StubAdapter())
  const plugin = await ctx.plugin(historyJson, { defaultEnabled: options.defaultEnabled ?? false })
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'history-json-'))
  if (options.cwd === undefined) dirs.push(cwd)
  const id = options.id ?? `session-${Math.random().toString(36).slice(2)}`
  const { agent, session } = stubAgent(ctx, id, cwd)
  ctx.agents.register(agent)
  return { ctx, agent, session, cwd, plugin }
}

/** Execute `/history-log` through the same registry boundary as a UI adapter. */
async function run(test: Harness, suffix = ''): Promise<{ kind: string; text?: string }> {
  const settled = await test.ctx.commands.execute(test.agent, `/history-log${suffix}`, new AbortController().signal)
  if (settled === undefined) throw new Error('history-log command was not registered')
  return settled.result
}

/** Drive one model call end to end, draining the intercepted stream. */
async function streamOnce(test: Harness, sessionId: string): Promise<void> {
  const stream = test.ctx.llm.stream({
    provider: 'mock',
    model: 'mock',
    messages: [],
    sessionId: SessionId(sessionId),
  })
  for await (const _chunk of stream) { /* drain */ }
}

function folder(test: Harness): string {
  return join(test.cwd, `his_${test.session.id}`)
}

describe('@deepseek-ai/dsh-history-json', () => {
  it('exports Loader-safe metadata', async () => {
    const test = await harness()
    expect(historyJson.name).toBe('history-json')
    expect(historyJson.inject).toEqual(['commands'])
    await test.plugin.dispose()
  })

  it('registers the /history-log command with on|off|status input', async () => {
    const test = await harness()
    expect(test.ctx.commands.list(test.agent)).toContainEqual({
      name: 'history-log',
      description: 'save DeepSeek request/response JSON history for this session',
      input: { hint: '[on|off|status]' },
    })
    await test.plugin.dispose()
  })

  it('defaults new sessions to OFF', async () => {
    const test = await harness()
    expect((await run(test, ' status')).text).toContain('OFF')
    await test.plugin.dispose()
  })

  it('toggles ON and OFF for the receiving session', async () => {
    const test = await harness()
    await expect(run(test, ' on')).resolves.toMatchObject({ kind: 'success' })
    expect((await run(test, ' status')).text).toContain('ON')
    await expect(run(test, ' off')).resolves.toMatchObject({ kind: 'success' })
    expect((await run(test, ' status')).text).toContain('OFF')
    await expect(run(test, ' bogus')).resolves.toEqual({ kind: 'error', text: 'Usage: /history-log [on|off|status]' })
    await test.plugin.dispose()
  })

  it('writes nothing while logging is OFF', async () => {
    const test = await harness()
    await streamOnce(test, String(test.session.id))
    expect(existsSync(folder(test))).toBe(false)
    await test.plugin.dispose()
  })

  it('writes numbered req/ans JSON files per model call when enabled', async () => {
    const test = await harness()
    await run(test, ' on')
    await streamOnce(test, String(test.session.id))
    await streamOnce(test, String(test.session.id))

    expect(readdirSync(folder(test)).sort()).toEqual([
      '000001_ans.json',
      '000001_req.json',
      '000002_ans.json',
      '000002_req.json',
    ])

    const req = JSON.parse(readFileSync(join(folder(test), '000001_req.json'), 'utf8'))
    expect(req).toMatchObject({ seq: 1, sessionId: String(test.session.id), provider: 'mock', model: 'mock' })
    expect(Array.isArray(req.messages)).toBe(true)

    const ans = JSON.parse(readFileSync(join(folder(test), '000001_ans.json'), 'utf8'))
    expect(ans).toMatchObject({ seq: 1, status: 'ok' })
    expect(ans.blocks).toEqual([{ type: 'text', text: 'hello' }])
    expect(ans.usage).toEqual({ inputTokens: 2, outputTokens: 1 })
    await test.plugin.dispose()
  })

  it('persists the enabled state for a session across plugin instances', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'history-json-'))
    dirs.push(cwd)
    const id = `session-${Math.random().toString(36).slice(2)}`

    const first = await harness({ cwd, id })
    await run(first, ' on')
    await first.plugin.dispose()

    const second = await harness({ cwd, id })
    expect((await run(second, ' status')).text).toContain('ON')
    await second.plugin.dispose()
  })
})
