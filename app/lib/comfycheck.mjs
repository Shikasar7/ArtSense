import path from 'node:path';

const MODEL_FIELD_RE = /^(unet|diffusion_model|clip|vae|control_net|upscale_model|checkpoint|ckpt|lora|model|style_model|gligen)_name$/i;
const LORA_SLOT_RE = /^lora_name_(\d+)$/;

function uniqueBy(items, keyOf) {
  const seen = new Set();
  return items.filter((item) => { const key = keyOf(item); if (seen.has(key)) return false; seen.add(key); return true; });
}

/**
 * Compare an API graph with live ComfyUI /object_info.
 * Network failure is a soft skip (checked:false); missing classes/models is a hard failure (checked:true, ok:false).
 */
export async function verifyGraphOnComfy(graph, options = {}) {
  const baseUrl = String(options.baseUrl || options.comfyuiUrl || process.env.COMFYUI_URL || 'http://127.0.0.1:8188').trim().replace(/\/+$/, '') || 'http://127.0.0.1:8188';
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = Math.max(200, Number(options.timeoutMs) || 3000);
  const base = { checked: false, reachable: false, ok: false, missing_classes: [], missing_models: [], classes_checked: 0, models_checked: 0, warnings: [], url: baseUrl + '/object_info' };
  if (typeof fetchImpl !== 'function') return { ...base, warnings: ['当前运行环境没有 fetch，已跳过 ComfyUI 在线校验。'], error: 'fetch unavailable' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let info;
  try {
    const response = await fetchImpl(base.url, { signal: controller.signal });
    if (!response || response.ok === false) throw new Error('HTTP ' + (response?.status ?? 'unknown'));
    info = await response.json();
  } catch (error) {
    const message = error?.name === 'AbortError' ? `请求超时（${timeoutMs}ms）` : (error?.message || String(error));
    return { ...base, warnings: [`ComfyUI 在线校验不可用（${base.url}: ${message}）；已跳过模型/节点类硬校验。`], error: message };
  } finally {
    clearTimeout(timer);
  }
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    return { ...base, warnings: ['ComfyUI /object_info 响应格式异常；已跳过模型/节点类硬校验。'], error: 'invalid object_info response' };
  }
  const missingClasses = [];
  const missingModels = [];
  let classesChecked = 0;
  let modelsChecked = 0;
  for (const [nodeId, node] of Object.entries(graph || {})) {
    const classType = node?.class_type;
    if (typeof classType !== 'string' || !classType) continue;
    classesChecked += 1;
    const definition = info[classType];
    if (!definition) { missingClasses.push({ node_id: nodeId, class_type: classType }); continue; }
    const required = definition?.input?.required || {};
    const optional = definition?.input?.optional || {};
    const inputs = node?.inputs || {};
    const checkModelField = (field, value, kind) => {
      if (typeof value !== 'string' || !value || value === 'None') return;
      const spec = required[field] ?? optional[field];
      if (!spec) return;
      const optionsList = Array.isArray(spec[0]) ? spec[0] : null;
      if (!optionsList) return;
      modelsChecked += 1;
      if (!optionsList.includes(value)) missingModels.push({ node_id: nodeId, class_type: classType, field, name: value, kind, available_options: optionsList.length });
    };
    for (const [field, value] of Object.entries(inputs)) {
      const slot = LORA_SLOT_RE.exec(field);
      if (slot) {
        if (inputs['lora_switch_' + slot[1]] !== false) checkModelField(field, value, 'lora');
        continue;
      }
      if (field === 'lora_name') {
        if (inputs.lora_switch !== false) checkModelField(field, value, 'lora');
        continue;
      }
      if (MODEL_FIELD_RE.test(field)) checkModelField(field, value, 'model');
    }
  }
  const missing_classes = uniqueBy(missingClasses, (x) => x.node_id + '|' + x.class_type);
  const missing_models = uniqueBy(missingModels, (x) => x.node_id + '|' + x.field + '|' + x.name);
  return { ...base, checked: true, reachable: true, ok: missing_classes.length === 0 && missing_models.length === 0, missing_classes, missing_models, classes_checked: classesChecked, models_checked: modelsChecked, warnings: [] };
}

export function formatCompatibilityFailure(result) {
  const parts = [];
  if (result?.missing_classes?.length) parts.push('节点类缺失: ' + result.missing_classes.map((x) => `${x.class_type}（节点 ${x.node_id}）`).join('、'));
  if (result?.missing_models?.length) parts.push('模型不可用: ' + result.missing_models.map((x) => `${x.class_type}.${x.field}=${x.name}`).join('、'));
  return parts.join('；');
}
