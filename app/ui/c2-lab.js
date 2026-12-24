(function () {
  'use strict';

  var STORAGE_KEY = 'studio.' + 'c2.lab.v1';
  var STORE_VERSION = 1;
  var MAX_HISTORY = 20;
  var RUN_TIMEOUT_MS = 15 * 60 * 1000;
  var RATIOS = ['自动', '1:1', '3:2', '2:3', '16:9', '9:16', '4:3', '3:4'];
  var MPS = [0.5, 1, 2, 4];
  var SPEEDS = ['自动', '快速预览', '标准', '精细'];
  var ACCELS = ['自动', '原生', '加速'];
  var PRESETS = [
    { key: 'styles', label: '两款同架构风格' },
    { key: 'weight', label: '同款不同权重' },
    { key: 'baseline', label: '基线对照' }
  ];
  var ACCELERATOR_ROLE = /加速|accelerator/i;
  var ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|schnell)(?=$|[^a-z0-9])|加速/i;
  var ACCELERATOR_TAG = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|schnell|加速|加速件|加速底模|加速组件|加速lora)$/i;
  var SPECIAL_ROLE = /加速|控制|编辑|一致|滑块|滑杆|视频|放大|修复|身份|人体|身体|换脸|技术|结构|姿态|参考|重绘|accelerator|control|edit|identity|slider|inpaint|upscale/i;
  var ICONS = {
    flask: '<path d="M9 3h6"/><path d="M10 3v6.2L4.8 18a2 2 0 0 0 1.7 3h11a2 2 0 0 0 1.7-3L14 9.2V3"/><path d="M7.5 15h9"/>',
    history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
    play: '<path d="m7 4 13 8-13 8Z"/>',
    stop: '<rect width="12" height="12" x="6" y="6" rx="2"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    shuffle: '<path d="m18 4 3 3-3 3"/><path d="M3 7h3c5 0 5 10 10 10h5"/><path d="m18 14 3 3-3 3"/><path d="M3 17h3c1.8 0 3.1-1.3 4.2-3"/>',
    refresh: '<path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M6.1 8a7 7 0 0 1 11.7-1L20 12"/><path d="M17.9 16a7 7 0 0 1-11.7 1L4 12"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
    arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
    lock: '<rect width="16" height="11" x="4" y="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
    alert: '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.8 2.2 18a2 2 0 0 0 1.7 3h16.2a2 2 0 0 0 1.7-3L13.7 3.8a2 2 0 0 0-3.4 0Z"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    gallery: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 16l5-5 4 4 3-3 6 6"/><circle cx="8.5" cy="8.5" r="1.5"/>'
  };

  var state = {
    root: null,
    bound: false,
    draft: null,
    history: [],
    historyOpen: false,
    historyClearArmed: false,
    view: 'prepare',
    confirmOpen: false,
    pendingPlan: null,
    formError: '',
    catalogProfiles: [],
    catalogModels: [],
    catalogLoading: null,
    catalogError: '',
    running: false,
    run: null,
    currentEntry: null,
    persistTimer: null,
    focusSelector: '',
    listeners: null
  };

  function getWindow() {
    return typeof window !== 'undefined' ? window : {};
  }

  function getS() {
    var value = getWindow().S;
    return value && typeof value === 'object' ? value : {};
  }

  function getU() {
    var value = getWindow().U;
    return value && typeof value === 'object' ? value : null;
  }

  function getB() {
    var value = getWindow().B;
    return value && typeof value === 'object' ? value : null;
  }

  function getPolicy() {
    var value = getWindow().Policy;
    return value && typeof value.resolve === 'function' ? value : null;
  }

  function escapeHtml(value) {
    var helper = getB();
    if (helper && typeof helper.esc === 'function') {
      try {
        return String(helper.esc(value == null ? '' : value));
      } catch (error) {
        /* use local escaper */
      }
    }
    var map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (character) {
      return map[character];
    });
  }

  function cleanText(value, max) {
    var text = String(value == null ? '' : value)
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    var limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : 300;
    return text.length > limit ? text.slice(0, Math.max(0, limit - 1)) + '…' : text;
  }

  function cleanName(value, max) {
    var text = String(value == null ? '' : value)
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, '')
      .trim();
    var limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : 512;
    return text.length > limit ? text.slice(0, limit) : text;
  }

  function cleanPrompt(value) {
    return String(value == null ? '' : value)
      .replace(/\u0000/g, '')
      .replace(/\r\n?/g, '\n')
      .slice(0, 8000);
  }

  function safeError(error) {
    var text = error && typeof error.message === 'string' ? error.message : String(error == null ? '' : error);
    text = String(text)
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
      .replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, '［链接已隐藏］')
      .replace(/\bwww\.[^\s"'<>]+/gi, '［链接已隐藏］')
      .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, '［路径已隐藏］')
      .replace(/(^|[^A-Za-z0-9_.-])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, '$1［路径已隐藏］')
      .replace(/\b(?:bearer|authorization)\b\s*[:=]?\s*(?:bearer\s+)?[^\s,;]+/gi, '［凭据已隐藏］')
      .replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '［凭据已隐藏］')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > 500) text = text.slice(0, 499) + '…';
    return text || '请求未完成，请稍后重试';
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function finiteInteger(value, min, max) {
    var number = Number(value);
    return Number.isInteger(number) && number >= min && number <= max;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function randomToken(length) {
    var output = '';
    var count = length || 8;
    for (var index = 0; index < count; index += 1) {
      output += Math.floor(Math.random() * 36).toString(36);
    }
    return output;
  }

  function randomSeed() {
    var value;
    try {
      var cryptoApi = getWindow().crypto;
      if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
        var buffer = new Uint32Array(1);
        cryptoApi.getRandomValues(buffer);
        value = buffer[0];
      }
    } catch (error) {
      value = null;
    }
    if (!Number.isFinite(Number(value))) {
      value = Math.floor(Math.random() * 4294967292);
    }
    return String(Math.max(0, Math.min(4294967292, Number(value) % 4294967293)));
  }

  function formatDate(timestamp) {
    var date = new Date(Number(timestamp));
    if (Number.isNaN(date.getTime())) return '时间未知';
    try {
      return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
    } catch (error) {
      return date.toISOString().slice(5, 16).replace('T', ' ');
    }
  }

  function formatDuration(milliseconds) {
    var seconds = Math.max(1, Math.round(Number(milliseconds) / 1000));
    if (seconds < 60) return seconds + ' 秒';
    return Math.max(1, Math.round(seconds / 60)) + ' 分钟';
  }

  function trustedImageSrc(raw) {
    if (typeof raw !== 'string') return '';
    var value = raw.trim();
    if (!value || /[\u0000-\u001f\u007f-\u009f]/.test(value) || value.indexOf('\\') >= 0) return '';
    if (value.charAt(0) === '/' && value.charAt(1) === '/') return '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^https?:/i.test(value)) return '';
    var locationApi = getWindow().location;
    if (!locationApi || typeof locationApi.href !== 'string') return '';
    try {
      var resolved = new URL(value, locationApi.href);
      if (resolved.origin !== locationApi.origin) return '';
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return '';
      var route = resolved.pathname.split('/').pop() || '';
      if (['image', 'gallery-image', 'reference'].indexOf(route) < 0) return '';
      var id = resolved.searchParams.get('id');
      if (!id || id.length > 512 || /[\u0000-\u001f\u007f-\u009f]/.test(id)) return '';
      return resolved.pathname + resolved.search;
    } catch (error) {
      return '';
    }
  }

  function modelRole(model) {
    if (model && model.knowledge && typeof model.knowledge.role === 'string') return model.knowledge.role;
    if (model && typeof model.role === 'string') return model.role;
    return '';
  }

  function isUpscalerModel(model) {
    if (!model || typeof model !== 'object') return false;
    var family = cleanText(model.family, 80).toLowerCase();
    if (family === 'seedvr2') return true;
    if (/upscal|放大|seedvr/i.test(modelRole(model))) return true;
    var name = typeof model.name === 'string' ? model.name.replace(/\\/g, '/') : '';
    return /seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name);
  }

  function isAcceleratorModel(model) {
    if (!model || typeof model !== 'object') return false;
    var role = modelRole(model);
    var tags = Array.isArray(model.tags) ? model.tags : [];
    var triggers = Array.isArray(model.triggerWords) ? model.triggerWords : [];
    var name = typeof model.name === 'string' ? model.name : '';
    var baseName = name.slice(name.lastIndexOf('/') + 1);
    if (ACCELERATOR_ROLE.test(role)) return true;
    if (tags.some(function (tag) {
      return typeof tag === 'string' && (ACCELERATOR_TAG.test(tag.trim()) || /加速组件|accelerator/i.test(tag));
    })) return true;
    if (triggers.some(function (trigger) { return typeof trigger === 'string' && ACCELERATOR_NAME.test(trigger); })) return true;
    return ACCELERATOR_NAME.test(baseName);
  }

  function isOrdinaryLora(model) {
    if (!model || typeof model !== 'object' || model.kind !== 'lora' || model.available === false) return false;
    if (isUpscalerModel(model)) return false;
    if (isAcceleratorModel(model)) return false;
    var role = modelRole(model);
    return !SPECIAL_ROLE.test(role);
  }

  function normalizeProfiles(raw) {
    if (!Array.isArray(raw)) return [];
    var seen = Object.create(null);
    var output = [];
    raw.forEach(function (profile) {
      if (!profile || typeof profile !== 'object') return;
      var id = cleanText(profile.id, 160);
      var baseId = cleanText(profile.baseId, 160);
      if (!id || !baseId || seen[id + '\u0000' + baseId]) return;
      seen[id + '\u0000' + baseId] = true;
      output.push({
        id: id,
        hash: cleanText(profile.hash, 128),
        baseId: baseId,
        baseName: cleanName(profile.baseName, 512),
        family: cleanText(profile.family, 80),
        steps: finiteInteger(profile.steps, 1, 200) ? Number(profile.steps) : null,
        width: finiteInteger(profile.width, 64, 8192) ? Number(profile.width) : null,
        height: finiteInteger(profile.height, 64, 8192) ? Number(profile.height) : null,
        accelerated: profile.accelerated === true,
        acceleration: cleanText(profile.acceleration, 120),
        parameters: profile.parameters && typeof profile.parameters === 'object' ? clone(profile.parameters) : {}
      });
    });
    return output;
  }

  function normalizeModels(raw) {
    if (!Array.isArray(raw)) return [];
    var seen = Object.create(null);
    var output = [];
    raw.forEach(function (model) {
      if (!model || typeof model !== 'object') return;
      var id = cleanText(model.id, 160);
      var name = cleanName(model.name, 512);
      var kind = model.kind === 'base' || model.kind === 'lora' ? model.kind : '';
      if (!id || !name || !kind || seen[id]) return;
      seen[id] = true;
      output.push({
        id: id,
        name: name,
        kind: kind,
        family: cleanText(model.family, 80),
        available: model.available !== false,
        tags: Array.isArray(model.tags) ? model.tags.map(function (tag) { return cleanText(tag, 120); }).filter(Boolean) : [],
        triggerWords: Array.isArray(model.triggerWords) ? model.triggerWords.map(function (word) { return cleanText(word, 120); }).filter(Boolean) : [],
        knowledge: model.knowledge && typeof model.knowledge === 'object' ? { role: cleanText(model.knowledge.role, 120) } : undefined
      });
    });
    return output;
  }

  function currentProfiles() {
    var s = getS();
    var list = Array.isArray(s.profiles) && s.profiles.length ? s.profiles : state.catalogProfiles;
    return normalizeProfiles(list);
  }

  function currentModels() {
    var s = getS();
    var list = Array.isArray(s.models) && s.models.length ? s.models : state.catalogModels;
    return normalizeModels(list);
  }

  function baseChoices(profiles, models) {
    var seen = Object.create(null);
    var output = [];
    profiles.forEach(function (profile) {
      if (String(profile.family || '').toLowerCase() === 'seedvr2') return;
      if (seen[profile.baseId]) return;
      seen[profile.baseId] = true;
      var model = models.find(function (item) { return item.id === profile.baseId && item.kind === 'base'; });
      if (model && isUpscalerModel(model)) return;
      var name = cleanName(profile.baseName || (model && model.name) || profile.baseId, 512);
      output.push({
        id: profile.baseId,
        name: name,
        family: profile.family || (model && model.family) || ''
      });
    });
    return output;
  }

  function profilesForBase(profiles, baseId) {
    return profiles.filter(function (profile) { return profile.baseId === baseId; });
  }

  function familyForBase(profiles, models, baseId) {
    var profile = profiles.find(function (item) { return item.baseId === baseId; });
    if (profile && profile.family) return profile.family;
    var base = models.find(function (item) { return item.id === baseId && item.kind === 'base'; });
    return base ? base.family : '';
  }

  function loraChoices(models, family) {
    if (!family || family === 'unknown') return [];
    return models.filter(function (model) {
      return model.kind === 'lora' && model.family === family && model.available !== false && isOrdinaryLora(model);
    });
  }

  function modelById(models, id) {
    if (!id) return null;
    return models.find(function (model) { return model.id === id; }) || null;
  }

  function loraNameOf(loraId, models) {
    var model = modelById(models, loraId);
    return model ? model.name : '';
  }

  function getStorage() {
    try {
      return getWindow().localStorage || null;
    } catch (error) {
      return null;
    }
  }

  function readPersisted() {
    var storage = getStorage();
    if (!storage || typeof storage.getItem !== 'function') return null;
    try {
      var raw = storage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  function normalizeStoredCase(value) {
    var item = value && typeof value === 'object' ? value : {};
    return {
      loraId: cleanText(item.loraId, 160),
      loraName: cleanName(item.loraName, 512),
      strength: Number.isFinite(Number(item.strength)) ? clamp(Number(item.strength), 0.05, 1) : 0.65,
      status: ['ok', 'error', 'skipped'].indexOf(item.status) >= 0 ? item.status : 'skipped',
      error: cleanText(item.error, 500),
      result: normalizeStoredResult(item.result)
    };
  }

  function normalizeStoredResult(value) {
    if (!value || typeof value !== 'object') return null;
    var id = cleanText(value.id, 256);
    if (!id) return null;
    return {
      id: id,
      src: trustedImageSrc(value.src),
      title: cleanText(value.title || '实验作品', 180),
      imageRejected: value.imageRejected === true
    };
  }

  function normalizeStoredEntry(value) {
    if (!value || typeof value !== 'object') return null;
    var id = cleanText(value.id, 180);
    if (!id) return null;
    var status = ['done', 'partial', 'failed', 'cancelled'].indexOf(value.status) >= 0 ? value.status : 'partial';
    var ratio = RATIOS.indexOf(value.ratio) >= 0 ? value.ratio : '自动';
    var mp = MPS.indexOf(Number(value.mp)) >= 0 ? Number(value.mp) : 0.5;
    var speed = SPEEDS.indexOf(value.speed) >= 0 ? value.speed : '自动';
    var accel = ACCELS.indexOf(value.accel) >= 0 ? value.accel : '自动';
    return {
      id: id,
      createdAt: Number.isFinite(Number(value.createdAt)) ? Number(value.createdAt) : 0,
      status: status,
      prompt: cleanPrompt(value.prompt),
      seed: /^\d{1,10}$/.test(String(value.seed || '')) ? String(value.seed) : '',
      workflow: cleanText(value.workflow, 160),
      workflowName: cleanText(value.workflowName, 160),
      baseId: cleanText(value.baseId, 160),
      baseName: cleanName(value.baseName, 512),
      family: cleanText(value.family, 80),
      width: finiteInteger(value.width, 64, 8192) ? Number(value.width) : 0,
      height: finiteInteger(value.height, 64, 8192) ? Number(value.height) : 0,
      steps: finiteInteger(value.steps, 1, 200) ? Number(value.steps) : 0,
      ratio: ratio,
      mp: mp,
      speed: speed,
      accel: accel,
      accelerated: value.accelerated === true,
      acceleration: cleanText(value.acceleration, 120),
      reason: cleanText(value.reason, 400),
      session: cleanText(value.session, 180),
      project: cleanText(value.project, 120),
      a: normalizeStoredCase(value.a),
      b: normalizeStoredCase(value.b),
      adopted: value.adopted === 'a' || value.adopted === 'b' ? value.adopted : ''
    };
  }

  function defaultDraft(profiles, models) {
    var s = getS();
    var bases = baseChoices(profiles, models);
    var selected = bases.find(function (base) {
      return base.id === s.base || base.name === s.base;
    }) || bases[0] || null;
    var baseId = selected ? selected.id : '';
    var family = selected ? selected.family : '';
    var loras = loraChoices(models, family);
    var cases = autoCases(loras);
    return {
      prompt: cleanPrompt(s.prompt || ''),
      baseId: baseId,
      workflow: '',
      ratio: '自动',
      mp: 0.5,
      speed: '自动',
      accel: '自动',
      seed: '',
      preset: cases.preset,
      a: cases.a,
      b: cases.b
    };
  }

  function autoCases(loras) {
    if (loras.length >= 2) {
      return {
        preset: 'styles',
        a: { loraId: loras[0].id, strength: 0.65 },
        b: { loraId: loras[1].id, strength: 0.65 }
      };
    }
    if (loras.length === 1) {
      return {
        preset: 'baseline',
        a: { loraId: '', strength: 0.65 },
        b: { loraId: loras[0].id, strength: 0.65 }
      };
    }
    return {
      preset: '',
      a: { loraId: '', strength: 0.65 },
      b: { loraId: '', strength: 0.65 }
    };
  }

  function normalizeDraft(raw, profiles, models) {
    var fallback = defaultDraft(profiles, models);
    var source = raw && typeof raw === 'object' ? raw : {};
    var bases = baseChoices(profiles, models);
    var baseId = bases.some(function (base) { return base.id === source.baseId; }) ? source.baseId : fallback.baseId;
    var family = familyForBase(profiles, models, baseId);
    var loras = loraChoices(models, family);
    var allowedLoraIds = Object.create(null);
    loras.forEach(function (lora) { allowedLoraIds[lora.id] = true; });
    var validWorkflow = profilesForBase(profiles, baseId).some(function (profile) { return profile.id === source.workflow; })
      ? source.workflow
      : '';
    var normalizedCases = autoCases(loras);
    var a = source.a && typeof source.a === 'object' ? source.a : normalizedCases.a;
    var b = source.b && typeof source.b === 'object' ? source.b : normalizedCases.b;
    var aId = allowedLoraIds[a.loraId] ? a.loraId : normalizedCases.a.loraId;
    var bId = allowedLoraIds[b.loraId] ? b.loraId : normalizedCases.b.loraId;
    var preset = PRESETS.some(function (item) { return item.key === source.preset; }) ? source.preset : normalizedCases.preset;
    var ratio = RATIOS.indexOf(source.ratio) >= 0 ? source.ratio : '自动';
    var mp = MPS.indexOf(Number(source.mp)) >= 0 ? Number(source.mp) : 0.5;
    var speed = SPEEDS.indexOf(source.speed) >= 0 ? source.speed : '自动';
    var accel = ACCELS.indexOf(source.accel) >= 0 ? source.accel : '自动';
    var seedValue = String(source.seed == null ? '' : source.seed).replace(/\D/g, '').slice(0, 10);
    if (seedValue && Number(seedValue) > 4294967292) seedValue = String(4294967292);
    return {
      prompt: Object.prototype.hasOwnProperty.call(source, 'prompt') ? cleanPrompt(source.prompt) : fallback.prompt,
      baseId: baseId,
      workflow: validWorkflow,
      ratio: ratio,
      mp: mp,
      speed: speed,
      accel: accel,
      seed: seedValue,
      preset: preset,
      a: {
        loraId: aId,
        strength: Number.isFinite(Number(a.strength)) ? clamp(Number(a.strength), 0.05, 1) : normalizedCases.a.strength
      },
      b: {
        loraId: bId,
        strength: Number.isFinite(Number(b.strength)) ? clamp(Number(b.strength), 0.05, 1) : normalizedCases.b.strength
      }
    };
  }

  function initializeFromStorage() {
    var persisted = readPersisted();
    var profiles = currentProfiles();
    var models = currentModels();
    state.draft = normalizeDraft(persisted && persisted.draft, profiles, models);
    state.history = persisted && Array.isArray(persisted.history)
      ? persisted.history.map(normalizeStoredEntry).filter(Boolean).slice(0, MAX_HISTORY)
      : [];
  }

  function draftSnapshot() {
    var draft = state.draft || {};
    return {
      version: STORE_VERSION,
      draft: {
        prompt: cleanPrompt(draft.prompt),
        baseId: cleanText(draft.baseId, 160),
        workflow: cleanText(draft.workflow, 160),
        ratio: RATIOS.indexOf(draft.ratio) >= 0 ? draft.ratio : '自动',
        mp: MPS.indexOf(Number(draft.mp)) >= 0 ? Number(draft.mp) : 0.5,
        speed: SPEEDS.indexOf(draft.speed) >= 0 ? draft.speed : '自动',
        accel: ACCELS.indexOf(draft.accel) >= 0 ? draft.accel : '自动',
        seed: /^\d{1,10}$/.test(String(draft.seed || '')) ? String(draft.seed) : '',
        preset: cleanText(draft.preset, 40),
        a: {
          loraId: cleanText(draft.a && draft.a.loraId, 160),
          strength: clamp(Number(draft.a && draft.a.strength) || 0.65, 0.05, 1)
        },
        b: {
          loraId: cleanText(draft.b && draft.b.loraId, 160),
          strength: clamp(Number(draft.b && draft.b.strength) || 0.65, 0.05, 1)
        }
      },
      history: state.history.map(normalizeStoredEntry).filter(Boolean).slice(0, MAX_HISTORY)
    };
  }

  function persistNow() {
    if (state.persistTimer) {
      clearTimeout(state.persistTimer);
      state.persistTimer = null;
    }
    var storage = getStorage();
    if (!storage || typeof storage.setItem !== 'function' || !state.draft) return false;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(draftSnapshot()));
      return true;
    } catch (error) {
      return false;
    }
  }

  function schedulePersist() {
    if (state.persistTimer) clearTimeout(state.persistTimer);
    state.persistTimer = setTimeout(function () {
      state.persistTimer = null;
      persistNow();
    }, 180);
  }

  function loadCatalog(force) {
    var profiles = currentProfiles();
    var models = currentModels();
    if (!force && profiles.length && models.length) return Promise.resolve({ profiles: profiles, models: models });
    if (state.catalogLoading) return state.catalogLoading;
    var b = getB();
    if (!b || typeof b.api !== 'function') {
      state.catalogError = '服务接口尚未就绪，无法读取工作流与模型';
      return Promise.resolve({ profiles: profiles, models: models });
    }
    var requests = [];
    var needProfiles = force || !profiles.length;
    var needModels = force || !models.length;
    if (needProfiles) requests.push(Promise.resolve(b.api('c2-profiles')));
    if (needModels) requests.push(Promise.resolve(b.api('models')));
    state.catalogError = '';
    state.catalogLoading = Promise.all(requests).then(function (answers) {
      var cursor = 0;
      if (needProfiles) {
        var profileAnswer = answers[cursor++];
        state.catalogProfiles = normalizeProfiles(profileAnswer && profileAnswer.profiles);
      }
      if (needModels) {
        var modelAnswer = answers[cursor++];
        state.catalogModels = normalizeModels(modelAnswer && modelAnswer.models);
      }
      state.catalogLoading = null;
      return { profiles: currentProfiles(), models: currentModels() };
    }).catch(function (error) {
      state.catalogLoading = null;
      state.catalogError = safeError(error);
      return { profiles: currentProfiles(), models: currentModels() };
    });
    return state.catalogLoading;
  }

  function regionalBases() {
    return baseChoices(currentProfiles(), currentModels());
  }

  function regionalLoras(baseId) {
    var profiles = currentProfiles();
    var models = currentModels();
    return loraChoices(models, familyForBase(profiles, models, baseId));
  }

  function regionalWorkflows(baseId) {
    return profilesForBase(currentProfiles(), baseId);
  }

  function resetDraftForCatalog() {
    var profiles = currentProfiles();
    var models = currentModels();
    var persisted = readPersisted();
    state.draft = normalizeDraft(state.draft || (persisted && persisted.draft), profiles, models);
  }

  function setFormBase(baseId) {
    var draft = state.draft;
    if (!draft || draft.baseId === baseId) return;
    var models = currentModels();
    var families = currentProfiles();
    var family = familyForBase(families, models, baseId);
    var loras = loraChoices(models, family);
    var cases = autoCases(loras);
    draft.baseId = baseId;
    draft.workflow = '';
    draft.preset = cases.preset;
    draft.a = cases.a;
    draft.b = cases.b;
    state.confirmOpen = false;
    state.pendingPlan = null;
    persistNow();
  }

  function applyPreset(presetKey) {
    var draft = state.draft;
    if (!draft) return false;
    var loras = regionalLoras(draft.baseId);
    if (presetKey === 'styles' && loras.length < 2) {
      notify('当前架构至少需要两款普通 LoRA，才能进行双风格对照');
      return false;
    }
    if ((presetKey === 'weight' || presetKey === 'baseline') && !loras.length) {
      notify('当前架构没有可用普通 LoRA，无法建立该对照');
      return false;
    }
    if (presetKey === 'styles') {
      draft.a = { loraId: loras[0].id, strength: 0.65 };
      draft.b = { loraId: loras[1].id, strength: 0.65 };
    } else if (presetKey === 'weight') {
      draft.a = { loraId: loras[0].id, strength: 0.4 };
      draft.b = { loraId: loras[0].id, strength: 0.85 };
    } else {
      draft.a = { loraId: '', strength: 0.65 };
      draft.b = { loraId: loras[0].id, strength: 0.65 };
    }
    draft.preset = presetKey;
    state.confirmOpen = false;
    state.pendingPlan = null;
    persistNow();
    return true;
  }

  function validateComparison() {
    var draft = state.draft;
    if (!draft) return '实验设置尚未就绪';
    var loras = regionalLoras(draft.baseId);
    var allowed = Object.create(null);
    loras.forEach(function (lora) { allowed[lora.id] = true; });
    if (draft.a.loraId && !allowed[draft.a.loraId]) return '方案 A 的 LoRA 不属于当前底模架构，请重新选择';
    if (draft.b.loraId && !allowed[draft.b.loraId]) return '方案 B 的 LoRA 不属于当前底模架构，请重新选择';
    if (!draft.a.loraId && !draft.b.loraId) return '当前双案都未使用 LoRA，无法形成有效对照';
    if (draft.a.loraId === draft.b.loraId && Math.abs(Number(draft.a.strength) - Number(draft.b.strength)) < 0.0001) {
      return '方案 A 与方案 B 的 LoRA 和权重完全相同，请调整其中一项';
    }
    return '';
  }

  function buildPolicyRequest() {
    var draft = state.draft || {};
    var profiles = currentProfiles();
    var models = currentModels();
    var request = {
      profiles: profiles,
      models: models,
      baseId: draft.baseId,
      ratio: draft.ratio,
      mp: draft.mp,
      speed: draft.speed,
      accel: draft.accel,
      lab: true,
      prompt: cleanPrompt(draft.prompt),
      locks: { base: true, loras: true, steps: false, size: false, seed: true, count: true }
    };
    if (draft.workflow) request.workflow = draft.workflow;
    return request;
  }

  function resolveSharedPlan() {
    var draft = state.draft;
    if (!draft) return { ok: false, error: '实验设置尚未就绪' };
    var profiles = currentProfiles();
    var models = currentModels();
    if (!profiles.length) return { ok: false, error: state.catalogError || '没有可用的真实工作流配置' };
    if (!draft.baseId) return { ok: false, error: '没有可用底模' };
    if (!models.some(function (model) { return model.id === draft.baseId && model.kind === 'base' && model.available !== false; })) {
      return { ok: false, error: '所选底模模型档案不可用' };
    }
    var policy = getPolicy();
    if (!policy) return { ok: false, error: '参数建议器尚未就绪，无法计算真实参数' };
    var request = buildPolicyRequest();
    var resolved;
    try {
      resolved = policy.resolve(request);
    } catch (error) {
      return { ok: false, error: safeError(error) };
    }
    if (!resolved || typeof resolved !== 'object') return { ok: false, error: '参数策略返回无效结果' };
    var workflowId = cleanText(resolved.workflow, 160);
    var profile = workflowId
      ? profiles.find(function (item) { return item.id === workflowId && item.baseId === draft.baseId; }) || null
      : null;
    if (!workflowId || !profile) return { ok: false, error: '参数策略未返回可用的工作流模板' };
    var width = Number(resolved.width);
    var height = Number(resolved.height);
    var steps = Number(resolved.steps);
    if (!finiteInteger(width, 64, 8192) || !finiteInteger(height, 64, 8192)) {
      return { ok: false, error: '策略返回的尺寸无效，未执行实验' };
    }
    if (!finiteInteger(steps, 1, 200)) return { ok: false, error: '策略返回的采样步数无效，未执行实验' };
    if (resolved.baseId && resolved.baseId !== draft.baseId) {
      return { ok: false, error: '策略未保留所选底模，请确认底模锁定兼容性' };
    }
    var modelsCurrent = models;
    var baseModel = modelById(modelsCurrent, draft.baseId);
    var baseName = cleanName(profile.baseName || (baseModel && baseModel.name) || draft.baseId, 512);
    var requestWorkflow = draft.workflow || '';
    return {
      ok: true,
      profiles: profiles,
      models: models,
      policy: {
        workflow: workflowId,
        workflowName: profile.id,
        hash: profile.hash || '',
        baseId: draft.baseId,
        baseName: baseName,
        family: cleanText(resolved.family || profile.family || (baseModel && baseModel.family), 80),
        width: width,
        height: height,
        steps: steps,
        accelerated: resolved.accelerated === true,
        acceleration: cleanText(resolved.acceleration || (resolved.accelerated === true ? '安全加速' : '原生'), 120),
        reason: cleanText(resolved.reason || '已按共用策略匹配工作流与参数', 400),
        params: resolved.params && typeof resolved.params === 'object' ? resolved.params : {
          width: width,
          height: height,
          steps: steps
        },
        explicitWorkflow: Boolean(requestWorkflow),
        accelMode: draft.accel
      }
    };
  }

  function sanitizeCase(draftCase, models) {
    var value = draftCase && typeof draftCase === 'object' ? draftCase : {};
    var loraId = cleanText(value.loraId, 160);
    var lora = modelById(models, loraId);
    return {
      loraId: lora && lora.kind === 'lora' && isOrdinaryLora(lora) ? lora.id : '',
      loraName: lora && isOrdinaryLora(lora) ? lora.name : '',
      strength: lora ? clamp(Number(value.strength) || 0.65, 0.05, 1) : 0
    };
  }

  function buildExperimentPlan() {
    var shared = resolveSharedPlan();
    if (!shared.ok) return { ok: false, error: shared.error };
    var draft = state.draft || {};
    var prompt = cleanPrompt(draft.prompt).trim();
    if (!prompt) return { ok: false, error: '请先填写一句话需求' };
    var comparisonError = validateComparison();
    if (comparisonError) return { ok: false, error: comparisonError };
    var models = shared.models;
    var caseA = sanitizeCase(draft.a, models);
    var caseB = sanitizeCase(draft.b, models);
    if (caseA.loraId === caseB.loraId && (caseA.loraId === '' || Math.abs(caseA.strength - caseB.strength) < 0.0001)) {
      return { ok: false, error: '两个方案完全相同，请调整 LoRA 或权重' };
    }
    var seed = String(draft.seed || '').trim();
    if (seed) {
      if (!/^\d{1,10}$/.test(seed) || Number(seed) > 4294967292) {
        return { ok: false, error: '种子需为 0 至 4294967292 的整数，或留空自动生成' };
      }
    } else {
      seed = randomSeed();
    }
    var experimentId = 'c2lab-' + Date.now().toString(36) + '-' + randomToken(6);
    var s = getS();
    var project = cleanText(s.project || 'studio', 120) || 'studio';
    var plan = {
      experimentId: experimentId,
      session: 'c2lab-' + randomToken(14),
      project: project,
      prompt: prompt,
      seed: seed,
      workflow: shared.policy.workflow,
      workflowName: shared.policy.workflowName,
      baseId: shared.policy.baseId,
      baseName: shared.policy.baseName,
      family: shared.policy.family,
      width: shared.policy.width,
      height: shared.policy.height,
      steps: shared.policy.steps,
      accelerated: shared.policy.accelerated,
      acceleration: shared.policy.acceleration,
      reason: shared.policy.reason,
      ratio: draft.ratio,
      mp: draft.mp,
      speed: draft.speed,
      accel: draft.accel,
      params: shared.policy.params,
      a: caseA,
      b: caseB
    };
    return { ok: true, plan: plan };
  }

  function buildRunOneArgs(plan, caseKey) {
    var item = caseKey === 'b' ? plan.b : plan.a;
    var args = {
      workflow: plan.workflow,
      prompt: plan.prompt,
      seed: Number(plan.seed),
      baseId: plan.baseId,
      loras: item && item.loraId ? [{ id: item.loraId, strength: Number(item.strength) }] : [],
      session: plan.session,
      project: plan.project
    };
    var params = plan.params && typeof plan.params === 'object' ? plan.params : null;
    ['width', 'height', 'steps'].forEach(function (key) {
      if (params) {
        if (Object.prototype.hasOwnProperty.call(params, key) && Number.isFinite(Number(params[key]))) {
          args[key] = Number(params[key]);
        }
      } else if (Number.isFinite(Number(plan[key]))) {
        args[key] = Number(plan[key]);
      }
    });
    return args;
  }

  function normalizeRunResult(raw, caseKey) {
    if (!raw || typeof raw !== 'object') throw Error('生成接口未返回作品信息');
    var id = cleanText(raw.id, 256);
    if (!id) throw Error('生成接口未返回作品编号');
    var originalSrc = typeof raw.src === 'string' ? raw.src.trim() : '';
    var src = trustedImageSrc(originalSrc);
    return {
      id: id,
      src: src,
      title: cleanText(raw.title || ('实验 ' + String(caseKey || '').toUpperCase()), 180),
      imageRejected: Boolean(originalSrc && !src)
    };
  }

  function withTimeout(promise, timeoutMs, label) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        var error = Error(label + '超过 ' + formatDuration(timeoutMs) + '，已停止后续');
        error.code = 'TIMEOUT';
        reject(error);
      }, timeoutMs);
      Promise.resolve(promise).then(function (value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, function (error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  function emptyRunSlot(plan, key) {
    var item = key === 'b' ? plan.b : plan.a;
    return {
      status: 'queued',
      result: null,
      error: '',
      loraId: item.loraId || '',
      loraName: item.loraName || '',
      strength: item.strength || 0
    };
  }

  function executePlan(plan, options) {
    var settings = options || {};
    if (!plan || typeof settings.runOne !== 'function') {
      return Promise.reject(Error('实验执行器尚未就绪'));
    }
    var timeoutMs = Number(settings.timeoutMs) > 0 ? Number(settings.timeoutMs) : RUN_TIMEOUT_MS;
    var slots = {
      a: emptyRunSlot(plan, 'a'),
      b: emptyRunSlot(plan, 'b')
    };

    function runCase(key) {
      if (typeof settings.isCancelled === 'function' && settings.isCancelled()) {
        slots[key].status = 'skipped';
        slots[key].error = '用户已取消，未开始该方案';
        if (typeof settings.onUpdate === 'function') settings.onUpdate(key, clone(slots[key]));
        return Promise.resolve();
      }
      slots[key].status = 'running';
      if (typeof settings.onUpdate === 'function') settings.onUpdate(key, clone(slots[key]));
      var args = buildRunOneArgs(plan, key);
      var invocation;
      try {
        invocation = settings.runOne(args);
      } catch (error) {
        invocation = Promise.reject(error);
      }
      return withTimeout(invocation, timeoutMs, '方案 ' + key.toUpperCase() + ' ').then(function (raw) {
        slots[key].result = normalizeRunResult(raw, key);
        slots[key].status = 'ok';
        slots[key].error = '';
        if (typeof settings.onUpdate === 'function') settings.onUpdate(key, clone(slots[key]));
      }, function (error) {
        slots[key].status = 'error';
        slots[key].error = safeError(error);
        if (typeof settings.onUpdate === 'function') settings.onUpdate(key, clone(slots[key]));
        if (error && error.code === 'TIMEOUT') {
          slots[key].timedOut = true;
          if (typeof settings.stop === 'function') {
            try {
              var stopped = settings.stop();
              if (stopped && typeof stopped.catch === 'function') stopped.catch(function () {});
            } catch (ignored) {
              /* local timeout still blocks the next case */
            }
          }
        }
      });
    }

    return runCase('a').then(function () {
      if (slots.a.timedOut) {
        slots.b.status = 'skipped';
        slots.b.error = '方案 A 已超时，未启动后续生成';
        if (typeof settings.onUpdate === 'function') settings.onUpdate('b', clone(slots.b));
        return;
      }
      return runCase('b');
    }).then(function () {
      var status = 'failed';
      if (typeof settings.isCancelled === 'function' && settings.isCancelled()) status = 'cancelled';
      else if (slots.a.status === 'ok' && slots.b.status === 'ok') status = 'done';
      else if (slots.a.status === 'ok' || slots.b.status === 'ok') status = 'partial';
      return { status: status, a: clone(slots.a), b: clone(slots.b) };
    });
  }

  function notify(text) {
    var b = getB();
    if (b && typeof b.toast === 'function') {
      try {
        b.toast(cleanText(text, 300));
        return;
      } catch (error) {
        /* no-op */
      }
    }
  }

  function icon(name, size) {
    var path = ICONS[name] || ICONS.flask;
    var px = Number(size) > 0 ? Number(size) : 16;
    return '<svg width="' + px + '" height="' + px + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>';
  }

  function optionHtml(value, label, current) {
    var selected = String(value) === String(current) ? ' selected' : '';
    return '<option value="' + escapeHtml(value) + '"' + selected + '>' + escapeHtml(label) + '</option>';
  }

  function baseOptionsHtml(bases, current) {
    return bases.map(function (base) {
      return optionHtml(base.id, base.name, current);
    }).join('');
  }

  function workflowOptionsHtml(workflows, current) {
    var list = optionHtml('', '自动选择（策略默认优先安全加速）', current);
    workflows.forEach(function (workflow) {
      var suffix = workflow.accelerated ? ' · 加速' : ' · 原生';
      list += optionHtml(workflow.id, workflow.id + suffix, current);
    });
    return list;
  }

  function loraOptionsHtml(loras, current) {
    var html = optionHtml('', '基线（不使用 LoRA）', current);
    loras.forEach(function (lora) {
      html += optionHtml(lora.id, lora.name, current);
    });
    return html;
  }

  function ratioOptionsHtml(current) {
    return RATIOS.map(function (ratio) {
      return optionHtml(ratio, ratio === '自动' ? '自动（由需求推断）' : ratio, current);
    }).join('');
  }

  function mpOptionsHtml(current) {
    return MPS.map(function (mp) {
      return optionHtml(String(mp), mp + ' MP', String(current));
    }).join('');
  }

  function genericOptionsHtml(values, current) {
    return values.map(function (value) { return optionHtml(value, value, current); }).join('');
  }

  function effectiveAccelerationText(policy) {
    if (policy.accelerated) return policy.acceleration || '安全加速';
    return '原生（无安全加速或未启用）';
  }

  // 本机 c2-policy 算出来的步数/加速在提交前只是预估，必须明确标注（B-10）。
  var LOCAL_PLAN_LABEL = '参考（本机预估，提交以服务端为准）';
  var BACKEND_PLAN_LABEL = '服务端方案';

  /**
   * 归一化「要显示的方案数值」：只有拿到**同一模板、同一底模**的后端 /plan 时
   * 才逐字采用后端字段；否则一切都按「参考（本机预估）」呈现，绝不把本机数字
   * 当成提交方案。
   */
  function planFieldValues(source) {
    var input = source && typeof source === 'object' ? source : {};
    var local = input.local && typeof input.local === 'object' ? input.local : input;
    var backend = input.backendPlan && typeof input.backendPlan === 'object' ? input.backendPlan : null;
    var useBackend = Boolean(backend) && input.planSource === 'backend';
    var localSteps = Number(local.steps);
    var backendSteps = useBackend ? Number(backend.steps) : NaN;
    var steps = Number.isFinite(backendSteps) && backendSteps > 0
      ? Math.round(backendSteps)
      : (Number.isFinite(localSteps) && localSteps > 0 ? Math.round(localSteps) : null);
    var accelerated = useBackend && backend.accelerated !== undefined
      ? backend.accelerated === true
      : local.accelerated === true;
    var acceleration = useBackend && backend.acceleration !== undefined
      ? cleanText(backend.acceleration, 120)
      : cleanText(local.acceleration || '', 120);
    return {
      source: useBackend ? 'backend' : 'local',
      label: useBackend ? BACKEND_PLAN_LABEL : LOCAL_PLAN_LABEL,
      steps: steps,
      accelerated: accelerated,
      acceleration: acceleration,
      family: useBackend && backend.family ? cleanText(backend.family, 80) : cleanText(local.family || '', 80),
      workflow: useBackend && backend.workflow ? cleanText(backend.workflow, 160) : cleanText(local.workflow || '', 160),
      marked: !useBackend
    };
  }

  /** 方案来源标记：本机预估一律带「参考」，后端方案才写「服务端方案」。 */
  function planSourceHtml(values) {
    var source = values && values.source === 'backend' ? 'backend' : 'local';
    var label = values && values.label ? values.label : LOCAL_PLAN_LABEL;
    return '<span class="c2l-chip ' + (source === 'backend' ? 'c2l-chip-ok' : 'c2l-chip-warn')
      + '" data-c2l-plan-source="' + source + '">' + escapeHtml(label) + '</span>';
  }

  /**
   * 后端 /plan 是否适用于当前实验设置：模板与底模必须一致，否则宁可不显示，
   * 也不能拿另一次提交的方案冒充本次实验。
   */
  function backendPlanFor(policy) {
    if (!policy || typeof policy !== 'object') return null;
    var u = getU();
    if (!u || typeof u.backendPlan !== 'function') return null;
    var plan = null;
    try {
      plan = u.backendPlan();
    } catch (error) {
      return null;
    }
    if (!plan || typeof plan !== 'object') return null;
    var workflow = cleanName(plan.workflow, 160);
    if (workflow && workflow !== cleanName(policy.workflow, 160)) return null;
    var base = cleanName(plan.base, 240);
    if (base && policy.baseName && base !== cleanName(policy.baseName, 240)) return null;
    return plan;
  }

  function mpText(width, height) {
    if (!width || !height) return '—';
    return ((Number(width) * Number(height)) / 1000000).toFixed(2) + ' MP';
  }

  function caseConfigLabel(plan, key) {
    var item = key === 'b' ? plan.b : plan.a;
    if (!item || !item.loraId) return '基线（不使用 LoRA）';
    return (item.loraName || item.loraId) + ' · 权重 ' + Number(item.strength).toFixed(2);
  }

  function idNameMap(plan) {
    var models = plan.models || currentModels();
    var map = Object.create(null);
    models.forEach(function (model) { map[model.id] = model.name; });
    return map;
  }

  function currentEntryModels(entry) {
    var models = currentModels();
    if (!entry) return models;
    var missing = [];
    if (entry.baseId && !models.some(function (model) { return model.id === entry.baseId; })) {
      missing.push({ id: entry.baseId, name: entry.baseName || entry.baseId, kind: 'base', family: entry.family, available: true });
    }
    ['a', 'b'].forEach(function (key) {
      var slot = entry[key];
      if (slot && slot.loraId && !models.some(function (model) { return model.id === slot.loraId; })) {
        missing.push({ id: slot.loraId, name: slot.loraName || slot.loraId, kind: 'lora', family: entry.family, available: true });
      }
    });
    if (missing.length) return models.concat(missing);
    return models;
  }

  function caseDisplayName(entry, key) {
    var item = key === 'b' ? entry.b : entry.a;
    if (!item || !item.loraId) return '基线（不使用 LoRA）';
    var name = item.loraName || loraNameOf(item.loraId, currentEntryModels(entry)) || item.loraId;
    return name + ' · 权重 ' + Number(item.strength).toFixed(2);
  }

  function policySummaryHtml(shared, draft) {
    if (!shared.ok) {
      return [
        '<div class="c2l-aside-card c2l-aside-warn">',
        '<span class="c2l-aside-label">参数准备</span>',
        '<strong>当前无法计算实际参数</strong>',
        '<p>' + escapeHtml(shared.error) + '</p>',
        '</div>'
      ].join('');
    }
    var policy = shared.policy;
    var backend = backendPlanFor(policy);
    var planValues = planFieldValues({ local: policy, backendPlan: backend, planSource: backend ? 'backend' : 'local' });
    var fallback = draft && draft.accel === '加速' && !policy.accelerated;
    var stepText = (planValues.steps !== null ? planValues.steps + ' 步' : '—') + (planValues.marked ? '（参考）' : '');
    return [
      '<div class="c2l-aside-card c2l-aside-plan">',
      '<div class="c2l-aside-head"><span class="c2l-aside-label">实际参数</span>' + planSourceHtml(planValues) + '<span class="c2l-chip ' + (policy.accelerated ? 'c2l-chip-ok' : 'c2l-chip-neutral') + '">' + escapeHtml(policy.accelerated ? '安全加速' : '原生') + '</span></div>',
      '<dl class="c2l-facts">',
      '<div><dt>底模</dt><dd>' + escapeHtml(policy.baseName) + '</dd></div>',
      '<div><dt>架构</dt><dd>' + escapeHtml(policy.family || '未知') + '</dd></div>',
      '<div><dt>模板</dt><dd>' + escapeHtml(policy.workflow) + '</dd></div>',
      '<div><dt>尺寸</dt><dd>' + escapeHtml(policy.width + ' × ' + policy.height) + ' <small>' + escapeHtml(mpText(policy.width, policy.height)) + '</small></dd></div>',
      '<div><dt>采样</dt><dd>' + escapeHtml(stepText) + '</dd></div>',
      '<div><dt>加速</dt><dd>' + escapeHtml(effectiveAccelerationText(policy)) + '</dd></div>',
      '</dl>',
      fallback ? '<p class="c2l-fallback-note">' + icon('alert', 14) + '当前底模没有已验证的安全加速模板，已明确回退原生。</p>' : '',
      '<p class="c2l-reason"><b>匹配理由</b>' + escapeHtml(policy.reason) + '</p>',
      '</div>',
      '<div class="c2l-budget-card">',
      '<span class="c2l-aside-label">本次预算</span>',
      '<div class="c2l-budget-main"><strong>2 张</strong><span>A 1 张 · B 1 张</span></div>',
      '<p>确认后依次调用一次真实生成接口；取消只阻止尚未开始的下一张。</p>',
      '</div>'
    ].join('');
  }

  function renderCaseCard(plan, key, loras) {
    var item = key === 'b' ? plan.b : plan.a;
    var isBaseline = !item.loraId;
    var letter = key.toUpperCase();
    return [
      '<section class="c2l-case c2l-case-' + key + '" data-c2l-case="' + key + '">',
      '<div class="c2l-case-head"><span class="c2l-letter c2l-letter-' + key + '">' + letter + '</span><div><h3>方案 ' + letter + '</h3><p>共享底模、种子、尺寸与步数</p></div></div>',
      '<label class="c2l-field"><span>普通 LoRA</span><select data-c2l-field="lora-' + key + '" aria-label="方案 ' + letter + ' LoRA">' + loraOptionsHtml(loras, item.loraId) + '</select></label>',
      '<label class="c2l-field c2l-weight-field"><span>权重 <output data-c2l-weight-label="' + key + '">' + (isBaseline ? '—' : Number(item.strength).toFixed(2)) + '</output></span><input type="range" min="0.05" max="1" step="0.05" value="' + Number(item.strength).toFixed(2) + '" data-c2l-field="weight-' + key + '" aria-label="方案 ' + letter + ' 权重"' + (isBaseline ? ' disabled' : '') + '></label>',
      '<p class="c2l-case-note">' + escapeHtml(isBaseline ? '基线不附加任何 LoRA，不会把加速件当普通风格。' : '仅从当前架构的可用普通风格中选择。') + '</p>',
      '</section>'
    ].join('');
  }

  function renderPrepare(shared, loras, readiness) {
    var draft = state.draft;
    var bases = regionalBases();
    var workflows = regionalWorkflows(draft.baseId);
    var casesError = validateComparison();
    var hasPrompt = Boolean(cleanPrompt(draft.prompt).trim());
    var formError = state.formError ? '<div class="c2l-alert" role="alert">' + icon('alert', 16) + '<span>' + escapeHtml(state.formError) + '</span></div>' : '';
    var readinessText = readiness || (!shared.ok
      ? shared.error
      : !hasPrompt
        ? '填写一句话需求后即可进入双图确认；参数预览已按当前共享设置计算。'
        : casesError || '设置已就绪，可进入双图确认。');
    var ready = shared.ok && hasPrompt && !casesError;
    var promptCount = cleanPrompt(draft.prompt).length;
    return [
      '<div class="c2l-page" data-c2l-view="prepare">',
      '<div class="c2l-main-column">',
      '<section class="c2l-card c2l-prompt-card">',
      '<div class="c2l-card-head"><div><span class="c2l-eyebrow">一句话需求</span><h2>描述你要验证的画面</h2></div><span class="c2l-count" data-c2l-count>' + promptCount + ' / 8000</span></div>',
      '<textarea data-c2l-field="prompt" rows="3" maxlength="8000" placeholder="写明主体、光线、风格与构图，例如：雨后海岸的蓝调时刻，电影胶片质感，广角构图" aria-label="一句话需求">' + escapeHtml(draft.prompt) + '</textarea>',
      '<p class="c2l-hint">两个方案使用完全相同的提示词、种子、底模、尺寸和采样步数，只改变普通 LoRA 或权重。</p>',
      '</section>',
      formError,
      '<section class="c2l-card">',
      '<div class="c2l-card-head"><div><span class="c2l-eyebrow">共享设置</span><h2>固定变量</h2></div><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="shuffle-seed">' + icon('shuffle', 15) + '<span>随机种子</span></button></div>',
      '<div class="c2l-control-grid">',
      '<label class="c2l-field"><span>底模</span><select data-c2l-field="base" aria-label="底模">' + baseOptionsHtml(bases, draft.baseId) + '</select></label>',
      '<label class="c2l-field"><span>工作流</span><select data-c2l-field="workflow" aria-label="工作流">' + workflowOptionsHtml(workflows, draft.workflow) + '</select></label>',
      '<label class="c2l-field"><span>比例</span><select data-c2l-field="ratio" aria-label="比例">' + ratioOptionsHtml(draft.ratio) + '</select></label>',
      '<label class="c2l-field"><span>总像素</span><select data-c2l-field="mp" aria-label="总像素">' + mpOptionsHtml(draft.mp) + '</select></label>',
      '<label class="c2l-field"><span>速度策略</span><select data-c2l-field="speed" aria-label="速度策略">' + genericOptionsHtml(SPEEDS, draft.speed) + '</select></label>',
      '<label class="c2l-field"><span>加速策略</span><select data-c2l-field="accel" aria-label="加速策略">' + genericOptionsHtml(ACCELS, draft.accel) + '</select></label>',
      '<label class="c2l-field"><span>共享种子</span><input type="text" inputmode="numeric" maxlength="10" value="' + escapeHtml(draft.seed) + '" placeholder="留空则本次自动生成" data-c2l-field="seed" aria-label="共享种子"></label>',
      '</div>',
      '<p class="c2l-hint">' + icon('lock', 14) + '采样步数随底模、加速策略与真实工作流同步，由参数建议统一给出，不在此处手填。</p>',
      '</section>',
      '<section class="c2l-card">',
      '<div class="c2l-card-head"><div><span class="c2l-eyebrow">对照变量</span><h2>方案 A / B</h2></div><div class="c2l-presets" role="group" aria-label="对照预设">' + PRESETS.map(function (preset) {
        return '<button type="button" class="c2l-preset' + (draft.preset === preset.key ? ' is-active' : '') + '" data-c2l-action="preset" data-preset="' + preset.key + '" aria-pressed="' + (draft.preset === preset.key ? 'true' : 'false') + '">' + escapeHtml(preset.label) + '</button>';
      }).join('') + '</div></div>',
      loras.length ? '' : '<div class="c2l-alert c2l-alert-info" role="status">' + icon('alert', 16) + '<span>当前底模架构没有可用普通 LoRA，因此无法构成同底模双案；可切换底模或从研究实验室检查工作流。</span></div>',
      '<div class="c2l-cases-grid">' + renderCaseCard(draft, 'a', loras) + renderCaseCard(draft, 'b', loras) + '</div>',
      '</section>',
      '<div class="c2l-readiness' + (ready ? ' is-ready' : '') + '" data-c2l-readiness role="status">' + icon(ready ? 'check' : 'alert', 16) + '<span>' + escapeHtml(readinessText) + '</span></div>',
      '<div class="c2l-actions">',
      '<button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="open-research">' + icon('flask', 15) + '<span>研究实验室</span></button>',
      '<button type="button" class="c2l-btn c2l-btn-primary" data-c2l-action="prepare-run"' + (ready ? '' : ' disabled') + '>' + icon('arrow', 16) + '<span>检查并确认双图</span></button>',
      '</div>',
      '</div>',
      '<aside class="c2l-side-column" data-c2l-plan-aside>' + policySummaryHtml(shared, draft) + '</aside>',
      '</div>'
    ].join('');
  }

  function renderConfirm(plan) {
    var selectedWorkflow = plan.workflowName && plan.workflowName !== plan.workflow ? plan.workflowName + ' (' + plan.workflow + ')' : plan.workflow;
    var backend = backendPlanFor(plan);
    var planValues = planFieldValues({ local: plan, backendPlan: backend, planSource: backend ? 'backend' : 'local' });
    var stepText = (planValues.steps !== null ? planValues.steps + ' 步' : '—') + (planValues.marked ? '（参考）' : '');
    return [
      '<div class="c2l-page" data-c2l-view="confirm">',
      '<div class="c2l-confirm-layout">',
      '<section class="c2l-card c2l-confirm-card">',
      '<div class="c2l-card-head"><div><span class="c2l-eyebrow">最终确认</span><h2>确认真实生成 2 张对照图</h2></div>' + planSourceHtml(planValues) + '<span class="c2l-chip c2l-chip-warn">2 次调用</span></div>',
      '<div class="c2l-alert c2l-alert-warn" role="note">' + icon('alert', 16) + '<span>确认后将依次调用真实生成接口。当前已提交的图片无法保证立即中止，但取消会阻止尚未开始的下一张。</span></div>',
      '<dl class="c2l-confirm-facts">',
      '<div><dt>一句话需求</dt><dd>' + escapeHtml(plan.prompt) + '</dd></div>',
      '<div><dt>共享底模</dt><dd>' + escapeHtml(plan.baseName) + ' <small>' + escapeHtml(plan.family) + '</small></dd></div>',
      '<div><dt>实际工作流</dt><dd>' + escapeHtml(selectedWorkflow) + '</dd></div>',
      '<div><dt>实际尺寸 / 步数</dt><dd>' + escapeHtml(plan.width + ' × ' + plan.height + ' · ' + stepText + ' · ' + mpText(plan.width, plan.height)) + '</dd></div>',
      '<div><dt>加速结果</dt><dd>' + escapeHtml(plan.accelerated ? plan.acceleration : '原生回退') + '</dd></div>',
      '<div><dt>匹配理由</dt><dd>' + escapeHtml(plan.reason) + '</dd></div>',
      '<div><dt>共享种子</dt><dd>' + escapeHtml(plan.seed) + '</dd></div>',
      '</dl>',
      '<div class="c2l-confirm-cases">',
      '<div class="c2l-confirm-case c2l-case-a"><span class="c2l-letter c2l-letter-a">A</span><div><strong>方案 A · 1 张</strong><p>' + escapeHtml(caseConfigLabel(plan, 'a')) + '</p></div></div>',
      '<div class="c2l-confirm-case c2l-case-b"><span class="c2l-letter c2l-letter-b">B</span><div><strong>方案 B · 1 张</strong><p>' + escapeHtml(caseConfigLabel(plan, 'b')) + '</p></div></div>',
      '</div>',
      '<div class="c2l-actions">',
      '<button type="button" class="c2l-btn c2l-btn-secondary" data-c2l-action="back-edit">' + icon('arrow', 15) + '<span>返回修改</span></button>',
      '<button type="button" class="c2l-btn c2l-btn-primary" data-c2l-action="confirm-run">' + icon('play', 15) + '<span>确认生成 2 张</span></button>',
      '</div>',
      '</section>',
      '<aside class="c2l-side-column">' + [
        '<div class="c2l-aside-card"><span class="c2l-aside-label">预算</span><strong class="c2l-big-budget">2 张</strong><p>方案 A 一次，方案 B 一次。每次完成或失败都会在当前页明确显示。</p></div>',
        '<div class="c2l-aside-card"><span class="c2l-aside-label">安全边界</span><p>只提交所选真实底模、已验证工作流、普通 LoRA 与合法参数；不会注入加速 LoRA。</p></div>'
      ].join('') + '</aside>',
      '</div>',
      '</div>'
    ].join('');
  }

  function slotStatusLabel(slot) {
    if (!slot) return '排队中';
    if (slot.status === 'running') return '生成中';
    if (slot.status === 'ok') return '已完成';
    if (slot.status === 'error') return '失败';
    if (slot.status === 'skipped') return '已取消';
    return '排队中';
  }

  function renderImageOrPlaceholder(src, title, warning) {
    if (src) {
      return '<img class="c2l-result-image" data-c2l-image src="' + escapeHtml(src) + '" alt="' + escapeHtml(title) + '" loading="lazy">';
    }
    var text = warning || '等待真实生成结果';
    return '<div class="c2l-image-placeholder">' + icon('image', 28) + '<span>' + escapeHtml(text) + '</span></div>';
  }

  function renderRunCard(plan, key, slot, live) {
    var item = key === 'b' ? plan.b : plan.a;
    var letter = key.toUpperCase();
    var status = slot ? slot.status : 'queued';
    var result = slot && slot.result;
    var imageHtml = result && result.src
      ? renderImageOrPlaceholder(result.src, result.title || ('方案 ' + letter), '')
      : '<div class="c2l-image-placeholder' + (status === 'running' ? ' is-running' : '') + '">' + (status === 'running' ? '<span class="c2l-spinner" aria-hidden="true"></span>' : icon(status === 'error' || status === 'skipped' ? 'alert' : 'image', 28)) + '<span>' + escapeHtml(status === 'running' ? '正在生成方案 ' + letter : (slot && slot.error ? slot.error : status === 'queued' ? '排队中' : '等待结果')) + '</span></div>';
    var message = '';
    if (slot && slot.status === 'error') message = '<p class="c2l-slot-error" role="alert">' + icon('alert', 14) + '<span>' + escapeHtml(slot.error || '生成失败') + '</span></p>';
    if (slot && slot.status === 'skipped') message = '<p class="c2l-slot-skip">' + icon('stop', 14) + '<span>' + escapeHtml(slot.error || '已取消') + '</span></p>';
    if (result && result.imageRejected) message = '<p class="c2l-slot-skip">' + icon('alert', 14) + '<span>返回图片地址未通过同源校验，已隐藏。</span></p>';
    return [
      '<article class="c2l-result-card c2l-result-' + key + '" data-c2l-result="' + key + '">',
      '<div class="c2l-result-media">' + imageHtml + '<span class="c2l-result-tag"><i></i>方案 ' + letter + '</span><span class="c2l-status-pill c2l-status-' + status + '">' + escapeHtml(slotStatusLabel(slot)) + '</span></div>',
      '<div class="c2l-result-body">',
      '<div class="c2l-result-head"><div><h3>方案 ' + letter + '</h3><p>' + escapeHtml(item && item.loraId ? (item.loraName || item.loraId) + ' · 权重 ' + Number(item.strength).toFixed(2) : '基线（不使用 LoRA）') + '</p></div></div>',
      message,
      '<span class="c2l-result-meta">种子 ' + escapeHtml(plan.seed) + ' · ' + escapeHtml(plan.width + '×' + plan.height) + ' · ' + escapeHtml(plan.steps + ' 步') + '</span>',
      live ? '' : '<div class="c2l-result-actions"><button type="button" class="c2l-btn c2l-btn-primary" data-c2l-action="adopt" data-case="' + key + '"' + (!result || status !== 'ok' ? ' disabled' : '') + '>' + icon('check', 14) + '<span>' + escapeHtml(status === 'ok' ? '采用方案 ' + letter + ' 参数' : '无法采用') + '</span></button></div>',
      '</div>',
      '</article>'
    ].join('');
  }

  function renderRunning() {
    var run = state.run;
    if (!run) return '';
    var plan = run.plan;
    return [
      '<div class="c2l-page" data-c2l-view="running" aria-busy="true">',
      '<section class="c2l-run-hero c2l-card">',
      '<div><span class="c2l-eyebrow">真实生成中</span><h2>同种子双案正在运行</h2><p>方案 A 与方案 B 依次调用真实接口；切到其他页面不会取消当前任务。</p></div>',
      '<div class="c2l-run-meta"><span>种子 <b>' + escapeHtml(plan.seed) + '</b></span><span>底模 <b>' + escapeHtml(plan.baseName) + '</b></span><span>尺寸 <b>' + escapeHtml(plan.width + '×' + plan.height) + '</b></span><span>步数 <b>' + escapeHtml(plan.steps) + '</b></span></div>',
      '</section>',
      '<div class="c2l-progress c2l-progress-indeterminate" role="progressbar" aria-label="双案生成进行中"><span></span></div>',
      '<div class="c2l-results-grid">' + renderRunCard(plan, 'a', run.a, true) + renderRunCard(plan, 'b', run.b, true) + '</div>',
      '<div class="c2l-actions c2l-run-actions">',
      '<p class="c2l-run-note">' + icon('lock', 14) + '<span>已请求的当前图片可能继续返回；取消后不会再开始下一张。</span></p>',
      '<button type="button" class="c2l-btn c2l-btn-danger" data-c2l-action="cancel-run" data-c2l-confirm-cancel="' + (run.cancelRequested ? 'true' : 'false') + '"' + (run.cancelRequested ? ' disabled' : '') + '>' + icon('stop', 15) + '<span>' + escapeHtml(run.cancelRequested ? '已请求取消，等待当前结果' : '取消并阻止后续') + '</span></button>',
      '</div>',
      '</div>'
    ].join('');
  }

  function renderResults() {
    var entry = state.currentEntry;
    if (!entry) return '';
    var slotA = clone(entry.a);
    var slotB = clone(entry.b);
    if (slotA && slotA.result) slotA.result.src = resolveEntryResultSrc(entry, 'a');
    if (slotB && slotB.result) slotB.result.src = resolveEntryResultSrc(entry, 'b');
    var planView = {
      prompt: entry.prompt,
      seed: entry.seed,
      workflow: entry.workflow,
      workflowName: entry.workflowName,
      baseId: entry.baseId,
      baseName: entry.baseName,
      family: entry.family,
      width: entry.width,
      height: entry.height,
      steps: entry.steps,
      accelerated: entry.accelerated,
      acceleration: entry.acceleration,
      reason: entry.reason,
      ratio: entry.ratio,
      mp: entry.mp,
      speed: entry.speed,
      accel: entry.accel,
      a: entry.a,
      b: entry.b
    };
    var statusMap = { done: '已完成', partial: '部分完成', failed: '未完成', cancelled: '已取消' };
    var summary = statusMap[entry.status] || '结果';
    var aCard = renderRunCard(planView, 'a', slotA, false);
    var bCard = renderRunCard(planView, 'b', slotB, false);
    return [
      '<div class="c2l-page" data-c2l-view="results">',
      '<section class="c2l-results-brief c2l-card">',
      '<div><span class="c2l-eyebrow">对照结果 · ' + escapeHtml(summary) + '</span><h2>' + escapeHtml(entry.prompt || '同种子对照') + '</h2><p>' + escapeHtml(entry.baseName) + ' · 模板 ' + escapeHtml(entry.workflow) + ' · ' + escapeHtml(entry.accelerated ? (entry.acceleration || '安全加速') : '原生回退') + '</p></div>',
      '<div class="c2l-brief-chips"><span>种子 ' + escapeHtml(entry.seed) + '</span><span>' + escapeHtml(entry.width + '×' + entry.height) + '</span><span>' + escapeHtml(entry.steps + ' 步') + '</span><span>' + escapeHtml(mpText(entry.width, entry.height)) + '</span></div>',
      '</section>',
      '<div class="c2l-reason-strip"><b>匹配理由</b><span>' + escapeHtml(entry.reason || '已按共用策略匹配') + '</span></div>',
      '<div class="c2l-results-grid">' + aCard + bCard + '</div>',
      '<div class="c2l-actions c2l-result-actions-row">',
      '<button type="button" class="c2l-btn c2l-btn-secondary" data-c2l-action="retry-same">' + icon('refresh', 15) + '<span>基于此设置再测</span></button>',
      '<button type="button" class="c2l-btn c2l-btn-secondary" data-c2l-action="open-gallery">' + icon('gallery', 15) + '<span>在作品库查看</span></button>',
      '<button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="open-research">' + icon('flask', 15) + '<span>研究实验室</span></button>',
      '</div>',
      '</div>'
    ].join('');
  }

  function historyStatusLabel(status) {
    if (status === 'done') return '已完成';
    if (status === 'partial') return '部分完成';
    if (status === 'cancelled') return '已取消';
    return '未完成';
  }

  function renderHistory() {
    if (!state.historyOpen) return '';
    var rows;
    if (!state.history.length) {
      rows = '<div class="c2l-history-empty">' + icon('history', 24) + '<strong>还没有实验记录</strong><p>确认并完成一次同种子对照后，真实结果与参数会保存在这个独立历史中。</p></div>';
    } else {
      rows = '<div class="c2l-history-list">' + state.history.map(function (entry) {
        var adopted = entry.adopted ? ' · 已采用 ' + entry.adopted.toUpperCase() : '';
        return [
          '<article class="c2l-history-item">',
          '<div class="c2l-history-top"><span>' + escapeHtml(formatDate(entry.createdAt)) + '</span><span class="c2l-status-pill c2l-status-' + escapeHtml(entry.status) + '">' + escapeHtml(historyStatusLabel(entry.status) + adopted) + '</span></div>',
          '<p class="c2l-history-prompt">' + escapeHtml(entry.prompt || '未填写需求') + '</p>',
          '<div class="c2l-history-config"><span><b>A</b> ' + escapeHtml(caseDisplayName(entry, 'a')) + '</span><span><b>B</b> ' + escapeHtml(caseDisplayName(entry, 'b')) + '</span></div>',
          '<div class="c2l-history-meta"><span>' + escapeHtml(entry.baseName) + '</span><span>' + escapeHtml(entry.width + '×' + entry.height) + '</span><span>' + escapeHtml(entry.steps + ' 步') + '</span><span>种子 ' + escapeHtml(entry.seed) + '</span></div>',
          '<div class="c2l-history-actions"><button type="button" class="c2l-btn c2l-btn-secondary" data-c2l-action="view-history" data-id="' + escapeHtml(entry.id) + '">查看结果</button><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="reuse-history" data-id="' + escapeHtml(entry.id) + '">复用设置</button></div>',
          '</article>'
        ].join('');
      }).join('') + '</div>';
    }
    var clearButtons = state.history.length
      ? (state.historyClearArmed
        ? '<span class="c2l-history-clear-copy">确认清空全部记录？不会删除作品库图片。</span><button type="button" class="c2l-btn c2l-btn-danger" data-c2l-action="clear-history-confirm">确认清空</button><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="clear-history-cancel">取消</button>'
        : '<span class="c2l-history-clear-copy">仅保存在当前浏览器，与作品库分离。</span><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="clear-history">清空记录</button>')
      : '<span class="c2l-history-clear-copy">独立存储键：' + escapeHtml(STORAGE_KEY) + '</span>';
    return [
      '<section class="c2l-history-panel" aria-label="实验历史">',
      '<div class="c2l-history-head"><div><span class="c2l-eyebrow">隔离历史</span><h2>实验记录</h2><p>最近 ' + state.history.length + ' 次同种子对照，仅保留参数与真实图片引用。</p></div><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="toggle-history">' + icon('x', 15) + '<span>收起</span></button></div>',
      rows,
      '<div class="c2l-history-foot">' + clearButtons + '</div>',
      '</section>'
    ].join('');
  }

  function render() {
    var root = state.root;
    if (!root || !state.draft) return;
    var shared = state.view === 'prepare' && !state.confirmOpen ? resolveSharedPlan() : { ok: false };
    var loras = regionalLoras(state.draft.baseId);
    var readiness = '';
    var body = '';
    var viewName = state.running ? 'running' : (state.confirmOpen && state.pendingPlan ? 'confirm' : state.view);
    if (state.running) body = renderRunning();
    else if (state.view === 'results' && state.currentEntry) body = renderResults();
    else if (state.confirmOpen && state.pendingPlan) body = renderConfirm(state.pendingPlan);
    else body = renderPrepare(shared, loras, readiness);
    var historyCount = state.history.length;
    var profileCount = currentProfiles().length;
    var html = [
      '<div class="c2l-root" data-c2l-root data-c2l-view="' + escapeHtml(viewName) + '">',
      '<header class="c2l-hero">',
      '<div class="c2l-hero-main"><span class="c2l-hero-icon">' + icon('flask', 22) + '</span><div><span class="c2l-kicker">AI 实验室</span><h1>同种子双案对照</h1><p>只改变 LoRA 或权重，其余条件保持一致。</p></div></div>',
      '<div class="c2l-hero-actions"><span class="c2l-service-chip' + (profileCount ? ' is-ready' : '') + '"><i></i>' + escapeHtml(profileCount ? profileCount + ' 个工作流可用' : '等待真实工作流') + '</span><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="toggle-history" aria-expanded="' + (state.historyOpen ? 'true' : 'false') + '">' + icon('history', 15) + '<span>实验记录</span><b class="c2l-count-badge">' + historyCount + '</b></button><button type="button" class="c2l-btn c2l-btn-quiet" data-c2l-action="open-research">' + icon('flask', 15) + '<span>研究实验室</span></button></div>',
      '</header>',
      body,
      renderHistory(),
      '</div>'
    ].join('');
    root.innerHTML = html;
    if (state.focusSelector) {
      var targetSelector = state.focusSelector;
      state.focusSelector = '';
      setTimeout(function () {
        if (!state.root) return;
        var target = state.root.querySelector(targetSelector);
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
      }, 0);
    }
  }

  function updatePromptUi() {
    var root = state.root;
    if (!root || !state.draft) return;
    var count = root.querySelector('[data-c2l-count]');
    if (count) count.textContent = cleanPrompt(state.draft.prompt).length + ' / 8000';
    var aside = root.querySelector('[data-c2l-plan-aside]');
    if (aside) aside.innerHTML = policySummaryHtml(resolveSharedPlan(), state.draft);
    var shared = resolveSharedPlan();
    var casesError = validateComparison();
    var hasPrompt = Boolean(cleanPrompt(state.draft.prompt).trim());
    var ready = shared.ok && hasPrompt && !casesError;
    var readiness = root.querySelector('[data-c2l-readiness]');
    if (readiness) {
      readiness.classList.toggle('is-ready', ready);
      var readinessText = !shared.ok
        ? shared.error
        : !hasPrompt
          ? '填写一句话需求后即可进入双图确认；参数预览已按当前共享设置计算。'
          : casesError || '设置已就绪，可进入双图确认。';
      readiness.innerHTML = icon(ready ? 'check' : 'alert', 16) + '<span>' + escapeHtml(readinessText) + '</span>';
    }
    var button = root.querySelector('[data-c2l-action="prepare-run"]');
    if (button) button.disabled = !ready;
  }

  function handleClick(event) {
    var raw = event.target;
    if (!raw || typeof raw.closest !== 'function') return;
    var target = raw.closest('[data-c2l-action]');
    if (!target || target.disabled) return;
    var action = target.getAttribute('data-c2l-action');
    if (action === 'open-research') {
      var b = getB();
      if (b && typeof b.open === 'function') {
        try {
          var opened = b.open('research');
          if (opened && typeof opened.catch === 'function') {
            opened.catch(function (error) { notify(safeError(error)); });
          }
        } catch (error) {
          notify(safeError(error));
        }
      } else {
        notify('研究实验室入口尚未接入');
      }
      return;
    }
    if (action === 'toggle-history') {
      state.historyOpen = !state.historyOpen;
      state.historyClearArmed = false;
      render();
      return;
    }
    if (action === 'shuffle-seed') {
      state.draft.seed = randomSeed();
      state.confirmOpen = false;
      state.pendingPlan = null;
      persistNow();
      state.focusSelector = '[data-c2l-action="shuffle-seed"]';
      render();
      notify('已生成新的共享种子 ' + state.draft.seed);
      return;
    }
    if (action === 'preset') {
      if (applyPreset(target.getAttribute('data-preset'))) {
        state.focusSelector = '[data-c2l-action="preset"][data-preset="' + String(target.getAttribute('data-preset')).replace(/"/g, '') + '"]';
        render();
      }
      return;
    }
    if (action === 'prepare-run') {
      var built = buildExperimentPlan();
      if (!built.ok) {
        state.formError = built.error;
        state.confirmOpen = false;
        state.pendingPlan = null;
        render();
        return;
      }
      state.pendingPlan = built.plan;
      state.confirmOpen = true;
      state.formError = '';
      state.view = 'prepare';
      persistNow();
      render();
      return;
    }
    if (action === 'back-edit') {
      state.confirmOpen = false;
      state.pendingPlan = null;
      render();
      return;
    }
    if (action === 'confirm-run') {
      confirmRun();
      return;
    }
    if (action === 'cancel-run') {
      cancelRun();
      return;
    }
    if (action === 'adopt') {
      adoptCase(target.getAttribute('data-case'));
      return;
    }
    if (action === 'retry-same') {
      state.view = 'prepare';
      state.confirmOpen = false;
      state.pendingPlan = null;
      state.formError = '';
      render();
      return;
    }
    if (action === 'open-gallery') {
      var helper = getB();
      if (helper && typeof helper.open === 'function') {
        try { helper.open('gallery'); } catch (error) { notify(safeError(error)); }
      }
      return;
    }
    if (action === 'view-history') {
      var id = cleanText(target.getAttribute('data-id'), 180);
      var found = state.history.find(function (entry) { return entry.id === id; });
      if (!found) {
        notify('未找到该实验记录');
        return;
      }
      state.currentEntry = clone(found);
      state.view = 'results';
      state.confirmOpen = false;
      state.historyOpen = false;
      render();
      return;
    }
    if (action === 'reuse-history') {
      var reuseId = cleanText(target.getAttribute('data-id'), 180);
      var reuse = state.history.find(function (entry) { return entry.id === reuseId; });
      if (!reuse) {
        notify('未找到该实验记录');
        return;
      }
      reuseHistory(reuse);
      return;
    }
    if (action === 'clear-history') {
      state.historyClearArmed = true;
      render();
      return;
    }
    if (action === 'clear-history-confirm') {
      state.history = [];
      state.historyClearArmed = false;
      persistNow();
      render();
      notify('实验记录已清空，作品库中的图片不受影响');
      return;
    }
    if (action === 'clear-history-cancel') {
      state.historyClearArmed = false;
      render();
    }
  }

  function handleInput(event) {
    var target = event.target;
    if (!target || !target.getAttribute || !state.draft) return;
    var field = target.getAttribute('data-c2l-field');
    if (!field) return;
    if (field === 'prompt') {
      state.draft.prompt = cleanPrompt(target.value);
      state.formError = '';
      schedulePersist();
      updatePromptUi();
      return;
    }
    if (field === 'weight-a' || field === 'weight-b') {
      var key = field.slice(-1);
      var value = clamp(Number(target.value) || 0.65, 0.05, 1);
      state.draft[key].strength = value;
      var output = state.root && state.root.querySelector('[data-c2l-weight-label="' + key + '"]');
      if (output) output.textContent = value.toFixed(2);
      state.formError = '';
      schedulePersist();
      return;
    }
    if (field === 'seed') {
      var clean = String(target.value || '').replace(/\D/g, '').slice(0, 10);
      if (clean && Number(clean) > 4294967292) clean = '4294967292';
      if (target.value !== clean) target.value = clean;
      state.draft.seed = clean;
      state.formError = '';
      schedulePersist();
    }
  }

  function handleChange(event) {
    var target = event.target;
    if (!target || !target.getAttribute || !state.draft) return;
    var field = target.getAttribute('data-c2l-field');
    if (!field) return;
    state.confirmOpen = false;
    state.pendingPlan = null;
    state.formError = '';
    if (field === 'prompt') {
      state.draft.prompt = cleanPrompt(target.value);
      persistNow();
      updatePromptUi();
      return;
    }
    if (field === 'seed') {
      var cleanSeed = String(target.value || '').replace(/\D/g, '').slice(0, 10);
      if (cleanSeed && Number(cleanSeed) > 4294967292) cleanSeed = '4294967292';
      if (target.value !== cleanSeed) target.value = cleanSeed;
      state.draft.seed = cleanSeed;
      persistNow();
      return;
    }
    if (field === 'weight-a' || field === 'weight-b') {
      var changedWeightKey = field.slice(-1);
      state.draft[changedWeightKey].strength = clamp(Number(target.value) || 0.65, 0.05, 1);
      persistNow();
      return;
    }
    if (field === 'base') {
      setFormBase(cleanText(target.value, 160));
      state.focusSelector = '[data-c2l-field="base"]';
      render();
      return;
    }
    if (field === 'workflow') {
      state.draft.workflow = cleanText(target.value, 160);
    } else if (field === 'ratio') {
      state.draft.ratio = RATIOS.indexOf(target.value) >= 0 ? target.value : '自动';
    } else if (field === 'mp') {
      state.draft.mp = MPS.indexOf(Number(target.value)) >= 0 ? Number(target.value) : 0.5;
    } else if (field === 'speed') {
      state.draft.speed = SPEEDS.indexOf(target.value) >= 0 ? target.value : '自动';
    } else if (field === 'accel') {
      state.draft.accel = ACCELS.indexOf(target.value) >= 0 ? target.value : '自动';
    } else if (field === 'lora-a' || field === 'lora-b') {
      var key = field.slice(-1);
      state.draft[key].loraId = cleanText(target.value, 160);
    } else {
      return;
    }
    persistNow();
    state.focusSelector = '[data-c2l-field="' + String(field).replace(/"/g, '') + '"]';
    render();
  }

  function handleKeydown(event) {
    if (!event || event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    if (state.running || state.confirmOpen) return;
    var target = event.target;
    if (!target || !target.getAttribute || target.getAttribute('data-c2l-field') !== 'prompt') return;
    event.preventDefault();
    var built = buildExperimentPlan();
    if (!built.ok) {
      state.formError = built.error;
      render();
      return;
    }
    state.pendingPlan = built.plan;
    state.confirmOpen = true;
    state.formError = '';
    render();
  }

  function bindRoot(root) {
    unbindRoot();
    var listeners = {
      click: handleClick,
      input: handleInput,
      change: handleChange,
      keydown: handleKeydown
    };
    Object.keys(listeners).forEach(function (name) {
      root.addEventListener(name, listeners[name]);
    });
    state.listeners = { root: root, handlers: listeners };
    state.bound = true;
  }

  function unbindRoot() {
    if (!state.listeners) {
      state.bound = false;
      return;
    }
    var binding = state.listeners;
    Object.keys(binding.handlers).forEach(function (name) {
      binding.root.removeEventListener(name, binding.handlers[name]);
    });
    state.listeners = null;
    state.bound = false;
  }

  function confirmRun() {
    if (state.running) {
      notify('已有对照实验在运行，请等待或先取消');
      return Promise.resolve(false);
    }
    var plan = state.pendingPlan;
    if (!plan) {
      var built = buildExperimentPlan();
      if (!built.ok) {
        state.formError = built.error;
        state.confirmOpen = false;
        render();
        return Promise.resolve(false);
      }
      plan = built.plan;
      state.pendingPlan = plan;
    }
    var u = getU();
    if (!u || typeof u.runOne !== 'function') {
      state.formError = '真实生成接口尚未就绪，未执行实验';
      state.confirmOpen = false;
      state.pendingPlan = null;
      render();
      return Promise.resolve(false);
    }
    var runId = 'run-' + Date.now().toString(36) + '-' + randomToken(6);
    var run = {
      id: runId,
      plan: plan,
      a: emptyRunSlot(plan, 'a'),
      b: emptyRunSlot(plan, 'b'),
      cancelRequested: false
    };
    state.running = true;
    state.run = run;
    state.view = 'running';
    state.confirmOpen = false;
    state.pendingPlan = null;
    state.formError = '';
    state.currentEntry = null;
    render();
    var execution = executePlan(plan, {
      runOne: function (args) { return u.runOne(args); },
      stop: typeof u.stop === 'function' ? function () { return u.stop(); } : null,
      timeoutMs: RUN_TIMEOUT_MS,
      isCancelled: function () { return Boolean(state.run && state.run.id === runId && state.run.cancelRequested); },
      onUpdate: function (key, slot) {
        if (!state.run || state.run.id !== runId) return;
        state.run[key] = slot;
        render();
      }
    }).then(function (outcome) {
      if (!state.run || state.run.id !== runId) return;
      finishRun(run, outcome);
    }).catch(function (error) {
      if (!state.run || state.run.id !== runId) return;
      run.a.status = run.a.status === 'queued' ? 'error' : run.a.status;
      run.a.error = run.a.error || safeError(error);
      run.b.status = run.b.status === 'queued' ? 'skipped' : run.b.status;
      run.b.error = run.b.error || '执行中断，未启动后续生成';
      finishRun(run, { status: 'failed', a: run.a, b: run.b });
    });
    state.run.promise = execution;
    return execution;
  }

  function cancelRun() {
    if (!state.running || !state.run) return;
    if (!state.run.cancelRequested) {
      state.run.cancelRequested = true;
      if (state.run.b && state.run.b.status === 'queued') {
        state.run.b.status = 'skipped';
        state.run.b.error = '用户已取消，未开始该方案';
      }
      var u = getU();
      if (u && typeof u.stop === 'function') {
        try {
          var stopped = u.stop();
          if (stopped && typeof stopped.catch === 'function') stopped.catch(function () {});
        } catch (error) {
          /* the local cancel flag still prevents the next call */
        }
      }
      notify('已请求取消；不会开始下一张，当前已提交图片可能继续返回');
      render();
    }
  }

  function makeHistoryEntry(plan, outcome, adopted) {
    return {
      id: plan.experimentId,
      createdAt: Date.now(),
      status: outcome.status,
      prompt: plan.prompt,
      seed: plan.seed,
      workflow: plan.workflow,
      workflowName: plan.workflowName,
      baseId: plan.baseId,
      baseName: plan.baseName,
      family: plan.family,
      width: plan.width,
      height: plan.height,
      steps: plan.steps,
      ratio: plan.ratio,
      mp: plan.mp,
      speed: plan.speed,
      accel: plan.accel,
      accelerated: plan.accelerated,
      acceleration: plan.acceleration,
      reason: plan.reason,
      session: plan.session,
      project: plan.project,
      a: outcome.a,
      b: outcome.b,
      adopted: adopted || ''
    };
  }

  function finishRun(run, outcome) {
    var entry = makeHistoryEntry(run.plan, outcome, '');
    state.history.unshift(entry);
    if (state.history.length > MAX_HISTORY) state.history.length = MAX_HISTORY;
    state.history = state.history.map(normalizeStoredEntry).filter(Boolean);
    state.currentEntry = clone(normalizeStoredEntry(entry));
    state.view = 'results';
    state.running = false;
    state.run = null;
    persistNow();
    render();
    if (outcome.status === 'done') notify('双案已完成，结果并排显示');
    else if (outcome.status === 'cancelled') notify('实验已取消，保留已返回结果并阻止后续');
    else if (outcome.status === 'partial') notify('实验部分完成，失败原因已显示');
    else notify('实验未完成，请查看失败原因');
  }

  function resolveEntryResultSrc(entry, key) {
    var slot = key === 'b' ? entry.b : entry.a;
    if (!slot || !slot.result) return '';
    var src = trustedImageSrc(slot.result.src);
    if (src) return src;
    var items = getS().items;
    if (Array.isArray(items)) {
      var found = items.find(function (item) { return item && String(item.id) === String(slot.result.id); });
      if (found && !found.trash) return trustedImageSrc(found.src);
    }
    return '';
  }

  function adoptCase(key) {
    var entry = state.currentEntry;
    if (!entry || (key !== 'a' && key !== 'b')) return false;
    var slot = entry[key];
    if (!slot || slot.status !== 'ok' || !slot.result) {
      notify('该方案没有可采用的真实结果');
      return false;
    }
    var u = getU();
    if (!u || typeof u.apply !== 'function') {
      notify('创作区应用接口尚未就绪，未修改当前设置');
      return false;
    }
    var models = currentEntryModels(entry);
    var baseModel = modelById(models, entry.baseId);
    var baseName = entry.baseName || (baseModel && baseModel.name) || getS().base || '';
    if (!baseName) {
      notify('无法确定当前底模名称，未采用参数');
      return false;
    }
    var loraModel = slot.loraId ? modelById(models, slot.loraId) : null;
    var loraName = slot.loraName || (loraModel && loraModel.name) || '';
    var s = getS();
    var config = {
      prompt: entry.prompt,
      base: baseName,
      workflow: entry.workflow,
      loras: slot.loraId && loraName ? [{ name: loraName, weight: clamp(Number(slot.strength) || 0.65, 0.05, 1) }] : [],
      width: entry.width,
      height: entry.height,
      steps: entry.steps,
      count: 1,
      seed: String(entry.seed),
      project: entry.project || getS().project || 'studio',
      mode: '半自动',
      locks: { base: true, loras: true, steps: true, size: true, seed: true, count: true },
      c2: Object.assign({}, s.c2 && typeof s.c2 === 'object' ? s.c2 : {}, {
        ratio: entry.ratio,
        mp: entry.mp,
        speed: entry.speed,
        accel: entry.accel,
        quality: (s.c2 && s.c2.quality) || '快速出图',
        budget: 1,
        original: entry.prompt,
        override: entry.prompt
      })
    };
    try {
      var applied = u.apply(config);
      if (applied === false) {
        notify('创作区拒绝了该参数，未采用');
        return false;
      }
    } catch (error) {
      notify('采用参数失败：' + safeError(error));
      return false;
    }
    var historyEntry = state.history.find(function (item) { return item.id === entry.id; });
    if (historyEntry) historyEntry.adopted = key;
    entry.adopted = key;
    state.currentEntry = entry;
    persistNow();
    var b = getB();
    if (b && typeof b.open === 'function') {
      try { b.open('create'); } catch (error) { /* still applied */ }
    }
    notify('已采用方案 ' + key.toUpperCase() + ' 参数并带回创作区');
    render();
    return true;
  }

  function reuseHistory(entry) {
    state.draft = normalizeDraft({
      prompt: entry.prompt,
      baseId: entry.baseId,
      workflow: entry.workflow,
      ratio: entry.ratio,
      mp: entry.mp,
      speed: entry.speed,
      accel: entry.accel,
      seed: entry.seed,
      preset: '',
      a: { loraId: entry.a && entry.a.loraId, strength: entry.a && entry.a.strength },
      b: { loraId: entry.b && entry.b.loraId, strength: entry.b && entry.b.strength }
    }, currentProfiles(), currentModels());
    state.view = 'prepare';
    state.confirmOpen = false;
    state.pendingPlan = null;
    state.historyOpen = false;
    state.formError = '';
    persistNow();
    render();
    notify('已复用实验设置，可继续调整后运行');
  }

  function mount(container) {
    if (!container || typeof container !== 'object' || typeof container.addEventListener !== 'function') {
      throw TypeError('C2Lab.mount 需要有效的容器元素');
    }
    var previous = state.root;
    if (previous && previous !== container) {
      unbindRoot();
    }
    state.root = container;
    if (!state.draft) initializeFromStorage();
    if (!state.history.length) {
      var persisted = readPersisted();
      if (persisted && Array.isArray(persisted.history)) {
        state.history = persisted.history.map(normalizeStoredEntry).filter(Boolean).slice(0, MAX_HISTORY);
      }
    }
    if (!state.running && state.view !== 'results') state.view = state.confirmOpen && state.pendingPlan ? 'confirm' : 'prepare';
    bindRoot(container);
    render();
    loadCatalog(false).then(function () {
      if (!state.running) resetDraftForCatalog();
      if (state.root === container) render();
    });
    return function unmount() {
      persistNow();
      if (state.root === container) {
        unbindRoot();
        state.root = null;
      }
    };
  }

  function refresh() {
    state.catalogProfiles = [];
    state.catalogModels = [];
    return loadCatalog(true).then(function () {
      resetDraftForCatalog();
      if (state.root) render();
      return { ok: true, profiles: currentProfiles().length, models: currentModels().length };
    });
  }

  function getState() {
    return {
      view: state.running ? 'running' : state.view,
      running: state.running,
      cancelRequested: Boolean(state.run && state.run.cancelRequested),
      historyCount: state.history.length,
      confirmOpen: state.confirmOpen,
      rootMounted: Boolean(state.root),
      currentEntryId: state.currentEntry ? state.currentEntry.id : ''
    };
  }

  var api = {
    mount: mount,
    refresh: refresh,
    isRunning: function () { return state.running; },
    getState: getState,
    _test: {
      storageKey: STORAGE_KEY,
      constants: { RATIOS: RATIOS.slice(), MPS: MPS.slice(), SPEEDS: SPEEDS.slice(), ACCELS: ACCELS.slice(), RUN_TIMEOUT_MS: RUN_TIMEOUT_MS },
      isAcceleratorModel: isAcceleratorModel,
      isOrdinaryLora: isOrdinaryLora,
      normalizeProfiles: normalizeProfiles,
      normalizeModels: normalizeModels,
      baseChoices: baseChoices,
      loraChoices: loraChoices,
      buildPolicyRequest: buildPolicyRequest,
      resolveSharedPlan: resolveSharedPlan,
      validateComparison: validateComparison,
      sanitizeCase: sanitizeCase,
      buildRunOneArgs: buildRunOneArgs,
      trustedImageSrc: trustedImageSrc,
      safeError: safeError,
      normalizeStoredEntry: normalizeStoredEntry,
      normalizeDraft: normalizeDraft,
      withTimeout: withTimeout,
      executePlan: executePlan,
      setDraftForTest: function (next) {
        state.draft = normalizeDraft(next, currentProfiles(), currentModels());
        return clone(state.draft);
      },
      getState: getState
    }
  };

  var host = getWindow();
  host.C2Lab = host.C2Lab && typeof host.C2Lab === 'object' ? host.C2Lab : {};
  Object.keys(api).forEach(function (key) {
    host.C2Lab[key] = api[key];
  });
})();
