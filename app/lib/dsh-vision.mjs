export const DSH_VISION_ROUTE = Object.freeze({
  provider: 'magpie',
  model: 'opendesign/deepseek-v4.1-flash-1214',
})

const ROUTE_KEYS = new Set(['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop'])

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRoute(route) {
  const candidate = route === undefined ? DSH_VISION_ROUTE : route
  if (!isRecord(candidate)) throw new TypeError('route 必须是对象')
  for (const key of Object.keys(candidate)) {
    if (!ROUTE_KEYS.has(key)) throw new TypeError(`route 包含不支持的字段：${key}`)
  }
  if (typeof candidate.provider !== 'string' || candidate.provider.trim() === '') {
    throw new TypeError('route.provider 必须是非空字符串')
  }
  if (typeof candidate.model !== 'string' || candidate.model.trim() === '') {
    throw new TypeError('route.model 必须是非空字符串')
  }
  const normalized = {
    provider: candidate.provider,
    model: candidate.model,
    reasoningEffort: candidate.reasoningEffort === undefined ? 'low' : candidate.reasoningEffort,
  }
  if (typeof normalized.reasoningEffort !== 'string' || normalized.reasoningEffort.trim() === '') {
    throw new TypeError('route.reasoningEffort 必须是非空字符串')
  }
  if (candidate.temperature !== undefined) {
    if (typeof candidate.temperature !== 'number' || !Number.isFinite(candidate.temperature)) {
      throw new TypeError('route.temperature 必须是有限数字')
    }
    normalized.temperature = candidate.temperature
  }
  if (candidate.maxTokens !== undefined) {
    if (!Number.isSafeInteger(candidate.maxTokens) || candidate.maxTokens <= 0) {
      throw new TypeError('route.maxTokens 必须是正整数')
    }
    normalized.maxTokens = candidate.maxTokens
  }
  if (candidate.stop !== undefined) {
    if (!Array.isArray(candidate.stop) || candidate.stop.some(value => typeof value !== 'string')) {
      throw new TypeError('route.stop 必须是字符串数组')
    }
    normalized.stop = [...candidate.stop]
  }
  return Object.freeze(normalized)
}

function failureError(failure, fallbackMessage) {
  const message = isRecord(failure) && typeof failure.message === 'string' && failure.message
    ? failure.message
    : fallbackMessage
  const error = new Error(message)
  if (!isRecord(failure)) return error
  if (typeof failure.code === 'string' && failure.code) error.code = failure.code
  if (Number.isInteger(failure.status)) error.status = failure.status
  if (Number.isFinite(failure.providerRetryAfterMs)) error.providerRetryAfterMs = failure.providerRetryAfterMs
  if (typeof failure.requestId === 'string' && failure.requestId) error.requestId = failure.requestId
  return error
}

export function createDshVision({ ctx, sdk, route } = {}) {
  if (!isRecord(ctx)) throw new TypeError('ctx 必须是对象')
  if (!isRecord(sdk)) throw new TypeError('sdk 必须是 @deepseek-ai/dsh-llm 模块')
  const resolvedRoute = normalizeRoute(route)

  function inspect() {
    const missing = []
    let llm
    let attachments
    try {
      llm = ctx.llm
    } catch {
      llm = undefined
    }
    try {
      attachments = ctx.attachments
    } catch {
      attachments = undefined
    }
    if (typeof llm?.prepareCall !== 'function') missing.push('ctx.llm.prepareCall')
    if (typeof attachments?.saveImage !== 'function') missing.push('ctx.attachments.saveImage')
    if (typeof sdk.BlockAssembler !== 'function') missing.push('sdk.BlockAssembler')
    const details = {
      provider: resolvedRoute.provider,
      model: resolvedRoute.model,
      reasoningEffort: resolvedRoute.reasoningEffort,
    }
    if (missing.length > 0) {
      return {
        ready: false,
        ...details,
        reason: `DSH 视觉能力未就绪：缺少 ${missing.join('、')}`,
      }
    }
    return { ready: true, ...details }
  }

  function assertReady() {
    const state = inspect()
    if (!state.ready) throw new Error(state.reason)
  }

  async function evaluate(input) {
    if (!isRecord(input)) throw new TypeError('evaluate 参数必须是对象')
    const { png, prompt, signal } = input
    if (!(png instanceof Uint8Array) || png.byteLength === 0) {
      throw new TypeError('png 必须是非空 PNG 字节')
    }
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw new TypeError('prompt 必须是非空字符串')
    }
    if (signal !== undefined && (!isRecord(signal)
      || typeof signal.aborted !== 'boolean'
      || typeof signal.throwIfAborted !== 'function')) {
      throw new TypeError('signal 必须是 AbortSignal')
    }
    signal?.throwIfAborted()
    assertReady()

    let call
    try {
      call = await ctx.llm.prepareCall(resolvedRoute, signal)
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    }
    signal?.throwIfAborted()
    if (!isRecord(call) || typeof call.stream !== 'function' || !isRecord(call.config)) {
      throw new Error('ctx.llm.prepareCall 返回了无效调用')
    }
    if (call.config.provider !== resolvedRoute.provider || call.config.model !== resolvedRoute.model) {
      throw new Error('ctx.llm.prepareCall 返回的路由与请求不一致')
    }
    if (call.config.reasoningEffort !== resolvedRoute.reasoningEffort) {
      throw new Error('ctx.llm.prepareCall 返回的推理档与请求不一致')
    }
    if (call.inputModalities !== undefined
      && (!Array.isArray(call.inputModalities) || !call.inputModalities.includes('image'))) {
      throw new Error('DSH 路由未声明图片输入，拒绝回退为文本')
    }

    let attachment
    try {
      attachment = await ctx.attachments.saveImage({ data: png, mediaType: 'image/png' })
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    }
    signal?.throwIfAborted()
    if (!isRecord(attachment) || typeof attachment.attachmentId !== 'string' || attachment.attachmentId === '') {
      throw new Error('ctx.attachments.saveImage 未返回有效图片引用')
    }

    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image', attachment },
      ],
    }]
    const options = {
      ...call.config,
      messages,
      ...(signal === undefined ? {} : { signal }),
    }

    const assembler = new sdk.BlockAssembler()
    try {
      const stream = call.stream(options)
      if (!isRecord(stream) || typeof stream[Symbol.asyncIterator] !== 'function') {
        throw new Error('ctx.llm.prepareCall 未返回异步流')
      }
      for await (const chunk of stream) {
        signal?.throwIfAborted()
        assembler.push(chunk)
        signal?.throwIfAborted()
      }
    } catch (error) {
      signal?.throwIfAborted()
      throw error
    }
    signal?.throwIfAborted()

    const finish = assembler.finish
    if (finish.kind === 'aborted') {
      signal?.throwIfAborted()
      throw failureError(finish.failure, 'DSH 视觉调用已取消')
    }
    if (finish.kind === 'error') {
      throw failureError(finish.failure, 'DSH 视觉调用失败')
    }
    if (finish.kind !== 'stop') {
      const error = new Error(finish.kind === 'max-tokens'
        ? 'DSH 视觉响应被截断'
        : 'DSH 视觉返回了不支持的工具调用')
      error.code = finish.kind === 'max-tokens' ? 'MAX_TOKENS' : 'UNEXPECTED_FINISH'
      throw error
    }
    return assembler.blocks()
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('')
  }

  async function assist({route,prompt,images=[]}){
    const requested=normalizeRoute(route)
    const signal=AbortSignal.timeout(120000)
    const call=await ctx.llm.prepareCall(requested,signal)
    if(call?.config?.model!==requested.model||call.config.provider!==requested.provider)throw Error('模型路由不一致')
    if(images.length&&call.inputModalities&&!call.inputModalities.includes('image'))throw Error('不支持图片')
    const content=[{type:'text',text:prompt}]
    for(const {bytes,mime} of images){
      if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>20*1024*1024||!['image/png','image/jpeg','image/webp'].includes(mime))throw Error('图片无效')
      const attachment=await ctx.attachments.saveImage({data:bytes,mediaType:mime})
      if(!attachment?.attachmentId)throw Error('附件保存失败')
      content.push({type:'image',attachment})
    }
    const assembler=new sdk.BlockAssembler()
    for await(const chunk of call.stream({...call.config,messages:[{role:'user',content}],signal})){
      signal.throwIfAborted()
      assembler.push(chunk)
    }
    if(assembler.finish?.kind!=='stop')throw Error('未获得完整响应')
    const text=assembler.blocks().filter(x=>x.type==='text').map(x=>x.text).join('')
    if(!text.trim()||text.length>96000)throw Error('响应无效')
    return text
  }
  return { inspect, evaluate, assist, withRoute: route=>createDshVision({ctx,sdk,route}) }
}
