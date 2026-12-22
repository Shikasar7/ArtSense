import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 1
const ACTIVE_OWNERS = new Set()
const TERMINAL_STATUSES = new Set(['completed', 'stopped', 'cancelled', 'uncertain'])

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks(
 id TEXT PRIMARY KEY,
 project TEXT NOT NULL,
 goal TEXT NOT NULL,
 fingerprint TEXT NOT NULL,
 status TEXT NOT NULL,
 reason TEXT NOT NULL DEFAULT '',
 budget TEXT NOT NULL CHECK(json_valid(budget) AND json_type(budget)='object'),
 used_images INTEGER NOT NULL DEFAULT 0 CHECK(used_images >= 0),
 used_rounds INTEGER NOT NULL DEFAULT 0 CHECK(used_rounds >= 0),
 used_seconds_ms INTEGER NOT NULL DEFAULT 0 CHECK(used_seconds_ms >= 0),
 active_since INTEGER,
 used_bytes INTEGER NOT NULL DEFAULT 0 CHECK(used_bytes >= 0),
 used_cost INTEGER NOT NULL DEFAULT 0 CHECK(used_cost >= 0),
 best_index INTEGER,
 consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK(consecutive_failures >= 0),
 pause_requested INTEGER NOT NULL DEFAULT 0 CHECK(pause_requested IN (0,1)),
 cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
 lease_owner TEXT,
 lease_pid INTEGER,
 lease_phase TEXT,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_by_project ON tasks(project, created_at DESC);
CREATE TABLE IF NOT EXISTS rounds(
 task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
 idx INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('dispatching','dispatched','completed','failed','uncertain')),
 artifact_id TEXT,
 parent_id TEXT,
 recipe TEXT NOT NULL CHECK(json_valid(recipe)),
 change TEXT NOT NULL CHECK(json_valid(change)),
 plan_reason TEXT NOT NULL DEFAULT '',
 score REAL,
 hard_pass INTEGER NOT NULL DEFAULT 0 CHECK(hard_pass IN (0,1)),
 reason TEXT NOT NULL DEFAULT '',
 reserved_bytes INTEGER NOT NULL DEFAULT 0,
 reserved_cost INTEGER NOT NULL DEFAULT 0,
 actual_bytes INTEGER,
 actual_cost INTEGER,
 started_at INTEGER NOT NULL,
 finished_at INTEGER,
 PRIMARY KEY(task_id, idx)
);
CREATE TABLE IF NOT EXISTS events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 task_id TEXT NOT NULL,
 at INTEGER NOT NULL,
 kind TEXT NOT NULL,
 detail TEXT NOT NULL CHECK(json_valid(detail))
);
`

function ownerAlive(owner, pid) {
 if (!owner || !Number.isInteger(pid) || pid <= 0) return false
 if (pid === process.pid) return ACTIVE_OWNERS.has(owner)
 try {
  process.kill(pid, 0)
  return true
 } catch (error) {
  return error?.code === 'EPERM'
 }
}

function cleanMs(value) {
 if (typeof value === 'bigint') return Number(value)
 const number = Number(value)
 return Number.isFinite(number) && number > 0 ? Math.trunc(number) : 0
}

function freezeTime(row, at) {
 if (row.active_since === null || row.active_since === undefined) return { ms: row.used_seconds_ms, activeSince: null }
 const delta = Math.max(0, at - row.active_since)
 return { ms: row.used_seconds_ms + delta, activeSince: null }
}

function elapsedMs(row, at) {
 const base = Number(row.used_seconds_ms) || 0
 if (row.active_since === null || row.active_since === undefined) return base
 return base + Math.max(0, at - row.active_since)
}

export function openStore({ root, now = Date.now } = {}) {
 if (typeof root !== 'string' || !root.trim() || root.includes('\0')) throw Error('创作账本目录无效')
 if (typeof now !== 'function') throw Error('创作账本配置无效')
 const directory = path.resolve(root)
 try {
  fs.mkdirSync(directory, { recursive: true })
 } catch {
  throw Error('创作账本目录不可用')
 }
 const file = path.join(directory, 'p6-loop.sqlite')
 let db
 try {
  db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=8000')
  db.exec('PRAGMA foreign_keys=ON')
  let journalMode = null
  try { journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode } catch {}
  if (String(journalMode || '').toLowerCase() !== 'wal') db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA synchronous=FULL')
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0)
  if (version > SCHEMA_VERSION) throw Error('创作账本版本过新')
  if (version !== SCHEMA_VERSION) {
   db.exec('BEGIN IMMEDIATE')
   try {
    const current = Number(db.prepare('PRAGMA user_version').get()?.user_version || 0)
    if (current > SCHEMA_VERSION) throw Error('创作账本版本过新')
    if (current !== SCHEMA_VERSION) {
     db.exec(SCHEMA)
     db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
    }
    db.exec('COMMIT')
   } catch (error) {
    try { db.exec('ROLLBACK') } catch {}
    throw error
   }
  }
 } catch {
  try { db?.close() } catch {}
  throw Error('创作账本不可用')
 }

 const owner = `${process.pid}:${randomUUID()}`
 ACTIVE_OWNERS.add(owner)
 let closed = false
 let dbClosed = false

 function stamp() {
  try {
   const value = Number(now())
   return Number.isFinite(value) ? Math.trunc(value) : 0
  } catch {
   return 0
  }
 }

 function assertOpen() {
  if (closed || dbClosed) throw Error('创作账本已关闭')
 }

 function transact(work) {
  assertOpen()
  db.exec('BEGIN IMMEDIATE')
  try {
   recover(db)
   const value = work(db)
   db.exec('COMMIT')
   return value
  } catch (error) {
   try { db.exec('ROLLBACK') } catch {}
   throw error
  }
 }

 function event(db, taskId, kind, detail = {}) {
  db.prepare('INSERT INTO events(task_id,at,kind,detail) VALUES(?,?,?,?)')
   .run(taskId, stamp(), kind, JSON.stringify(detail))
 }

 function buildSnapshot(db, row, at = stamp()) {
  if (!row) return null
  const budget = JSON.parse(row.budget)
  const roundRows = db.prepare("SELECT * FROM rounds WHERE task_id=? AND status IN ('completed','failed','uncertain') ORDER BY idx").all(row.id)
  const rounds = roundRows.map(round => ({
   index: round.idx,
   artifactId: round.artifact_id ?? null,
   parentId: round.parent_id ?? null,
   score: round.score === null || round.score === undefined ? null : Number(round.score),
   hardPass: round.hard_pass === 1,
   change: JSON.parse(round.change),
   reason: round.reason || ''
  }))
  const best = row.best_index === null || row.best_index === undefined
   ? null
   : (rounds.find(round => round.index === row.best_index) || null)
  const ms = elapsedMs(row, at)
  return {
   id: row.id,
   project: row.project,
   goal: row.goal,
   status: row.status,
   reason: row.reason,
   budget,
   used: {
    images: Number(row.used_images),
    rounds: Number(row.used_rounds),
    seconds: Math.round(ms) / 1000,
    bytes: Number(row.used_bytes),
    cost: Number(row.used_cost)
   },
   best: best ? { ...best, change: JSON.parse(JSON.stringify(best.change)) } : null,
   rounds,
   createdAt: Number(row.created_at),
   updatedAt: Number(row.updated_at)
  }
 }

 function finishTask(db, row, { status, reason, at, bestIndex = row.best_index, failures = row.consecutive_failures, pauseRequested = row.pause_requested, cancelRequested = row.cancel_requested }) {
  const freeze = status !== 'running' && status !== 'registered'
  const frozen = freeze ? freezeTime(row, at) : { ms: row.used_seconds_ms, activeSince: row.active_since }
  db.prepare(`UPDATE tasks SET status=?,reason=?,used_seconds_ms=?,active_since=?,best_index=?,consecutive_failures=?,
   pause_requested=?,cancel_requested=?,lease_owner=NULL,lease_pid=NULL,lease_phase=NULL,updated_at=? WHERE id=?`)
   .run(status, reason, frozen.ms, frozen.activeSince, bestIndex, failures, pauseRequested, cancelRequested, at, row.id)
 }

 function recover(db) {
  const rows = db.prepare('SELECT * FROM tasks WHERE lease_owner IS NOT NULL').all()
  for (const row of rows) {
   if (ownerAlive(row.lease_owner, row.lease_pid)) continue
   const at = stamp()
   const phase = row.lease_phase
   if (phase === 'dispatch') {
    db.prepare("UPDATE rounds SET status='uncertain',reason='dispatch_unknown',hard_pass=0,finished_at=? WHERE task_id=? AND status='dispatching'")
     .run(at, row.id)
    const cancelled = row.cancel_requested === 1 || row.status === 'cancelled'
    finishTask(db, row, {
     status: cancelled ? 'cancelled' : 'uncertain',
     reason: cancelled ? 'cancel_requested' : 'dispatch_unknown',
     at
    })
    event(db, row.id, 'lease_recovered_uncertain', { phase })
   } else if (phase === 'evaluate') {
    db.prepare("UPDATE rounds SET status='uncertain',reason='evaluation_unknown',hard_pass=0,score=NULL,finished_at=? WHERE task_id=? AND status='dispatched'")
     .run(at, row.id)
    const cancelled = row.cancel_requested === 1 || row.status === 'cancelled'
    finishTask(db, row, {
     status: cancelled ? 'cancelled' : 'stopped',
     reason: cancelled ? 'cancel_requested' : 'evaluation_unknown',
     at
    })
    event(db, row.id, 'lease_recovered_evaluation', { phase })
   } else {
    db.prepare('UPDATE tasks SET lease_owner=NULL,lease_pid=NULL,lease_phase=NULL,updated_at=? WHERE id=?').run(at, row.id)
    event(db, row.id, 'lease_recovered', { phase: phase ?? null })
   }
  }
 }

 function insertTask({ id, project, goal, fingerprint, budget, createdAt }) {
  return transact(db => {
   const existing = db.prepare('SELECT * FROM tasks WHERE id=?').get(id)
   if (existing) {
    if (existing.project === project && existing.fingerprint === fingerprint) {
     return { created: false, conflict: false, snapshot: buildSnapshot(db, existing, createdAt) }
    }
    return { created: false, conflict: true, snapshot: null }
   }
   db.prepare(`INSERT INTO tasks(id,project,goal,fingerprint,status,reason,budget,used_images,used_rounds,used_seconds_ms,
    active_since,used_bytes,used_cost,best_index,consecutive_failures,pause_requested,cancel_requested,lease_owner,lease_pid,lease_phase,
    created_at,updated_at) VALUES(?,?,?,?,?,?,?,0,0,0,?,0,0,NULL,0,0,0,NULL,NULL,NULL,?,?)`)
    .run(id, project, goal, fingerprint, 'registered', 'registered', JSON.stringify(budget), createdAt, createdAt, createdAt)
   event(db, id, 'registered', {})
   const row = db.prepare('SELECT * FROM tasks WHERE id=?').get(id)
   return { created: true, conflict: false, snapshot: buildSnapshot(db, row, createdAt) }
  })
 }

 function getSnapshot(project, id) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
   return row ? buildSnapshot(db, row) : null
  })
 }

 function listSnapshots(project) {
  return transact(db => {
   const rows = project
    ? db.prepare('SELECT * FROM tasks WHERE project=? ORDER BY created_at DESC,rowid DESC').all(project)
    : db.prepare('SELECT * FROM tasks ORDER BY created_at DESC,rowid DESC').all()
   const at = stamp()
   return rows.map(row => buildSnapshot(db, row, at))
  })
 }

 function claim(project, id, at = stamp()) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
   if (!row) return { kind: 'missing', snapshot: null }
   const snapshot = buildSnapshot(db, row, at)
   if (row.lease_owner) {
    if (ownerAlive(row.lease_owner, row.lease_pid)) return { kind: 'busy', snapshot }
   }
   if (TERMINAL_STATUSES.has(row.status) || row.status === 'paused') return { kind: 'blocked', snapshot }
   if (row.status !== 'registered' && row.status !== 'running') return { kind: 'blocked', snapshot }
   const budget = JSON.parse(row.budget)
   let limit = null
   if (row.used_images >= budget.maxImages) limit = { status: 'completed', reason: 'max_images' }
   else if (row.used_rounds >= budget.maxRounds) limit = { status: 'completed', reason: 'max_rounds' }
   else if (elapsedMs(row, at) >= budget.maxSeconds * 1000) limit = { status: 'stopped', reason: 'max_seconds' }
   if (limit) {
    finishTask(db, row, { ...limit, at, pauseRequested: 0 })
    event(db, row.id, 'limit_before_plan', { reason: limit.reason })
    return { kind: 'blocked', snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   db.prepare("UPDATE tasks SET status='running',reason='',lease_owner=?,lease_pid=?,lease_phase='plan',updated_at=? WHERE id=?")
    .run(owner, process.pid, at, row.id)
   event(db, row.id, 'claimed', { index: row.used_rounds })
   return { kind: 'claimed', snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function setPhase(project, id, phase, at = stamp()) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   if (!row) return { active: false, snapshot: null }
   if (row.status !== 'running' || row.pause_requested || row.cancel_requested) {
    db.prepare('UPDATE tasks SET lease_owner=NULL,lease_pid=NULL,lease_phase=NULL,updated_at=? WHERE id=?').run(at, row.id)
    return { active: false, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(id), at) }
   }
   db.prepare('UPDATE tasks SET lease_phase=?,updated_at=? WHERE id=?').run(phase, at, row.id)
   return { active: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(id), at) }
  })
 }

 function abortTick(project, id, { status, reason, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   if (!row) {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return current ? { ok: false, leaseLost: true, snapshot: buildSnapshot(db, current, at) } : null
   }
   let nextStatus = status
   let nextReason = reason
   if (row.cancel_requested || row.status === 'cancelled') { nextStatus = 'cancelled'; nextReason = 'cancel_requested' }
   else if (row.pause_requested || row.status === 'paused') { nextStatus = 'paused'; nextReason = row.reason || 'pause_requested' }
   finishTask(db, row, { status: nextStatus, reason: nextReason, at, pauseRequested: nextStatus === 'paused' ? 1 : 0 })
   event(db, row.id, 'tick_aborted', { status: nextStatus, reason: nextReason })
   return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function reserveDispatch(project, id, { plan, parentId, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   if (!row) {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return { ok: false, leaseLost: true, snapshot: current ? buildSnapshot(db, current, at) : null }
   }
   const snapshot = buildSnapshot(db, row, at)
   if (row.cancel_requested || row.status === 'cancelled') {
    finishTask(db, row, { status: 'cancelled', reason: 'cancel_requested', at })
    event(db, row.id, 'tick_cancelled_before_dispatch', {})
    return { ok: false, aborted: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   if (row.pause_requested || row.status === 'paused') {
    finishTask(db, row, { status: 'paused', reason: row.reason || 'pause_requested', at, pauseRequested: 1 })
    event(db, row.id, 'tick_paused_before_dispatch', {})
    return { ok: false, aborted: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   const budget = JSON.parse(row.budget)
   const overBytes = row.used_bytes + plan.bytes > budget.maxBytes
   const overCost = row.used_cost + plan.cost > budget.maxCost
   const overTime = elapsedMs(row, at) >= budget.maxSeconds * 1000
   let limit = null
   if (row.used_images + 1 > budget.maxImages) limit = { status: 'completed', reason: 'max_images' }
   else if (row.used_rounds + 1 > budget.maxRounds) limit = { status: 'completed', reason: 'max_rounds' }
   else if (overTime) limit = { status: 'stopped', reason: 'max_seconds' }
   else if (overBytes) limit = { status: 'stopped', reason: 'max_bytes' }
   else if (overCost) limit = { status: 'stopped', reason: 'max_cost' }
   if (limit) {
    finishTask(db, row, { ...limit, at })
    event(db, row.id, 'reservation_rejected', { reason: limit.reason, bytes: plan.bytes, cost: plan.cost })
    return { ok: false, stopped: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   const index = row.used_rounds
   const nextBytes = row.used_bytes + plan.bytes
   const nextCost = row.used_cost + plan.cost
   db.prepare(`UPDATE tasks SET used_images=used_images+1,used_rounds=used_rounds+1,used_bytes=?,used_cost=?,
    lease_phase='dispatch',updated_at=? WHERE id=?`).run(nextBytes, nextCost, at, row.id)
   db.prepare(`INSERT INTO rounds(task_id,idx,status,artifact_id,parent_id,recipe,change,plan_reason,score,hard_pass,reason,
    reserved_bytes,reserved_cost,actual_bytes,actual_cost,started_at,finished_at) VALUES(?,?, 'dispatching',NULL,?,?,?,?,NULL,0,'',?,?,NULL,NULL,?,NULL)`)
    .run(row.id, index, parentId, plan.recipeJson, JSON.stringify(plan.change), plan.reason, plan.bytes, plan.cost, at)
   event(db, row.id, 'reserved', { index, bytes: plan.bytes, cost: plan.cost })
   return {
    ok: true,
    index,
    reserved: { bytes: plan.bytes, cost: plan.cost },
    snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at)
   }
  })
 }

 function recordDispatchSuccess(project, id, { index, artifactId, bytes, cost, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   const round = db.prepare('SELECT * FROM rounds WHERE task_id=? AND idx=?').get(id, index)
   if (!row || !round || row.lease_phase !== 'dispatch' || round.status !== 'dispatching') {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return { ok: false, leaseLost: true, snapshot: current ? buildSnapshot(db, current, at) : null }
   }
   const usedBytes = row.used_bytes - round.reserved_bytes + bytes
   const usedCost = row.used_cost - round.reserved_cost + cost
   db.prepare('UPDATE tasks SET used_bytes=?,used_cost=?,lease_phase=?,updated_at=? WHERE id=?')
    .run(usedBytes, usedCost, 'evaluate', at, row.id)
   db.prepare("UPDATE rounds SET status='dispatched',artifact_id=?,actual_bytes=?,actual_cost=? WHERE task_id=? AND idx=?")
    .run(artifactId, bytes, cost, row.id, index)
   event(db, row.id, 'dispatched', { index, bytes, cost })
   return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function settleFailedOrUnknown(db, row, round, { status, reason, bytes, cost, at, keepReservation }) {
   let usedBytes = row.used_bytes
   let usedCost = row.used_cost
   if (!keepReservation) {
    usedBytes = row.used_bytes - round.reserved_bytes + bytes
    usedCost = row.used_cost - round.reserved_cost + cost
   }
   db.prepare('UPDATE tasks SET used_bytes=?,used_cost=?,updated_at=? WHERE id=?').run(usedBytes, usedCost, at, row.id)
   db.prepare('UPDATE rounds SET status=?,actual_bytes=?,actual_cost=?,finished_at=?,reason=? WHERE task_id=? AND idx=?')
    .run(status, keepReservation ? null : bytes, keepReservation ? null : cost, at, reason, row.id, round.idx)
   return { usedBytes, usedCost }
 }

 function recordDispatchFailed(project, id, { index, bytes, cost, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   const round = db.prepare('SELECT * FROM rounds WHERE task_id=? AND idx=?').get(id, index)
   if (!row || !round || row.lease_phase !== 'dispatch' || round.status !== 'dispatching') {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return { ok: false, leaseLost: true, snapshot: current ? buildSnapshot(db, current, at) : null }
   }
   const settled = settleFailedOrUnknown(db, row, round, { status: 'failed', reason: 'dispatch_failed', bytes, cost, at, keepReservation: false })
   const next = db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id)
   const budget = JSON.parse(row.budget)
   const failures = row.consecutive_failures + 1
   const cancelled = row.cancel_requested === 1 || row.status === 'cancelled'
   let terminal = null
   if (!cancelled) {
    if (settled.usedBytes > budget.maxBytes) terminal = { status: 'stopped', reason: 'max_bytes' }
    else if (settled.usedCost > budget.maxCost) terminal = { status: 'stopped', reason: 'max_cost' }
    else if (elapsedMs(next, at) >= budget.maxSeconds * 1000) terminal = { status: 'stopped', reason: 'max_seconds' }
    else if (failures >= budget.maxFailures) terminal = { status: 'stopped', reason: 'max_failures' }
    else if (row.used_images >= budget.maxImages) terminal = { status: 'completed', reason: 'max_images' }
    else if (row.used_rounds >= budget.maxRounds) terminal = { status: 'completed', reason: 'max_rounds' }
    else terminal = { status: 'running', reason: '' }
    if (terminal.status === 'running' && (row.pause_requested === 1 || row.status === 'paused')) terminal = { status: 'paused', reason: row.reason || 'pause_requested' }
   }
   if (cancelled) finishTask(db, row, { status: 'cancelled', reason: 'cancel_requested', failures, at })
   else finishTask(db, row, { ...terminal, failures, at })
   event(db, row.id, 'round_failed', { index, failures, status: terminal?.status ?? 'cancelled', reason: terminal?.reason ?? 'cancel_requested' })
   return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function recordDispatchUnknown(project, id, { index, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   const round = db.prepare('SELECT * FROM rounds WHERE task_id=? AND idx=?').get(id, index)
   if (!row || !round || row.lease_phase !== 'dispatch' || round.status !== 'dispatching') {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return { ok: false, leaseLost: true, snapshot: current ? buildSnapshot(db, current, at) : null }
   }
   settleFailedOrUnknown(db, row, round, { status: 'uncertain', reason: 'dispatch_unknown', bytes: 0, cost: 0, at, keepReservation: true })
   const cancelled = row.cancel_requested === 1 || row.status === 'cancelled'
   if (cancelled) finishTask(db, row, { status: 'cancelled', reason: 'cancel_requested', at })
   else finishTask(db, row, { status: 'uncertain', reason: 'dispatch_unknown', at })
   event(db, row.id, 'dispatch_uncertain', { index })
   return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function finishCancelledRound(project, id, { index, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   const round = db.prepare('SELECT * FROM rounds WHERE task_id=? AND idx=?').get(id, index)
   if (!row || !round || row.lease_phase !== 'evaluate' || round.status !== 'dispatched') {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return { ok: false, leaseLost: true, snapshot: current ? buildSnapshot(db, current, at) : null }
   }
   db.prepare("UPDATE rounds SET status='completed',hard_pass=0,score=NULL,reason='cancel_requested',finished_at=? WHERE task_id=? AND idx=?")
    .run(at, row.id, index)
   finishTask(db, row, { status: 'cancelled', reason: 'cancel_requested', at })
   event(db, row.id, 'round_cancelled_before_evaluate', { index })
   return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function finishEvaluated(project, id, { index, evaluation, at = stamp() }) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=? AND lease_owner=?').get(id, project, owner)
   const round = db.prepare('SELECT * FROM rounds WHERE task_id=? AND idx=?').get(id, index)
   if (!row || !round || row.lease_phase !== 'evaluate' || round.status !== 'dispatched') {
    const current = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
    return { ok: false, leaseLost: true, snapshot: current ? buildSnapshot(db, current, at) : null }
   }
   const valid = evaluation?.valid === true
   const hardPass = valid && evaluation.hardPass === true
   const score = valid && typeof evaluation.score === 'number' && Number.isFinite(evaluation.score) ? evaluation.score : null
   let roundReason = round.plan_reason || ''
   if (valid) roundReason = (typeof evaluation.reason === 'string' && evaluation.reason.trim()) ? evaluation.reason : roundReason
   else roundReason = evaluation?.reason || (valid ? '' : 'evaluation_missing')
   db.prepare("UPDATE rounds SET status='completed',score=?,hard_pass=?,reason=?,finished_at=? WHERE task_id=? AND idx=?")
    .run(score, hardPass ? 1 : 0, roundReason, at, row.id, index)
   if (row.cancel_requested === 1 || row.status === 'cancelled') {
    finishTask(db, row, { status: 'cancelled', reason: 'cancel_requested', at })
    event(db, row.id, 'evaluated_after_cancel', { index })
    return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   const budget = JSON.parse(row.budget)
   let bestIndex = row.best_index
   let oldBestScore = null
   if (row.best_index !== null && row.best_index !== undefined) {
    const oldBest = db.prepare('SELECT score FROM rounds WHERE task_id=? AND idx=?').get(row.id, row.best_index)
    oldBestScore = oldBest ? Number(oldBest.score) : null
   }
   let failures = row.consecutive_failures
   let terminal = null
   if (hardPass) {
    failures = 0
    if (row.best_index === null || row.best_index === undefined || oldBestScore === null || score > oldBestScore) {
     bestIndex = index
     if (score >= budget.targetScore) terminal = { status: 'completed', reason: 'target_reached' }
    } else {
     terminal = { status: 'stopped', reason: 'no_improvement' }
    }
   } else {
    failures += 1
    if (failures >= budget.maxFailures) terminal = { status: 'stopped', reason: 'max_failures' }
   }
   if (row.used_bytes > budget.maxBytes) terminal = { status: 'stopped', reason: 'max_bytes' }
   else if (row.used_cost > budget.maxCost) terminal = { status: 'stopped', reason: 'max_cost' }
   else if (elapsedMs(row, at) >= budget.maxSeconds * 1000) terminal = { status: 'stopped', reason: 'max_seconds' }
   if (!terminal) {
    if (row.used_images >= budget.maxImages) terminal = { status: 'completed', reason: 'max_images' }
    else if (row.used_rounds >= budget.maxRounds) terminal = { status: 'completed', reason: 'max_rounds' }
    else terminal = { status: 'running', reason: '' }
   }
   if (terminal.status === 'running' && (row.pause_requested === 1 || row.status === 'paused')) terminal = { status: 'paused', reason: row.reason || 'pause_requested' }
   finishTask(db, row, { ...terminal, bestIndex, failures, at })
   event(db, row.id, 'evaluated', { index, score, hardPass, status: terminal.status, reason: terminal.reason })
   return { ok: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
  })
 }

 function pause(project, id) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
   if (!row) return { changed: false, snapshot: null }
   const at = stamp()
   if (row.status === 'registered' || row.status === 'running') {
    const frozen = freezeTime(row, at)
    db.prepare("UPDATE tasks SET status='paused',reason='pause_requested',pause_requested=1,used_seconds_ms=?,active_since=NULL,updated_at=? WHERE id=?")
     .run(frozen.ms, at, row.id)
    event(db, row.id, 'paused', { inFlight: !!row.lease_owner })
    return { changed: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   return { changed: false, snapshot: buildSnapshot(db, row, at) }
  })
 }

 function resume(project, id) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
   if (!row) return { changed: false, snapshot: null }
   const at = stamp()
   if (row.status === 'paused' && row.cancel_requested !== 1) {
    const nextStatus = row.used_rounds > 0 ? 'running' : 'registered'
    db.prepare("UPDATE tasks SET status=?,reason='',pause_requested=0,active_since=COALESCE(active_since,?),updated_at=? WHERE id=?")
     .run(nextStatus, at, at, row.id)
    event(db, row.id, 'resumed', { status: nextStatus })
    return { changed: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   return { changed: false, snapshot: buildSnapshot(db, row, at) }
  })
 }

 function cancel(project, id) {
  return transact(db => {
   const row = db.prepare('SELECT * FROM tasks WHERE id=? AND project=?').get(id, project)
   if (!row) return { changed: false, snapshot: null }
   const at = stamp()
   if (row.status === 'registered' || row.status === 'running' || row.status === 'paused') {
    const frozen = freezeTime(row, at)
    db.prepare("UPDATE tasks SET status='cancelled',reason='cancel_requested',cancel_requested=1,pause_requested=0,used_seconds_ms=?,active_since=NULL,updated_at=? WHERE id=?")
     .run(frozen.ms, at, row.id)
    event(db, row.id, 'cancelled', { inFlight: !!row.lease_owner })
    return { changed: true, snapshot: buildSnapshot(db, db.prepare('SELECT * FROM tasks WHERE id=?').get(row.id), at) }
   }
   return { changed: false, snapshot: buildSnapshot(db, row, at) }
  })
 }

 function releaseOwner() {
  if (dbClosed) return
  ACTIVE_OWNERS.delete(owner)
  try {
   transact(() => {})
  } catch {}
 }

 function closeDb() {
  if (dbClosed) return
  dbClosed = true
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
  try { db.close() } catch {}
 }

 function close() {
  if (closed) return { closed: true }
  closed = true
  releaseOwner()
  closeDb()
  return { closed: true }
 }

 return {
  owner,
  stamp,
  insertTask,
  getSnapshot,
  listSnapshots,
  claim,
  setPhase,
  abortTick,
  reserveDispatch,
  recordDispatchSuccess,
  recordDispatchFailed,
  recordDispatchUnknown,
  finishCancelledRound,
  finishEvaluated,
  pause,
  resume,
  cancel,
  releaseOwner,
  closeDb,
  close
 }
}
