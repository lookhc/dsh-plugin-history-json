/**
 * Request-history JSON logger.
 *
 * Opt-in, per-session: every model call is captured as the complete harness
 * request (`GenerateOptions`) plus the assembled answer (`StreamChunk` stream),
 * written to `<cwd>/his_<sessionId>/<seq>_req.json` and `<seq>_ans.json` under
 * the session's working directory.
 *
 * New sessions default off; `/history-log on|off|status` toggles the current
 * session, and the enabled state is persisted per working directory in
 * `<cwd>/.dsh-history-log.json` so it survives restarts.
 *
 * @module @deepseek-ai/dsh-history-json
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import type { FinishReason, GenerateOptions, StreamChunk, TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'

export const name = 'history-json'

/** Services this plugin depends on; `llm` and `sessions` are consumed via events. */
export const inject = ['commands']

/** Configuration; `defaultEnabled` is the initial value for a never-seen session. */
export interface Config {
  /** Logging enabled for new sessions by default. Defaults to false. */
  defaultEnabled?: boolean
}

/** Schemastery schema for {@link Config}. */
export const Config = z.object({
  defaultEnabled: z.boolean().default(false),
}) as unknown as z<Config>

/** Directory prefix for one session's history folder. */
const FOLDER_PREFIX = 'his_'
/** Per-working-directory toggle-state file. */
const STATE_FILE = '.dsh-history-log.json'
/** Zero-padded sequence width for sortable file names. */
const SEQ_WIDTH = 6

/** One in-memory session's logging state. */
interface SessionState {
  /** Working directory the `his_<sessionId>` folder lives in. */
  cwd: string
  /** Whether this session currently logs requests. */
  enabled: boolean
  /** Monotonic per-session request sequence number. */
  seq: number
}

/** Sanitize a session id into a filesystem-safe folder-name segment. */
function sanitize(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, '_')
  return cleaned.length > 0 ? cleaned : 'session'
}

/** Zero-pad a sequence number to a fixed width. */
function pad(seq: number): string {
  return String(seq).padStart(SEQ_WIDTH, '0')
}

/** JSON stringify that tolerates the handful of non-JSON runtime values that can leak into records. */
function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === 'bigint') return inner.toString()
    if (typeof inner === 'function' || typeof inner === 'symbol') return undefined
    return inner
  }, 2)
}

/** Write one JSON file, never throwing: a failed write is logged, not a request failure. */
async function writeJson(path: string, value: unknown, logger: Context['logger']): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, stringify(value), 'utf8')
  } catch (error) {
    logger.warn(`history-json: failed to write ${path}`)
    logger.warn(error)
  }
}

/** Detached, JSON-safe projection of one model request. */
function requestRecord(options: GenerateOptions, sessionId: string, seq: number): Record<string, unknown> {
  return {
    seq,
    sessionId,
    provider: options.provider,
    model: options.model,
    timestamp: new Date().toISOString(),
    ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: String(options.reasoningEffort) } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    ...(options.stop !== undefined ? { stop: options.stop } : {}),
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
    messages: options.messages,
  }
}

/**
 * Wrap one downstream model stream, teeing it into `_req.json` (written before
 * the first chunk) and `_ans.json` (written after the stream settles).
 */
async function* capture(
  options: GenerateOptions,
  sessionId: string,
  seq: number,
  downstream: AsyncIterable<StreamChunk>,
  reqPath: string,
  ansPath: string,
  logger: Context['logger'],
): AsyncGenerator<StreamChunk> {
  await writeJson(reqPath, requestRecord(options, sessionId, seq), logger)

  const blocks: unknown[] = []
  let usage: TokenUsage | undefined
  let finish: FinishReason | undefined
  let replayState: unknown
  try {
    for await (const chunk of downstream) {
      if (chunk.type === 'block-end') blocks.push(chunk.block)
      else if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'finish') {
        finish = chunk.reason
        replayState = chunk.replayState
      }
      yield chunk
    }
  } finally {
    const aborted = options.signal?.aborted === true
    await writeJson(ansPath, {
      seq,
      sessionId,
      provider: options.provider,
      model: options.model,
      timestamp: new Date().toISOString(),
      status: aborted ? 'aborted' : (finish?.kind === 'error' ? 'error' : 'ok'),
      blocks,
      ...(usage !== undefined ? { usage } : {}),
      ...(finish !== undefined ? { finish } : {}),
      ...(replayState !== undefined ? { replayState } : {}),
    }, logger)
  }
}

/**
 * Register the per-session request/response JSON logger and the `/history-log`
 * toggle command.
 * @param ctx - plugin context.
 * @param config - `defaultEnabled` sets the initial value for new sessions.
 */
export function apply(ctx: Context, config: Config): void {
  const defaultEnabled = config.defaultEnabled === true
  const logger = ctx.logger

  /** sessionId → live logging state. */
  const sessions = new Map<string, SessionState>()
  /** sessionIds explicitly toggled this process (persisted verbatim). */
  const toggled = new Set<string>()
  /** Per-cwd cache of the persisted toggle file, keyed by cwd. */
  const stateFiles = new Map<string, Record<string, boolean>>()

  /** Read one cwd's persisted toggle map, caching it for the process. */
  function stateFileOf(cwd: string): Record<string, boolean> {
    const cached = stateFiles.get(cwd)
    if (cached !== undefined) return cached
    let record: Record<string, boolean> = {}
    try {
      const parsed = JSON.parse(readFileSync(join(cwd, STATE_FILE), 'utf8')) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        record = {}
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'boolean') record[key] = value
        }
      }
    } catch {
      // Missing or malformed state file means no persisted toggles.
    }
    stateFiles.set(cwd, record)
    return record
  }

  /** Write the explicitly-toggled sessions of one cwd back to disk. */
  function persist(cwd: string): void {
    const record: Record<string, boolean> = {}
    for (const [key, state] of sessions) {
      if (state.cwd === cwd && toggled.has(key)) record[key] = state.enabled
    }
    try {
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(cwd, STATE_FILE), JSON.stringify(record, null, 2), 'utf8')
      stateFiles.set(cwd, record)
    } catch (error) {
      logger.warn('history-json: failed to persist session toggle state')
      logger.warn(error)
    }
  }

  /** Learn a session's working directory (and initial enabled state) as it appears. */
  function learn(session: Session): void {
    const key = String(session.id)
    const cwd = session.header.cwd
    const existing = sessions.get(key)
    if (existing !== undefined) {
      if (cwd !== undefined) existing.cwd = cwd
      return
    }
    const resolvedCwd = cwd ?? process.cwd()
    sessions.set(key, {
      cwd: resolvedCwd,
      enabled: stateFileOf(resolvedCwd)[key] ?? defaultEnabled,
      seq: 0,
    })
  }

  /** Fetch-or-create the live state for one session id. */
  function sessionState(sessionId: string): SessionState {
    let state = sessions.get(sessionId)
    if (state === undefined) {
      state = { cwd: process.cwd(), enabled: defaultEnabled, seq: 0 }
      sessions.set(sessionId, state)
    }
    return state
  }

  /** Whether requests for this session should be logged right now. */
  function enabledFor(sessionId: string): boolean {
    return sessionState(sessionId).enabled
  }

  /** Toggle logging for one agent's session, updating memory and durable state. */
  function setEnabled(agent: Agent, enabled: boolean): void {
    const key = String(agent.id)
    const cwd = agent.session.header.cwd ?? process.cwd()
    const state = sessionState(key)
    state.cwd = cwd
    state.enabled = enabled
    toggled.add(key)
    persist(cwd)
  }

  /** Handle the `/history-log` command. */
  function handleCommand(invocation: CommandInvocation): CommandResult {
    const { agent } = invocation
    const key = String(agent.id)
    const cwd = agent.session.header.cwd ?? process.cwd()
    const arg = invocation.rawInput.trim().toLowerCase()
    if (arg === '' || arg === 'status') {
      const enabled = enabledFor(key)
      return {
        kind: 'success',
        text: `history-log is ${enabled ? 'ON' : 'OFF'} for session ${key}\n`
          + `Output directory: ${join(cwd, FOLDER_PREFIX + sanitize(key))}`,
      }
    }
    if (arg === 'on' || arg === 'true' || arg === '1') {
      setEnabled(agent, true)
      return {
        kind: 'success',
        text: `history-log enabled for session ${key}\n`
          + `Writing to ${join(cwd, FOLDER_PREFIX + sanitize(key))}`,
      }
    }
    if (arg === 'off' || arg === 'false' || arg === '0') {
      setEnabled(agent, false)
      return { kind: 'success', text: `history-log disabled for session ${key}` }
    }
    return { kind: 'error', text: 'Usage: /history-log [on|off|status]' }
  }

  // Learn every session's working directory as it enters the store or logs.
  ctx.on('session/created', session => { learn(session) }, { global: true })
  ctx.on('session/event', (session) => { learn(session) }, { global: true })

  // Intercept every model stream: when the owning session has logging enabled,
  // tee the request and answer into the session's history folder.
  ctx.on('llm/stream', (options, next) => {
    if (options.sessionId === undefined) return next()
    const sessionId = String(options.sessionId)
    const state = sessionState(sessionId)
    if (!state.enabled) return next()
    const seq = state.seq += 1
    const folder = join(state.cwd, `${FOLDER_PREFIX}${sanitize(sessionId)}`)
    return capture(
      options,
      sessionId,
      seq,
      next(),
      join(folder, `${pad(seq)}_req.json`),
      join(folder, `${pad(seq)}_ans.json`),
      logger,
    )
  })

  ctx.commands.register({
    name: 'history-log',
    description: 'save DeepSeek request/response JSON history for this session',
    input: { hint: '[on|off|status]' },
    recordInput: false,
    handler: invocation => handleCommand(invocation),
  })
}
