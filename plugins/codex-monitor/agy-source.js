import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iso, text } from './session-common.js'
import { message, pageEvents, previewError } from './conversation.js'
import { fileStamp, sqliteStamp } from './stat-cache.js'

// Google Antigravity (`agy`) keeps a summary index plus one SQLite trajectory per
// conversation under ~/.gemini/antigravity. Everything here is read-only: no hub
// API calls, no CSRF token use, no writes to the client's data directory.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RUNNING = 'CASCADE_RUN_STATUS_RUNNING'
const IDLE = 'CASCADE_RUN_STATUS_IDLE'
const CLI_SOURCE = 'CORTEX_TRAJECTORY_SOURCE_CLI'
// Step facts observed in agy 1.5.x trajectories.
export const STEP = Object.freeze({ userInput: 14, response: 15, running: 2, done: 3, cancelled: 6 })
const MAX_REPLY = 24000
const OPEN = { readOnly: true, timeout: 1000 }
// Each run writes its config to executor_metadata as a protobuf with no published schema.
// agy 1.5.x keeps the model config name (`gemini-4-neon-xhigh`: model plus thinking level)
// at field 10 → 1 → 28. Only that exact path is read; anything else yields no model.
const MODEL_CONFIG_PATH = [10, 1, 28]
const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{1,79}$/i
const EFFORT_SUFFIX = /^(.+)-(minimal|low|medium|high|xhigh|max)$/

/** First length-delimited field `number` of a protobuf message, or null (also for malformed input). */
export function protoField(bytes, number) {
  let index = 0
  const varint = () => {
    let value = 0
    for (let shift = 0; shift < 64 && index < bytes.length; shift += 7) {
      const byte = bytes[index++]
      value += (byte & 0x7f) * 2 ** shift
      if (byte < 0x80) return value
    }
    throw new RangeError('truncated varint')
  }
  try {
    while (index < bytes.length) {
      const key = varint()
      const wire = key % 8
      if (wire === 0) varint()
      else if (wire === 1) index += 8
      else if (wire === 5) index += 4
      else if (wire === 2) {
        const length = varint() // read before using index: varint() advances it
        const end = index + length
        if (end > bytes.length) return null
        if (Math.floor(key / 8) === number) return bytes.subarray(index, end)
        index = end
      } else return null
    }
  } catch { return null }
  return null
}

/** Model and thinking level from one executor_metadata blob, or null when the layout is not the known one. */
export function agyModel(blob) {
  if (!(blob instanceof Uint8Array)) return null
  let value = blob
  for (const number of MODEL_CONFIG_PATH) {
    value = protoField(value, number)
    if (!value) return null
  }
  const name = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8')
  if (!MODEL_NAME.test(name)) return null
  const match = EFFORT_SUFFIX.exec(name)
  return match ? { model: match[1], reasoningEffort: match[2] } : { model: name, reasoningEffort: '' }
}

/** agy stores `2026-11-14 05:53:25.4819020+00:00`; Date needs `T` and at most milliseconds. */
export function agyTime(value) {
  if (typeof value !== 'string' || !value) return null
  const normalized = value.trim().replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1')
  return iso(normalized)
}

export function workspacePath(uris) {
  let list = []
  try { list = JSON.parse(uris || '[]') } catch { return '' }
  const first = Array.isArray(list) ? list.find((item) => typeof item === 'string' && item) : null
  if (!first) return ''
  try { return first.startsWith('file:') ? fileURLToPath(first) : first }
  catch { return decodeURIComponent(first.replace(/^file:\/+/, '')) }
}

/**
 * Map one summary row to a kanban session.
 * @param row conversation_summaries row
 * @param detail last-step facts from the conversation database, or null when it is not stored locally
 * @param hubAlive whether any agy hub process registered for this data directory is still alive
 * @param completedAt stable completion time for the current turn (see createAgySource)
 */
export function agySession(row, detail, hubAlive, completedAt = null) {
  const id = row.conversation_id
  const updatedAt = agyTime(row.last_modified_time)
  const turnStartedAt = agyTime(row.last_user_input_time)
  const runningFlag = row.status === RUNNING || Number(row.not_fully_idle) === 1
  let status; let lifecycleEvent = null; let observedAt = updatedAt; let statusReason
  if (runningFlag && hubAlive) {
    status = 'running'; lifecycleEvent = 'turn_started'; observedAt = turnStartedAt || updatedAt
    statusReason = 'Antigravity 记录为执行中'
  } else if (runningFlag) {
    status = 'unknown'
    statusReason = 'Antigravity 记录为执行中，但没有存活的 agy 进程，可能已异常退出'
  } else if (row.status === IDLE) {
    status = 'turn_completed'; observedAt = completedAt || updatedAt
    if (Number(row.killed) === 1 || detail?.lastStatus === STEP.cancelled) {
      lifecycleEvent = 'turn_aborted'; statusReason = 'Antigravity 最新轮次已中断'
    } else if (detail && !(detail.lastType === STEP.response && detail.lastStatus === STEP.done)) {
      // Idle without a finished reply as the last step: stopped, not a normal completion.
      lifecycleEvent = 'turn_aborted'; statusReason = 'Antigravity 已停止，最后一步不是完成的回复'
    } else {
      lifecycleEvent = 'turn_completed'; statusReason = 'Antigravity 已记录本轮回复完成'
    }
  } else {
    status = 'unknown'; statusReason = `Antigravity 状态未识别：${text(row.status, 60) || '空'}`
  }
  return {
    sessionId: `agy:${id}`, nativeSessionId: id, provider: 'agy',
    source: row.source === CLI_SOURCE ? 'agy-cli' : 'agy-hub',
    title: text(row.title) || text(row.preview) || '未命名 Antigravity 会话', cwd: workspacePath(row.workspace_uris),
    modelProvider: '', model: detail?.model || '', reasoningEffort: detail?.reasoningEffort || '', tokensUsed: null,
    questionCount: detail?.questions || null, contextUsedTokens: null, contextWindowTokens: null, contextObservedAt: null,
    createdAt: null, updatedAt, observedAt, status, lifecycleEvent, statusReason,
    statusUncertain: status === 'unknown', turnStartedAt,
    statusSource: detail ? 'agy-summary-and-trajectory' : 'agy-summary'
  }
}

/** Split one FTS chunk into per-step texts using agy's `[[step, byteOffset], ...]` maps. */
export function chunkEvents(offsets, body, role) {
  let pairs = []
  try { pairs = JSON.parse(Buffer.isBuffer(offsets) || offsets instanceof Uint8Array ? Buffer.from(offsets).toString('utf8') : String(offsets || '[]')) }
  catch { return [] }
  if (!Array.isArray(pairs)) return []
  const bytes = Buffer.from(String(body || ''), 'utf8')
  const events = []
  pairs.forEach((pair, index) => {
    const [step, start] = Array.isArray(pair) ? pair : []
    if (!Number.isSafeInteger(step) || !Number.isSafeInteger(start) || start < 0 || start > bytes.length) return
    const next = pairs[index + 1]?.[1]
    const end = Number.isSafeInteger(next) && next >= start && next <= bytes.length ? next : bytes.length
    const value = bytes.subarray(start, end).toString('utf8').trim()
    if (value) events.push({ seq: step, role, text: value })
  })
  return events
}

export function createAgySource(options = {}) {
  const home = options.agyHome || join(homedir(), '.gemini', 'antigravity')
  const summaryPath = join(home, 'conversation_summaries.db')
  const isAlive = options.isAlive || ((pid) => { try { process.kill(pid, 0); return true } catch { return false } })
  const stampOptions = options.racyWindowMs !== undefined ? { racyWindowMs: options.racyWindowMs } : undefined
  const details = new Map()
  const completions = new Map()
  const hubPidCache = new Map()
  let summaryCache = null
  let daemonDirCache = null
  let sourceStatus = { status: 'loading', count: 0, errors: [] }

  async function hubAlive() {
    const daemonDir = join(home, 'daemon')
    const dirStamp = await fileStamp(daemonDir, stampOptions)
    if (!dirStamp.exists) { daemonDirCache = null; hubPidCache.clear(); return false }
    let names
    if (daemonDirCache && daemonDirCache.stamp === dirStamp.stamp) {
      names = daemonDirCache.names
    } else {
      let files = []
      try { files = await readdir(daemonDir, { withFileTypes: true }) }
      catch (error) { if (error.code === 'ENOENT') { daemonDirCache = null; hubPidCache.clear(); return false } throw error }
      names = files.filter((file) => file.isFile() && /^hub_\d+\.json$/.test(file.name)).map((file) => file.name)
      daemonDirCache = dirStamp.stable ? { stamp: dirStamp.stamp, names } : null
    }
    const present = new Set()
    let alive = false
    for (const name of names) {
      const path = join(daemonDir, name)
      present.add(path)
      try {
        const fStamp = await fileStamp(path, stampOptions)
        if (!fStamp.exists || fStamp.info.size > 16384n) { hubPidCache.delete(path); continue }
        let pid
        const cached = hubPidCache.get(path)
        if (cached && cached.stamp === fStamp.stamp) {
          pid = cached.pid
        } else {
          pid = JSON.parse(await readFile(path, 'utf8'))?.pid
          if (fStamp.stable) hubPidCache.set(path, { stamp: fStamp.stamp, pid })
          else hubPidCache.delete(path)
        }
        if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) { alive = true; break }
      } catch { hubPidCache.delete(path) /* A hub can remove or rewrite its registration while starting or exiting. */ }
    }
    for (const cachedPath of hubPidCache.keys()) if (!present.has(cachedPath)) hubPidCache.delete(cachedPath)
    return alive
  }

  function withSummary(read) {
    options.onSummaryOpen?.()
    const db = new DatabaseSync(summaryPath, OPEN)
    try { return read(db) } finally { db.close() }
  }

  const SUMMARY_COLUMNS = `conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source,
    not_fully_idle, killed, last_user_input_time`
  // Sub-agent conversations carry a parent and an agent name; the board shows main conversations only.
  const MAIN = `parent_conversation_id = '' and agent_name = '' and nesting_depth = 0`

  function archivedIds(db) {
    try { return new Set(db.prepare('select c0 id from conversations_fts_content where c1 = -1 and c7 = 1').all().map((row) => row.id)) }
    catch { return new Set() }
  }

  // Best effort: older agy builds have no executor_metadata, and a model is never worth failing the session over.
  function readModel(db) {
    try { return agyModel(db.prepare('select data from executor_metadata order by idx desc limit 1').get()?.data) || {} }
    catch { return {} }
  }

  function readDetail(row) {
    const key = `${row.last_modified_time}|${row.step_count}|${row.status}`
    const cached = details.get(row.conversation_id)
    if (cached?.key === key) return cached.value
    const path = join(home, 'conversations', `${row.conversation_id}.db`)
    let value = null
    if (existsSync(path)) {
      const db = new DatabaseSync(path, OPEN)
      try {
        const last = db.prepare('select step_type, status from steps order by idx desc limit 1').get()
        const { questions } = db.prepare(`select count(*) questions from steps where step_type = ${STEP.userInput}`).get()
        value = { lastType: last?.step_type ?? null, lastStatus: last?.status ?? null, questions: Number(questions) || 0, ...readModel(db) }
      } finally { db.close() }
    }
    details.set(row.conversation_id, { key, value })
    return value
  }

  // last_modified_time can move without a new turn (for example a rename). Keep the
  // first completion time seen for the same turn so notifications are not repeated.
  function completionTime(row) {
    if (row.status !== IDLE) { completions.delete(row.conversation_id); return null }
    const turn = `${row.last_user_input_time}|${row.step_count}`
    const known = completions.get(row.conversation_id)
    if (known?.turn === turn) return known.at
    const at = agyTime(row.last_modified_time)
    completions.set(row.conversation_id, { turn, at })
    return at
  }

  function toSession(row, alive) {
    let detail = null; let failed = false
    try { detail = readDetail(row) } catch { failed = true }
    return { session: agySession(row, detail, alive, completionTime(row)), failed }
  }

  function textEvents(db, id) {
    const rows = db.prepare(`select c1 chunk, cast(c8 as text) userOffsets, cast(c9 as text) agentOffsets, c13 userBody, c14 agentBody
      from conversations_fts_content where c0 = ? and c1 >= 0 order by c1`).all(id)
    const events = rows.flatMap((row) => [...chunkEvents(row.userOffsets, row.userBody, 'user'), ...chunkEvents(row.agentOffsets, row.agentBody, 'assistant')])
    const indexed = db.prepare('select c5 steps from conversations_fts_content where c0 = ? and c1 = -1').get(id)
    return { events: events.sort((a, b) => a.seq - b.seq || (a.role === 'user' ? -1 : 1)), indexedSteps: Number(indexed?.steps) || 0 }
  }

  return {
    async queryAll() {
      const stamp = await sqliteStamp(summaryPath, stampOptions)
      if (!stamp.exists) {
        summaryCache = null; details.clear(); completions.clear()
        sourceStatus = { status: 'empty', count: 0, errors: [] }
        return []
      }
      let rows
      if (summaryCache && summaryCache.stamp === stamp.stamp) {
        rows = summaryCache.rows
      } else {
        rows = withSummary((db) => {
          const archived = archivedIds(db)
          return db.prepare(`select ${SUMMARY_COLUMNS} from conversation_summaries where ${MAIN} order by last_modified_time desc`).all()
            .filter((row) => UUID.test(row.conversation_id) && !archived.has(row.conversation_id))
        })
        summaryCache = stamp.stable ? { stamp: stamp.stamp, rows } : null
      }
      // Read liveness after the index so a hub that exits meanwhile is not reported as running.
      const alive = await hubAlive()
      let failures = 0
      const sessions = rows.map((row) => { const result = toSession(row, alive); if (result.failed) failures++; return result.session })
      const present = new Set(rows.map((row) => row.conversation_id))
      for (const id of details.keys()) if (!present.has(id)) details.delete(id)
      for (const id of completions.keys()) if (!present.has(id)) completions.delete(id)
      sourceStatus = { status: failures ? 'degraded' : sessions.length ? 'ok' : 'empty', count: sessions.length,
        errors: failures ? [`${failures} 条 Antigravity 会话详情暂时无法读取`] : [] }
      return sessions
    },
    async querySession(sessionId) {
      const id = sessionId.slice(4)
      if (!UUID.test(id) || !existsSync(summaryPath)) return null
      const row = withSummary((db) => archivedIds(db).has(id) ? null
        : db.prepare(`select ${SUMMARY_COLUMNS} from conversation_summaries where conversation_id = ? and ${MAIN}`).get(id))
      return row ? toSession(row, await hubAlive()).session : null
    },
    health: () => sourceStatus,
    async readConversation(sessionId, cursor) {
      const id = sessionId.slice(4)
      if (!UUID.test(id) || !existsSync(summaryPath)) throw previewError('未找到该 Antigravity 会话', 404)
      const { events } = withSummary((db) => textEvents(db, id))
      const page = pageEvents(sessionId, events, (event) => message(event.role, event.text), cursor)
      const warnings = ['Antigravity 预览仅显示提问与文字回复，工具调用暂不展示']
      if (!events.length) warnings.push('Antigravity 尚未为该会话建立文字索引')
      return { ...page, warnings }
    },
    async readCompletion(session, options = {}) {
      options.signal?.throwIfAborted()
      const id = session.sessionId.slice(4)
      if (!UUID.test(id) || !existsSync(summaryPath)) return null
      const read = () => withSummary((db) => {
        const indexed = textEvents(db, id)
        const summary = db.prepare('select step_count from conversation_summaries where conversation_id = ?').get(id)
        return { ...indexed, steps: Number(summary?.step_count) || 0 }
      })
      let result = read()
      // agy flushes its text index around the idle transition; wait briefly once if it lags.
      if (result.indexedSteps < result.steps) {
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 1500))
        options.signal?.throwIfAborted()
        result = read()
      }
      const lastUser = result.events.findLast((event) => event.role === 'user')?.seq ?? -1
      const reply = result.events.findLast((event) => event.role === 'assistant' && event.seq > lastUser)?.text || ''
      const characters = Array.from(reply)
      const durationMs = Date.parse(session.observedAt) - Date.parse(session.turnStartedAt)
      return { model: session.model || '', reasoningEffort: session.reasoningEffort || '', durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : null,
        turnTokens: null, finalReply: characters.slice(0, MAX_REPLY).join(''), replyTruncated: characters.length > MAX_REPLY }
    }
  }
}
