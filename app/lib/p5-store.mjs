import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SHA256 = /^[0-9a-f]{64}$/
const CANDIDATE_FIELDS = ['id', 'name', 'site', 'architecture', 'license', 'bytes', 'compatible', 'version', 'sha256']

function processAlive(pid) {
 if (!Number.isInteger(pid) || pid <= 0) return false
 if (pid === process.pid) return true
 try {
  process.kill(pid, 0)
  return true
 } catch (error) {
  return error?.code === 'EPERM'
 }
}

function publicRecord(row) {
 return row ? {
  id: row.candidate_id,
  name: row.name,
  site: row.site,
  architecture: row.architecture,
  license: row.license,
  bytes: row.bytes,
  compatible: row.compatible === 1,
  version: row.version,
  sha256: row.sha256
 } : null
}

function publicCandidate(value) {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return null
 const result = {}
 for (const key of CANDIDATE_FIELDS) result[key] = value[key]
 return result
}

function checkedBytes(value) {
 if (typeof value === 'bigint') {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
  if (value < 0n) return 0
  return Number(value)
 }
 return Number.isFinite(value) && value > 0 ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER) : 0
}

export function openStore({ root, now = Date.now, isProcessAlive = processAlive } = {}) {
 if (typeof root !== 'string' || !root.trim() || root.includes('\0')) throw Error('发现存储目录无效')
 if (typeof now !== 'function' || typeof isProcessAlive !== 'function') throw Error('发现存储配置无效')
 const directory = path.resolve(root)
 try {
  fs.mkdirSync(directory, { recursive: true })
 } catch {
  throw Error('发现存储目录不可用')
 }
 const file = path.join(directory, 'p5-discovery.sqlite')
 let db
 try {
  db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=8000')
  let journalMode = null
  try { journalMode = db.prepare('PRAGMA journal_mode').get()?.journal_mode } catch {}
  if (String(journalMode || '').toLowerCase() !== 'wal') db.exec('PRAGMA journal_mode=WAL')
  db.exec('PRAGMA synchronous=FULL')
  const known = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('candidates','installed','reservations','experiments','audit')").get()
  if (Number(known?.n) < 5) db.exec(`
   CREATE TABLE IF NOT EXISTS candidates (
    site TEXT NOT NULL,
    id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (site, id)
   );
   CREATE TABLE IF NOT EXISTS installed (
    project TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    site TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    architecture TEXT NOT NULL,
    license TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    version TEXT,
    compatible INTEGER NOT NULL,
    installed_at INTEGER NOT NULL,
    PRIMARY KEY (project, sha256),
    UNIQUE (project, site, candidate_id)
   );
   CREATE TABLE IF NOT EXISTS reservations (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    site TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    files INTEGER NOT NULL DEFAULT 1,
    owner_pid INTEGER NOT NULL,
    created_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS experiments (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    candidate_id TEXT NOT NULL,
    site TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
   );
   CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    project TEXT NOT NULL,
    grant_id TEXT,
    action TEXT NOT NULL,
    site TEXT,
    candidate_id TEXT,
    code TEXT NOT NULL,
    bytes INTEGER
   );
  `)
 } catch {
  try { db?.close() } catch {}
  throw Error('发现存储不可用')
 }
 let closed = false

 function assertOpen() {
  if (closed) throw Error('发现存储已关闭')
 }

 function stamp() {
  try {
   const value = Number(now())
   return Number.isFinite(value) ? Math.trunc(value) : 0
  } catch {
   return 0
  }
 }

 function transact(work) {
  assertOpen()
  db.exec('BEGIN IMMEDIATE')
  let active = true
  try {
   const value = work()
   db.exec('COMMIT')
   active = false
   return value
  } catch (error) {
   if (active) try { db.exec('ROLLBACK') } catch {}
   throw error
  }
 }

 function cleanupDead() {
  const rows = db.prepare('SELECT id, owner_pid FROM reservations').all()
  if (!rows.length) return
  const remove = db.prepare('DELETE FROM reservations WHERE id=?')
  for (const row of rows) {
   let alive = true
   try { alive = isProcessAlive(row.owner_pid) === true } catch { alive = true }
   if (!alive) remove.run(row.id)
  }
 }

 function freeBytes() {
  try {
   const stats = fs.statfsSync(directory, { bigint: true })
   return checkedBytes(stats.bavail * stats.bsize)
  } catch {
   return null
  }
 }

 function putCandidate(candidate) {
  assertOpen()
  const value = publicCandidate(candidate)
  if (!value) throw Error('候选无效')
  db.prepare(`
   INSERT INTO candidates(site, id, data_json, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(site, id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at
  `).run(value.site, value.id, JSON.stringify(value), stamp())
 }

 function candidatesById(id) {
  assertOpen()
  const rows = db.prepare('SELECT data_json FROM candidates WHERE id=? ORDER BY site').all(id)
  const result = []
  for (const row of rows) {
   try { result.push(JSON.parse(row.data_json)) } catch {}
  }
  return result
 }

 function listInstalled(project) {
  assertOpen()
  return db.prepare('SELECT * FROM installed WHERE project=? ORDER BY installed_at, sha256').all(project).map(publicRecord)
 }

 function findInstalled(project, candidateId, site) {
  assertOpen()
  const row = site === undefined
   ? db.prepare('SELECT * FROM installed WHERE project=? AND candidate_id=? ORDER BY installed_at LIMIT 1').get(project, candidateId)
   : db.prepare('SELECT * FROM installed WHERE project=? AND site=? AND candidate_id=?').get(project, site, candidateId)
  return publicRecord(row)
 }

 function reserveDownload({ project, grantId, candidate, maxFiles, maxBytes, maxFileBytes, minFreeBytes }) {
  return transact(() => {
   cleanupDead()
   const existingSha = db.prepare('SELECT * FROM installed WHERE project=? AND sha256=?').get(project, candidate.sha256)
   if (existingSha) return { ok: true, dedup: true, installed: publicRecord(existingSha) }
   const existingId = db.prepare('SELECT * FROM installed WHERE project=? AND site=? AND candidate_id=?').get(project, candidate.site, candidate.id)
   if (existingId) return { ok: false, code: 'candidate_changed' }
   if (candidate.bytes > maxFileBytes) return { ok: false, code: 'file_too_large' }
   const ownInstalled = db.prepare('SELECT count(*) AS files, COALESCE(sum(bytes),0) AS bytes FROM installed WHERE project=? AND grant_id=?').get(project, grantId)
   const ownReserved = db.prepare('SELECT COALESCE(sum(files),0) AS files, COALESCE(sum(bytes),0) AS bytes FROM reservations WHERE project=? AND grant_id=?').get(project, grantId)
   const filesUsed = Number(ownInstalled.files) + Number(ownReserved.files)
   const bytesUsed = Number(ownInstalled.bytes) + Number(ownReserved.bytes)
   if (filesUsed + 1 > maxFiles) return { ok: false, code: 'limit_files' }
   if (bytesUsed + candidate.bytes > maxBytes) return { ok: false, code: 'limit_bytes' }
   const allReserved = Number(db.prepare('SELECT COALESCE(sum(bytes),0) AS bytes FROM reservations').get().bytes)
   const free = freeBytes()
   if (free === null) return { ok: false, code: 'disk_unavailable' }
   if (free - allReserved - candidate.bytes < minFreeBytes) return { ok: false, code: 'disk_space' }
   const id = randomUUID()
   db.prepare(`
    INSERT INTO reservations(id, project, grant_id, sha256, candidate_id, site, bytes, files, owner_pid, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
   `).run(id, project, grantId, candidate.sha256, candidate.id, candidate.site, candidate.bytes, process.pid, stamp())
   return {
    ok: true,
    dedup: false,
    reservation: { id, project, grantId, sha256: candidate.sha256, candidateId: candidate.id, site: candidate.site, bytes: candidate.bytes }
   }
  })
 }

 function finalizeDownload({ id, candidate, limits }) {
  return transact(() => {
   cleanupDead()
   const reservation = db.prepare('SELECT * FROM reservations WHERE id=?').get(id)
   if (!reservation) return { ok: false, code: 'reservation_lost', reservationGone: true }
   const drop = () => db.prepare('DELETE FROM reservations WHERE id=?').run(id)
   const existingSha = db.prepare('SELECT * FROM installed WHERE project=? AND sha256=?').get(reservation.project, candidate.sha256)
   if (existingSha) {
    drop()
    return { ok: true, dedup: true, installed: publicRecord(existingSha) }
   }
   const existingId = db.prepare('SELECT * FROM installed WHERE project=? AND site=? AND candidate_id=?')
    .get(reservation.project, candidate.site, candidate.id)
   if (existingId) {
    drop()
    return { ok: false, code: 'candidate_changed', reservationGone: true }
   }
   if (candidate.bytes > limits.maxFileBytes) {
    drop()
    return { ok: false, code: 'file_too_large', reservationGone: true }
   }
   const ownInstalled = db.prepare('SELECT count(*) AS files, COALESCE(sum(bytes),0) AS bytes FROM installed WHERE project=? AND grant_id=?')
    .get(reservation.project, reservation.grant_id)
   const others = db.prepare('SELECT COALESCE(sum(files),0) AS files, COALESCE(sum(bytes),0) AS bytes FROM reservations WHERE project=? AND grant_id=? AND id<>?')
    .get(reservation.project, reservation.grant_id, id)
   const filesUsed = Number(ownInstalled.files) + Number(others.files)
   const bytesUsed = Number(ownInstalled.bytes) + Number(others.bytes)
   if (filesUsed + 1 > limits.maxFiles) {
    drop()
    return { ok: false, code: 'limit_files', reservationGone: true }
   }
   if (bytesUsed + candidate.bytes > limits.maxBytes) {
    drop()
    return { ok: false, code: 'limit_bytes', reservationGone: true }
   }
   const free = freeBytes()
   if (free === null) {
    drop()
    return { ok: false, code: 'disk_unavailable', reservationGone: true }
   }
   if (free < limits.minFreeBytes) {
    drop()
    return { ok: false, code: 'disk_space', reservationGone: true }
   }
   drop()
   db.prepare(`
    INSERT INTO installed(project, sha256, candidate_id, site, grant_id, name, architecture, license, bytes, version, compatible, installed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
   `).run(
    reservation.project, candidate.sha256, candidate.id, candidate.site, reservation.grant_id,
    candidate.name, candidate.architecture, candidate.license, candidate.bytes,
    candidate.version ?? null, candidate.compatible === true ? 1 : 0, stamp()
   )
   const row = db.prepare('SELECT * FROM installed WHERE project=? AND sha256=?').get(reservation.project, candidate.sha256)
   return { ok: true, dedup: false, installed: publicRecord(row) }
  })
 }

 function releaseDownload(id) {
  if (closed) return false
  return db.prepare('DELETE FROM reservations WHERE id=?').run(id).changes > 0
 }

 function hasAnyInstalledSha(sha256) {
  assertOpen()
  return !!db.prepare('SELECT 1 AS found FROM installed WHERE sha256=? LIMIT 1').get(sha256)
 }

 function reserveExperiment({ project, grantId, candidate, maxExperiments }) {
  return transact(() => {
   const row = db.prepare('SELECT count(*) AS used FROM experiments WHERE project=? AND grant_id=?').get(project, grantId)
   const used = Number(row.used)
   if (used >= maxExperiments) return { ok: false, code: 'limit_experiments' }
   const id = randomUUID()
   const at = stamp()
   db.prepare(`
    INSERT INTO experiments(id, project, grant_id, sha256, candidate_id, site, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
   `).run(id, project, grantId, candidate.sha256, candidate.id, candidate.site, at, at)
   return { ok: true, id, used: used + 1 }
  })
 }

 function abortExperiment(id) {
  if (closed) return false
  return db.prepare("DELETE FROM experiments WHERE id=? AND status='pending'").run(id).changes > 0
 }

 function settleExperiment(id, status) {
  if (closed) return false
  return db.prepare('UPDATE experiments SET status=?, updated_at=? WHERE id=?').run(status, stamp(), id).changes > 0
 }

 function appendAudit({ at, project, grantId = null, action, site = null, candidateId = null, code, bytes = null }) {
  assertOpen()
  db.prepare(`
   INSERT INTO audit(at, project, grant_id, action, site, candidate_id, code, bytes)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(at, project, grantId, action, site, candidateId, code, bytes)
 }

 function close() {
  if (closed) return { closed: true }
  closed = true
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
  try { db.close() } catch {}
  return { closed: true }
 }

 return {
  putCandidate,
  candidatesById,
  listInstalled,
  findInstalled,
  reserveDownload,
  finalizeDownload,
  releaseDownload,
  hasAnyInstalledSha,
  reserveExperiment,
  abortExperiment,
  settleExperiment,
  appendAudit,
  freeBytes,
  close
 }
}
