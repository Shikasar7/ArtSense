import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { scoreRecipe } from './registry.mjs'
import {
  explainPreferences, feedbackRelevance, normalizeCategory, normalizeDimensions,
  parseStoredDimensions, preferenceBoost, scorePreferences,
} from './p3-preference.mjs'

export function projectName(value = 'studio') {
  if (typeof value !== 'string' || !value.trim() || value.length > 96 || /[\x00-\x1f]/.test(value)) throw Error('项目标识无效')
  return value.trim().normalize('NFC')
}
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const SCHEMA_VERSION = 2
const SCOPES = ['task', 'project', 'category', 'global']
const VERDICTS = ['read', 'undo', 'kept', 'adopted', 'rejected']
const RECOMMENDABLE = ['adopted', 'kept', 'rejected']
const schema = `
CREATE TABLE IF NOT EXISTS recipe_archive(
 source TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(source,id));
CREATE TABLE IF NOT EXISTS history(
 source TEXT,sourceId TEXT,project TEXT NOT NULL,digest TEXT,payload TEXT NOT NULL,
 PRIMARY KEY(source,sourceId));
CREATE INDEX IF NOT EXISTS history_project ON history(project);
CREATE INDEX IF NOT EXISTS history_digest ON history(digest);
CREATE TABLE IF NOT EXISTS reviews(
 rev INTEGER PRIMARY KEY, imageId TEXT NOT NULL,project TEXT NOT NULL,
 scope TEXT NOT NULL,verdict TEXT NOT NULL,note TEXT NOT NULL,at INTEGER NOT NULL,
 category TEXT NOT NULL DEFAULT '', dimensions TEXT NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS by_image ON reviews(imageId,rev);
CREATE TABLE IF NOT EXISTS plans(
 id TEXT PRIMARY KEY,session TEXT,expires INTEGER,payload TEXT NOT NULL);
`

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name))
}

function migrate(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (version > SCHEMA_VERSION) throw Error('记忆库版本较新，请更新 Studio')
  // A v1 database is expected to contain the original P1 tables. Only an
  // empty/new database may create them from scratch. Do not silently replace
  // a damaged v1 database with an empty schema.
  const priorColumns = (() => {
    try { return columns(db, 'reviews') } catch { return null }
  })()
  if (version === 1 || (version === 0 && priorColumns?.size)) {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name))
    for (const table of ['recipe_archive', 'history', 'reviews', 'plans']) {
      if (!tables.has(table)) throw Error(`记忆库缺少旧表 ${table}`)
    }
  }
  db.exec(schema)
  const existing = columns(db, 'reviews')
  if (!existing.has('category')) db.exec("ALTER TABLE reviews ADD COLUMN category TEXT NOT NULL DEFAULT ''")
  if (!existing.has('dimensions')) db.exec("ALTER TABLE reviews ADD COLUMN dimensions TEXT NOT NULL DEFAULT '{}'")
  if (db.prepare('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
}

function rowFeedback(row) {
  if (!row) return null
  return { ...row, category: safeStoredCategory(row.category), dimensions: parseStoredDimensions(row.dimensions) }
}

function safeStoredCategory(value) {
  try { return normalizeCategory(value) } catch { return '' }
}

export function openMemory(root) {
  const file = path.join(root, 'studio.sqlite')
  function dbRun(fn, write = false) {
    const db = new DatabaseSync(file)
    let begun = false
    try {
      db.exec('PRAGMA busy_timeout=3000')
      if (write) { db.exec('BEGIN IMMEDIATE'); begun = true }
      const result = fn(db)
      if (write) { db.exec('COMMIT'); begun = false }
      return result
    } catch (error) {
      if (begun) { try { db.exec('ROLLBACK') } catch {} }
      throw error
    } finally {
      db.close()
    }
  }
  dbRun(migrate, true)

  function ingest(rows, recipes = []) {
    return dbRun(db => {
      const get = db.prepare('SELECT payload FROM history WHERE source=? AND sourceId=?')
      const insert = db.prepare('INSERT INTO history VALUES(?,?,?,?,?)')
      const counts = {}
      const archives = { inserted: 0, unchanged: 0, conflict: 0 }
      const readRecipe = db.prepare('SELECT payload FROM recipe_archive WHERE source=? AND id=?')
      const insertRecipe = db.prepare('INSERT INTO recipe_archive VALUES(?,?,?)')
      for (const { source, recipe } of recipes) {
        const raw = JSON.stringify(recipe)
        const old = readRecipe.get(source, recipe.id)
        if (old) archives[old.payload === raw ? 'unchanged' : 'conflict']++
        else { insertRecipe.run(source, recipe.id, raw); archives.inserted++ }
      }
      for (const row of rows) {
        if (!['sop', 'community', 'studio'].includes(row.source) || !row.sourceId) throw Error('历史记录缺少来源标识')
        const stats = counts[row.source] ??= { inserted: 0, unchanged: 0, conflict: 0 }
        const prev = get.get(row.source, String(row.sourceId))
        const data = JSON.stringify(row)
        if (prev) { stats[prev.payload === data ? 'unchanged' : 'conflict']++; continue }
        insert.run(row.source, String(row.sourceId), projectName(row.project), row.digest || null, data)
        stats.inserted++
      }
      return {
        counts, archives,
        ...db.prepare("SELECT count(*) AS records,count(DISTINCT nullif(digest,'')) AS digests FROM history").get(),
        integrity: db.prepare('PRAGMA quick_check').get().quick_check,
      }
    }, true)
  }

  const last = (db, imageId) => rowFeedback(db.prepare('SELECT * FROM reviews WHERE imageId=? ORDER BY rev DESC LIMIT 1').get(imageId))

  function review({ imageId, project, scope = 'project', verdict, note = '', category, dimensions } = {}, commit) {
    project = projectName(project)
    if (typeof imageId !== 'string' || !imageId) throw Error('缺少作品编号')
    if (!SCOPES.includes(scope) || typeof note !== 'string' || note.length > 800) throw Error('请核对反馈范围，原因最多 800 字')
    if (!VERDICTS.includes(verdict)) throw Error('反馈类型无效')
    let nextCategory = ''
    const explicitCategory = category !== undefined
    let nextDimensions = {}
    if (verdict !== 'read' && verdict !== 'undo') {
      nextCategory = normalizeCategory(category)
      if (scope === 'category' && !nextCategory) throw Error('类别范围必须明确类别')
      nextDimensions = normalizeDimensions(dimensions)
    }
    return dbRun(db => {
      const old = last(db, imageId)
      if (old && old.project !== project) {
        if (verdict === 'read') return { feedback: null }
        throw Error('该作品不属于此项目')
      }
      if (verdict !== 'read') {
        const savedNote = verdict === 'undo' ? '' : note.trim()
        // A later review that does not mention category keeps the work's
        // recorded classification. Passing an explicit empty category clears it.
        const savedCategory = explicitCategory ? nextCategory : old?.category || ''
        db.prepare('INSERT INTO reviews(imageId,project,scope,verdict,note,at,category,dimensions) VALUES(?,?,?,?,?,?,?,?)')
          .run(imageId, project, scope, verdict, savedNote, Date.now(), savedCategory, JSON.stringify(nextDimensions))
        commit?.(verdict === 'undo' ? 'pending' : verdict)
      }
      const current = last(db, imageId)
      // A different project's read gets no feedback, even though a write is
      // explicitly rejected as cross-project modification.
      if (verdict === 'read' && old && old.project !== project) return { feedback: null }
      return { feedback: current && current.verdict !== 'undo' ? current : null }
    }, verdict !== 'read')
  }

  function recall({ project, prompt, category = '' }, jobs) {
    const requestedCategory = normalizeCategory(category)
    const active = new Map()
    const hits = []
    dbRun(db => {
      for (const row of db.prepare('SELECT * FROM reviews WHERE rev IN (SELECT max(rev) FROM reviews GROUP BY imageId)').all()) {
        active.set(row.imageId, rowFeedback(row))
      }
      const known = new Set()
      const push = (base, saved, inherited = null) => {
        const feedback = saved ?? inherited
        const verdict = feedback.verdict
        if (!RECOMMENDABLE.includes(verdict)) return
        const scope = feedback.scope || 'project'
        if (!SCOPES.includes(scope) || scope === 'task') return
        const rowProject = base.project || 'studio'
        const ownerProject = saved?.project || rowProject
        if (scope !== 'global' && scope !== 'category' && ownerProject !== project) return
        if (scope === 'category' && !feedback.category) return
        if (scope === 'category' && requestedCategory && feedback.category !== requestedCategory) return
        const note = String(feedback.note || '').slice(0, 800)
        const sourceCategory = safeStoredCategory(feedback.category)
        const sourceDimensions = normalizeDimensions(feedback.dimensions || {})
        const hasSourceTask = typeof base.prompt === 'string' && base.prompt.trim() !== ''
        let relevance = feedbackRelevance(
          prompt, typeof base.prompt === 'string' ? base.prompt : '', note,
          { category: sourceCategory, requestedCategory, scope },
        )
        if (scope === 'category' && !requestedCategory) relevance = 0
        // A deliberately global or same-category review with no available
        // original task remains visible only through that explicit scope.
        if (!hasSourceTask && (scope === 'global' || scope === 'category' && sourceCategory === requestedCategory)) relevance = Math.max(relevance, 0.75)
        if (!relevance) return
        hits.push({
          source: base.source || 'studio', imageId: base.imageId, workflow: base.workflow || '',
          recipe: base.recipe || '', cautions: Array.isArray(base.cautions) ? base.cautions : [],
          verdict, note, scope, relevance: Math.round(relevance * 1e6) / 1e6,
          rev: saved?.rev || 0, category: sourceCategory, dimensions: sourceDimensions,
          taskKey: base.taskKey || `${ownerProject}\0${base.imageId}`,
        })
      }

      for (const job of jobs || []) {
        for (const artifact of job.images || []) {
          known.add(artifact.image_id)
          const latest = active.get(artifact.image_id)
          const base = {
            source: 'studio', imageId: artifact.image_id, project: job.project || 'studio',
            workflow: job.template, prompt: job.prompt, recipe: job.recipe,
            taskKey: job.id ? `job:${job.id}` : job.requestId ? `request:${job.requestId}` : `job-image:${artifact.image_id}`,
          }
          if (latest) {
            if (latest.verdict !== 'undo') push(base, latest)
          } else if (artifact.selected) {
            // Implicit selection is task-local and never becomes a long-term
            // recommendation. Only an explicit non-task review opts in.
            push(base, { verdict: 'adopted', project: project, scope: 'task', note: '', category: '', dimensions: {} })
          }
        }
      }

      for (const { payload } of db.prepare('SELECT payload FROM history').all()) {
        let row
        try { row = JSON.parse(payload) } catch { continue }
        if (!row || typeof row !== 'object' || row.requiresCheck || row.available === false) continue
        const imageId = row.imageId
        if (row.source === 'studio' && imageId && known.has(imageId)) continue
        if (row.source === 'sop' && row.recipe) {
          const saved = db.prepare('SELECT payload FROM recipe_archive WHERE source=? AND id=?').get('sop', row.recipe)
          if (saved) row.cautions = (JSON.parse(saved.payload).pitfalls || []).slice(0, 2).map(item => String(item).slice(0, 180))
        }
        const latest = imageId ? active.get(imageId) : undefined
        if (latest && imageId) known.add(imageId)
        const base = {
          source: row.source, imageId, project: row.project || 'studio', workflow: row.workflow,
          prompt: row.prompt, recipe: row.recipe, cautions: row.cautions,
          taskKey: row.taskId ? `task:${row.taskId}` : row.jobId ? `job:${row.jobId}`
            : row.requestId ? `request:${row.requestId}` : row.batch_id ? `batch:${row.batch_id}`
              : row.sourceId ? `${row.source}:${row.sourceId}` : `image:${row.source}:${imageId}`,
        }
        if (latest) {
          if (latest.verdict !== 'undo') push(base, latest)
          continue
        }
        push(base, null, {
          verdict: row.verdict, scope: row.scope || 'project', note: row.note || '',
          category: row.category || '', dimensions: row.dimensions || {},
        })
      }

      for (const row of active.values()) {
        if (known.has(row.imageId) || row.verdict === 'undo') continue
        const owner = jobs?.find(job => job.id === row.taskId || job.requestId === row.taskId)
        push({
          source: 'studio', imageId: row.imageId, project: row.project,
          workflow: '', prompt: '', recipe: '',
          taskKey: owner?.id ? `job:${owner.id}` : `review:${row.project}:${row.imageId}`,
        }, row)
      }
    })
    return hits.sort((left, right) => right.relevance - left.relevance || right.rev - left.rev || String(left.imageId).localeCompare(String(right.imageId)))
  }

  function recommend({ project = 'studio', prompt, workflow, category, ignoreMemory = false }, jobs, entries, recipes) {
    project = projectName(project)
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 16000) throw Error('请填写创作需求')
    if (workflow !== undefined && typeof workflow !== 'string') throw Error('工作流标识无效')
    const normalizedCategory = normalizeCategory(category)
    const evidence = ignoreMemory ? [] : recall({ project, prompt, category: normalizedCategory }, jobs).slice(0, 12)
    const available = entries.filter(entry => entry.ready)
    const preferences = scorePreferences(evidence, available.map(entry => entry.id))
    const choices = available.map(entry => {
      const recipe = recipes.find(item => item.template_id === entry.id && item.status !== 'deprecated')
      const preference = preferences.summary.get(entry.id) || { preference: 0, layer: null }
      const boost = preferenceBoost(preference)
      return {
        workflow: entry.id, hash: entry.hash,
        score: (recipe ? scoreRecipe(recipe, prompt) : 0) + boost,
        boost, preference,
      }
    }).sort((left, right) => right.score - left.score
      || Number(right.workflow === 'k2基础-文生图') - Number(left.workflow === 'k2基础-文生图')
      || right.boost - left.boost
      || (left.workflow < right.workflow ? -1 : left.workflow > right.workflow ? 1 : 0))
    const chosen = workflow ? choices.find(choice => choice.workflow === workflow) : choices[0]
    if (!chosen) throw Error('未找到可用工作流，请检查模板')
    const explanation = explainPreferences(evidence, available.map(entry => entry.id), chosen.workflow, evidence)
    const prefix = workflow ? `保留指定工作流「${chosen.workflow}」，硬锁定优先于经验排序。` : '按可用配方关键词、相关反馈及分层个人偏好排序。'
    return {
      project, prompt, category: normalizedCategory, workflow: chosen.workflow, hash: chosen.hash,
      // taskKey groups repeated feedback about the same independent task while
      // scoring. It is an internal join key, not part of the public evidence.
      evidence: evidence.map(({ taskKey, ...item }) => item), reason: prefix + explanation.text,
      alternatives: choices.filter(choice => choice !== chosen).slice(0, 2).map(choice => choice.workflow),
    }
  }

  function issue(input, jobs, entries, recipes, extra = {}) {
    // A caller that already ranked this request passes that exact decision via
    // extra.decision. Reusing it keeps the template, category and evidence
    // pinned in one plan version.
    const { decision: chosen, ...fields } = extra
    const decision = chosen ?? recommend(input, jobs, entries, recipes)
    const payload = {
      ...decision, seed: input.seed, count: input.count ?? 1, ignoreMemory: !!input.ignoreMemory,
      ...fields, planId: randomUUID(), expires: Date.now() + 1800000,
    }
    return dbRun(db => {
      db.prepare('DELETE FROM plans WHERE expires<=?').run(Date.now())
      db.prepare('INSERT INTO plans VALUES(?,?,?,?)').run(payload.planId, input.session || 'ui', payload.expires, JSON.stringify(payload))
      return payload
    }, true)
  }

  function resolve(planId, session = 'ui') {
    const saved = dbRun(db => db.prepare('SELECT payload FROM plans WHERE id=? AND session=? AND expires>?').get(planId, session, Date.now()))
    if (!saved) throw Error('方案过期或会话不匹配，请重新规划')
    return JSON.parse(saved.payload)
  }

  function projects() {
    return dbRun(db => db.prepare('SELECT DISTINCT project FROM history ORDER BY project').all().map(row => row.project))
  }

  function historicalImage(imageId, project) {
    const event = dbRun(db => db.prepare("SELECT payload FROM history WHERE source='sop' AND sourceId=? AND project=?").get('sop:' + imageId, projectName(project)))
    if (!event) throw Error('未找到项目作品')
    const row = JSON.parse(event.payload)
    if (!row.available || row.requiresCheck || !row.digest) throw Error('原图待核对')
    return { path: row.path, hash: row.digest }
  }

  return { ingest, review, recommend, issue, resolve, projects, historicalImage }
}
