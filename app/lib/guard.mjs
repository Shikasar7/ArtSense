// lib/guard.mjs — 提交前参数硬校验（v0.7）
// 依据本机手册/知识库已证实的教训，在 comfyui_run / comfyui_run_batch / comfyui_rerun
// 真正提交前拦截已知会毁图的参数组合。校验只看 vars（含模板默认值与 grid 展开），
// 不消耗预检票：模型修正参数后可用同一张票重试。

import fs from 'node:fs';
import path from 'node:path';

const FOUR_STEP_LORA = /4step/i;
const REALISM_SLIDER = /realismslider/i;
const REALISM_MAX = 1.0; // 手册：−1~+1 为甜点，正值明显压暗，+0.5 起步

function readSchemaVars(workbenchDir, templateId) {
  if (!workbenchDir || !templateId) return null;
  try {
    const file = path.join(workbenchDir, String(templateId) + '.schema.json');
    if (!fs.existsSync(file)) return null;
    const schema = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(schema?.vars) ? schema.vars : null;
  } catch { return null; }
}

function defaultsFromSchema(schemaVars) {
  const out = {};
  for (const v of schemaVars || []) {
    if (v && typeof v.name === 'string' && v.default !== undefined) out[v.name] = v.default;
  }
  return out;
}

function loraSlots(effective) {
  const slots = [];
  for (const key of Object.keys(effective)) {
    let m = /^lora(\d+)_name$/i.exec(key) || /^lora_name_(\d+)$/i.exec(key);
    if (!m) continue;
    const idx = m[1];
    const nameKey = key;
    const switchKey = Object.prototype.hasOwnProperty.call(effective, `lora${idx}_switch`) ? `lora${idx}_switch` : `lora_switch_${idx}`;
    const strengthKey = Object.prototype.hasOwnProperty.call(effective, `lora${idx}_strength`) ? `lora${idx}_strength` : `lora_strength_${idx}`;
    const name = effective[nameKey];
    if (typeof name !== 'string' || !name.trim() || /^none$/i.test(name.trim())) continue;
    const sw = effective[switchKey];
    if (sw === false || sw === 'false' || sw === 0 || sw === '0') continue;
    slots.push({ idx, name, strength: effective[strengthKey] });
  }
  return slots;
}

export function validateVarsSet(vars, schemaVars) {
  const effective = { ...defaultsFromSchema(schemaVars), ...(vars && typeof vars === 'object' ? vars : {}) };
  const violations = [];
  const steps = effective.steps ?? effective.ks_steps;
  for (const slot of loraSlots(effective)) {
    const base = path.basename(slot.name.replace(/\\/g, '/')).toLowerCase();
    if (FOUR_STEP_LORA.test(base)) {
      if (steps !== undefined && steps !== null && Number(steps) !== 4) {
        violations.push({
          code: 'four_step_lora_steps',
          message: `检测到 4 步加速 LoRA「${slot.name}」，但 steps=${steps}。4 步蒸馏加速件必须 steps=4、cfg=1；要更多步请先关闭该 LoRA（lora${slot.idx}_switch=false）或换非加速底模路线。`,
        });
      }
    }
    if (REALISM_SLIDER.test(base)) {
      const s = Number(slot.strength);
      if (Number.isFinite(s) && s > REALISM_MAX) {
        violations.push({
          code: 'realismslider_strength',
          message: `检测到 RealismSlider「${slot.name}」权重 ${s}，超过甜点上限 ${REALISM_MAX}。手册：−1~+1 为甜点、正值会明显压暗画面（underexposure），+0.5 起步已能解塑料感；请把 lora${slot.idx}_strength 降到 0.5 左右再提交。`,
        });
      }
    }
  }
  return violations;
}

function expandGrid(base, grid) {
  const keys = Object.keys(grid && typeof grid === 'object' ? grid : {}).filter((k) => Array.isArray(grid[k]) && grid[k].length);
  if (!keys.length) return [{ vars: { ...base }, label: '' }];
  let sets = [{ vars: { ...base }, label: '' }];
  for (const k of keys) {
    const next = [];
    for (const s of sets) for (const v of grid[k]) next.push({ vars: { ...s.vars, [k]: v }, label: `${s.label}${s.label ? ',' : ''}${k}=${v}` });
    sets = next;
    if (sets.length > 200) break;
  }
  return sets;
}

function sidecarVarsForRerun(from, cwd, workspaceRoot) {
  if (typeof from !== 'string' || !from.trim()) return {};
  const base = cwd || workspaceRoot || process.cwd();
  const p = path.isAbsolute(from) ? from : path.resolve(base, from);
  const candidates = p.endsWith('.json') ? [p, p.slice(0, -5) + '.json'] : [p + '.json', p];
  for (const c of candidates) {
    try {
      if (!fs.existsSync(c)) continue;
      const obj = JSON.parse(fs.readFileSync(c, 'utf8'));
      if (obj && typeof obj === 'object' && obj.vars && typeof obj.vars === 'object') return obj;
    } catch {}
  }
  return {};
}

/**
 * @returns {{ok: boolean, violations: Array<{code:string,message:string,set?:string}>}}
 */
export function validateGeneration({ toolName, args, workbenchDir, cwd, workspaceRoot }) {
  const all = [];
  const a = args && typeof args === 'object' ? args : {};
  const runSet = (vars, schemaVars, label) => {
    for (const v of validateVarsSet(vars, schemaVars)) all.push(label ? { ...v, set: label } : v);
  };
  const templateIdOf = (spec, fallback) => {
    if (spec && typeof spec === 'object') {
      if (typeof spec.id === 'string' && spec.id) return spec.id;
      if (typeof spec.workflowId === 'string' && spec.workflowId) return spec.workflowId;
    }
    return fallback || null;
  };

  if (toolName === 'comfyui_rerun') {
    const sc = sidecarVarsForRerun(a.from || a.path, cwd, workspaceRoot);
    const templateId = sc.workflowId || null;
    const schemaVars = readSchemaVars(workbenchDir, templateId);
    const base = sc.vars && typeof sc.vars === 'object' ? { ...sc.vars } : {};
    const merged = { ...base, ...(a.vars && typeof a.vars === 'object' ? a.vars : {}) };
    runSet(merged, schemaVars, 'rerun');
    return { ok: all.length === 0, violations: all };
  }

  const topTemplate = templateIdOf(a.workflow, a.workflow_id);
  const topSchema = readSchemaVars(workbenchDir, topTemplate);
  const baseVars = a.vars && typeof a.vars === 'object' ? { ...a.vars } : {};

  if (toolName === 'comfyui_run') {
    runSet(baseVars, topSchema, 'run');
  } else if (toolName === 'comfyui_run_batch') {
    if (a.grid && typeof a.grid === 'object' && Object.keys(a.grid).length) {
      for (const point of expandGrid(baseVars, a.grid)) runSet(point.vars, topSchema, point.label || 'grid');
    }
    if (Array.isArray(a.runs)) {
      for (let i = 0; i < a.runs.length; i++) {
        const run = a.runs[i] || {};
        const tpl = templateIdOf(run.workflow, run.workflow_id || topTemplate);
        const schemaVars = tpl === topTemplate ? topSchema : readSchemaVars(workbenchDir, tpl);
        const merged = { ...baseVars, ...(run.vars && typeof run.vars === 'object' ? run.vars : {}) };
        runSet(merged, schemaVars, 'runs[' + i + ']');
      }
    }
    if ((!a.grid || !Object.keys(a.grid).length) && !Array.isArray(a.runs)) runSet(baseVars, topSchema, 'batch');
  } else {
    runSet(baseVars, topSchema, '');
  }
  return { ok: all.length === 0, violations: all };
}
