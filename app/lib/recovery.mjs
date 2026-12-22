import fs from 'node:fs'

const REQUEST_ID = /^[A-Za-z0-9_-]{8,128}$/
const INTERRUPTED = '上次服务中断，任务尚未完成；请核对 ComfyUI 队列与历史，勿重复提交'

function errorText(error) {
 return error instanceof Error ? error.message : String(error)
}

function queueIds(value) {
 if (!Array.isArray(value)) return []
 return value.flatMap(item => {
  if (typeof item === 'string') return [item]
  if (Array.isArray(item) && typeof item[1] === 'string') return [item[1]]
  if (item && typeof item === 'object' && typeof item.prompt_id === 'string') return [item.prompt_id]
  return []
 })
}

function queueState(queue, promptId) {
 const active = ['running', 'pending', 'queue_running', 'queue_pending'].some(key => queueIds(queue?.[key]).includes(promptId))
 return active ? 'active' : 'absent'
}

function historyState(entry) {
 if (entry === undefined || entry === null) return 'missing'
 const status = entry.status
 if (status?.status_str === 'error' || status?.status_str === 'failed') return 'failed'
 if (Array.isArray(status?.messages) && status.messages.some(item => {
  const kind = Array.isArray(item) ? item[0] : item?.type
  return typeof kind === 'string' && /^(execution_error|execution_interrupted)$/.test(kind)
 })) return 'failed'
 if (status?.completed === false) return 'incomplete'
 if (status?.completed === true || status?.status_str === 'success') return 'completed'
 if (entry.outputs && typeof entry.outputs === 'object' && Object.keys(entry.outputs).length > 0) return 'completed'
 return 'incomplete'
}

function inspectMetadata(rawPath, promptId) {
 if (typeof rawPath !== 'string' || rawPath.trim() === '') return {ok: false, reason: 'missing'}
 let stat
 try {
  stat = fs.statSync(rawPath)
 } catch {
  return {ok: false, reason: 'missing'}
 }
 if (!stat.isFile()) return {ok: false, reason: 'invalid'}
 let sidecar
 try {
  sidecar = JSON.parse(fs.readFileSync(rawPath, 'utf8'))
 } catch {
  return {ok: false, reason: 'invalid'}
 }
 if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) return {ok: false, reason: 'invalid'}
 const recorded = typeof sidecar.comfy?.promptId === 'string' ? sidecar.comfy.promptId : undefined
 if (typeof promptId === 'string' && recorded !== promptId) return {ok: false, reason: 'mismatch'}
 return {ok: true, path: rawPath}
}

function unavailableNote(j, reason) {
 const promptId = typeof j.current === 'string' && j.current.trim() ? j.current : ''
 const seed = j.submittingSeed !== undefined ? `种子 ${String(j.submittingSeed)} 的提交阶段` : ''
 if (promptId) {
  if (reason === 'failed') return `ComfyUI 历史显示该任务失败或中断（prompt ${promptId}）；已保留待核对信息，请人工核对输出目录与日志，勿重复提交`
  if (reason === 'incomplete') return `ComfyUI 队列或历史仍显示任务未完成（prompt ${promptId}）；请稍后再次核对，勿重复提交`
  if (reason === 'mismatch') return `metadataPath 不属于当前任务（prompt ${promptId}），已保留待登记信息；请人工核对输出目录后补登记，勿重复提交`
  if (reason === 'invalid') return `metadataPath 不是有效的登记文件（prompt ${promptId}），已保留待登记信息；请人工核对输出目录后补登记，勿重复提交`
  if (reason === 'completed') return `ComfyUI 历史已完成（prompt ${promptId}），但没有可用的 metadataPath；请到输出目录人工核对后补登记，勿重复提交`
  return `无法从 ComfyUI 队列或历史可靠确认该任务（prompt ${promptId}），也没有可用的 metadataPath；请人工核对输出目录后补登记，勿重复提交`
 }
 if (seed) return `上次任务停在${seed}，未保存可查询的 ComfyUI promptId；请到 ComfyUI 队列、历史和输出目录人工核对，勿重复提交`
 return '没有可查询的 ComfyUI promptId 或可信的 metadataPath；已保留待登记信息，请到 ComfyUI 队列、历史和输出目录人工核对，勿重复提交'
}

export function recoverJobs(jobs, save) {
 if (!Array.isArray(jobs)) throw new TypeError('jobs 必须是数组')
 if (typeof save !== 'function') throw new TypeError('save 必须是函数')
 const now = Date.now()
 let changed = false
 for (const j of jobs) {
  if (!j || typeof j !== 'object' || j.end) continue
  j.stage = '待核对'
  j.uncertain = true
  j.error = INTERRUPTED
  j.end = now
  changed = true
 }
 if (changed) save()
 return jobs
}

export async function reconcileJob(j, {client, save, record} = {}) {
 if (!j || typeof j !== 'object' || Array.isArray(j)) throw new TypeError('任务记录无效')
 if (typeof save !== 'function') throw new TypeError('save 必须是函数')
 if (j.uncertain !== true && typeof j.current !== 'string' && !j.metadataPath) return j

 const promptId = typeof j.current === 'string' && j.current.trim() !== '' ? j.current : undefined
 let queue
 let queueFailure
 let history
 let historyFailure
 if (promptId !== undefined) {
  if (typeof client?.queue === 'function') {
   try {
    queue = await client.queue()
   } catch (error) {
    queueFailure = error
   }
  } else {
   queueFailure = new Error('客户端没有 queue()')
  }
  if (typeof client?.history === 'function') {
   try {
    history = await client.history(promptId)
   } catch (error) {
    historyFailure = error
   }
  } else {
   historyFailure = new Error('客户端没有 history()')
  }
 }

 const finish = note => {
  j.stage = '待核对'
  j.uncertain = true
  j.error = note
  if (!Number.isFinite(j.end)) j.end = Date.now()
  save()
  return j
 }

 if (promptId !== undefined && (queueFailure || historyFailure)) {
  const detail = [queueFailure && `队列：${errorText(queueFailure)}`, historyFailure && `历史：${errorText(historyFailure)}`].filter(Boolean).join('；')
  return finish(`无法完成 ComfyUI 只读核对（${detail}）；已保留待登记信息，请稍后重试或人工核对，勿重复提交`)
 }
 if (promptId !== undefined && !queueFailure && queueState(queue, promptId) === 'active') {
  return finish(`ComfyUI 队列中仍有该任务（prompt ${promptId}）；请稍后再次核对，勿重复提交`)
 }

 const remoteState = promptId === undefined ? 'missing' : historyState(history)
 if (remoteState !== 'completed') return finish(unavailableNote(j, remoteState))

 const metadata = inspectMetadata(j.metadataPath, promptId)
 if (!metadata.ok) {
  let reason = metadata.reason
  if (reason === 'missing' && promptId !== undefined && !historyFailure && remoteState === 'completed') reason = 'completed'
  return finish(unavailableNote(j, reason))
 }

 if (typeof record !== 'function') return finish('缺少同步 record 登记器；metadataPath 已保留，请人工核对后补登记，勿重复提交')
 let registered
 try {
  registered = record(metadata.path)
 } catch (error) {
  return finish(`同步登记失败：${errorText(error)}；metadataPath 已保留，请人工核对后重试，勿重复提交`)
 }
 if (registered && typeof registered.then === 'function') {
  return finish('record 必须同步返回登记结果；metadataPath 已保留，请人工核对，勿重复提交')
 }
 const imageId = typeof registered?.image_id === 'string' ? registered.image_id.trim() : ''
 const batchId = typeof registered?.batch_id === 'string' ? registered.batch_id.trim() : ''
 if (registered?.ok === false || !imageId || !batchId) {
  return finish('同步 record 未返回可用的 image_id 与 batch_id；metadataPath 已保留，请人工核对，勿重复提交')
 }

 if (!Array.isArray(j.images)) j.images = []
 const seed = typeof registered.seed === 'number' && Number.isFinite(registered.seed) ? registered.seed : j.submittingSeed
 const added = !j.images.some(image => image?.image_id === imageId)
 if (added) j.images.push({batch_id: batchId, image_id: imageId, seed, selected: false, at: Date.now()})
 const expected = Number.isInteger(j.count) && j.count > 0 ? j.count : undefined
 if (expected !== undefined && j.images.length < expected) {
  delete j.current
  delete j.submittingSeed
  delete j.metadataPath
  delete j.progress
  j.uncertain = false
  j.stage = '未全部完成'
  j.error = `已补登记 ${j.images.length} / ${expected} 张；其余图片未提交，请人工核对后决定是否重新创建任务`
  if (!Number.isFinite(j.end)) j.end = Date.now()
  save()
  return j
 }
 delete j.progress
 delete j.current
 delete j.submittingSeed
 delete j.metadataPath
 j.uncertain = false
 j.stage = '待选片'
 delete j.error
 if (!Number.isFinite(j.end)) j.end = Date.now()
 save()
 return j
}

export function findRequest(jobs, requestId, fingerprint) {
 if (!Array.isArray(jobs)) throw new TypeError('jobs 必须是数组')
 if (requestId === undefined || requestId === null || requestId === '') return null
 let existing
 for (const j of jobs) {
  if (!j || typeof j !== 'object' || j.requestId !== requestId) continue
  if (j.fingerprint !== fingerprint) throw new Error('请求编号冲突：相同 requestId 的 fingerprint 不匹配，请为新参数使用新请求编号')
  existing ??= j
 }
 if (existing !== undefined) return existing
 if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
  throw new Error('requestId 格式无效：须为 8 至 128 位字母、数字、连字符或下划线')
 }
 return null
}
