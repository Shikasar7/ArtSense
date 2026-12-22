import fs from 'node:fs'
import path from 'node:path'
 import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 1
const EPSILON = 1e-9
const ACTIVE_OWNERS = new Set()

 const schema = `
CREATE TABLE IF NOT EXISTS experiments(
 id TEXT PRIMARY KEY,
 request_id TEXT NOT NULL UNIQUE,
 fingerprint TEXT NOT NULL,
 project TEXT NOT NULL,
 hypothesis TEXT NOT NULL,
 status TEXT NOT NULL,
 reason TEXT NOT NULL DEFAULT '',
 workflow TEXT NOT NULL,
 template_hash TEXT NOT NULL,
 prompt TEXT NOT NULL,
 base_id TEXT NOT NULL,
 lora_id TEXT NOT NULL,
 weights TEXT NOT NULL CHECK(json_valid(weights) AND json_type(weights)='array'),
 seeds TEXT NOT NULL CHECK(json_valid(seeds) AND json_type(seeds)='array'),
 max_images INTEGER NOT NULL CHECK(max_images>0),
 max_seconds INTEGER NOT NULL CHECK(max_seconds>0),
 max_bytes INTEGER NOT NULL CHECK(max_bytes>0),
 used_images INTEGER NOT NULL DEFAULT 0,
 used_seconds REAL NOT NULL DEFAULT 0,
 used_bytes REAL NOT NULL DEFAULT 0,
 pause_requested INTEGER NOT NULL DEFAULT 0 CHECK(pause_requested IN (0,1)),
 cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS steps(
 experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE RESTRICT,
 idx INTEGER NOT NULL,
 seed TEXT NOT NULL,
 weight TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','checking','dispatching','completed','cancelled','uncertain','failed')),
 reason TEXT NOT NULL DEFAULT '',
 request_id TEXT NOT NULL UNIQUE,
 job_id TEXT,
 image_id TEXT,
 assessment TEXT NOT NULL CHECK(json_valid(assessment)),
 seconds_reserved REAL NOT NULL DEFAULT 0,
 bytes_reserved REAL NOT NULL DEFAULT 0,
 seconds_actual REAL,
 bytes_actual REAL,
 attempt INTEGER NOT NULL DEFAULT 0,
 owner TEXT,
 owner_pid INTEGER,
 started_at INTEGER,
 finished_at INTEGER,
 PRIMARY KEY(experiment_id,idx)
);
CREATE TABLE IF NOT EXISTS events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,
 experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE RESTRICT,
 at INTEGER NOT NULL,
 kind TEXT NOT NULL,
 detail TEXT NOT NULL CHECK(json_valid(detail))
);
CREATE INDEX IF NOT EXISTS events_by_experiment ON events(experiment_id,seq);
`

function pendingManual() {
 return { status: 'pending_manual', source: 'none', scores: {}, observations: [] }
}

function cleanNumber(value) {
 if (!Number.isFinite(value)) return 0
 if (Math.abs(value) < EPSILON) return 0
 if (Math.abs(value) >= 1e9) return value
 return Math.round(value * 1e6) / 1e6
}

function parseStoredAssessment(raw) {
 try {
  const value = JSON.parse(raw)
  if (value && typeof value === 'object' && value.status === 'pending_manual') return pendingManual()
  if (!value || typeof value !== 'object' || value.status !== 'evaluated') return pendingManual()
  if (value.source !== 'local' || Object.keys(value.scores).length > 64) return pendingManual()
  if (!value.scores || typeof value.scores !== 'object' || Array.isArray(value.scores)) return pendingManual()
  const scores = {}
  for (const [key, score] of Object.entries(value.scores)) {
   if (!key || key.length > 64 || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) return pendingManual()
   scores[key] = score
  }
  if (!Array.isArray(value.observations) || value.observations.some(item => typeof item !== 'string')) return pendingManual()
  return { status: 'evaluated', source: value.source, scores, observations: [...value.observations] }
 } catch {
  return pendingManual()
 }
}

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

function transaction(db, fn) {
 db.exec('BEGIN IMMEDIATE')
 try {
  const result = fn()
  db.exec('COMMIT')
  return result
 } catch (error) {
  try { db.exec('ROLLBACK') } catch {}
  throw error
 }
}

 export function openLedger({ file, now = Date.now } = {}) {
 const resolved = path.resolve(file)
 fs.mkdirSync(path.dirname(resolved), { recursive: true })

 function connect() {
  const db = new DatabaseSync(resolved)
  db.exec('PRAGMA busy_timeout=8000')
  db.exec('PRAGMA foreign_keys=ON')
  return db
 }

 function transact(fn) {
  const db = connect()
  try {
   return transaction(db, () => {
    recover(db)
    return fn(db)
   })
  } finally {
   db.close()
  }
 }

 function stamp() {
  let value
  try { value = Number(now()) } catch { value = Number.NaN }
  return Number.isFinite(value) ? Math.trunc(value) : Date.now()
 }

 {
  const db = connect()
  try {
   db.exec('PRAGMA journal_mode=WAL')
   const version = db.prepare('PRAGMA user_version').get().user_version
   if (version > SCHEMA_VERSION) throw new Error('Ledger schema is newer than this build')
   if (version !== SCHEMA_VERSION) {
    transaction(db, () => {
     db.exec(schema)
     db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
    })
   }
  } finally {
   db.close()
  }
 }

 const owner = `${process.pid}:${randomUUID()}`
 ACTIVE_OWNERS.add(owner)
 let active = true

 function event(db, experimentId, kind, detail = {}) {
  db.prepare('INSERT INTO events(experiment_id,at,kind,detail) VALUES(?,?,?,?)')
   .run(experimentId, stamp(), kind, JSON.stringify(detail))
 }

 function rowFor(db, id, project) {
  return db.prepare('SELECT * FROM experiments WHERE id=? AND project=?').get(id, project) || null
 }

 function buildExperiment(db, row) {
  const steps = db.prepare('SELECT * FROM steps WHERE experiment_id=? ORDER BY idx').all(row.id).map(step => ({
   index: step.idx,
   seed: JSON.parse(step.seed),
   weight: JSON.parse(step.weight),
   status: step.status,
   reason: step.reason,
   imageId: step.image_id ?? null,
   jobId: step.job_id ?? null,
   assessment: parseStoredAssessment(step.assessment),
   requestId: step.request_id,
   reserved: { seconds: cleanNumber(step.seconds_reserved), bytes: cleanNumber(step.bytes_reserved) },
   actual: step.seconds_actual === null ? null : { seconds: cleanNumber(step.seconds_actual), bytes: cleanNumber(step.bytes_actual) }
   ,attempt: step.attempt,startedAt: step.started_at,finishedAt: step.finished_at
  }))
  return {
   id: row.id,
   project: row.project,
   requestId: row.request_id,
   hypothesis: row.hypothesis,
   status: row.status,
   reason: row.reason,
   workflow: row.workflow,
   hash: row.template_hash,
   prompt: row.prompt,
   baseId: row.base_id,
   loraId: row.lora_id,
   weights: JSON.parse(row.weights),
   seeds: JSON.parse(row.seeds),
   budget: { maxImages: row.max_images, maxSeconds: row.max_seconds, maxBytes: row.max_bytes },
   used: {
    images: row.used_images,
    seconds: cleanNumber(row.used_seconds),
    bytes: cleanNumber(row.used_bytes)
   },
   steps,
   total: steps.length,
   createdAt: row.created_at,
   updatedAt: row.updated_at
  }
 }

 function recover(db) {
  const checking = db.prepare("SELECT s.experiment_id,s.idx,s.owner,s.owner_pid,e.status FROM steps s JOIN experiments e ON e.id=s.experiment_id WHERE s.status='checking'").all()
  for (const step of checking) {
   if (ownerAlive(step.owner, step.owner_pid)) continue
   db.prepare("UPDATE steps SET status='pending',reason='restart_recovered',owner=NULL,owner_pid=NULL,started_at=NULL WHERE experiment_id=? AND idx=? AND status='checking'")
    .run(step.experiment_id, step.idx)
   if (['queued', 'running'].includes(step.status)) {
    db.prepare("UPDATE experiments SET reason='restart_recovered',updated_at=? WHERE id=?").run(stamp(), step.experiment_id)
   }
   event(db, step.experiment_id, 'restart_check_recovered', { index: step.idx })
  }
  const dispatching = db.prepare("SELECT experiment_id,idx,owner,owner_pid FROM steps WHERE status='dispatching'").all()
  for (const step of dispatching) {
   if (ownerAlive(step.owner, step.owner_pid)) continue
   db.prepare("UPDATE steps SET status='uncertain',reason='restart_unknown',owner=NULL,owner_pid=NULL,finished_at=? WHERE experiment_id=? AND idx=? AND status='dispatching'")
    .run(stamp(), step.experiment_id, step.idx)
   const row = db.prepare('SELECT status,cancel_requested FROM experiments WHERE id=?').get(step.experiment_id)
   if (row && !row.cancel_requested && row.status !== 'cancelled') {
    db.prepare("UPDATE experiments SET status='uncertain',reason='restart_unknown',updated_at=? WHERE id=?")
     .run(stamp(), step.experiment_id)
   }
   event(db, step.experiment_id, 'restart_dispatch_uncertain', { index: step.idx })
  }
 }

 try {
  transact(() => {})
 } catch (error) {
  ACTIVE_OWNERS.delete(owner)
  active = false
  throw error
 }

 function createExperiment(experiment, createdAt) {
  return transact(db => {
   const existing = db.prepare('SELECT id,fingerprint FROM experiments WHERE request_id=?').get(experiment.requestId)
   if (existing) {
    if (existing.fingerprint !== experiment.fingerprint) return { conflict: true }
    return { created: false, experiment: buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(existing.id)) }
   }
   db.prepare(`INSERT INTO experiments(
    id,request_id,fingerprint,project,hypothesis,status,reason,workflow,template_hash,prompt,base_id,lora_id,
    weights,seeds,max_images,max_seconds,max_bytes,used_images,used_seconds,used_bytes,pause_requested,cancel_requested,created_at,updated_at
   ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    experiment.id, experiment.requestId, experiment.fingerprint, experiment.project, experiment.hypothesis,
    'queued', 'queued', experiment.workflow, experiment.hash, experiment.prompt, experiment.baseId, experiment.loraId,
    JSON.stringify(experiment.weights), JSON.stringify(experiment.seeds),
    experiment.budget.maxImages, experiment.budget.maxSeconds, experiment.budget.maxBytes,
    0, 0, 0, 0, 0, createdAt, createdAt
   )
   const insertStep = db.prepare(`INSERT INTO steps(
    experiment_id,idx,seed,weight,status,reason,request_id,assessment
   ) VALUES(?,?,?,?,?,?,?,?)`)
   for (const step of experiment.steps) {
    insertStep.run(experiment.id, step.index, JSON.stringify(step.seed), JSON.stringify(step.weight), 'pending', '',
     step.requestId, JSON.stringify(pendingManual()))
   }
   event(db, experiment.id, 'enqueued', { total: experiment.steps.length })
   return { created: true, experiment: buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(experiment.id)) }
  })
 }

 function detail(project, id) {
  return transact(db => {
   const row = rowFor(db, id, project)
   return row ? buildExperiment(db, row) : null
  })
 }

 function list(project) {
  return transact(db => {
   const rows = project
    ? db.prepare('SELECT * FROM experiments WHERE project=? ORDER BY created_at DESC,rowid DESC').all(project)
    : db.prepare('SELECT * FROM experiments ORDER BY created_at DESC,rowid DESC').all()
   return rows.map(row => {
    const counts = db.prepare("SELECT count(*) AS total,coalesce(sum(CASE WHEN status='completed' THEN 1 ELSE 0 END),0) AS completed FROM steps WHERE experiment_id=?").get(row.id)
    return {
     id: row.id,
     project: row.project,
     hypothesis: row.hypothesis,
     status: row.status,
     reason: row.reason,
     workflow: row.workflow,
     hash: row.template_hash,
     total: counts.total,
     completed: counts.completed,
     budget: { maxImages: row.max_images, maxSeconds: row.max_seconds, maxBytes: row.max_bytes },
     used: {
      images: row.used_images,
      seconds: cleanNumber(row.used_seconds),
      bytes: cleanNumber(row.used_bytes)
     },
     createdAt: row.created_at,
     updatedAt: row.updated_at
    }
   })
  })
 }

 function beginTick(project, id) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return { kind: 'missing' }
   if (!['queued', 'running'].includes(row.status)) {
    return { kind: 'blocked', experiment: buildExperiment(db, row) }
   }
   if (row.cancel_requested) return { kind: 'blocked', experiment: buildExperiment(db, row) }
   const step = db.prepare("SELECT * FROM steps WHERE experiment_id=? AND status!='completed' ORDER BY idx LIMIT 1").get(row.id)
   if (!step) {
    const at = stamp()
    db.prepare("UPDATE experiments SET status='completed',reason='completed',updated_at=? WHERE id=?").run(at, row.id)
    return { kind: 'blocked', experiment: buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id)) }
   }
   if (step.status === 'checking' || step.status === 'dispatching') {
    return { kind: 'busy', experiment: buildExperiment(db, row) }
   }
   if (step.status !== 'pending') {
    return { kind: 'blocked', experiment: buildExperiment(db, row) }
   }
   const attempt = step.attempt + 1
   const at = stamp()
   db.prepare("UPDATE steps SET status='checking',reason='',attempt=?,owner=?,owner_pid=?,started_at=?,finished_at=NULL WHERE experiment_id=? AND idx=?")
    .run(attempt, owner, process.pid, at, row.id, step.idx)
   db.prepare("UPDATE experiments SET status='running',reason='',updated_at=? WHERE id=?").run(at, row.id)
   event(db, row.id, 'tick_claimed', { index: step.idx, attempt })
   return {
    kind: 'claimed',
    index: step.idx,
    attempt,
    experiment: buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
   }
  })
 }

 function closeInflight(project, id, index, attempt) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   const step = db.prepare('SELECT * FROM steps WHERE experiment_id=? AND idx=?').get(row.id, index)
   if (!step || step.status !== 'dispatching' || step.attempt !== attempt || step.owner !== owner) {
    return buildExperiment(db, row)
   }
   const at = stamp()
   db.prepare("UPDATE steps SET status='uncertain',reason='restart_unknown',owner=NULL,owner_pid=NULL,finished_at=? WHERE experiment_id=? AND idx=?")
    .run(at, row.id, index)
   let status = row.status
   let reason = row.reason
   if (!row.cancel_requested && row.status !== 'cancelled') {
    status = 'uncertain'
    reason = 'restart_unknown'
   }
   db.prepare('UPDATE experiments SET status=?,reason=?,updated_at=? WHERE id=?').run(status, reason, at, row.id)
   event(db, row.id, 'close_dispatch_uncertain', { index })
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function abortInspect(project, id, index, attempt, reason) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   const step = db.prepare('SELECT * FROM steps WHERE experiment_id=? AND idx=?').get(row.id, index)
   if (step && step.status === 'checking' && step.attempt === attempt && step.owner === owner) {
    if (row.cancel_requested || row.status === 'cancelled') return buildExperiment(db, row)
    const at = stamp()
    db.prepare("UPDATE steps SET status='pending',reason=?,owner=NULL,owner_pid=NULL,started_at=NULL WHERE experiment_id=? AND idx=?")
     .run(reason, row.id, index)
    db.prepare("UPDATE experiments SET status='paused',reason=?,updated_at=? WHERE id=?").run(reason, at, row.id)
    event(db, row.id, 'tick_paused', { index, reason })
   }
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function reserve(project, id, index, attempt, estimate) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return { ok: false, missing: true }
   const step = db.prepare('SELECT * FROM steps WHERE experiment_id=? AND idx=?').get(row.id, index)
   if (!step || step.status !== 'checking' || step.attempt !== attempt || step.owner !== owner
    || row.status !== 'running' || row.pause_requested || row.cancel_requested) {
    return { ok: false, experiment: buildExperiment(db, row) }
   }
   const at = stamp()
   const insufficient = !estimate || !Number.isFinite(estimate.seconds) || !Number.isFinite(estimate.bytes)
    || estimate.seconds <= 0 || estimate.bytes <= 0
    || row.used_images + 1 > row.max_images
    || row.used_seconds + estimate.seconds > row.max_seconds + EPSILON
    || row.used_bytes + estimate.bytes > row.max_bytes + EPSILON
   if (insufficient) {
    db.prepare("UPDATE steps SET status='pending',reason='budget_exceeded',owner=NULL,owner_pid=NULL,started_at=NULL WHERE experiment_id=? AND idx=?")
     .run(row.id, index)
    db.prepare("UPDATE experiments SET status='failed',reason='budget_exceeded',updated_at=? WHERE id=?").run(at, row.id)
    event(db, row.id, 'budget_blocked', { index })
    return { ok: false, experiment: buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id)) }
   }
   db.prepare(`UPDATE steps SET status='dispatching',reason='',seconds_reserved=?,bytes_reserved=?,owner=?,owner_pid=?,started_at=? WHERE experiment_id=? AND idx=?`)
    .run(estimate.seconds, estimate.bytes, owner, process.pid, at, row.id, index)
   db.prepare('UPDATE experiments SET used_images=used_images+1,used_seconds=?,used_bytes=?,updated_at=? WHERE id=?')
    .run(cleanNumber(row.used_seconds + estimate.seconds), cleanNumber(row.used_bytes + estimate.bytes), at, row.id)
   event(db, row.id, 'reserved', { index, seconds: estimate.seconds, bytes: estimate.bytes })
   return { ok: true, experiment: buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id)) }
  })
 }

 function settleSuccess(project, id, index, attempt, result) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   const step = db.prepare('SELECT * FROM steps WHERE experiment_id=? AND idx=?').get(row.id, index)
   if (!step || step.status !== 'dispatching' || step.attempt !== attempt || step.owner !== owner) {
    return buildExperiment(db, row)
   }
   const at = stamp()
   const usedSeconds = cleanNumber(row.used_seconds - step.seconds_reserved + result.seconds)
   const usedBytes = cleanNumber(row.used_bytes - step.bytes_reserved + result.bytes)
   db.prepare('UPDATE experiments SET used_seconds=?,used_bytes=?,updated_at=? WHERE id=?')
    .run(usedSeconds, usedBytes, at, row.id)
   db.prepare(`UPDATE steps SET status='completed',reason='',image_id=?,job_id=?,assessment=?,seconds_actual=?,bytes_actual=?,owner=NULL,owner_pid=NULL,finished_at=? WHERE experiment_id=? AND idx=?`)
    .run(result.imageId, result.jobId, JSON.stringify(result.assessment), result.seconds, result.bytes, at, row.id, index)
   const remaining = db.prepare("SELECT count(*) AS count FROM steps WHERE experiment_id=? AND status!='completed'").get(row.id).count
   const totalOverrun = usedSeconds > row.max_seconds + EPSILON || usedBytes > row.max_bytes + EPSILON
    || row.used_images > row.max_images
   let status
   let reason
   if (row.cancel_requested || row.status === 'cancelled') {
    status = 'cancelled'; reason = 'cancel_requested'
   } else if (totalOverrun) {
    status = 'failed'; reason = 'budget_exceeded'
   } else if (remaining === 0) {
    status = 'completed'; reason = 'completed'
   } else if (row.pause_requested || row.status === 'paused') {
    status = 'paused'; reason = 'pause_requested'
   } else {
    status = 'running'; reason = ''
   }
   db.prepare('UPDATE experiments SET status=?,reason=?,updated_at=? WHERE id=?').run(status, reason, at, row.id)
   event(db, row.id, 'settled', {
    index, status, reason, seconds: result.seconds, bytes: result.bytes,
    reservedSeconds: step.seconds_reserved, reservedBytes: step.bytes_reserved
   })
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function settleUnresolved(project, id, index, attempt, status, reason) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   const step = db.prepare('SELECT * FROM steps WHERE experiment_id=? AND idx=?').get(row.id, index)
   if (!step || step.status !== 'dispatching' || step.attempt !== attempt || step.owner !== owner) {
    return buildExperiment(db, row)
   }
   const at = stamp()
   db.prepare('UPDATE steps SET status=?,reason=?,owner=NULL,owner_pid=NULL,finished_at=? WHERE experiment_id=? AND idx=?')
    .run(status, reason, at, row.id, index)
   let nextStatus
   let nextReason
   if (row.cancel_requested || row.status === 'cancelled') {
    nextStatus = 'cancelled'; nextReason = 'cancel_requested'
   } else if (status === 'failed') {
    nextStatus = 'failed'; nextReason = 'dispatch_failed'
   } else {
    nextStatus = 'uncertain'; nextReason = reason
   }
   db.prepare('UPDATE experiments SET status=?,reason=?,updated_at=? WHERE id=?').run(nextStatus, nextReason, at, row.id)
   event(db, row.id, 'dispatch_unresolved', { index, status, reason })
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function pause(project, id) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   if (['queued', 'running'].includes(row.status)) {
    const at = stamp()
    db.prepare('UPDATE experiments SET status=\'paused\',reason=\'pause_requested\',pause_requested=1,updated_at=? WHERE id=?').run(at, row.id)
    db.prepare("UPDATE steps SET status='pending',reason='pause_requested',owner=NULL,owner_pid=NULL,started_at=NULL WHERE experiment_id=? AND status='checking'").run(row.id)
    event(db, row.id, 'paused', {})
   }
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function resume(project, id) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   if (row.status === 'paused' && !row.cancel_requested) {
    const at = stamp()
    db.prepare("UPDATE experiments SET status='running',reason='',pause_requested=0,updated_at=? WHERE id=?").run(at, row.id)
    event(db, row.id, 'resumed', {})
   }
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function cancel(project, id) {
  return transact(db => {
   const row = rowFor(db, id, project)
   if (!row) return null
   if (['queued', 'running', 'paused'].includes(row.status)) {
    const at = stamp()
    db.prepare("UPDATE experiments SET status='cancelled',reason='cancel_requested',cancel_requested=1,updated_at=? WHERE id=?").run(at, row.id)
    db.prepare("UPDATE steps SET status='cancelled',reason='cancel_requested',owner=NULL,owner_pid=NULL,started_at=NULL WHERE experiment_id=? AND status IN ('pending','checking')").run(row.id)
    event(db, row.id, 'cancelled', {})
   }
   return buildExperiment(db, db.prepare('SELECT * FROM experiments WHERE id=?').get(row.id))
  })
 }

 function close() {
  if (!active) return
  active = false
  ACTIVE_OWNERS.delete(owner)
  try { transact(db => recover(db)) } catch {}
 }

 return {
  owner,
  createExperiment,
  detail,
  list,
  beginTick,
  closeInflight,
  abortInspect,
  reserve,
  settleSuccess,
  settleUnresolved,
  pause,
  resume,
  cancel,
  close
 }
}
