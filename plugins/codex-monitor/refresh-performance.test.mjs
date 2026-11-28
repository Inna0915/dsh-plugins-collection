import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAgySource } from './agy-source.js'
import { createClaudeSource } from './claude-source.js'
import { createDshSource } from './dsh-source.js'
import { createSessionSource as createCodexSource } from './session-source.js'

function fixture() {
  const headers = Array.from({ length: 62 }, (_, i) => ({ id: `session-${i}`, createdAt: 1000 + i }))
  const revisions = new Map(headers.map((header) => [header.id, 'one']))
  let identity = Symbol('persistence')
  let alive = null
  const calls = { list: 0, stat: 0, observe: 0, dispose: 0, legacy: 0 }
  const ctx = {
    // Deliberately create a fresh service wrapper on every call, as Contexts can.
    get: () => ({ identity, async list() { calls.list++; return headers.map((header) => ({ header, revision: revisions.get(header.id) })) },
      async stat(id) { calls.stat++; return { header: headers.find((header) => header.id === id), revision: revisions.get(id) } } }),
    sessions: { list: () => alive ? [alive] : [], get: (id) => alive?.id === id ? alive : null },
    sessionQuery: {
      async listSessions() { calls.legacy++; throw new Error('unexpected full corpus query') },
      async readSession() { calls.legacy++; throw new Error('unexpected full corpus replay') },
      async observeSession(id, options) {
        assert.equal(options.projectionMode, 'none')
        calls.observe++
        const live = ctx.sessions.get(id)
        return { header: headers.find((header) => header.id === id), revision: revisions.get(id), source: live ? 'live' : 'prepared',
          cursor: live ? live.seq - 1 : 1,
          events: [{ type: live ? 'turn/start' : 'turn/end', time: '2026-10-25T07:00:00Z', data: { reason: { kind: 'completed' } } }],
          [Symbol.dispose]() { calls.dispose++ } }
      }
    }
  }
  return { ctx, calls, revisions, replace() { identity = Symbol('replacement') }, live(value) { alive = value ? { id: headers[0].id, header: headers[0], seq: value } : null } }
}

test('62 条 DSH 会话首次只列目录一次；未变更刷新不逐条 stat、不重读日志，服务代理不破坏缓存', async () => {
  const f = fixture(); const source = createDshSource(f.ctx)
  assert.equal((await source.queryAll()).length, 62)
  assert.deepEqual(f.calls, { list: 1, stat: 0, observe: 62, dispose: 62, legacy: 0 })
  await source.queryAll(); await source.queryAll()
  assert.deepEqual(f.calls, { list: 3, stat: 0, observe: 62, dispose: 62, legacy: 0 })
  f.revisions.set('session-3', 'two')
  await source.queryAll()
  assert.equal(f.calls.observe, 63)
  assert.equal(f.calls.dispose, 63)
  f.replace(); await source.queryAll()
  assert.equal(f.calls.observe, 125)
})

test('DSH 实时轮次 seq 改变、进入或退出实时状态时重新读取；定向审核仍核对最新 revision', async () => {
  const f = fixture(); const source = createDshSource(f.ctx)
  await source.queryAll(); f.live(2)
  assert.equal((await source.queryAll()).find((row) => row.nativeSessionId === 'session-0').status, 'running')
  assert.equal(f.calls.observe, 63)
  f.live(3); await source.queryAll(); assert.equal(f.calls.observe, 64)
  f.live(null)
  assert.equal((await source.queryAll()).find((row) => row.nativeSessionId === 'session-0').status, 'turn_completed')
  f.revisions.set('session-0', 'new revision')
  await source.querySession('dsh:session-0')
  assert.equal(f.calls.stat, 1)
  assert.equal(f.calls.observe, 66)
})

test('DSH 投影或解析失败仍释放 observation，错误不缓存为正常会话', async () => {
  const f = fixture(); const source = createDshSource(f.ctx)
  f.ctx.sessionQuery.observeSession = async () => ({ header: { id: 'session-0' },
    get events() { throw new Error('corrupt') }, [Symbol.dispose]() { f.calls.dispose++ } })
  assert.equal((await source.queryAll()).length, 0)
  assert.equal(source.health().status, 'degraded')
  assert.equal(f.calls.dispose, 62)
})

test('agy 索引库未变时不重开 SQLite，但仍实时检测 hub 存活并在库更新后立即重读', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'agy-cache-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'conversations'))
  await mkdir(join(home, 'daemon'))
  const id = '75fdb0cd-bd55-4c29-9dd7-5dc6848d5290'
  const summaryPath = join(home, 'conversation_summaries.db')
  const db = new DatabaseSync(summaryPath)
  db.exec(`create table conversation_summaries (conversation_id text primary key, title text not null default '', preview text not null default '',
    step_count integer not null default 0, last_modified_time datetime not null, workspace_uris text not null, status text not null default '',
    source text not null default '', project_id text not null default '', agent_name text not null default '', parent_conversation_id text,
    nesting_depth integer, battle_id text, winning_conversation_id text, not_fully_idle numeric, killed numeric,
    last_user_input_time datetime, last_user_input_step_index integer, app_data_dir text, raw_summary blob, group_id text);
    create table conversations_fts_content (id integer primary key, c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14);`)
  db.prepare(`insert into conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
    status, source, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time)
    values (?, ?, '', 2, '2026-11-28 02:00:00+00:00', '[]', 'CASCADE_RUN_STATUS_RUNNING', '', '', '', 0, 1, 0, '2026-11-28 01:59:00+00:00')`).run(id, 'First')
  db.close()
  await writeFile(join(home, 'daemon', 'hub_1234.json'), JSON.stringify({ pid: 1234 }))

  let alive = true
  let summaryOpens = 0
  const source = createAgySource({ agyHome: home, isAlive: () => alive, racyWindowMs: 0, onSummaryOpen: () => { summaryOpens += 1 } })

  const first = await source.queryAll()
  assert.equal(first.length, 1)
  assert.equal(first[0].status, 'running')
  assert.equal(summaryOpens, 1)

  // Unchanged DB: zero SQLite re-opens even across multiple polls.
  assert.equal((await source.queryAll())[0].status, 'running')
  assert.equal((await source.queryAll())[0].status, 'running')
  assert.equal(summaryOpens, 1)

  // Hub exits without touching DB: status flips immediately, still zero SQLite re-opens.
  alive = false
  const afterExit = await source.queryAll()
  assert.equal(afterExit[0].status, 'unknown')
  assert.equal(summaryOpens, 1)

  // DB updated (after advancing mtime): re-opens and reflects new title & idle status.
  await new Promise((resolve) => setTimeout(resolve, 25))
  const db2 = new DatabaseSync(summaryPath)
  db2.prepare(`update conversation_summaries set title = ?, status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0, last_modified_time = '2026-11-28 02:05:00+00:00' where conversation_id = ?`).run('Updated Title Long Enough', id)
  db2.close()
  const afterUpdate = await source.queryAll()
  assert.equal(summaryOpens, 2)
  assert.equal(afterUpdate[0].title, 'Updated Title Long Enough')
  assert.equal(afterUpdate[0].status, 'turn_completed')
})

test('Codex 源在库与 rollout 未变时不重开 state/history SQLite；rollout 追加立即感知且不重开主库', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sessionId = '019a0000-0000-7000-8000-000000000001'
  const rolloutPath = join(dir, `rollout-2026-11-28-${sessionId}.jsonl`)
  await writeFile(rolloutPath, [
    JSON.stringify({ type: 'session_meta', payload: { id: sessionId, originator: 'codex-tui' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-11-28T02:00:00.000Z', payload: { type: 'task_started' } })
  ].join('\n') + '\n')
  const statePath = join(dir, 'state_5.sqlite')
  const historyPath = join(dir, 'thread_history_1.sqlite')
  const nowSec = Math.floor(Date.now() / 1000)
  const stateDb = new DatabaseSync(statePath)
  stateDb.exec(`create table threads (id text primary key, rollout_path text, created_at integer, updated_at integer, source text, cwd text, title text, model_provider text, model text, reasoning_effort text, tokens_used integer, archived integer)`) 
  stateDb.prepare(`insert into threads values (?, ?, ?, ?, 'cli', 'D:/dev/tmp', 'Codex Task', 'openai', 'gpt-test', 'high', 100, 0)`).run(sessionId, rolloutPath, nowSec, nowSec)
  stateDb.close()
  const histDb = new DatabaseSync(historyPath)
  histDb.exec(`create table thread_items (thread_id text, item_type text, item_id text)`)
  histDb.prepare(`insert into thread_items values (?, 'userMessage', 'm1')`).run(sessionId)
  histDb.close()

  const opens = { state: 0, 'state-questions': 0, history: 0 }
  const source = createCodexSource({
    codexHome: dir,
    databasePath: statePath,
    historyDatabasePath: historyPath,
    racyWindowMs: 0,
    onDatabaseOpen: (kind) => { opens[kind] = (opens[kind] || 0) + 1 }
  })

  const first = await source.queryDefault()
  assert.equal(first.sessions.length, 1)
  assert.equal(first.sessions[0].status, 'running')
  assert.equal(first.sessions[0].questionCount, 1)
  assert.deepEqual(opens, { state: 1, 'state-questions': 1, history: 1 })

  // Unchanged polls: ZERO SQLite opens across both state_5 and thread_history_1.
  await source.queryDefault()
  await source.queryDefault()
  assert.deepEqual(opens, { state: 1, 'state-questions': 1, history: 1 })

  // Rollout appended without modifying state_5.sqlite: status updates immediately without re-opening state_5 for rows.
  await new Promise((resolve) => setTimeout(resolve, 25))
  await appendFile(rolloutPath, JSON.stringify({ type: 'event_msg', timestamp: '2026-11-28T02:01:00.000Z', payload: { type: 'task_complete' } }) + '\n')
  const afterAppend = await source.queryDefault()
  assert.equal(afterAppend.sessions[0].status, 'turn_completed')
  assert.equal(opens.state, 1)
  assert.equal(opens['state-questions'], 2)
  assert.equal(opens.history, 2)

  // Unchanged again after append: back to zero SQLite opens.
  await source.queryDefault()
  assert.equal(opens.state, 1)
  assert.equal(opens['state-questions'], 2)
  assert.equal(opens.history, 2)
})

test('Claude 源在目录未变时不重复 readdir 或重读 sessions/*.json，但仍实时检测日志追加与进程退出', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'claude-cache-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const id = '11111111-2222-3333-4444-555555555555'
  const projectDir = join(home, 'projects', 'demo')
  await mkdir(projectDir, { recursive: true })
  await mkdir(join(home, 'sessions'), { recursive: true })
  const logPath = join(projectDir, `${id}.jsonl`)
  await writeFile(logPath, JSON.stringify({ type: 'user', sessionId: id, timestamp: '2026-11-28T02:00:00.000Z', message: { content: 'hello' } }) + '\n')
  await writeFile(join(home, 'sessions', '999.json'), JSON.stringify({ pid: 999, sessionId: id, status: 'working', statusUpdatedAt: '2026-11-28T02:00:01.000Z' }))

  let alive = true
  let dirReads = 0
  let liveFileReads = 0
  const source = createClaudeSource({
    claudeHome: home,
    isAlive: () => alive,
    racyWindowMs: 0,
    onDirRead: () => { dirReads += 1 },
    onLiveFileRead: () => { liveFileReads += 1 }
  })

  const first = await source.queryAll()
  assert.equal(first[0].status, 'running')
  assert.equal(dirReads, 3) // projects + demo + sessions
  assert.equal(liveFileReads, 1)

  // Unchanged polls: ZERO readdir, ZERO live descriptor readFile.
  await source.queryAll()
  await source.queryAll()
  assert.equal(dirReads, 3)
  assert.equal(liveFileReads, 1)

  // Append end_turn & exit process: immediately flips to turn_completed with ZERO extra readdir/liveFileRead.
  await new Promise((resolve) => setTimeout(resolve, 25))
  await appendFile(logPath, JSON.stringify({ type: 'assistant', sessionId: id, timestamp: '2026-11-28T02:02:00.000Z', message: { id: 'a1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }) + '\n')
  alive = false
  const after = await source.queryAll()
  assert.equal(after[0].status, 'turn_completed')
  assert.equal(dirReads, 3)
  assert.equal(liveFileReads, 1)
})
