// lib/p2-rank.mjs — P2-C 底模与 LoRA 搭配决策（纯函数、零 I/O）

const FAMILY_COMPATIBILITY = Object.freeze({
  sdxl: Object.freeze(['sdxl']),
  sd15: Object.freeze(['sd15']),
  flux: Object.freeze(['flux']),
  krea2: Object.freeze(['krea2']),
  moss: Object.freeze(['moss']),
});

const POSITIVE_VERDICTS = new Set([
  'positive', 'recommended', 'recommend', 'works', 'good', 'prefer', 'preferred',
  'useful', '有效', '推荐', '正例', '好评',
]);
const NEGATIVE_VERDICTS = new Set([
  'negative', 'avoid', 'fails', 'fail', 'bad', 'rejected', 'reject',
  'counterexample', 'veto', '反例', '负例', '避免', '无效', '不推荐', '踩坑',
]);
const NEUTRAL_VERDICTS = new Set([
  'neutral', 'mixed', 'unclear', '中性', '混合', '未知',
]);

const BASE_PROMPT_BONUS = 1;
const LORA_EVIDENCE_BONUS = 10;
const LORA_PROMPT_BONUS = 2;
const DIMENSION_BONUS = 3;
const STACK_PENALTY = 2;
const MAX_ACTIVE_LORAS = 8;
const MAX_CANDIDATES_PER_BASE = 4096;
const MIN_BINDABLE_STRENGTH = -20;
const MAX_BINDABLE_STRENGTH = 20;
const ACCELERATOR_TAG_RE = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|加速|加速件|加速lora)$/;
const ACCELERATOR_NAME_RE = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora)(?=$|[^a-z0-9])|加速/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFamily(value) {
  if (typeof value !== 'string') return 'unknown';
  const family = value.trim().toLowerCase();
  return family || 'unknown';
}

function isKnownFamily(family) {
  return Object.hasOwn(FAMILY_COMPATIBILITY, family);
}

function isCompatible(sourceFamily, targetFamily) {
  if (!isKnownFamily(sourceFamily) || !isKnownFamily(targetFamily)) return false;
  return FAMILY_COMPATIBILITY[sourceFamily].includes(targetFamily);
}

function normalizeId(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id || null;
}

function stringTerms(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isAccelerator(model) {
  try {
    const observed = Array.isArray(model.tags) ? model.tags : [];
    if (observed.some((tag) => typeof tag === 'string' && ACCELERATOR_TAG_RE.test(tag.trim().toLowerCase()))) return true;
    if (typeof model.name !== 'string') return false;
    const name = model.name.replace(/\\/g, '/').toLowerCase();
    return ACCELERATOR_NAME_RE.test(name.slice(name.lastIndexOf('/') + 1));
  } catch {
    return false;
  }
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function tokenize(value) {
  const text = normalizeText(value);
  return text.match(/[\p{L}\p{N}]+/gu) ?? [];
}

function containsSequence(tokens, sequence) {
  if (!sequence.length || sequence.length > tokens.length) return false;
  outer: for (let start = 0; start <= tokens.length - sequence.length; start += 1) {
    for (let offset = 0; offset < sequence.length; offset += 1) {
      if (tokens[start + offset] !== sequence[offset]) continue outer;
    }
    return true;
  }
  return false;
}

function matchedTerms(prompt, terms) {
  const text = normalizeText(prompt);
  const promptTokens = tokenize(text);
  const seen = new Set();
  const matches = [];
  for (const term of terms) {
    const normalized = normalizeText(term);
    if (!normalized || seen.has(normalized)) continue;
    const termTokens = tokenize(normalized);
    if (!termTokens.length) continue;
    const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(normalized);
    if (containsSequence(promptTokens, termTokens) || (hasCjk && text.includes(normalized))) {
      seen.add(normalized);
      matches.push(term);
    }
  }
  return matches;
}

function readDimensions(row, verdictObject) {
  const candidates = [];
  if (verdictObject && Object.hasOwn(verdictObject, 'dimensions')) candidates.push(verdictObject.dimensions);
  if (Object.hasOwn(row, 'dimensions')) candidates.push(row.dimensions);
  const totals = new Map();
  for (const source of candidates) {
    if (!isRecord(source)) continue;
    for (const key of Object.keys(source)) {
      const name = normalizeText(key);
      const value = source[key];
      if (!name || typeof value !== 'number' || !Number.isFinite(value)) continue;
      const bounded = Math.max(-1, Math.min(1, value));
      totals.set(name, (totals.get(name) ?? 0) + bounded);
    }
  }
  return totals;
}

function readVerdict(row) {
  let raw = row.verdict;
  let verdictObject = null;
  if (isRecord(raw)) {
    verdictObject = raw;
    raw = raw.label ?? raw.value ?? raw.kind;
  }
  const normalized = typeof raw === 'string' ? normalizeText(raw) : '';
  let kind = 'unknown';
  if (POSITIVE_VERDICTS.has(normalized)) kind = 'positive';
  else if (NEGATIVE_VERDICTS.has(normalized)) kind = 'negative';
  else if (NEUTRAL_VERDICTS.has(normalized)) kind = 'neutral';
  return { kind, dimensions: readDimensions(row, verdictObject) };
}

function roundScore(value) {
  const rounded = Math.round((value + Number.EPSILON) * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatSigned(value) {
  const rounded = roundScore(value);
  return rounded > 0 ? `+${rounded}` : String(rounded);
}

function pairKey(baseId, loraId) {
  return JSON.stringify([baseId, loraId]);
}

function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function selectionSignature(loras) {
  return JSON.stringify(loras.map((lora) => [lora.id, lora.strength]));
}

function excludedSignature(entry) {
  return [
    entry.kind,
    entry.id,
    entry.reason,
    entry.baseId,
    entry.loraId,
    typeof entry.strength === 'number' ? entry.strength : '',
    entry.detail,
  ].map((value) => (value === undefined ? '' : String(value))).join('\u0000');
}

function excludedEntry(excluded, fields) {
  excluded.push(fields);
}

/**
 * Rank base-model and LoRA combinations using only explicit metadata and
 * verified evidence. All returned strengths come verbatim from verified
 * positive evidence; nothing is loaded, executed, or inferred.
 */
export function rankModels({
  models,
  prompt,
  family,
  lockedBaseId,
  lockedLoraIds = [],
  evidence = [],
} = {}) {
  const candidates = [];
  const excluded = [];
  const modelList = Array.isArray(models) ? models : [];
  const evidenceList = Array.isArray(evidence) ? evidence : [];
  const targetFamily = normalizeFamily(family);
  const targetKnown = isKnownFamily(targetFamily);
  const hasBaseLock = lockedBaseId !== undefined && lockedBaseId !== null && lockedBaseId !== '';
  const requestedBaseId = normalizeId(lockedBaseId);
  const invalidBaseLock = hasBaseLock && !requestedBaseId;

  const idCounts = new Map();
  for (const model of modelList) {
    const id = isRecord(model) ? normalizeId(model.id) : null;
    if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  }

  const basePool = [];
  const loraPool = [];
  const basesById = new Map();
  const lorasById = new Map();

  modelList.forEach((model, index) => {
    const placeholderId = `#${index}`;
    if (!isRecord(model)) {
      excludedEntry(excluded, {
        id: placeholderId, kind: 'unknown', reason: 'invalid_model', detail: '模型记录不是对象',
      });
      return;
    }
    const id = normalizeId(model.id);
    if (!id) {
      excludedEntry(excluded, {
        id: placeholderId, kind: 'unknown', reason: 'invalid_model', detail: '模型缺少非空字符串 id',
      });
      return;
    }
    if (idCounts.get(id) > 1) {
      excludedEntry(excluded, {
        id, kind: typeof model.kind === 'string' ? model.kind : 'unknown',
        reason: 'duplicate_id', detail: `模型 id 出现 ${idCounts.get(id)} 次，无法确定唯一档案`,
      });
      return;
    }
    const kind = model.kind;
    if (kind !== 'base' && kind !== 'lora') {
      excludedEntry(excluded, {
        id, kind: typeof kind === 'string' ? kind : 'unknown',
        reason: 'unknown_kind', detail: 'kind 必须是 base 或 lora',
      });
      return;
    }
    // Only observed catalog data can protect a LoRA here. Manual annotation
    // fields are not evidence and are deliberately not consulted.
    const accelerator = kind === 'lora' && isAccelerator(model);
    const entry = {
      id,
      kind,
      family: normalizeFamily(model.family),
      available: model.available === true,
      terms: [...stringTerms(model.triggerWords), ...stringTerms(model.tags)],
      accelerator,
    };
    if (kind === 'base') {
      basePool.push(entry);
      basesById.set(id, entry);
    } else {
      loraPool.push(entry);
      lorasById.set(id, entry);
    }
  });

  if (!targetKnown) {
    for (const model of [...basePool, ...loraPool]) {
      excludedEntry(excluded, {
        id: model.id, kind: model.kind, reason: 'unknown_requested_family',
        detail: `请求的目标架构 ${targetFamily} 不在显式兼容表中`,
      });
    }
    return { candidates, excluded };
  }

  const suitableBases = [];
  for (const base of basePool) {
    if (!base.available) {
      excludedEntry(excluded, {
        id: base.id, kind: 'base', reason: 'unavailable', detail: '底模档案不可用',
      });
    } else if (!isKnownFamily(base.family)) {
      excludedEntry(excluded, {
        id: base.id, kind: 'base', reason: 'unknown_family', detail: '底模架构未知，不推测兼容性',
      });
    } else if (!isCompatible(base.family, targetFamily)) {
      excludedEntry(excluded, {
        id: base.id, kind: 'base', reason: 'incompatible_family',
        detail: `底模架构 ${base.family} 与目标架构 ${targetFamily} 不明确兼容`,
      });
    } else {
      suitableBases.push(base);
    }
  }

  const suitableLoras = [];
  const protectedAccelerators = new Set();
  for (const lora of loraPool) {
    if (!lora.available) {
      excludedEntry(excluded, {
        id: lora.id, kind: 'lora', reason: 'unavailable', detail: 'LoRA 档案不可用',
      });
    } else if (!isKnownFamily(lora.family)) {
      excludedEntry(excluded, {
        id: lora.id, kind: 'lora', reason: 'unknown_family', detail: 'LoRA 架构未知，不推测兼容性',
      });
    } else if (!isCompatible(lora.family, targetFamily)) {
      excludedEntry(excluded, {
        id: lora.id, kind: 'lora', reason: 'incompatible_family',
        detail: `LoRA 架构 ${lora.family} 与目标架构 ${targetFamily} 不明确兼容`,
      });
    } else if (lora.accelerator) {
      protectedAccelerators.add(lora.id);
      excludedEntry(excluded, {
        id: lora.id, kind: 'lora', reason: 'accelerator_protected',
        detail: '加速件受保护，不进入普通 LoRA 推荐、调权或自动启用',
      });
    } else {
      suitableLoras.push(lora);
    }
  }

  const selectedBases = [];
  if (invalidBaseLock) {
    excludedEntry(excluded, {
      id: String(lockedBaseId), kind: 'base', reason: 'invalid_locked_base',
      detail: '锁定的底模 id 必须是非空字符串',
    });
  } else {
    for (const base of suitableBases) {
      if (!requestedBaseId) {
        selectedBases.push(base);
      } else if (base.id === requestedBaseId) {
        selectedBases.push(base);
      } else {
        excludedEntry(excluded, {
          id: base.id, kind: 'base', reason: 'base_locked_out',
          detail: `底模已锁定为 ${requestedBaseId}`,
        });
      }
    }
    if (requestedBaseId && !suitableBases.some((base) => base.id === requestedBaseId)) {
      excludedEntry(excluded, {
        id: requestedBaseId, kind: 'base', reason: 'locked_base_unavailable',
        detail: '锁定的底模不存在、不可用，或架构不明确兼容',
      });
    }
  }

  const lockedLoras = [];
  const seenLocks = new Set();
  let invalidLoraLock = lockedLoraIds !== undefined && !Array.isArray(lockedLoraIds);
  if (invalidLoraLock) {
    excludedEntry(excluded, {
      id: 'lockedLoraIds', kind: 'lora', reason: 'invalid_locked_lora',
      detail: '锁定的 LoRA 列表必须是数组',
    });
  }
  const rawLocks = Array.isArray(lockedLoraIds) ? lockedLoraIds : [];
  for (const rawLock of rawLocks) {
    const lockId = normalizeId(rawLock);
    if (!lockId) {
      invalidLoraLock = true;
      excludedEntry(excluded, {
        id: String(rawLock), kind: 'lora', reason: 'invalid_locked_lora',
        detail: '锁定的 LoRA id 必须是非空字符串',
      });
    } else if (!seenLocks.has(lockId)) {
      seenLocks.add(lockId);
      lockedLoras.push(lockId);
    }
  }
  for (const lockId of lockedLoras) {
    if (!lorasById.has(lockId)) {
      excludedEntry(excluded, {
        id: lockId, kind: 'lora', reason: 'locked_lora_missing',
        detail: '锁定的 LoRA 不在模型目录中',
      });
    }
  }

  const suitableBasesById = new Map(suitableBases.map((base) => [base.id, base]));
  const suitableLorasById = new Map(suitableLoras.map((lora) => [lora.id, lora]));
  const evidenceByPair = new Map();

  const pushEvidenceExclusion = (row, index, reason, detail) => {
    const baseId = isRecord(row) && typeof row.baseId === 'string' ? row.baseId : '';
    const loraId = isRecord(row) && typeof row.loraId === 'string' ? row.loraId : '';
    excludedEntry(excluded, {
      id: `evidence#${index}`, kind: 'evidence', reason, detail, baseId, loraId,
    });
  };

  evidenceList.forEach((row, index) => {
    if (!isRecord(row)) {
      excludedEntry(excluded, {
        id: `evidence#${index}`, kind: 'evidence', reason: 'invalid_evidence',
        detail: '证据记录不是对象',
      });
      return;
    }
    const baseId = normalizeId(row.baseId);
    const loraId = normalizeId(row.loraId);
    if (!baseId || !loraId) {
      pushEvidenceExclusion(row, index, 'invalid_evidence', '证据缺少有效的 baseId 或 loraId');
      return;
    }
    if (row.verified !== true) {
      pushEvidenceExclusion(row, index, 'unverified_evidence', '证据未标记 verified: true，不参与评分或启用');
      return;
    }
    const verdict = readVerdict(row);
    if (verdict.kind === 'unknown') {
      pushEvidenceExclusion(row, index, 'unknown_verdict', '无法识别的 verdict，不参与评分或启用');
      return;
    }
    const strength = row.weight;
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength === 0) {
      pushEvidenceExclusion(row, index, 'invalid_strength', 'weight 必须是有限非零数值，且原样作为实测强度');
      return;
    }
    if (verdict.kind === 'neutral') {
      pushEvidenceExclusion(row, index, 'neutral_feedback', '中性反馈不计分，也不启用 LoRA 强度');
      return;
    }
    if (strength < MIN_BINDABLE_STRENGTH || strength > MAX_BINDABLE_STRENGTH) {
      pushEvidenceExclusion(row, index, 'invalid_strength', 'weight 超出绑定器可接受的 -20..20，不能作为可绑定强度');
      return;
    }
    if (!suitableBasesById.has(baseId) || !suitableLorasById.has(loraId)) {
      if (protectedAccelerators.has(loraId)) {
        pushEvidenceExclusion(row, index, 'accelerator_protected', '加速件的实测反馈不进入普通 LoRA 推荐或调权');
        return;
      }
      pushEvidenceExclusion(row, index, 'pair_inapplicable', '证据对应的底模或 LoRA 不可用、架构不兼容或不存在');
      return;
    }
    const key = pairKey(baseId, loraId);
    let pair = evidenceByPair.get(key);
    if (!pair) {
      pair = { positive: new Map(), negative: new Map() };
      evidenceByPair.set(key, pair);
    }
    if (verdict.kind === 'positive') {
      let record = pair.positive.get(strength);
      if (!record) {
        record = { strength, count: 0, dimensions: new Map() };
        pair.positive.set(strength, record);
      }
      record.count += 1;
      for (const [dimension, value] of verdict.dimensions) {
        record.dimensions.set(dimension, (record.dimensions.get(dimension) ?? 0) + value);
      }
    } else {
      const record = pair.negative.get(strength) ?? { strength, count: 0 };
      record.count += 1;
      pair.negative.set(strength, record);
    }
  });

  const promptText = typeof prompt === 'string' ? prompt : '';

  for (const base of selectedBases) {
    const baseMatches = matchedTerms(promptText, base.terms);
    const baseScore = roundScore(baseMatches.length * BASE_PROMPT_BONUS);
    const eligible = new Map();

    for (const lora of suitableLoras) {
      const pair = evidenceByPair.get(pairKey(base.id, lora.id));
      for (const strength of pair?.negative.keys() ?? []) {
        excludedEntry(excluded, {
          id: `${base.id}:${lora.id}@${String(strength)}`,
          kind: 'weight', reason: 'counterexample_veto', baseId: base.id, loraId: lora.id,
          strength, detail: `已验证反例否决 ${base.id} + ${lora.id} 在强度 ${String(strength)} 的搭配`,
        });
      }
      const options = [];
      for (const [strength, record] of pair?.positive ?? []) {
        if (pair.negative.has(strength)) continue;
        const matches = matchedTerms(promptText, lora.terms);
        let dimensionTotal = 0;
        const dimensions = [];
        for (const dimension of [...record.dimensions.keys()].sort(compareText)) {
          const value = roundScore(record.dimensions.get(dimension));
          dimensionTotal += value;
          if (value !== 0) dimensions.push({ name: dimension, value });
        }
        const contribution = roundScore(
          LORA_EVIDENCE_BONUS * record.count
          + LORA_PROMPT_BONUS * matches.length
          + DIMENSION_BONUS * dimensionTotal,
        );
        options.push({ strength, record, matches, dimensionTotal, dimensions, contribution });
      }
      options.sort((left, right) => left.strength - right.strength);
      if (!options.length) {
        let reason = 'no_verified_positive_evidence';
        if ((pair?.negative.size ?? 0) > 0 && pair.positive.size === 0) {
          reason = 'counterexample_only';
        } else if ((pair?.positive.size ?? 0) > 0) {
          reason = 'vetoed_by_counterexample';
        }
        excludedEntry(excluded, {
          id: lora.id, kind: 'lora', reason, baseId: base.id, loraId: lora.id,
          detail: `${base.id} + ${lora.id} 没有可用的已验证正例强度`,
        });
      } else {
        eligible.set(lora.id, { id: lora.id, options });
      }
    }

    const missingLocks = lockedLoras.filter((lockId) => !eligible.has(lockId));
    if (missingLocks.length || invalidLoraLock) {
      const labels = [...missingLocks, ...(invalidLoraLock ? ['<invalid>'] : [])].join(', ');
      excludedEntry(excluded, {
        id: base.id, kind: 'base', baseId: base.id, reason: 'locked_lora_unsatisfied',
        detail: `锁定的 LoRA 无法以实测正例满足：${labels}；该底模不生成基线回退`,
      });
      continue;
    }

    if (lockedLoras.length) {
      excludedEntry(excluded, {
        id: base.id, kind: 'baseline', baseId: base.id, reason: 'locked_loras_required',
        detail: '已锁定 LoRA，未加 LoRA 的基线不满足锁定条件',
      });
    }

    const mandatory = lockedLoras.map((id) => eligible.get(id));
    const mandatoryIds = new Set(lockedLoras);
    const optional = [...eligible.values()]
      .filter((lora) => !mandatoryIds.has(lora.id))
      .sort((left, right) => compareText(left.id, right.id));
    const maxActive = Math.max(MAX_ACTIVE_LORAS, mandatory.length);
    let generatedForBase = 0;
    let hitCandidateLimit = false;
    let hitStackLimit = false;

    const emitWeights = (selected, weightIndex, active) => {
      if (generatedForBase >= MAX_CANDIDATES_PER_BASE) {
        hitCandidateLimit = true;
        return;
      }
      if (weightIndex === selected.length) {
        const loras = active.map(({ id, option }) => ({ id, strength: option.strength }));
        const reasons = [`架构明确兼容：目标 ${targetFamily}，底模 ${base.family}`];
        if (baseMatches.length) {
          reasons.push(`底模标签/触发词命中提示词：${baseMatches.join('、')}`);
        }
        let loraScore = 0;
        if (!active.length) {
          reasons.push('保留不加 LoRA 基线');
        } else {
          for (const { id, option } of active) {
            loraScore += option.contribution;
            const parts = [
              `LoRA ${id} @ ${String(option.strength)}`,
              `${option.record.count} 条已验证正例`,
            ];
            if (option.matches.length) parts.push(`提示词命中：${option.matches.join('、')}`);
            if (option.dimensions.length) {
              parts.push(`维度：${option.dimensions.map((item) => `${item.name} ${formatSigned(item.value)}`).join('、')}`);
            }
            reasons.push(parts.join('；'));
          }
          reasons.push('每个 LoRA 强度均原样来自对应底模的已验证正例');
          if (active.length > 1) reasons.push(`叠加 ${active.length} 个 LoRA，含叠加不确定性扣分`);
        }
        const stackPenalty = STACK_PENALTY * Math.max(0, active.length - 1);
        const score = roundScore(baseScore + loraScore - stackPenalty);
        candidates.push({ baseId: base.id, loras, reasons, score });
        generatedForBase += 1;
        return;
      }
      const lora = selected[weightIndex];
      for (const option of lora.options) {
        if (generatedForBase >= MAX_CANDIDATES_PER_BASE) {
          hitCandidateLimit = true;
          return;
        }
        active.push({ id: lora.id, option });
        emitWeights(selected, weightIndex + 1, active);
        active.pop();
      }
    };

    emitWeights(mandatory, 0, []);

    const walkOptional = (index, selected, active) => {
      if (generatedForBase >= MAX_CANDIDATES_PER_BASE) {
        hitCandidateLimit = true;
        return;
      }
      if (index === optional.length) {
        if (selected.length > mandatory.length) emitWeights(selected, 0, active);
        return;
      }
      if (selected.length < maxActive) {
        walkOptional(index + 1, [...selected, optional[index]], active);
        if (generatedForBase >= MAX_CANDIDATES_PER_BASE) {
          hitCandidateLimit = true;
          return;
        }
      } else {
        hitStackLimit = true;
      }
      walkOptional(index + 1, selected, active);
    };

    const availableOptionalSlots = maxActive - mandatory.length;
    if (optional.length > availableOptionalSlots) hitStackLimit = true;
    walkOptional(0, mandatory, []);
    if (hitStackLimit) {
      excludedEntry(excluded, {
        id: base.id, kind: 'combination', baseId: base.id, reason: 'stack_limit',
        detail: `单个候选最多启用 ${maxActive} 个 LoRA，超出部分组合未枚举`,
      });
    }
    if (hitCandidateLimit) {
      excludedEntry(excluded, {
        id: base.id, kind: 'combination', baseId: base.id, reason: 'candidate_limit',
        detail: `该底模候选生成达到上限 ${MAX_CANDIDATES_PER_BASE}，其余强度/组合未枚举`,
      });
    }
  }

  candidates.sort((left, right) => (
    right.score - left.score
    || left.loras.length - right.loras.length
    || compareText(left.baseId, right.baseId)
    || compareText(selectionSignature(left.loras), selectionSignature(right.loras))
  ));
  excluded.sort((left, right) => compareText(excludedSignature(left), excludedSignature(right)));

  return { candidates, excluded };
}
