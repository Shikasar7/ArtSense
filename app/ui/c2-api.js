(function () {
  "use strict";

  var STORE_KEY = "studio.c2.api.v1";
  var FAVORITES_KEY = "studio.c2.favorites.v1";
  var ITEM_META_KEY = "studio.c2.item-meta.v1";
  var JOB_META_KEY = "studio.c2.job-meta.v1";

  var RATIOS = ["自动", "1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4", "自定义"];
  var MP_VALUES = [0.5, 1, 2, 4];
  var SPEEDS = ["自动", "快速预览", "标准", "精细"];
  var ACCELERATIONS = ["自动", "原生", "加速"];
  var FAMILIES = ["自动", "krea2", "moss", "qwen", "fibo2"];
  var FAMILY_LABELS = { krea2: "Krea2", moss: "MOSS", qwen: "Qwen Image", fibo2: "FIBO2" };
  // 网页局部编辑对外暴露四个系列（默认「自动」= 不传 family，交给后端按
  // qwen → fibo2 → krea2 → moss 的优先级选择）。
  var LOCAL_EDIT_FAMILIES = ["qwen", "fibo2", "moss", "krea2"];
  var EDIT_FAMILIES = LOCAL_EDIT_FAMILIES.slice();
  // 参考图可直接当编辑原图送的系列（后端 editSource 链路目前只认这两个）；
  // MOSS/Krea2 走局部重绘（遮罩）而不是参考图直送。
  var REFERENCE_EDIT_FAMILIES = ["qwen", "fibo2"];
  var EDIT_FAMILY_AUTO = "";
  var BASE_MODES = ["自动", "手动"];
  var QUALITIES = ["快速出图", "智能创作", "深度优化"];
  var ENHANCES = ["关闭", "忠于原意", "智能补全", "创意发挥"];
  var LOCK_KEYS = ["workflow", "base", "loras", "steps", "size", "seed", "count", "text"];
  var PARAM_KEYS = ["width", "height", "steps"];
  var MATERIAL_USAGES = ["composition", "lighting", "style", "color", "subject", "camera", "atmosphere"];
  var LORA_WEIGHT_MIN = -20;
  var LORA_WEIGHT_MAX = 20;
  var LORA_WEIGHT_DEFAULT = 0.65;
  var GALLERY_ID = /^[0-9a-f]{64}$/;
  var REFERENCE_ID = /^[a-f0-9]{64}\.(?:png|webp|jpg)$/;
  var STUDIO_IMAGE_ID = /^[a-zA-Z0-9_-]{1,160}$/;
  var CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  var FAMILY = /^[a-z][a-z0-9_-]{0,63}$/i;
  var ACCELERATOR_ROLE = /加速|accelerator/i;
  var ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|schnell)(?=$|[^a-z0-9])|加速/i;
  var ACCELERATOR_TAG = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|schnell|加速|加速件|加速底模|加速组件|加速lora)$/i;
  var SPECIAL_ROLE = /加速|控制|编辑|一致|滑块|滑杆|视频|放大|修复|身份|人体|身体|换脸|技术|结构|姿态|参考|重绘|accelerator|control|edit|identity|slider|inpaint|upscale/i;
  var BAD_ACCELERATION = /未核实|不明确|不可用|不兼容|重复|未知|冲突/;
  var FIXED_COMBINATION = /^已出图的固定组合/;
  var CATALOG_STATES = ["已验证", "兼容", "待适配", "冲突"];

  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function own(value, key) {
    return isRecord(value) && Object.prototype.hasOwnProperty.call(value, key);
  }

  function copy(value) {
    if (value === undefined || value === null) return value;
    try { return JSON.parse(JSON.stringify(value)); }
    catch (error) { return value; }
  }

  function clamp(value, min, max, fallback) {
    var number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  }

  function intClamp(value, min, max, fallback) {
    return Math.round(clamp(value, min, max, fallback));
  }

  function finiteInteger(value, min, max) {
    var number = Number(value);
    return Number.isInteger(number) && number >= min && number <= max;
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (character) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character];
    });
  }

  function cleanLine(value, max) {
    var text = String(value == null ? "" : value)
      .replace(CONTROL, " ")
      .replace(/\s+/g, " ")
      .trim();
    var limit = Number(max) > 0 ? Number(max) : 240;
    return text.length > limit ? text.slice(0, limit) : text;
  }

  function cleanPrompt(value, max) {
    var text = String(value == null ? "" : value)
      .replace(/\0/g, "")
      .replace(/\r\n?/g, "\n");
    var limit = Number(max) > 0 ? Number(max) : 16000;
    return text.length > limit ? text.slice(0, limit) : text;
  }

  function safeError(error) {
    var text = error && typeof error.message === "string" ? error.message : String(error == null ? "" : error);
    text = String(text)
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, "［链接已隐藏］")
      .replace(/\bwww\.[^\s"'<>]+/gi, "［链接已隐藏］")
      .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, "［路径已隐藏］")
      .replace(/(^|[^A-Za-z0-9_.-])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, "$1［路径已隐藏］")
      .replace(/\b(?:bearer|authorization)\b\s*[:=]?\s*(?:bearer\s+)?[^\s,;]+/gi, "［凭据已隐藏］")
      .replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, "［凭据已隐藏］")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length > 420) text = text.slice(0, 419) + "…";
    return text || "请求未完成，请稍后重试";
  }

  function defaultC2() {
    return {
      enhance: "智能补全",
      tags: [],
      override: "",
      ratio: "自动",
      mp: "自动",
      speed: "自动",
      accel: "自动",
      family: "自动",
      baseMode: "自动",
      quality: "快速出图",
      budget: 1
    };
  }

  function normalizeTags(tags) {
    var source = Array.isArray(tags) ? tags : [];
    var output = [];
    source.forEach(function (tag) {
      var value = cleanLine(tag, 40);
      if (value && !output.includes(value)) output.push(value);
    });
    return output.slice(0, 12);
  }

  function normalizeC2(input) {
    var base = defaultC2();
    var source = isRecord(input) ? input : {};
    var next = {
      enhance: ENHANCES.includes(source.enhance) ? source.enhance : base.enhance,
      tags: normalizeTags(source.tags),
      override: cleanPrompt(source.override, 16000),
      ratio: RATIOS.includes(source.ratio) ? source.ratio : base.ratio,
      mp: source.mp === "自动" ? "自动" : (MP_VALUES.includes(Number(source.mp)) ? Number(source.mp) : "自动"),
      speed: SPEEDS.includes(source.speed) ? source.speed : base.speed,
      accel: normalizeAccel(source.accel),
      family: normalizeFamilyChoice(source.family),
      baseMode: BASE_MODES.includes(source.baseMode) ? source.baseMode : base.baseMode,
      quality: QUALITIES.includes(source.quality) ? source.quality : base.quality,
      budget: intClamp(source.budget, 1, 4, base.budget)
    };
    return next;
  }

  function normalizeFamilyChoice(value) {
    var text = String(value == null ? "" : value).trim().toLowerCase();
    if (!text || text === "自动" || text === "auto" || text === "ai自动" || text === "all") return "自动";
    if (text === "krea2" || text === "krea 2" || text === "krea") return "krea2";
    if (text === "moss") return "moss";
    if (text === "qwen" || text === "qwen image" || text === "qwen image 2.1") return "qwen";
    if (text === "fibo2" || text === "fibo 2") return "fibo2";
    return "自动";
  }

  function selectedFamily() {
    var family = normalizeFamilyChoice(S.c2 && S.c2.family);
    return family === "自动" ? "" : family;
  }

  function revisionFamily(item) {
    if (!isRecord(item)) return "";
    var config = isRecord(item.config) ? item.config : {};
    var record = isRecord(item.renderRecord)
      ? item.renderRecord
      : (isRecord(config.renderRecord) ? config.renderRecord : {});
    function known(value) {
      var family = normalizeFamilyChoice(value);
      return family === "自动" ? "" : family;
    }
    function unique(rows) {
      var names = [];
      rows.forEach(function (value) {
        var family = known(value);
        if (family && !names.includes(family)) names.push(family);
      });
      return names.length === 1 ? names[0] : "";
    }
    var workflow = cleanLine(record.workflow || config.workflow, 200);
    if (workflow) {
      var direct = workflowFamily(workflow);
      if (direct) return direct;
      var profileMatches = (Array.isArray(S.profiles) ? S.profiles : []).filter(function (profile) {
        return isRecord(profile) && cleanLine(profile.id, 200) === workflow;
      });
      var fromProfiles = unique(profileMatches.map(function (profile) { return modelFamily(profile.family); }));
      if (fromProfiles) return fromProfiles;
    }
    var selection = normalizeSelection(config.modelSelection);
    if (selection) {
      var selectedBase = modelById(selection.baseId);
      var fromSelection = known(modelFamily(selectedBase && selectedBase.family));
      if (fromSelection) return fromSelection;
      var baseProfiles = (Array.isArray(S.profiles) ? S.profiles : []).filter(function (profile) {
        return isRecord(profile) && cleanLine(profile.baseId, 160) === selection.baseId;
      });
      var fromBaseProfiles = unique(baseProfiles.map(function (profile) { return modelFamily(profile.family); }));
      if (fromBaseProfiles) return fromBaseProfiles;
    }
    var bases = (Array.isArray(S.models) ? S.models : []).filter(function (model) {
      return isRecord(model) && model.kind === "base" && model.available !== false;
    });
    var names = [record.base, config.base];
    for (var index = 0; index < names.length; index += 1) {
      var wanted = normalizedModelName(names[index]);
      if (!wanted) continue;
      var matches = bases.filter(function (model) { return normalizedModelName(model.name) === wanted; });
      if (!matches.length) {
        var leaf = wanted.toLowerCase().split("/").pop();
        matches = bases.filter(function (model) {
          return normalizedModelName(model.name).toLowerCase().split("/").pop() === leaf;
        });
      }
      var fromBase = unique(matches.map(function (model) { return model.family; }));
      if (fromBase) return fromBase;
    }
    return "";
  }

  function isFamilyAutoBase() {
    var family = selectedFamily();
    if (!family) return false;
    if (S.mode === "手动") return false;
    if (S.c2 && S.c2.baseMode === "手动") return false;
    var locks = normalizeLocks(S.locks);
    if (locks.base || locks.workflow || locks.loras) return false;
    return !(Array.isArray(S.loras) && S.loras.length > 0);
  }

  function normalizeAccel(value) {
    var text = String(value == null ? "" : value).trim();
    if (!text || text === "自动") return "自动";
    if (/加速|闪速|turbo/i.test(text)) return "加速";
    if (/原生/.test(text)) return "原生";
    return "自动";
  }

  function normalizeLocks(input) {
    var source = isRecord(input) ? input : {};
    var output = {};
    LOCK_KEYS.forEach(function (key) {
      if (own(source, key)) output[key] = Boolean(source[key]);
    });
    return output;
  }

  function loraWeight(value, fallback) {
    if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return fallback;
    var number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    var normalized = Math.min(LORA_WEIGHT_MAX, Math.max(LORA_WEIGHT_MIN, number));
    return Object.is(normalized, -0) ? 0 : normalized;
  }

  function optionalNumber(value) {
    if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return null;
    var number = Number(value);
    return Number.isFinite(number) ? (Object.is(number, -0) ? 0 : number) : null;
  }

  function optionalPositiveInteger(value) {
    var number = optionalNumber(value);
    return Number.isInteger(number) && number > 0 ? number : null;
  }

  function archiveDimension(value) {
    return optionalPositiveInteger(value);
  }

  function archiveSteps(value) {
    return optionalPositiveInteger(value);
  }

  function optionalText(value, max, promptMode) {
    if (value === undefined || value === null) return null;
    return promptMode ? cleanPrompt(value, max) : (cleanLine(value, max) || null);
  }

  function normalizeLoraWeights(input, negativeAllowed) {
    var source = Array.isArray(input) ? input : [];
    var output = [];
    source.forEach(function (item) {
      if (!isRecord(item)) return;
      var name = cleanLine(item.name, 240);
      if (!name || output.some(function (entry) { return entry.name === name; })) return;
      var raw = item.weight !== undefined ? item.weight : item.strength;
      var value = loraWeight(raw, LORA_WEIGHT_DEFAULT);
      output.push({ name: name, weight: value });
    });
    return output;
  }

  function normalizeRenderLoras(input) {
    var source = Array.isArray(input) ? input : [];
    var output = [];
    source.forEach(function (item) {
      if (!isRecord(item)) return;
      var name = cleanLine(item.name, 240);
      if (!name) return;
      var raw = item.strength !== undefined ? item.strength : item.weight;
      output.push({ name: name, strength: loraWeight(raw, null) });
    });
    return output;
  }

  function normalizeRenderRecord(value) {
    if (!isRecord(value)) return null;
    return {
      prompt: optionalText(value.prompt, 16000, true),
      negative: optionalText(value.negative, 16000, true),
      base: optionalText(value.base, 512),
      loras: normalizeRenderLoras(value.loras),
      steps: optionalPositiveInteger(value.steps),
      cfg: optionalNumber(value.cfg),
      sampler: optionalText(value.sampler, 120),
      width: archiveDimension(value.width),
      height: archiveDimension(value.height),
      workflow: optionalText(value.workflow, 200),
      workflowHash: optionalText(value.workflowHash, 160),
      source: optionalText(value.source, 80),
      parentImageId: optionalText(value.parentImageId, 256)
    };
  }

  function renderRecordForJob(job, image) {
    if (image && isRecord(image.renderRecord)) return normalizeRenderRecord(image.renderRecord);
    if (job && isRecord(job.renderRecord)) return normalizeRenderRecord(job.renderRecord);
    return null;
  }

  function normalizeSelection(value) {
    if (value === null) return null;
    if (!isRecord(value)) return undefined;
    var baseId = cleanLine(value.baseId, 160);
    if (!baseId || !Array.isArray(value.loras)) return undefined;
    var seen = {};
    var loras = [];
    for (var index = 0; index < value.loras.length; index += 1) {
      var item = value.loras[index];
      if (!isRecord(item)) return undefined;
      var id = cleanLine(item.id, 160);
      var strength = Number(item.strength);
      if (!id || id === baseId || seen[id] || !Number.isFinite(strength) || strength < -20 || strength > 20) return undefined;
      seen[id] = true;
      loras.push({ id: id, strength: strength === 0 ? 0 : strength });
    }
    return { baseId: baseId, loras: loras };
  }

  function normalizeRefInfo(value) {
    if (!isRecord(value)) return null;
    return {
      source: cleanLine(value.source, 120),
      id: cleanLine(value.id, 256),
      usage: cleanLine(value.usage, 160)
    };
  }

  function materialUsage(value) {
    var text = cleanLine(value, 40);
    if (MATERIAL_USAGES.includes(text)) return text;
    var labels = {
      "构图": "composition",
      "光影": "lighting",
      "风格": "style",
      "色彩": "color",
      "主体": "subject",
      "镜头": "camera",
      "氛围": "atmosphere"
    };
    return labels[text] || "composition";
  }

  function referenceIdentityKey() {
    if (!S.ref) return "";
    var info = isRecord(S.refInfo) ? S.refInfo : {};
    return JSON.stringify({
      ref: safeImage(S.ref),
      source: cleanLine(info.source, 80),
      id: cleanLine(info.id, 256),
      usage: cleanLine(info.usage, 80)
    });
  }

  function materialItemFromReference() {
    var ref = safeImage(S.ref);
    if (!ref) throw Error("当前参考图地址不可用，请重新选择参考图或移除后再生成");
    var route = "";
    var queryId = "";
    try {
      var parsed = new URL(ref, window.location.href);
      route = parsed.pathname.split("/").pop() || "";
      queryId = parsed.searchParams.get("id") || "";
    } catch (error) {
      throw Error("当前参考图地址不可用，请重新选择参考图或移除后再生成");
    }
    var info = isRecord(S.refInfo) ? S.refInfo : {};
    var source = cleanLine(info.source, 40).toLowerCase();
    if (source === "task" || source === "remote") source = "gallery";
    if (route === "reference") source = "reference";
    else if (route === "gallery-image") source = "gallery";
    else if (route === "image" && (source === "gallery" || GALLERY_ID.test(queryId) || GALLERY_ID.test(cleanLine(info.id, 256)))) source = "gallery";
    if (source !== "reference" && source !== "gallery") {
      throw Error("当前参考图来源无法自动反推，请到素材页选择参考并完成反推，或移除参考图后再生成");
    }
    var preferred = [queryId, cleanLine(info.id, 256)];
    var id = preferred.find(function (candidate) {
      return source === "reference" ? REFERENCE_ID.test(candidate) : GALLERY_ID.test(candidate);
    }) || "";
    if (!id) {
      throw Error("当前参考图缺少可核对的来源编号，请在素材页重新选择并反推，或移除参考图后再生成");
    }
    return { source: source, id: id, usage: materialUsage(info.usage) };
  }

  function editSourceCandidate(source, id) {
    var value = cleanLine(id, 256);
    if (!value || CONTROL.test(value)) return null;
    if (source === "reference") {
      return REFERENCE_ID.test(value) ? { source: "reference", id: value } : null;
    }
    if (source === "gallery") {
      return GALLERY_ID.test(value) ? { source: "gallery", id: value } : null;
    }
    if (source === "studio") {
      if (!STUDIO_IMAGE_ID.test(value) || /^[0-9a-f]{64}\.(?:png|jpg|webp)$/i.test(value)) return null;
      return { source: "studio", id: value };
    }
    return null;
  }

  function editSourceFromReference() {
    var ref = safeImage(S.ref);
    if (!ref) return { ok: true, editSource: null };
    var route = "";
    var queryId = "";
    try {
      var parsed = new URL(ref, window.location.href);
      route = parsed.pathname.split("/").pop() || "";
      queryId = parsed.searchParams.get("id") || "";
    } catch (error) {
      return { ok: false, error: "当前参考图地址不可用，请重新选择作品、图库作品或参考素材" };
    }
    var info = isRecord(S.refInfo) ? S.refInfo : {};
    var declared = cleanLine(info.source, 40).toLowerCase();
    var ids = [queryId, cleanLine(info.id, 256)].filter(Boolean);
    var kind = "";
    if (route === "reference" || declared === "reference") kind = "reference";
    else if (route === "gallery-image" || declared === "gallery" || declared === "remote") kind = "gallery";
    else if (route === "image" && (declared === "studio" || declared === "task" || !declared)) kind = "studio";
    if (!kind) {
      return { ok: false, error: "当前参考图来源不能作为编辑原图，请从作品、图库或参考素材重新选择" };
    }
    for (var index = 0; index < ids.length; index += 1) {
      var candidate = editSourceCandidate(kind, ids[index]);
      if (candidate) return { ok: true, editSource: candidate };
    }
    return {
      ok: false,
      error: kind === "reference"
        ? "当前参考图缺少有效的素材编号，请重新选择参考素材"
        : kind === "gallery"
          ? "当前参考图缺少有效的图库编号，请重新选择图库作品"
          : "当前参考图缺少有效的作品编号，请重新选择 Studio 作品"
    };
  }

  function blockerError(message, code, field) {
    var error = Error(message);
    error.blockers = [{
      code: cleanLine(code, 120) || "local_edit_blocked",
      field: cleanLine(field, 120) || "localEdit",
      message: cleanLine(message, 600) || "局部编辑未通过检查"
    }];
    return error;
  }

  function normalizeLocalMask(value) {
    if (!isRecord(value)) {
      throw blockerError("缺遮罩：请选择本机 PNG，或使用当前参考素材作遮罩。", "mask_required", "mask");
    }
    var source = cleanLine(value.source, 40).toLowerCase();
    var id = cleanLine(value.id, 256);
    var candidate = editSourceCandidate(source, id);
    if (!candidate) {
      throw blockerError("遮罩来源未登记或编号无效，请重新选择本机 PNG 或本机参考素材。", "mask_untrusted", "mask");
    }
    var polarity = cleanLine(value.polarity, 40);
    if (!["white_edit", "black_edit"].includes(polarity)) {
      throw blockerError("请选择白色选区或反相选区。", "mask_polarity_invalid", "mask.polarity");
    }
    return { source: candidate.source, id: candidate.id, polarity: polarity };
  }

  async function uploadLocalMask(file) {
    if (!file || typeof file !== "object") {
      throw Error("请选择本机 PNG 遮罩文件");
    }
    var name = cleanLine(file.name, 240);
    var type = String(file.type || "").toLowerCase();
    if ((type && type !== "image/png") || (!type && !/\.png$/i.test(name))) {
      throw Error("遮罩必须是本机 PNG 文件");
    }
    if (typeof fetch !== "function") {
      throw Error("本机遮罩接口尚未就绪");
    }
    var response;
    try {
      response = await fetch("local-mask", {
        method: "POST",
        headers: { "x-studio": "1", "content-type": "image/png" },
        body: file
      });
    } catch (error) {
      throw Error("读取本机 PNG 遮罩失败，请重试");
    }
    var data = null;
    try {
      data = response && typeof response.json === "function" ? await response.json() : response;
    } catch (error) {
      data = null;
    }
    if (!response || response.ok === false) {
      throw Error(cleanLine(data && data.error, 240) || "本机 PNG 遮罩未被接受");
    }
    if (!isRecord(data) || data.source !== "reference") {
      throw Error("本机遮罩接口返回来源无效");
    }
    var source = editSourceCandidate("reference", data.id);
    if (!source) {
      throw Error("本机遮罩接口未返回有效参考编号");
    }
    var width = Number(data.width);
    var height = Number(data.height);
    if (!Number.isInteger(width) || !Number.isInteger(height)
      || width < 1 || height < 1 || width > 16384 || height > 16384) {
      throw Error("本机遮罩接口未返回有效尺寸");
    }
    return { source: "reference", id: source.id, width: width, height: height };
  }

  function syncReferenceDerived() {
    if (!isRecord(S.extra) || !isRecord(S.c2)) return;
    var key = referenceIdentityKey();
    var extra = S.extra;
    if (extra.refAnalysis && (!key || !isRecord(extra.refAnalysis) || extra.refAnalysis.key !== key)) {
      delete extra.refAnalysis;
    }
    var fusion = isRecord(extra.refFusion) ? extra.refFusion : null;
    if (!fusion) return;
    var sameReference = Boolean(key) && fusion.key === key;
    var autoOverride = fusion.autoOverride === true && S.c2.override === fusion.fusedText;
    if (!sameReference || (!autoOverride && S.c2.override !== fusion.fusedText)) {
      if (autoOverride && typeof fusion.previousOverride === "string") {
        S.c2.override = cleanPrompt(fusion.previousOverride, 16000);
      }
      delete extra.refFusion;
    }
  }

  function parseTrustedImage(value) {
    if (typeof value !== "string") return "";
    var raw = value.trim();
    if (!raw || CONTROL.test(raw) || raw.indexOf("\\") >= 0) return "";
    if (/^(?:image|gallery-image|reference|upscale-image)\?id=[^&#\s]+$/i.test(raw)) return raw;
    if (raw.charAt(0) === "/" && raw.charAt(1) === "/") return "";
    var locationApi = window.location;
    if (!locationApi || typeof locationApi.href !== "string") return "";
    try {
      var resolved = new URL(raw, locationApi.href);
      if (resolved.origin !== locationApi.origin) return "";
      if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return "";
      var route = resolved.pathname.split("/").pop();
      if (!["image", "gallery-image", "reference", "upscale-image"].includes(route)) return "";
      var id = resolved.searchParams.get("id");
      if (!id || CONTROL.test(id) || id.length > 512) return "";
      return resolved.pathname + resolved.search;
    } catch (error) {
      return "";
    }
  }

  function safeImage(value) {
    var helper = window.B;
    if (helper && typeof helper.image === "function") {
      try {
        var checked = helper.image(value);
        return typeof checked === "string" ? checked : "";
      } catch (error) {
        return "";
      }
    }
    return parseTrustedImage(value);
  }

  function savedImageSrc(imageId) {
    var id = cleanLine(imageId, 512);
    if (!id || CONTROL.test(id)) return "";
    return "image?id=" + encodeURIComponent(id);
  }

  function normalizeRatio(width, height) {
    var w = Number(width);
    var h = Number(height);
    if (!(w > 0 && h > 0)) return "自定义";
    var ratios = {
      "1:1": 1,
      "3:2": 1.5,
      "2:3": 2 / 3,
      "16:9": 16 / 9,
      "9:16": 9 / 16,
      "4:3": 4 / 3,
      "3:4": 3 / 4
    };
    var current = w / h;
    var keys = Object.keys(ratios);
    for (var index = 0; index < keys.length; index += 1) {
      if (Math.abs(current - ratios[keys[index]]) < 0.012) return keys[index];
    }
    return "自定义";
  }

  function normalizeMp(width, height) {
    var value = Number(width) * Number(height) / 1000000;
    if (!Number.isFinite(value) || value <= 0) return "自动";
    var found = MP_VALUES.find(function (entry) { return Math.abs(value - entry) < 0.08; });
    return found === undefined ? "自动" : found;
  }

  function modelRole(model) {
    if (model && model.knowledge && typeof model.knowledge.role === "string") return model.knowledge.role;
    if (model && typeof model.role === "string") return model.role;
    return "";
  }

  function isUpscalerModel(model) {
    if (!isRecord(model)) return false;
    if (modelFamily(model.family).toLowerCase() === "seedvr2") return true;
    if (/upscal|放大|seedvr/i.test(modelRole(model))) return true;
    var name = typeof model.name === "string" ? model.name.replace(/\\/g, "/") : "";
    return /seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name);
  }

  function isAcceleratorModel(model) {
    if (!isRecord(model)) return false;
    var role = modelRole(model);
    if (ACCELERATOR_ROLE.test(role)) return true;
    var tags = Array.isArray(model.tags) ? model.tags : [];
    if (tags.some(function (tag) {
      return typeof tag === "string" && (ACCELERATOR_TAG.test(tag.trim()) || /加速组件|accelerator/i.test(tag));
    })) return true;
    var triggers = Array.isArray(model.triggerWords) ? model.triggerWords : [];
    if (triggers.some(function (trigger) { return typeof trigger === "string" && ACCELERATOR_NAME.test(trigger); })) return true;
    var name = typeof model.name === "string" ? model.name : "";
    return ACCELERATOR_NAME.test(name.slice(name.lastIndexOf("/") + 1));
  }

  function isOrdinaryLora(model) {
    if (!isRecord(model) || model.kind !== "lora" || model.available === false) return false;
    if (isUpscalerModel(model)) return false;
    if (isAcceleratorModel(model)) return false;
    return !SPECIAL_ROLE.test(modelRole(model));
  }

  function modelFamily(value) {
    var family = cleanLine(value, 64);
    if (!family || !FAMILY.test(family) || family.toLowerCase() === "unknown") return "";
    return family;
  }

  function isAcceleratedBase(model) {
    if (!isRecord(model)) return false;
    var role = modelRole(model);
    if (ACCELERATOR_ROLE.test(role)) return true;
    var tags = Array.isArray(model.tags) ? model.tags : [];
    if (tags.some(function (tag) { return typeof tag === "string" && ACCELERATOR_TAG.test(tag.trim()); })) return true;
    var name = typeof model.name === "string" ? model.name.replace(/\\/g, "/") : "";
    return ACCELERATOR_NAME.test(name.slice(name.lastIndexOf("/") + 1));
  }

  function workflowFamily(id) {
    var match = /^studio23-(krea2|moss|qwen|fibo2)(?:$|[-_.])/.exec(String(id == null ? "" : id));
    return match ? match[1] : "";
  }

  function isNativeTurboBase(model) {
    if (!isRecord(model)) return false;
    if (model.kind && model.kind !== "base") return false;
    var tags = Array.isArray(model.tags) ? model.tags : [];
    if (tags.some(function (tag) {
      return typeof tag === "string" && /(?:^|[^a-z0-9])(?:native[-_ ]?)?turbo(?=$|[^a-z0-9])/i.test(tag.trim());
    })) return true;
    var name = normalizedModelName(model.name).toLowerCase();
    var leaf = name.slice(name.lastIndexOf("/") + 1);
    return /(?:^|[^a-z0-9])turbo(?=$|[^a-z0-9])/.test(leaf);
  }

  function isMossNativeTurboBase(model) {
    return isNativeTurboBase(model) && modelFamily(model.family).toLowerCase() === "moss";
  }

  function mossTurboAcceleration(profile, target, fixedAccelerator) {
    if (!isRecord(profile) || !isMossNativeTurboBase(target)) return null;
    if (workflowFamily(profile.id) !== "moss" || modelFamily(profile.family).toLowerCase() !== "moss") return null;
    var steps = Number.isInteger(Number(profile.steps)) && Number(profile.steps) > 0 ? Number(profile.steps) : null;
    if (fixedAccelerator) {
      return steps === null
        ? "原生 Turbo 加速（加速件未启用，步数按模板默认）"
        : "原生 Turbo 加速（加速件未启用，沿用默认 " + steps + " 步）";
    }
    return steps === null
      ? "原生 Turbo 加速（步数按模板默认）"
      : "原生 Turbo 加速（沿用默认 " + steps + " 步）";
  }

  function baseAccelerationLabel(model) {
    var leaf = typeof model?.name === "string"
      ? model.name.replace(/\\/g, "/").split("/").pop().toLowerCase()
      : "";
    if (/turbo/.test(leaf)) return "原生 Turbo 加速";
    if (/schnell/.test(leaf)) return "原生 Schnell 加速";
    if (/lightning/.test(leaf)) return "原生 Lightning 加速";
    if (/dmd/.test(leaf)) return "原生 DMD 加速";
    if (/lcm/.test(leaf)) return "原生 LCM 加速";
    return "原生加速底模";
  }

  function profileSafety(profile) {
    if (!isRecord(profile)) return { ok: false, reason: "工作流档案无效" };
    var id = cleanLine(profile.id, 200);
    var baseId = cleanLine(profile.baseId, 128);
    if (!id || !baseId) return { ok: false, reason: "工作流档案不完整" };
    if (!modelFamily(profile.family)) return { ok: false, reason: "工作流架构未知" };
    var acceleration = cleanLine(profile.acceleration, 160);
    if (profile.accelerated === true) {
      if (/^(?:原生|内置|专属)/.test(acceleration) && !BAD_ACCELERATION.test(acceleration)) {
        return { ok: true };
      }
      if (/^已出图的固定组合 · \d+ 步$/.test(acceleration)) return { ok: true };
      return { ok: false, reason: acceleration ? "加速配置不可安全复用：" + acceleration : "加速配置未核实" };
    }
    if (acceleration === "原生") return { ok: true };
    return { ok: false, reason: acceleration ? "加速状态不可用：" + acceleration : "加速状态未核实" };
  }

  function adaptationAcceleration(profile, target) {
    var acceleration = cleanLine(profile && profile.acceleration, 160);
    if (FIXED_COMBINATION.test(acceleration)) {
      return { ok: false, reason: "已出图的固定组合只在原底模成立，不能直接换底模复用" };
    }
    if (!acceleration || BAD_ACCELERATION.test(acceleration)) {
      return { ok: false, reason: "来源工作流的加速状态未通过安全核验" };
    }
    if (profile.accelerated !== true) {
      if (acceleration !== "原生") return { ok: false, reason: "来源工作流加速状态不明确" };
      var inheritedMoss = mossTurboAcceleration(profile, target, false);
      if (inheritedMoss) return { ok: true, acceleration: inheritedMoss };
      if (isAcceleratedBase(target)) return { ok: false, reason: "普通模板未验证可用于加速底模" };
      return { ok: true, acceleration: "原生" };
    }
    if (/^原生/.test(acceleration)) {
      if (!isAcceleratedBase(target)) return { ok: false, reason: "原生加速模板换到普通底模后无法保持安全结论" };
      return { ok: true, acceleration: mossTurboAcceleration(profile, target, false) || baseAccelerationLabel(target) };
    }
    if (/^(?:内置|专属)/.test(acceleration)) {
      if (isAcceleratedBase(target)) {
        var mossAcceleration = mossTurboAcceleration(profile, target, true);
        if (mossAcceleration) return { ok: true, acceleration: mossAcceleration };
        return { ok: false, reason: "加速底模不能再叠加模板内加速配置" };
      }
      return { ok: true, acceleration: acceleration };
    }
    return { ok: false, reason: "来源工作流的加速配置不属于可复用安全类型" };
  }

  var S = {
    prompt: "",
    mode: "自动",
    base: "",
    bases: [],
    styles: {},
    loras: [],
    workflow: "",
    profiles: [],
    models: [],
    entries: [],
    width: 1024,
    height: 1024,
    steps: null,
    count: 1,
    seed: "",
    ref: "",
    refInfo: null,
    image: "",
    active: "",
    items: [],
    c2Alternatives: [],
    flows: [],
    locks: {},
    c2: defaultC2(),
    prefs: { memory: true, autoReview: true, role: "Open Design DeepSeek", cleanup: false },
    extra: {},
    project: "studio"
  };
  window.S = S;

  var runtime = {
    meta: null,
    policyError: "",
    activeRun: null,
    runSequence: 0,
    checkSequence: 0,
    checkDialog: null,
    lastPolicy: null,
    lastLocalEditBlockers: [],
    // 后端 /plan（prepare）真实返回的执行方案；只用于原样展示最近一次提交方案。
    backendPlan: null
  };
  var initPromise = null;
  var stateSequence = 0;
  var catalogSequence = 0;
  var loadedCatalogSignature = "";
  var favoritesCache = new Set();
  var itemMetaCache = {};
  var jobMetaCache = {};
  var memoryStorage = {};

  function storage() {
    try {
      if (window.localStorage && typeof window.localStorage.getItem === "function") return window.localStorage;
    } catch (error) {
      /* fall through */
    }
    return {
      getItem: function (key) { return own(memoryStorage, key) ? memoryStorage[key] : null; },
      setItem: function (key, value) { memoryStorage[key] = String(value); },
      removeItem: function (key) { delete memoryStorage[key]; }
    };
  }

  function readJson(key, fallback) {
    try {
      var raw = storage().getItem(key);
      if (!raw) return fallback;
      var parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch (error) {
      return fallback;
    }
  }

  function writeJson(key, value) {
    try {
      storage().setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      return false;
    }
  }

  function loadSidecars() {
    favoritesCache = new Set();
    var favorites = readJson(FAVORITES_KEY, []);
    if (Array.isArray(favorites)) {
      favorites.forEach(function (id) {
        var key = cleanLine(id, 256);
        if (key) favoritesCache.add(key);
      });
    }
    var meta = readJson(ITEM_META_KEY, {});
    itemMetaCache = isRecord(meta) ? meta : {};
    var jobs = readJson(JOB_META_KEY, {});
    jobMetaCache = isRecord(jobs) ? jobs : {};
  }

  function rememberJob(jobId, original, parentId) {
    var key = cleanLine(jobId, 256);
    if (!key) return;
    jobMetaCache[key] = {
      original: cleanPrompt(original, 16000),
      parentId: parentId == null ? "" : cleanLine(parentId, 256)
    };
    var keys = Object.keys(jobMetaCache);
    if (keys.length > 500) {
      keys.slice(0, keys.length - 500).forEach(function (old) { delete jobMetaCache[old]; });
    }
    writeJson(JOB_META_KEY, jobMetaCache);
  }

  function persistSidecars() {
    var known = new Set();
    var meta = {};
    S.items.concat(S.c2Alternatives).forEach(function (item) {
      if (!item || !item.id) return;
      known.add(item.id);
      if (item.fav) favoritesCache.add(item.id);
      else favoritesCache.delete(item.id);
      meta[item.id] = { trash: Boolean(item.trash), pending: Boolean(item.pending) };
    });
    var favorites = Array.from(favoritesCache).filter(function (id) { return typeof id === "string" && id; });
    if (favorites.length > 1000) favorites = favorites.slice(favorites.length - 1000);
    writeJson(FAVORITES_KEY, favorites);
    itemMetaCache = meta;
    writeJson(ITEM_META_KEY, meta);
  }

  function exportConfig() {
    return {
      version: 1,
      prompt: S.prompt,
      mode: S.mode,
      base: S.base,
      loras: S.loras,
      workflow: S.workflow,
      width: S.width,
      height: S.height,
      steps: S.steps,
      count: S.count,
      seed: S.seed,
      ref: S.ref,
      refInfo: S.refInfo,
      flows: S.flows,
      locks: S.locks,
      c2: S.c2,
      prefs: S.prefs,
      extra: S.extra,
      project: S.project
    };
  }

  function restoreConfig(saved) {
    if (!isRecord(saved)) return;
    var fields = ["prompt", "mode", "base", "loras", "workflow", "width", "height", "steps", "count", "seed", "ref", "refInfo", "flows", "locks", "c2", "prefs", "extra", "project"];
    fields.forEach(function (key) {
      if (own(saved, key)) S[key] = copy(saved[key]);
    });
  }

  function normalizeConfig(input, fallback, preserveMissingArchive) {
    var source = isRecord(input) ? input : {};
    var baseState = isRecord(fallback) ? fallback : {
      prompt: "", mode: "半自动", base: S.base, loras: [], workflow: S.workflow,
      width: S.width, height: S.height, steps: S.steps, count: S.count,
      seed: "", ref: "", locks: { base: true, loras: true, steps: true, size: true, seed: true, count: true },
      c2: defaultC2()
    };
    var c2Input = own(source, "c2") ? source.c2 : null;
    var c2 = c2Input && isRecord(c2Input)
      ? normalizeC2(c2Input)
      : Object.assign(defaultC2(), { ratio: "自定义", mp: "自动" });
    var recordInput = isRecord(source.renderRecord) ? source.renderRecord : null;
    var sourceWidth = own(source, "width")
      ? source.width
      : (recordInput && own(recordInput, "width") ? recordInput.width : (preserveMissingArchive ? null : baseState.width));
    var sourceHeight = own(source, "height")
      ? source.height
      : (recordInput && own(recordInput, "height") ? recordInput.height : (preserveMissingArchive ? null : baseState.height));
    var sourceSteps = own(source, "steps")
      ? source.steps
      : (recordInput && own(recordInput, "steps") ? recordInput.steps : (preserveMissingArchive ? null : baseState.steps));
    var width = preserveMissingArchive
      ? archiveDimension(sourceWidth)
      : intClamp(sourceWidth, 256, 4096, 1024);
    var height = preserveMissingArchive
      ? archiveDimension(sourceHeight)
      : intClamp(sourceHeight, 256, 4096, 1024);
    var steps = preserveMissingArchive
      ? archiveSteps(sourceSteps)
      : (finiteInteger(sourceSteps, 1, 150) ? Number(sourceSteps) : null);
    var promptSource = own(source, "prompt")
      ? source.prompt
      : (recordInput && own(recordInput, "prompt") ? recordInput.prompt : (preserveMissingArchive ? "" : baseState.prompt));
    var baseSource = own(source, "base")
      ? source.base
      : (recordInput && own(recordInput, "base") ? recordInput.base : (preserveMissingArchive ? "" : baseState.base));
    var loraSource = own(source, "loras")
      ? source.loras
      : (recordInput && Array.isArray(recordInput.loras)
        ? recordInput.loras
        : (preserveMissingArchive ? [] : baseState.loras));
    var workflowSource = own(source, "workflow")
      ? source.workflow
      : (recordInput && own(recordInput, "workflow")
        ? recordInput.workflow
        : (preserveMissingArchive ? "" : baseState.workflow));
    var seedRaw = own(source, "seed") ? source.seed : (preserveMissingArchive ? "" : baseState.seed);
    var seed = String(seedRaw == null ? "" : seedRaw).replace(/\s+/g, "");
    var config = {
      prompt: cleanPrompt(promptSource, 16000),
      mode: ["自动", "半自动", "手动"].includes(source.mode)
        ? source.mode
        : (preserveMissingArchive ? "半自动" : (baseState.mode || "半自动")),
      base: cleanLine(baseSource, 240),
      loras: normalizeLoraWeights(loraSource, false),
      workflow: cleanLine(workflowSource, 160),
      width: width,
      height: height,
      steps: steps,
      count: intClamp(own(source, "count") ? source.count : (preserveMissingArchive ? 1 : baseState.count), 1, 4, 1),
      seed: seed.slice(0, preserveMissingArchive ? 32 : 12),
      ref: safeImage(own(source, "ref") ? source.ref : (preserveMissingArchive ? "" : baseState.ref)),
      refInfo: normalizeRefInfo(own(source, "refInfo")
        ? source.refInfo
        : (preserveMissingArchive ? null : baseState.refInfo)),
      locks: normalizeLocks(own(source, "locks")
        ? source.locks
        : (preserveMissingArchive ? {} : baseState.locks)),
      c2: c2,
      project: cleanLine(own(source, "project")
        ? source.project
        : (preserveMissingArchive ? "studio" : (baseState.project || "studio")), 120) || "studio"
    };
    if (own(source, "modelSelection")) {
      var selection = normalizeSelection(source.modelSelection);
      if (selection !== undefined) config.modelSelection = selection;
    }
    if (typeof source.jobId === "string") config.jobId = cleanLine(source.jobId, 256);
    if (own(source, "imageId")) config.imageId = optionalText(source.imageId, 512);
    else if (own(source, "jobId")) config.jobId = optionalText(source.jobId, 256);
    ["workflowHash", "source", "parentImageId"].forEach(function (key) {
      var value = own(source, key)
        ? source[key]
        : (recordInput && own(recordInput, key) ? recordInput[key] : undefined);
      if (value !== undefined) config[key] = optionalText(value, key === "parentImageId" ? 256 : 160);
    });
    if (own(source, "negative")) config.negative = optionalText(source.negative, 16000, true);
    else if (recordInput && own(recordInput, "negative")) config.negative = optionalText(recordInput.negative, 16000, true);
    else if (preserveMissingArchive) config.negative = null;
    if (own(source, "sampler")) config.sampler = optionalText(source.sampler, 120);
    else if (recordInput && own(recordInput, "sampler")) config.sampler = optionalText(recordInput.sampler, 120);
    else if (preserveMissingArchive) config.sampler = null;
    if (own(source, "cfg")) config.cfg = optionalNumber(source.cfg);
    else if (recordInput && own(recordInput, "cfg")) config.cfg = optionalNumber(recordInput.cfg);
    else if (preserveMissingArchive) config.cfg = null;
    if (own(source, "renderRecord")) config.renderRecord = normalizeRenderRecord(source.renderRecord);
    if (!config.ref) config.refInfo = null;
    return config;
  }

  function normalizeItem(item, baseState) {
    if (!isRecord(item)) return null;
    var id = cleanLine(item.id, 256);
    if (!id) return null;
    var configInput = isRecord(item.config) ? copy(item.config) : {};
    if (isRecord(item.renderRecord)) {
      configInput.renderRecord = copy(item.renderRecord);
    }
    var config = normalizeConfig(configInput, baseState, true);
    var renderRecord = normalizeRenderRecord(own(item, "renderRecord") ? item.renderRecord : config.renderRecord);
    if (renderRecord) config.renderRecord = copy(renderRecord);
    var original = cleanPrompt(own(item, "original") ? item.original : config.prompt, 16000);
    var effective = cleanPrompt(own(item, "effective") ? item.effective : (config.c2.override || original), 16000);
    var roundLog = Array.isArray(item.roundLog)
      ? item.roundLog.map(function (entry) { return cleanLine(entry, 400); }).filter(Boolean).slice(0, 40)
      : [];
    // 失败 / 待核对状态必须整体透传：任何一次 sync()/normalizeState()（包括
    // retryFailed 的第一步 sync）都不能把失败态洗掉，否则失败卡会变成一条
    // 没有图片的正常记录并占用版本号。
    var failure = normalizeFailure(item.failure);
    var failed = item.failed === true || (failure !== null && failure.uncertain !== true);
    var uncertain = item.uncertain === true || (failure !== null && failure.uncertain === true);
    if (failed && failure === null) {
      failure = failedJobFailure(cleanLine(item.error, 300) || "本次任务没有完成，具体原因未记录。");
      if (failure === null) failed = false;
    }
    if (uncertain && failure === null) failure = uncertainFailure({ error: "" });
    if (failed) uncertain = false;
    return {
      id: id,
      src: safeImage(item.src),
      title: cleanLine(item.title || original || "未命名作品", 240),
      config: config,
      project:cleanLine(item.project||'studio',120),
      renderRecord: renderRecord,
      imageId: optionalText(own(item, "imageId") ? item.imageId : config.imageId, 256),
      jobId: optionalText(own(item, "jobId") ? item.jobId : config.jobId, 256),
      original: original,
      effective: effective,
      parentId: typeof item.parentId === "string" && item.parentId ? cleanLine(item.parentId, 256) : null,
      parentImageId: optionalText(own(item, "parentImageId") ? item.parentImageId : config.parentImageId, 256),
      roundLog: roundLog,
      fav: Boolean(item.fav),
      trash: Boolean(item.trash),
      pending: Boolean(item.pending),
      failed: failed,
      uncertain: uncertain,
      failure: failure,
      review: cleanLine(item.review, 40),
      round: finiteInteger(item.round, 0, 10000) ? Number(item.round) : null,
      lab: item.lab === true
    };
  }

  /** 规范化失败/待核对说明，顺带做与其他用户可见文案一致的清洗。 */
  function normalizeFailure(value) {
    if (!isRecord(value)) return null;
    var title = cleanLine(value.title, 40);
    var reason = cleanLine(value.reason, 300);
    var advice = cleanLine(value.advice, 300);
    var uncertain = value.uncertain === true || title === "待核对";
    if (!title && !reason && !advice) return null;
    if (!title) title = uncertain ? "待核对" : "生成失败";
    return {
      title: title,
      reason: reason || "本次任务没有完成，具体原因未记录。",
      advice: advice || (uncertain
        ? "请先点「核对任务」让服务端确认队列结果；确认前不要重复提交，以免出现重复作品。"
        : "请检查服务状态与提示词后重试。"),
      uncertain: uncertain
    };
  }

  function normalizeFlows(flows) {
    var output = [];
    (Array.isArray(flows) ? flows : []).forEach(function (flow) {
      if (!isRecord(flow)) return;
      var name = cleanLine(flow.name, 80);
      if (!name || output.some(function (entry) { return entry.name === name; })) return;
      var item = { name: name, config: normalizeConfig(flow.config, S) };
      var id = cleanLine(flow.id, 160);
      var hash = cleanLine(flow.hash, 128);
      if (id) item.id = id;
      if (hash) item.hash = hash;
      output.push(item);
    });
    return output.slice(0, 60);
  }

  function normalizeState() {
    S.profiles = Array.isArray(S.profiles) ? S.profiles.filter(isRecord) : [];
    S.models = Array.isArray(S.models) ? S.models.filter(isRecord) : [];
    if (!Array.isArray(S.entries)) S.entries = isRecord(S.entries) && Array.isArray(S.entries.entries) ? S.entries.entries : [];
    S.entries = S.entries.filter(isRecord);
    S.bases = Array.isArray(S.bases) ? S.bases.map(function (name) { return cleanLine(name, 240); }).filter(Boolean) : [];
    S.bases = S.bases.filter(function (name, index) { return S.bases.indexOf(name) === index; });
    S.bases = S.bases.filter(function (name) {
      var model = baseModelByName(name);
      return !(model && isUpscalerModel(model))
        && !/seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name);
    });
    if (!isRecord(S.styles)) S.styles = {};
    S.prompt = cleanPrompt(S.prompt, 16000);
    S.mode = ["自动", "半自动", "手动"].includes(S.mode) ? S.mode : "自动";
    S.c2 = normalizeC2(S.c2);
    S.base = cleanLine(S.base, 240);
    var activeFamily = selectedFamily();
    if (S.bases.length) {
      if (activeFamily) {
        if (!S.base || baseFamily(S.base).toLowerCase() !== activeFamily) {
          S.base = S.bases.find(function (name) {
            return baseFamily(name).toLowerCase() === activeFamily;
          }) || "";
        }
      } else {
        if (S.base && !S.bases.includes(S.base)) S.base = S.bases[0];
        if (!S.base) S.base = S.bases[0];
      }
    }
    S.workflow = cleanLine(S.workflow, 160);
    S.loras = normalizeLoraWeights(S.loras, false);
    var allowed = Array.isArray(S.styles[S.base]) ? S.styles[S.base] : null;
    if (allowed && S.models.length) {
      S.loras = S.loras.filter(function (lora) { return allowed.includes(lora.name); });
    }
    S.width = intClamp(S.width, 256, 4096, 1024);
    S.height = intClamp(S.height, 256, 4096, 1024);
    S.steps = finiteInteger(S.steps, 1, 150) ? Number(S.steps) : null;
    S.count = intClamp(S.count, 1, 4, 1);
    S.seed = String(S.seed == null ? "" : S.seed).replace(/\s+/g, "").slice(0, 12);
    S.ref = safeImage(S.ref);
    S.refInfo = S.ref ? normalizeRefInfo(S.refInfo) : null;
    S.image = safeImage(S.image);
    S.active = cleanLine(S.active, 256);
    S.project = cleanLine(S.project || "studio", 120) || "studio";
    S.prefs = Object.assign({ memory: true, autoReview: true, role: "Open Design DeepSeek", cleanup: false }, isRecord(S.prefs) ? S.prefs : {});
    S.extra = isRecord(S.extra) ? S.extra : {};
    S.locks = normalizeLocks(S.locks);
    syncReferenceDerived();
    S.flows = normalizeFlows(S.flows);
    var normalizedItems = (Array.isArray(S.items) ? S.items : []).map(function (item) {
      return normalizeItem(item, S);
    }).filter(Boolean);
    var normalizedAlternatives = (Array.isArray(S.c2Alternatives) ? S.c2Alternatives : []).map(function (item) {
      return normalizeItem(item, S);
    }).filter(Boolean);
    mapParentIds(normalizedItems.concat(normalizedAlternatives));
    S.items = normalizedItems;
    S.c2Alternatives = normalizedAlternatives;
    var visible = S.items.filter(function (item) { return !item.trash; });
    var activeItem = visible.find(function (item) { return item.id === S.active; });
    if (!activeItem && visible.length) activeItem = visible[0];
    if (activeItem) {
      S.active = activeItem.id;
      S.image = activeItem.src || "";
    } else {
      S.active = "";
      if (!S.image || !S.items.length) S.image = "";
    }
    return S;
  }

  function save() {
    normalizeState();
    var ok = writeJson(STORE_KEY, exportConfig());
    persistSidecars();
    if (!ok) toast("本地空间不足，本次修改仅在当前页面有效");
    return ok;
  }

  function dispatchChange() {
    if (typeof window.dispatchEvent !== "function") return;
    try { window.dispatchEvent(new Event("studio:change")); }
    catch (error) {
      try {
        var event = window.document && typeof window.document.createEvent === "function"
          ? window.document.createEvent("Event") : { type: "studio:change" };
        if (event.initEvent) event.initEvent("studio:change", false, false);
        window.dispatchEvent(event);
      } catch (ignored) {}
    }
  }

  function emitProgress(text, round, total) {
    if (typeof window.dispatchEvent !== "function") return;
    var detail = {
      text: String(text == null ? "" : text).slice(0, 300),
      round: Number(round) || 0,
      total: Number(total) || 0
    };
    try {
      window.dispatchEvent(new CustomEvent("c2:progress", { detail: detail }));
    } catch (error) {
      try {
        var event = window.document && typeof window.document.createEvent === "function"
          ? window.document.createEvent("CustomEvent") : { type: "c2:progress" };
        if (event.initCustomEvent) event.initCustomEvent("c2:progress", false, false, detail);
        else event.detail = detail;
        window.dispatchEvent(event);
      } catch (ignored) {}
    }
  }

  function sync() {
    normalizeState();
    save();
    dispatchChange();
    return true;
  }

  function toast(message, undo) {
    var text = String(message == null ? "" : message).slice(0, 600);
    if (!text) return;
    var helper = window.B;
    var hasUndo = typeof undo === "function";
    if (!hasUndo && helper && typeof helper.toast === "function") {
      try { helper.toast(text); return; }
      catch (error) { /* fall through */ }
    }
    if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") {
      if (helper && typeof helper.toast === "function") {
        try { helper.toast(text); } catch (error) { /* no-op */ }
      }
      return;
    }
    var note = document.createElement("div");
    note.className = "c2-toast cb-toast";
    note.setAttribute("role", "status");
    if (hasUndo) {
      note.style.pointerEvents = "auto";
      var label = document.createElement("span");
      label.textContent = text;
      var action = document.createElement("button");
      action.type = "button";
      action.textContent = "撤销";
      action.style.pointerEvents = "auto";
      action.style.marginLeft = "12px";
      action.addEventListener("click", function () {
        if (note.remove) note.remove();
        try { undo(); }
        catch (error) { toast(safeError(error)); }
      });
      note.append(label, action);
    } else {
      note.textContent = text;
    }
    (document.querySelector && document.querySelector("dialog[open]") || document.body).append(note);
    setTimeout(function () { if (note.remove) note.remove(); }, hasUndo ? 6500 : 4200);
  }

  function api(route, body) {
    var helper = window.B;
    if (!helper || typeof helper.api !== "function") return Promise.reject(Error("Studio 接口尚未就绪"));
    try {
      return Promise.resolve(body === undefined ? helper.api(route) : helper.api(route, body));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function normalizeModelsList(value) {
    if (Array.isArray(value)) return value;
    if (isRecord(value) && Array.isArray(value.models)) return value.models;
    return [];
  }

  function normalizeProfilesList(value) {
    if (Array.isArray(value)) return value;
    if (isRecord(value) && Array.isArray(value.profiles)) return value.profiles;
    return [];
  }

  function normalizeEntriesList(value) {
    if (Array.isArray(value)) return value;
    if (isRecord(value) && Array.isArray(value.entries)) return value.entries;
    return [];
  }

  function modelById(id) {
    var key = cleanLine(id, 160);
    if (!key) return null;
    return S.models.find(function (model) { return model.id === key; }) || null;
  }

  function normalizedModelName(value) {
    return String(value == null ? "" : value).replace(/\\/g, "/").trim();
  }

  function baseModelByName(name) {
    var wanted = normalizedModelName(name);
    if (!wanted) return null;
    var matches = S.models.filter(function (model) {
      return model.kind === "base" && model.available !== false && normalizedModelName(model.name) === wanted;
    });
    return matches.length === 1 ? matches[0] : null;
  }

  function loraModelsByName(name, family) {
    var wanted = normalizedModelName(name);
    if (!wanted) return [];
    return S.models.filter(function (model) {
      if (model.kind !== "lora" || model.available === false || !isOrdinaryLora(model)) return false;
      if (family && model.family !== family) return false;
      return normalizedModelName(model.name) === wanted;
    });
  }

  function profileBaseName(profile) {
    if (!isRecord(profile)) return "";
    var model = modelById(profile.baseId);
    return cleanLine(model && model.kind === "base" ? model.name : profile.baseName, 240);
  }

  function baseFamily(name) {
    var base = baseModelByName(name);
    if (base && base.family) return base.family;
    var profile = S.profiles.find(function (item) { return profileBaseName(item) === name; });
    return profile && typeof profile.family === "string" ? profile.family : "";
  }

  function baseIdForName(name) {
    var wanted = normalizedModelName(name);
    if (!wanted) return "";
    var matches = S.models.filter(function (model) {
      return model.kind === "base" && model.available !== false && normalizedModelName(model.name) === wanted;
    });
    if (matches.length === 1) return cleanLine(matches[0].id, 160);
    if (matches.length > 1) return "";
    var profiles = S.profiles.filter(function (item) { return profileBaseName(item) === name; });
    return profiles.length === 1 && profiles[0].baseId ? cleanLine(profiles[0].baseId, 160) : "";
  }

  function analyzeModelConflicts() {
    var conflicts = Object.create(null);
    var byKindId = Object.create(null);
    var byId = Object.create(null);
    var byName = Object.create(null);
    function mark(key, reason) {
      if (key && !conflicts[key]) conflicts[key] = reason;
    }
    S.models.forEach(function (model) {
      if (!isRecord(model)) return;
      var id = cleanLine(model.id, 160);
      var name = normalizedModelName(model.name).toLowerCase();
      var kind = model.kind === "base" || model.kind === "lora" ? model.kind : "";
      if (!id || !name || !kind) return;
      var key = kind + "\0" + id;
      var family = modelFamily(model.family) || cleanLine(model.family, 80);
      var available = model.available === true;
      var prior = byKindId[key];
      if (prior) {
        if (prior.name !== name || prior.family !== family || prior.available !== available) {
          mark(key, "同一模型编号对应了互相冲突的档案");
        }
      } else {
        byKindId[key] = { kind: kind, id: id, name: name, family: family, available: available };
      }
      var other = byId[id];
      if (other && other.kind !== kind) {
        mark(key, "同一编号同时出现在底模与 LoRA 中");
        mark(other.kind + "\0" + id, "同一编号同时出现在底模与 LoRA 中");
      } else if (!other) {
        byId[id] = { kind: kind };
      }
      if (!available) return;
      var nameKey = kind + "\0" + name;
      var group = byName[nameKey];
      if (!group) {
        group = [];
        byName[nameKey] = group;
      }
      if (!group.some(function (row) { return row.id === id; })) group.push({ id: id, key: key });
    });
    Object.keys(byName).forEach(function (nameKey) {
      var group = byName[nameKey];
      if (group.length <= 1) return;
      group.forEach(function (row) { mark(row.key, "同名模型对应多个版本，无法安全绑定"); });
    });
    return conflicts;
  }

  function workflowEntryFor(id) {
    var matches = S.entries.filter(function (entry) { return cleanLine(entry.id, 200) === id; });
    if (matches.length !== 1) return { entry: null, reason: matches.length ? "工作流目录存在重复版本" : "工作流模板缺失" };
    if (matches[0].ready === false) return { entry: matches[0], reason: "工作流模板当前不可用" };
    return { entry: matches[0], reason: "" };
  }

  function workflowsForBase(base, conflicts) {
    var rows = Object.create(null);
    var family = modelFamily(base.family);
    var statusRank = { "已验证": 0, "兼容": 1, "待适配": 2, "冲突": 3 };
    function put(row) {
      var key = row.id + "\0" + base.id;
      var prior = rows[key];
      if (!prior) {
        rows[key] = row;
        return;
      }
      if (prior.selectable && !row.selectable) return;
      if (!prior.selectable && row.selectable) {
        rows[key] = row;
        return;
      }
      var priorRank = statusRank[prior.status] == null ? 9 : statusRank[prior.status];
      var nextRank = statusRank[row.status] == null ? 9 : statusRank[row.status];
      if (nextRank < priorRank) rows[key] = row;
    }
    S.profiles.forEach(function (profile) {
      if (!isRecord(profile)) return;
      var id = cleanLine(profile.id, 200);
      var baseId = cleanLine(profile.baseId, 128);
      if (!id || baseId !== base.id) return;
      var checked = profileSafety(profile);
      var sameFamily = family && modelFamily(profile.family) === family;
      var status = !sameFamily ? "冲突" : checked.ok ? (profile.adapted === true ? "兼容" : "已验证") : "冲突";
      var reason = !sameFamily
        ? "工作流档案架构与底模不一致"
        : checked.ok ? "" : checked.reason;
      put({
        id: id,
        baseId: base.id,
        baseName: base.name,
        family: cleanLine(profile.family, 64),
        hash: cleanLine(profile.hash, 128),
        steps: profile.steps,
        width: profile.width,
        height: profile.height,
        accelerated: profile.accelerated === true,
        acceleration: cleanLine(profile.acceleration, 160),
        adapted: profile.adapted === true,
        adaptation: cleanLine(profile.adaptation, 80),
        sourceBaseId: cleanLine(profile.sourceBaseId, 128),
        sourceBaseName: cleanLine(profile.sourceBaseName, 240),
        status: status,
        selectable: status !== "冲突",
        reason: reason,
        ownProfile: true
      });
    });
    if (!family) return Object.keys(rows).map(function (key) { return rows[key]; });
    S.profiles.forEach(function (profile) {
      if (!isRecord(profile) || profile.adapted === true) return;
      var id = cleanLine(profile.id, 200);
      var sourceBaseId = cleanLine(profile.baseId, 128);
      if (!id || !sourceBaseId || sourceBaseId === base.id) return;
      if (modelFamily(profile.family) !== family) return;
      var key = id + "\0" + base.id;
      if (rows[key]) return;
      var checked = profileSafety(profile);
      var sourceBase = modelById(sourceBaseId);
      var template = workflowEntryFor(id);
      var acceleration = checked.ok ? adaptationAcceleration(profile, base) : { ok: false, reason: checked.reason };
      var reason = "";
      var status = "待适配";
      if (!checked.ok) {
        status = "冲突";
        reason = checked.reason;
      } else if (!sourceBase || sourceBase.kind !== "base" || sourceBase.available !== true) {
        status = "冲突";
        reason = "来源底模档案缺失或不可用";
      } else if (!profile.hash || template.reason) {
        status = "冲突";
        reason = profile.hash ? template.reason : "来源工作流缺少版本校验值";
      } else if (!isRecord(template.entry) || template.entry.hash !== profile.hash) {
        status = "冲突";
        reason = "工作流模板版本与来源档案不一致";
      } else if (!acceleration.ok) {
        status = "冲突";
        reason = acceleration.reason;
      }
      put({
        id: id,
        baseId: base.id,
        baseName: base.name,
        family: family,
        hash: profile.hash,
        steps: profile.steps,
        width: profile.width,
        height: profile.height,
        accelerated: profile.accelerated === true,
        acceleration: acceleration.ok ? acceleration.acceleration : cleanLine(profile.acceleration, 160),
        adapted: true,
        adaptation: "same-family-template",
        sourceBaseId: sourceBaseId,
        sourceBaseName: profileBaseName(profile),
        status: status,
        selectable: false,
        reason: reason || "需换底模试算通过后启用",
        ownProfile: false
      });
    });
    return Object.keys(rows).map(function (key) { return rows[key]; }).sort(function (left, right) {
      var delta = (statusRank[left.status] == null ? 9 : statusRank[left.status])
        - (statusRank[right.status] == null ? 9 : statusRank[right.status]);
      if (delta) return delta;
      return String(left.id).localeCompare(String(right.id));
    });
  }

  function buildModelCatalog() {
    var conflicts = analyzeModelConflicts();
    var bases = [];
    var seenBases = Object.create(null);
    S.models.forEach(function (model) {
      if (!isRecord(model) || model.kind !== "base" || model.available !== true) return;
      if (isUpscalerModel(model)) return;
      var id = cleanLine(model.id, 160);
      var name = cleanLine(model.name, 240);
      if (!id || !name || seenBases[id]) return;
      seenBases[id] = true;
      var family = modelFamily(model.family);
      var key = "base\0" + id;
      var conflict = conflicts[key] || (!modelFamily(model.family) ? "底模架构未知" : "");
      var base = {
        id: id,
        name: name,
        family: family || cleanLine(model.family, 64),
        available: true,
        accelerated: isAcceleratedBase(model),
        status: "待适配",
        reason: "",
        selectable: !conflict,
        workflows: []
      };
      base.workflows = workflowsForBase(base, conflicts);
      var verified = base.workflows.some(function (row) { return row.ownProfile && row.status === "已验证"; });
      var compatible = base.workflows.some(function (row) { return row.ownProfile && row.status === "兼容"; });
      var ownConflict = base.workflows.some(function (row) { return row.ownProfile && row.status === "冲突"; });
      var pending = base.workflows.some(function (row) { return !row.ownProfile && row.status === "待适配"; });
      var pendingConflict = base.workflows.find(function (row) { return !row.ownProfile && row.status === "冲突"; });
      if (conflict) {
        base.status = "冲突";
        base.reason = conflict;
        base.selectable = false;
      } else if (verified) {
        base.status = "已验证";
      } else if (compatible) {
        base.status = "兼容";
      } else if (ownConflict) {
        base.status = "冲突";
        base.reason = base.workflows.find(function (row) { return row.ownProfile && row.status === "冲突"; }).reason;
      } else if (pendingConflict && !pending) {
        base.status = "冲突";
        base.reason = pendingConflict.reason;
      } else {
        base.status = "待适配";
        base.reason = family ? "尚无已验证或适配通过的工作流模板" : "底模架构未确认，无法适配或联网搜索";
      }
      bases.push(base);
    });
    var loras = [];
    var seenLoras = Object.create(null);
    S.models.forEach(function (model) {
      if (!isRecord(model) || model.kind !== "lora" || model.available !== true) return;
      if (isUpscalerModel(model)) return;
      var id = cleanLine(model.id, 160);
      var name = cleanLine(model.name, 240);
      if (!id || !name || seenLoras[id]) return;
      seenLoras[id] = true;
      var family = modelFamily(model.family);
      var key = "lora\0" + id;
      var conflict = conflicts[key] || "";
      var accelerator = isAcceleratorModel(model);
      var ordinary = !accelerator && isOrdinaryLora(model);
      var category = accelerator ? "accelerator" : ordinary ? "ordinary" : "technical";
      if (!conflict && !family) conflict = "模型架构未知";
      var knowledge = isRecord(model.knowledge) ? model.knowledge : {};
      var uses = Number(knowledge.uses);
      loras.push({
        id: id,
        name: name,
        family: family || cleanLine(model.family, 64),
        category: category,
        role: cleanLine(modelRole(model), 80),
        tags: Array.isArray(model.tags) ? model.tags.filter(function (tag) { return typeof tag === "string"; }).slice(0, 12) : [],
        status: conflict ? "冲突" : "兼容",
        reason: conflict,
        selectable: category === "ordinary" && !conflict && Boolean(family),
        tested: Number.isFinite(uses) && uses > 0
      });
    });
    return {
      statuses: CATALOG_STATES.slice(),
      bases: bases,
      loras: loras
    };
  }

  function workflowSearchRequest(family) {
    var architecture = modelFamily(family).toLowerCase();
    if (!architecture) return { ok: false, error: "当前底模架构未确认，不能发起联网搜索" };
    var query = architecture + " ComfyUI workflow";
    return {
      ok: true,
      architecture: architecture,
      query: query,
      url: "https://www.google.com/search?q=" + encodeURIComponent(query)
    };
  }

  function syncCatalog() {
    S.profiles = normalizeProfilesList(S.profiles).filter(isRecord);
    S.models = normalizeModelsList(S.models).filter(isRecord);
    S.entries = normalizeEntriesList(S.entries).filter(isRecord);
    var bases = [];
    if (S.models.length) {
      S.models.forEach(function (model) {
        if (model.kind !== "base" || model.available !== true) return;
        if (isUpscalerModel(model)) return;
        var name = cleanLine(model.name, 240);
        if (name && !bases.includes(name)) bases.push(name);
      });
    } else {
      S.profiles.forEach(function (profile) {
        if (isUpscalerModel(profile)) return;
        var name = profileBaseName(profile);
        if (name && !bases.includes(name)) bases.push(name);
      });
    }
    S.bases = bases;
    var styles = {};
    bases.forEach(function (name) {
      var family = baseFamily(name);
      var names = [];
      if (family && family !== "unknown") {
        S.models.forEach(function (model) {
          if (!isOrdinaryLora(model) || modelFamily(model.family).toLowerCase() !== family.toLowerCase()) return;
          var label = cleanLine(model.name, 240);
          if (label && !names.includes(label)) names.push(label);
        });
      }
      styles[name] = names;
    });
    S.styles = styles;
    var activeFamily = selectedFamily();
    var familyBases = activeFamily
      ? bases.filter(function (name) { return baseFamily(name).toLowerCase() === activeFamily; })
      : bases;
    if (activeFamily) {
      if (!S.base || !familyBases.includes(S.base)) S.base = familyBases[0] || "";
      if (S.base && !S.locks.loras) {
        var allowedNames = Array.isArray(styles[S.base]) ? styles[S.base] : [];
        S.loras = S.loras.filter(function (lora) { return allowedNames.includes(lora.name); });
      }
    } else if (!S.base || !bases.includes(S.base)) {
      S.base = bases[0] || "";
    }
    var validProfiles = S.profiles.map(function (profile) { return profile.id; }).filter(Boolean);
    var validEntries = S.entries.filter(function (entry) { return entry.ready !== false; }).map(function (entry) { return entry.id; }).filter(Boolean);
    var validWorkflows = validProfiles.length ? validProfiles : validEntries;
    if (S.workflow && validWorkflows.length && !validWorkflows.includes(S.workflow)) {
      S.workflow = "";
      delete S.locks.workflow;
    }
    if (!validWorkflows.length) {
      S.workflow = "";
      delete S.locks.workflow;
    }
    if (activeFamily && S.workflow) {
      var hasFamilyWorkflow = S.profiles.some(function (profile) {
        return profile.id === S.workflow && modelFamily(profile.family).toLowerCase() === activeFamily;
      });
      if (!hasFamilyWorkflow) {
        S.workflow = "";
        delete S.locks.workflow;
      }
    }
    normalizeState();
    return { bases: S.bases.slice(), styles: copy(S.styles), workflow: S.workflow, base: S.base };
  }

  function policyArgs(forcedWorkflow) {
    var locks = normalizeLocks(S.locks);
    if (S.mode === "手动") {
      locks.base = true;
      locks.loras = true;
      locks.steps = true;
      locks.size = true;
    }
    var family = selectedFamily();
    var familyAuto = isFamilyAutoBase();
    var request = {
      profiles: S.profiles,
      models: S.models,
      baseId: familyAuto ? "" : baseIdForName(S.base),
      ratio: S.c2.ratio,
      mp: S.c2.mp,
      speed: S.c2.speed,
      accel: S.c2.accel,
      lab: false,
      prompt: S.prompt,
      width: S.width,
      height: S.height,
      steps: S.steps,
      locks: locks
    };
    if (family) request.family = family;
    var explicitWorkflow = cleanLine(forcedWorkflow, 160)
      || (S.locks.workflow === true ? S.workflow : "");
    if (explicitWorkflow && !familyAuto) request.workflow = explicitWorkflow;
    return request;
  }

  function applyPolicyResult(result) {
    if (!isRecord(result)) throw Error("参数建议没有返回结果");
    var policy = window.Policy;
    if (!policy || typeof policy.resolve !== "function") throw Error("参数建议器尚未就绪");
    var requestedWorkflow = cleanLine(result.workflow, 160);
    if (!requestedWorkflow) {
      var unavailable = cleanLine(result.reason, 500) || "没有可用且已验证的安全工作流";
      runtime.meta = null;
      runtime.policyError = unavailable;
      S.steps = null;
      S.extra.autoReason = unavailable;
      S.extra.autoReasonPrompt = S.prompt;
      S.extra.stepsUnavailable = true;
      S.extra.autoUnavailable = true;
      if (S.locks.workflow !== true) S.workflow = "";
      return null;
    }
    var previousBase = S.base;
    S.workflow = requestedWorkflow;
    var baseId = cleanLine(result.baseId, 160) || baseIdForName(S.base);
    var base = modelById(baseId);
    if (base && base.kind === "base" && base.available !== false && base.name) {
      S.base = cleanLine(base.name, 240);
      if (S.bases.length && !S.bases.includes(S.base)) S.bases.push(S.base);
    } else {
      var profile = S.profiles.find(function (item) { return item.id === requestedWorkflow && item.baseId === baseId; });
      if (profile && profileBaseName(profile)) S.base = profileBaseName(profile);
    }
    var params = {};
    if (isRecord(result.params)) PARAM_KEYS.forEach(function (key) {
      if (own(result.params, key) && result.params[key] !== undefined && result.params[key] !== null) {
        params[key] = Number(result.params[key]);
      }
    });
    PARAM_KEYS.forEach(function (key) {
      if (!own(params, key) && result[key] !== undefined && result[key] !== null) params[key] = Number(result[key]);
    });
    if (Number.isFinite(params.width)) S.width = intClamp(params.width, 256, 4096, S.width);
    if (Number.isFinite(params.height)) S.height = intClamp(params.height, 256, 4096, S.height);
    var resolvedSteps = own(params, "steps") ? Number(params.steps) : Number(result.steps);
    S.steps = finiteInteger(resolvedSteps, 1, 150) ? resolvedSteps : null;
    if (previousBase !== S.base && !S.locks.loras) {
      var allowed = Array.isArray(S.styles[S.base]) ? S.styles[S.base] : [];
      S.loras = S.loras.filter(function (lora) { return allowed.includes(lora.name); });
    }
    var reason = cleanLine(result.reason, 500) || "已按参数建议匹配工作流与生成参数";
    runtime.meta = {
      workflow: requestedWorkflow,
      baseId: baseId,
      base: S.base,
      family: cleanLine(result.family, 80) || selectedFamily(),
      width: S.width,
      height: S.height,
      steps: S.steps,
      params: params,
      accelerated: result.accelerated === true,
      acceleration: cleanLine(result.acceleration, 120) || "原生",
      reason: reason
    };
    runtime.policyError = "";
    S.extra.autoReason = reason;
    S.extra.autoReasonPrompt = S.prompt;
    S.extra.stepsUnavailable = S.steps === null;
    delete S.extra.autoUnavailable;
    return runtime.meta;
  }

  function auto(forcedWorkflow) {
    if (!forcedWorkflow && S.locks.workflow && runtime.lastPolicy) {
      var currentBaseId = baseIdForName(S.base);
      if (currentBaseId !== runtime.lastPolicy.baseId || S.c2.accel !== runtime.lastPolicy.accel) {
        delete S.locks.workflow;
      }
    }
    if (!S.profiles.length) {
      runtime.meta = null;
      runtime.policyError = "没有可用的真实工作流参数配置";
      S.extra.autoReason = runtime.policyError;
      S.extra.stepsUnavailable = true;
      S.extra.autoUnavailable = true;
      S.steps = null;
      return runtime.policyError;
    }
    var policy = window.Policy;
    if (!policy || typeof policy.resolve !== "function") {
      runtime.meta = null;
      runtime.policyError = "参数建议器尚未就绪";
      S.extra.autoReason = runtime.policyError;
      S.extra.stepsUnavailable = true;
      S.extra.autoUnavailable = true;
      S.steps = null;
      return runtime.policyError;
    }
    try {
      var args = policyArgs(forcedWorkflow);
      var result = policy.resolve(args);
      // S.base 默认是模型清单里的第一个底模，不是用户选的。它没有可用的工作流时改由参数
      // 建议器另挑；否则全新安装的机器会停在"没有满足锁定条件的安全工作流"。
      if (args.baseId && !args.locks.base && !(result && result.workflow)) {
        var other = policy.resolve(Object.assign({}, args, { baseId: "" }));
        if (other && other.workflow) result = other;
      }
      var meta = applyPolicyResult(result);
      runtime.lastPolicy = {
        baseId: cleanLine(result && result.baseId, 160) || baseIdForName(S.base),
        accel: S.c2.accel
      };
      return meta ? meta.reason : runtime.policyError;
    } catch (error) {
      runtime.meta = null;
      runtime.policyError = safeError(error);
      S.extra.autoReason = runtime.policyError;
      S.extra.stepsUnavailable = true;
      S.extra.autoUnavailable = true;
      S.steps = null;
      return runtime.policyError;
    }
  }

  function enhancementKey() {
    return JSON.stringify({
      prompt: S.prompt,
      family:selectedFamily(),
      base: S.base,
      loras: S.loras,
      enhance: S.c2.enhance,
      tags: S.c2.tags
    });
  }

  function cachedEffective() {
    var original = String(S.prompt || "");
    if (String(S.c2.override || "").trim()) return String(S.c2.override).trim();
    if (S.c2.enhance === "关闭") return original.trim();
    if (S.extra.enhanceKey === enhancementKey() && typeof S.extra.enhanceText === "string") {
      return S.extra.enhanceText.trim() || original.trim();
    }
    return original.trim();
  }

  async function requestEnhancement(force,variant,previous) {
    var original = String(S.prompt || "").trim();
    if (String(S.c2.override || "").trim()) {
      return { text: String(S.c2.override).trim(), source: "override", degraded: false, error: "" };
    }
    if (S.c2.enhance === "关闭") {
      return { text: original, source: "original", degraded: false, error: "" };
    }
    if (!original) {
      return { text: "", source: "original", degraded: false, error: "" };
    }
    var key = enhancementKey();
    if (!force && S.extra.enhanceKey === key && typeof S.extra.enhanceText === "string" && S.extra.enhanceText.trim()) {
      return { text: S.extra.enhanceText.trim(), source: "cache", degraded: false, error: "" };
    }
    emitProgress("正在调用 AI 提示词强化", 0, 1);
    try {
      var response = await api("c2-enhance", {
        family:selectedFamily() || (S.base && /moss/i.test(S.base)?'moss':undefined),
        ...(variant?{variant:variant,previous:previous}:{}),
        prompt: original,
        base: S.base,
        loras: copy(S.loras),
        enhance: S.c2.enhance,
        tags: S.c2.tags.slice()
      });
      var text = response && typeof response.text === "string" ? response.text.trim() : "";
      if (!text || text.length > 12000 || text.indexOf("\0") >= 0) throw Error("AI 强化未返回完整提示词");
      S.extra.enhanceKey = key;
      S.extra.enhanceText = text;
      S.extra.enhanceError = "";
      return { text: text, source: "ai", skill:response.skill, degraded: false, error: "" };
    } catch (error) {
      var message = safeError(error);
      S.extra.enhanceKey = key;
      S.extra.enhanceText = "";
      S.extra.enhanceError = message;
      return { text: original, source: "original", degraded: true, error: message };
    }
  }

  async function obtainReferenceAnalysis(item, key) {
    var cached = isRecord(S.extra.refAnalysis) ? S.extra.refAnalysis : null;
    if (cached && cached.key === key && isRecord(cached.fields)) {
      return {
        fields: copy(cached.fields),
        usedAI: cached.usedAI === true,
        aiReady: cached.aiReady === true,
        engine: cleanLine(cached.engine, 40),
        notice: cleanLine(cached.notice, 300)
      };
    }
    var listing;
    try {
      listing = await api("v2-material", {
        action: "list",
        kind: "image",
        source: "reference",
        page: 0,
        limit: 1
      });
    } catch (error) {
      throw Error("参考图反推服务暂不可用，参考图仍保留；请检查素材接口或移除参考图后再生成");
    }
    var aiReady = Boolean(listing && listing.ai && listing.ai.ready === true);
    var request = { action: "analyze", items: [item] };
    if (aiReady) {
      if (typeof window.confirm !== "function") {
        throw Error("当前环境无法确认参考图外发，未发送图片；请到素材页手动确认反推，或移除参考图后再生成");
      }
      var confirmed = false;
      try {
        confirmed = window.confirm("将把当前参考图发送给已配置的视觉 AI，提取构图、光影、风格等受控特征。不会发送路径、历史记录或操作指令。确认继续？");
      } catch (error) {
        confirmed = false;
      }
      if (!confirmed) {
        var cancelled = Error("已取消参考图外发；参考图仍保留，请到素材页手动反推或移除参考图后再生成");
        cancelled.code = "REFERENCE_CANCELLED";
        throw cancelled;
      }
      request.confirmed = true;
    }
    var result = await api("v2-material", request);
    if (!isRecord(result) || result.ok === false || !isRecord(result.fields)) {
      throw Error("参考图反推未返回有效特征，参考图仍保留");
    }
    var hasField = Object.keys(result.fields).some(function (field) {
      return typeof result.fields[field] === "string" && result.fields[field].trim();
    });
    if (!hasField) throw Error("参考图反推未返回可用特征，参考图仍保留");
    var analysis = {
      key: key,
      item: copy(item),
      fields: copy(result.fields),
      usedAI: result.usedAI === true,
      aiReady: aiReady,
      engine: cleanLine(result.engine, 40),
      notice: cleanLine(result.notice, 300)
    };
    S.extra.refAnalysis = analysis;
    return {
      fields: copy(analysis.fields),
      usedAI: analysis.usedAI,
      aiReady: aiReady,
      engine: analysis.engine,
      notice: analysis.notice
    };
  }

  async function fuseReferenceIntoPrompt(basePrompt) {
    var prompt = cleanPrompt(basePrompt, 16000);
    if (!S.ref) return { text: prompt, usedReference: false };
    syncReferenceDerived();
    var item = materialItemFromReference();
    var key = referenceIdentityKey();
    var existing = isRecord(S.extra.refFusion) ? S.extra.refFusion : null;
    if (existing && existing.key === key && existing.fusedText === prompt) {
      return {
        text: prompt,
        usedReference: true,
        usedAI: existing.usedAI === true,
        aiReady: existing.aiReady === true,
        reused: true,
        notice: existing.notice || "",
        changed: existing.fusedText !== existing.basePrompt
      };
    }
    if (prompt.length > 8000) {
      throw Error("提示词超过 8000 字，无法与参考图特征融合；参考图仍保留，请精简后再生成");
    }
    var analysis = await obtainReferenceAnalysis(item, key);
    var composed;
    try {
      composed = await api("v2-material", {
        action: "compose",
        prompt: prompt,
        fields: analysis.fields,
        snippets: [],
        workflow: S.workflow || ""
      });
    } catch (error) {
      throw Error("参考图特征融合失败，参考图仍保留：" + safeError(error));
    }
    if (!isRecord(composed) || typeof composed.text !== "string" || !composed.text.trim()) {
      throw Error("参考图融合未返回有效提示词，参考图仍保留");
    }
    var previousOverride = String(S.c2.override || "");
    if (existing && existing.autoOverride === true && previousOverride === existing.fusedText) {
      previousOverride = typeof existing.previousOverride === "string" ? existing.previousOverride : "";
    }
    S.extra.refFusion = {
      key: key,
      item: copy(item),
      basePrompt: prompt,
      fusedText: composed.text,
      previousOverride: previousOverride,
      autoOverride: true,
      usedAI: analysis.usedAI,
      aiReady: analysis.aiReady,
      engine: analysis.engine,
      notice: analysis.notice,
      changed: composed.text !== prompt,
      added: Array.isArray(composed.added) ? composed.added.length : 0,
      conflicts: Array.isArray(composed.conflicts) ? composed.conflicts.length : 0
    };
    S.c2.override = composed.text;
    sync();
    return {
      text: composed.text,
      usedReference: true,
      usedAI: analysis.usedAI,
      aiReady: analysis.aiReady,
      reused: false,
      notice: analysis.notice,
      changed: composed.text !== prompt
    };
  }

  function desiredRounds() {
    if (S.c2.speed === "快速预览" || S.c2.quality === "快速出图") return 1;
    if (S.c2.quality === "深度优化") return intClamp(S.c2.budget, 1, 4, 1);
    return 1;
  }

  /**
   * 提交相关参数的指纹：用来判断上次记住的后端方案是否还适用于当前设置。
   * 只包含决定工作流/加速/步数的结构字段（不含提示词与强化文本），
   * 参数没变时标签保持后端原值，参数一变就自动回落为「本机参考」。
   */
  function submissionKey() {
    return JSON.stringify([
      cleanLine(S.base, 240),
      cleanLine(S.workflow, 160),
      cleanLine(S.c2 && S.c2.family, 32) || "",
      cleanLine(S.c2 && S.c2.accel, 32) || "",
      cleanLine(S.c2 && S.c2.ratio, 16) || "",
      cleanLine(S.c2 && S.c2.mp, 16) || "",
      Number(S.width) || 0,
      Number(S.height) || 0,
      S.steps == null ? null : Number(S.steps),
      Number(S.count) || 1,
      cleanLine(S.ref, 512) || ""
    ]);
  }

  /**
   * 把后端 /plan 的返回收敛成展示用字段。字段一律从响应里读，缺哪个就不写哪个
   * （兼容旧后端），绝不自己补算，也不拿本地 c2-policy 的结论冒充后端方案。
   */
  function normalizeBackendPlan(planned, key) {
    if (!isRecord(planned)) return null;
    var view = { source: "backend", key: key || "", capturedAt: Date.now() };
    var steps = Number(planned.steps);
    if (planned.steps !== undefined && planned.steps !== null && Number.isFinite(steps) && steps > 0) {
      view.steps = Math.round(steps);
    }
    if (planned.accelerated !== undefined) view.accelerated = planned.accelerated === true;
    var acceleration = cleanLine(planned.acceleration, 160);
    if (acceleration) view.acceleration = acceleration;
    var family = cleanLine(planned.family, 32);
    if (family) view.family = family;
    var workflow = cleanLine(planned.workflow, 160) || cleanLine(planned.id, 160);
    if (workflow) view.workflow = workflow;
    var signature = cleanLine(planned.planSignature, 160);
    if (signature) view.planSignature = signature;
    var baseName = cleanLine(planned.baseName, 240)
      || cleanLine(planned.base, 240)
      || cleanLine(planned.baseId, 160);
    if (baseName) view.base = baseName;
    var count = Number(planned.count);
    if (Number.isFinite(count) && count > 0) view.count = Math.round(count);
    if (planned.unverified === true) view.unverified = true;
    return view;
  }

  function rememberBackendPlan(planned) {
    var view = normalizeBackendPlan(planned, submissionKey());
    runtime.backendPlan = view;
    return view;
  }

  /** 只返回仍适用于当前参数的后端方案；参数改过就不再拿旧结论当提交方案。 */
  function backendPlanView() {
    var view = runtime.backendPlan;
    if (!isRecord(view)) return null;
    if (!view.key || view.key !== submissionKey()) return null;
    return view;
  }

  function plan() {
    var reason = auto();
    var original = String(S.prompt || "");
    var effective = cachedEffective();
    var meta = runtime.meta || {};
    var family = selectedFamily();
    var familyAuto = isFamilyAutoBase();
    var local = !runtime.policyError && isRecord(runtime.meta) && Boolean(meta.workflow);
    var available = local || Boolean(familyAuto);
    var rounds = desiredRounds();
    var megapixels = (Math.max(1, S.width) * Math.max(1, S.height) / 1000000).toFixed(2);
    var optimized = Boolean(effective) && effective !== original.trim();
    var baseReason = local ? String(reason || S.extra.autoReason || "等待匹配真实参数")
      : familyAuto
        ? "已选择 " + (FAMILY_LABELS[family] || family) + " 系列，由后端自动选择同系列底模、LoRA 与工作流"
        : String(reason || S.extra.autoReason || "等待匹配真实参数");
    var reasonParts = [baseReason];
    if (S.c2.override.trim()) reasonParts.push("采用已确认的优化文本");
    else if (S.c2.enhance !== "关闭" && !optimized) reasonParts.push("尚未生成强化文本，将使用原文");
    if (family === "fibo2" && !S.ref) reasonParts.push("FIBO2 Edit Turbo 必须提供原图");
    else if (family && REFERENCE_EDIT_FAMILIES.includes(family)) {
      if (S.ref) reasonParts.push(family === "qwen" ? "有参考图时按原图编辑直接传入，无图文生图，跳过视觉反推" : "参考图将直接作为编辑原图传入，跳过视觉反推");
    } else if (S.ref && !isRecord(S.extra.refFusion)) reasonParts.push("参考图将在生成前实际反推并确认融合");
    else if (S.ref && isRecord(S.extra.refFusion)) reasonParts.push("参考图特征已融合进本次提示词");
    // 本机 c2-policy 的结果只是提交前参考；能拿到后端 /plan 时，标签一律用
    // 后端原值（steps / accelerated / acceleration / family / workflow / planSignature）。
    var reference = {
      steps: S.steps,
      accelerated: local && meta.accelerated === true,
      acceleration: local ? (meta.acceleration || "不可用") : (familyAuto ? "自动匹配" : "不可用"),
      workflow: local ? S.workflow : "",
      family: family || (local ? (meta.family || "") : "")
    };
    var backend = backendPlanView();
    var merged = backend ? copy(reference) : reference;
    if (backend) {
      if (own(backend, "steps")) merged.steps = backend.steps;
      if (own(backend, "accelerated")) merged.accelerated = backend.accelerated === true;
      if (own(backend, "acceleration")) merged.acceleration = backend.acceleration;
      if (own(backend, "family")) merged.family = backend.family;
      if (own(backend, "workflow")) merged.workflow = backend.workflow;
    }
    return {
      original: original,
      effective: effective,
      reason: reasonParts.join("；"),
      acceleration: merged.acceleration,
      stepReason: local
        ? (finiteInteger(meta.steps, 1, 150) ? "共用策略匹配 " + meta.steps + " 步" : "模板未提供可确认的采样步数")
        : familyAuto
          ? "由后端系列规划决定采样步数"
          : "采样步数不可用：" + (runtime.policyError || "没有安全候选"),
      megapixels: megapixels,
      rounds: rounds,
      optimized: optimized,
      workflow: merged.workflow,
      baseId: local ? (meta.baseId || baseIdForName(S.base)) : "",
      base: backend && own(backend, "base") ? backend.base : S.base,
      family: merged.family,
      familyAuto: familyAuto,
      width: S.width,
      height: S.height,
      steps: merged.steps,
      accelerated: merged.accelerated === true,
      params: local && isRecord(meta.params) ? copy(meta.params) : {},
      // 方案来源：backend = 最近一次后端 /plan 原值；local = 本机参考（仅供提交前参考）。
      planSource: backend ? "backend" : "local",
      planSourceLabel: backend ? "服务端方案" : "本机参考",
      planSignature: backend && backend.planSignature ? backend.planSignature : "",
      backendPlan: backend ? copy(backend) : null,
      localReference: reference,
      ok: available
    };
  }

  function accels() {
    return ACCELERATIONS.slice();
  }

  function projectName() {
    return cleanLine(S.project || "studio", 120) || "studio";
  }

  function sessionId() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === "function") return "c2-" + window.crypto.randomUUID();
    } catch (error) {}
    runtime.runSequence += 1;
    return "c2-" + Date.now().toString(36) + "-" + runtime.runSequence.toString(36);
  }

  function explicitSelection(expectedFamily) {
    var expected = cleanLine(expectedFamily, 32).toLowerCase();
    var expectedLabel = expected ? (FAMILY_LABELS[expected] || expected) : "";
    var baseId = baseIdForName(S.base);
    if (!baseId) throw Error("当前底模未在真实模型档案中登记");
    var conflicts = analyzeModelConflicts();
    if (conflicts["base\0" + baseId]) throw Error(conflicts["base\0" + baseId]);
    var base = modelById(baseId);
    if (!base || base.kind !== "base" || base.available === false || !base.family || base.family === "unknown") {
      throw Error("当前底模档案不可用，无法锁定模型选择");
    }
    var baseFamily = modelFamily(base.family).toLowerCase();
    if (expected && baseFamily !== expected) {
      var actualLabel = FAMILY_LABELS[baseFamily] || baseFamily || "未知系列";
      throw Error(
        "手选底模 " + (base.name || base.id) + " 属于 " + actualLabel
        + "，与当前局部编辑系列 " + expectedLabel
        + " 不一致；请改选同系列底模或切换局部编辑系列"
      );
    }
    var loras = [];
    var seen = {};
    S.loras.forEach(function (lora) {
      var matches = loraModelsByName(lora.name, base.family);
      if (matches.length !== 1) {
        if (expected) {
          var allMatches = loraModelsByName(lora.name);
          var families = [];
          allMatches.forEach(function (candidate) {
            var family = modelFamily(candidate.family).toLowerCase();
            if (family && !families.includes(family)) families.push(family);
          });
          if (families.length) {
            var familyNames = families.map(function (family) {
              return FAMILY_LABELS[family] || family;
            }).join(" / ");
            throw Error(
              "手选 LoRA " + lora.name + " 属于 " + familyNames
              + "，与当前局部编辑系列 " + expectedLabel
              + " 或手选底模不一致；请移除跨系列 LoRA 或切换局部编辑系列"
            );
          }
        }
        throw Error("风格 LoRA 与当前底模架构不唯一或不兼容：" + lora.name);
      }
      var model = matches[0];
      if (conflicts["lora\0" + model.id]) throw Error(conflicts["lora\0" + model.id]);
      if (seen[model.id]) throw Error("重复的风格 LoRA：" + lora.name);
      var strength = Number(lora.weight);
      if (!Number.isFinite(strength) || strength < LORA_WEIGHT_MIN || strength > LORA_WEIGHT_MAX) {
        throw Error("风格 LoRA 权重需在 -20 到 20 之间：" + lora.name);
      }
      seen[model.id] = true;
      loras.push({ id: model.id, strength: Object.is(strength, -0) ? 0 : strength });
    });
    return { baseId: baseId, loras: loras };
  }

  function revisionSelection() {
    if (S.mode !== "手动" && !(S.c2 && S.c2.baseMode === "手动")) return null;
    if (!S.base && !S.loras.length) return null;
    var selection = normalizeSelection(explicitSelection());
    if (!selection) throw Error("请核对手选底模和 LoRA 后再续改");
    return selection;
  }

  function localEditManualSelection(family) {
    if (S.mode !== "手动" && !(S.c2 && S.c2.baseMode === "手动")) return null;
    try {
      var selection = normalizeSelection(explicitSelection(family));
      if (!selection) throw Error("手选底模和 LoRA 无效，无法锁定局部编辑模型选择");
      return selection;
    } catch (error) {
      var message = cleanLine(error && error.message
        ? error.message
        : "手选底模或 LoRA 与局部编辑系列冲突", 600);
      throw blockerError(message, "manual_selection_conflict", "modelSelection");
    }
  }

  function modelCatalogSnapshot() {
    return copy(buildModelCatalog());
  }

  function acceleratorFileName(value) {
    var name = normalizedModelName(value);
    return Boolean(name) && ACCELERATOR_NAME.test(name.slice(name.lastIndexOf("/") + 1));
  }

  function allowedMossAcceleratorDisable(change) {
    if (!isRecord(change)) return false;
    var nodeId = change.nodeId !== undefined ? change.nodeId : change.node_id;
    var classType = change.classType || change.class_type;
    if (nodeId === undefined || nodeId === null || !classType) return false;
    if (classType === "JosiaLoraStack") {
      return /^lora_switch_(?:[1-9]|10)$/.test(String(change.field || ""))
        && change.before === true
        && change.after === false;
    }
    if (classType === "LoraLoader") {
      return change.field === "lora_name"
        && change.after === "None"
        && acceleratorFileName(change.before);
    }
    return false;
  }

  async function preflightAdaptation(options) {
    var source = isRecord(options) ? options : {};
    try {
      syncCatalog();
      var targetId = cleanLine(source.baseId, 160);
      if (!targetId) return { ok: false, error: "缺少目标底模编号" };
      var target = modelById(targetId);
      if (!target || target.kind !== "base" || target.available !== true) {
        return { ok: false, error: "目标底模未登记或当前不可用" };
      }
      if (isUpscalerModel(target)) {
        return { ok: false, error: "SeedVR2 属于独立放大阶段，不能作为生图模板适配目标" };
      }
      var targetName = cleanLine(target.name, 240);
      var targetFamily = modelFamily(target.family);
      if (!targetName || !targetFamily) {
        return { ok: false, error: "目标底模名称或架构未确认，不能适配" };
      }
      var workflowId = cleanLine(source.workflow, 200) || cleanLine(source.workflowId, 200);
      if (!workflowId) return { ok: false, error: "缺少要适配的工作流模板" };
      var matches = S.profiles.filter(function (profile) { return cleanLine(profile.id, 200) === workflowId; });
      var existingTarget = matches.find(function (profile) {
        return cleanLine(profile.baseId, 128) === targetId;
      });
      if (existingTarget) {
        var existingCheck = profileSafety(existingTarget);
        if (existingCheck.ok && modelFamily(existingTarget.family) === targetFamily) {
          return {
            ok: true,
            already: true,
            profile: copy(existingTarget),
            reason: "目标底模已有可用模板"
          };
        }
      }
      var sourceBaseId = cleanLine(source.sourceBaseId, 128);
      var candidates = sourceBaseId
        ? matches.filter(function (profile) { return cleanLine(profile.baseId, 128) === sourceBaseId; })
        : matches.filter(function (profile) { return cleanLine(profile.baseId, 128) !== targetId; });
      if (candidates.length !== 1) {
        return { ok: false, error: candidates.length > 1 ? "同编号模板存在多个来源底模，必须明确指定来源" : "找不到对应的已验证来源工作流" };
      }
      var profile = candidates[0];
      if (profile.adapted === true) {
        return { ok: false, error: "适配档案不能作为再次换底模的来源" };
      }
      if (cleanLine(profile.baseId, 128) === targetId) {
        return { ok: true, already: true, profile: copy(profile), reason: "目标底模已有可用模板" };
      }
      if (modelFamily(profile.family) !== targetFamily) {
        return { ok: false, error: "目标底模与来源模板架构不同，不能直接替换底模" };
      }
      var conflicts = analyzeModelConflicts();
      if (conflicts["base\0" + targetId]) return { ok: false, error: conflicts["base\0" + targetId] };
      if (conflicts["base\0" + profile.baseId]) return { ok: false, error: conflicts["base\0" + profile.baseId] };
      var sameTargetNames = S.models.filter(function (model) {
        return model.kind === "base" && model.available === true
          && normalizedModelName(model.name).toLowerCase() === normalizedModelName(targetName).toLowerCase();
      });
      if (sameTargetNames.length !== 1 || cleanLine(sameTargetNames[0].id, 160) !== targetId) {
        return { ok: false, error: "目标底模文件名对应多个版本，不能安全检查" };
      }
      var sourceBase = modelById(profile.baseId);
      if (!sourceBase || sourceBase.kind !== "base" || sourceBase.available !== true) {
        return { ok: false, error: "来源底模档案缺失或不可用" };
      }
      if (normalizedModelName(profileBaseName(profile)).toLowerCase() !== normalizedModelName(sourceBase.name).toLowerCase()) {
        return { ok: false, error: "来源工作流底模名称与模型档案不一致" };
      }
      var sameSourceNames = S.models.filter(function (model) {
        return model.kind === "base" && model.available === true
          && normalizedModelName(model.name).toLowerCase() === normalizedModelName(sourceBase.name).toLowerCase();
      });
      if (sameSourceNames.length !== 1 || cleanLine(sameSourceNames[0].id, 160) !== cleanLine(sourceBase.id, 160)) {
        return { ok: false, error: "来源底模文件名对应多个版本，不能安全检查" };
      }
      var checkedProfile = profileSafety(profile);
      if (!checkedProfile.ok) return { ok: false, error: checkedProfile.reason };
      var entryCheck = workflowEntryFor(workflowId);
      if (entryCheck.reason) return { ok: false, error: entryCheck.reason };
      if (!profile.hash || entryCheck.entry.hash !== profile.hash) {
        return { ok: false, error: "工作流模板版本与来源档案不一致" };
      }
      var acceleration = adaptationAcceleration(profile, target);
      if (!acceleration.ok) return { ok: false, error: acceleration.reason };
      var selection = { baseId: targetId, loras: [] };
      var preview = await api("preview", {
        id: workflowId,
        hash: profile.hash,
        prompt: "换底模试算",
        count: 1,
        seed: 0,
        project: projectName(),
        session: sessionId(),
        modelSelection: selection
      });
      if (!isRecord(preview) || preview.modelApplied !== true || !sameSelection(preview.modelSelection, selection)) {
        return { ok: false, error: "试算返回的底模与目标不一致，已拒绝适配" };
      }
      var changes = Array.isArray(preview.modelChanges) ? preview.modelChanges : null;
      if (!changes || !changes.length) {
        return { ok: false, error: "试算会产生额外模型改动，已拒绝换底模" };
      }
      var baseChanges = changes.filter(function (change) {
        return isRecord(change) && ["ckpt_name", "unet_name"].includes(change.field);
      });
      if (baseChanges.length !== 1) {
        return { ok: false, error: "试算没有得到唯一的底模变更，已拒绝适配" };
      }
      var change = baseChanges[0];
      var normalizedBefore = normalizedModelName(change.before).toLowerCase();
      var normalizedAfter = normalizedModelName(change.after).toLowerCase();
      if (!isRecord(change)
          || !["ckpt_name", "unet_name"].includes(change.field)
          || normalizedAfter !== normalizedModelName(targetName).toLowerCase()
          || !normalizedBefore
          || normalizedBefore !== normalizedModelName(profileBaseName(profile)).toLowerCase()) {
        return { ok: false, error: "试算没有得到唯一的底模变更，已拒绝适配" };
      }
      var sideChanges = changes.filter(function (item) { return item !== change; });
      var mossTurbo = mossTurboAcceleration(profile, target, false);
      if (sideChanges.length && (!mossTurbo || sideChanges.some(function (item) {
        return !allowedMossAcceleratorDisable(item);
      }))) {
        return { ok: false, error: "试算会产生额外模型改动，已拒绝换底模" };
      }
      var adapted = copy(profile);
      adapted.baseId = targetId;
      adapted.baseName = targetName;
      adapted.family = cleanLine(target.family, 64);
      adapted.acceleration = acceleration.acceleration;
      adapted.adapted = true;
      adapted.adaptation = "same-family-template";
      adapted.sourceBaseId = cleanLine(profile.baseId, 128);
      adapted.sourceBaseName = profileBaseName(profile);
      var reason = mossTurbo
        ? "同架构模板换底模试算通过；不叠加加速件；" + acceleration.acceleration
        : "同架构模板换底模试算通过";
      var alreadyAdded = S.profiles.some(function (item) {
        return item && cleanLine(item.id, 200) === workflowId
          && cleanLine(item.baseId, 128) === targetId;
      });
      if (!alreadyAdded) S.profiles.push(adapted);
      return {
        ok: true,
        profile: copy(adapted),
        reason: reason,
        modelChanges: copy(preview.modelChanges),
        modelReasons: Array.isArray(preview.modelReasons) ? copy(preview.modelReasons) : []
      };
    } catch (error) {
      return { ok: false, error: safeError(error) };
    }
  }

  function profileFor(workflow, baseId) {
    var id = cleanLine(workflow, 200);
    if (!id) return null;
    var wantedBase = cleanLine(baseId, 160);
    var list = S.profiles.filter(function (profile) {
      if (!isRecord(profile) || cleanLine(profile.id, 200) !== id) return false;
      return !wantedBase || cleanLine(profile.baseId, 160) === wantedBase;
    });
    return list.length === 1 ? list[0] : null;
  }

  function planParams(meta, profile) {
    var output = {};
    var source = meta && isRecord(meta.params) ? meta.params : {};
    var capabilities = profile && isRecord(profile.parameters) ? profile.parameters : null;
    PARAM_KEYS.forEach(function (key) {
      if (!own(source, key)) return;
      var value = Number(source[key]);
      if (!Number.isFinite(value)) return;
      if (capabilities && capabilities[key] && capabilities[key].supported === false) return;
      output[key] = value;
    });
    return output;
  }

  function validatePlanParams(params) {
    if (own(params, "width") && (!finiteInteger(params.width, 64, 8192) || params.width % 8 !== 0)) {
      throw Error("宽度需为 64 至 8192 之间的 8 的倍数");
    }
    if (own(params, "height") && (!finiteInteger(params.height, 64, 8192) || params.height % 8 !== 0)) {
      throw Error("高度需为 64 至 8192 之间的 8 的倍数");
    }
    if (own(params, "steps") && !finiteInteger(params.steps, 1, 200)) {
      throw Error("步数需为 1 至 200 之间的整数");
    }
  }

  function seedNumber(value) {
    var text = String(value == null ? "" : value).trim();
    if (!text) return null;
    if (!/^\d{1,10}$/.test(text) || Number(text) > 4294967292) {
      throw Error("种子需为 0 至 4294967292 的整数，或留空自动生成");
    }
    return Number(text);
  }

  function beginRun() {
    if (runtime.activeRun) throw Error("已有生成任务正在进行，请等待完成或停止等待");
    runtime.runSequence += 1;
    var token = {
      id: runtime.runSequence,
      cancelled: false,
      cancelWait: null
    };
    runtime.activeRun = token;
    return token;
  }

  function endRun(token) {
    if (runtime.activeRun === token) runtime.activeRun = null;
  }

  function wait(ms, token) {
    return new Promise(function (resolve) {
      var settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (token.cancelWait === stop) token.cancelWait = null;
        resolve(value);
      }
      function stop() { finish(false); }
      var timer = setTimeout(function () { finish(true); }, ms);
      token.cancelWait = stop;
      if (token.cancelled) stop();
    });
  }

  function stop() {
    var token = runtime.activeRun;
    if (!token) return false;
    token.cancelled = true;
    if (typeof token.cancelWait === "function") token.cancelWait();
    return true;
  }

  function findJobInState(state, jobId) {
    if (!isRecord(state) || !Array.isArray(state.jobs)) return null;
    return state.jobs.find(function (job) { return job && job.id === jobId; }) || null;
  }

  async function waitForJob(initial, token, timeoutMs) {
    var job = initial;
    var started = Date.now();
    var failures = 0;
    var total = Math.max(1, Number(job && job.count) || 1);
    var limit = Number(timeoutMs) > 0 ? Number(timeoutMs) : 2100000;
    emitProgress((job && job.stage) || "已提交本机生成任务", 0, total);
    while (true) {
      if (token.cancelled) {
        var stopped = Error("已停止等待生成；已提交的本机任务可能仍在继续");
        stopped.code = "CANCELLED";
        throw stopped;
      }
      if (job && job.end) return job;
      if (Date.now() - started > limit) throw Error("生成等待超时，请到迭代或作品页核对任务状态，勿重复提交");
      var waited = await wait(700, token);
      if (!waited) continue;
      try {
        var state = await api("state");
        if (token.cancelled) continue;
        var found = findJobInState(state, job && job.id);
        if (found) job = found;
        failures = 0;
        if (job) {
          var done = Array.isArray(job.images) ? job.images.length : 0;
          emitProgress(job.stage || (job.end ? "任务已结束" : "正在生成"), done, Math.max(total, Number(job.count) || 1));
        }
      } catch (error) {
        failures += 1;
        if (failures >= 3) throw error;
      }
    }
  }

  async function createJobWithPlan(input, token) {
    if (token.cancelled) {
      var stopped = Error("已停止等待生成");
      stopped.code = "CANCELLED";
      throw stopped;
    }
    var autoMask = input && input.autoMask === true;
    emitProgress(
      autoMask ? "正在识别目标，线上识别轮廓中，请稍候" : "正在生成固定创作方案",
      0,
      Math.max(1, Number(input.count) || 1)
    );
    var request = copy(input);
    if (!autoMask && S.c2Revision !== undefined && S.c2Revision !== null && S.c2Revision !== "") {
      request.revision = copy(S.c2Revision);
    }
    runtime.backendPlan = null;
    var planned = await api("plan", request);
    var blockers = Array.isArray(planned && planned.blockers)
      ? planned.blockers.map(function (item) {
        if (!isRecord(item)) return null;
        var message = cleanLine(item.message, 600) || cleanLine(item.code, 120) || "计划被阻止";
        return {
          code: cleanLine(item.code, 120) || "plan_blocked",
          field: cleanLine(item.field, 120),
          message: message
        };
      }).filter(Boolean)
      : [];
    if (planned && (planned.ok === false || planned.blocked === true || (blockers.length && !planned.planId))) {
      var local = autoMask || (request.revision && request.revision.kind === "local-edit");
      var reason = blockers.map(function (item) { return item.message; }).filter(Boolean).join("；");
      var rejected = Error((local ? "局部编辑未通过一致性检查：" : "生成计划未通过检查：")
        + (reason || "请核对当前输入后重试"));
      rejected.blockers = blockers.length ? copy(blockers) : [{
        code: "plan_blocked",
        field: "plan",
        message: reason || "生成计划被阻止"
      }];
      throw rejected;
    }
    if (!isRecord(planned) || typeof planned.planId !== "string" || !planned.planId) {
      throw Error("生成计划未返回有效计划编号");
    }
    // 后端方案已确认可用：记住它，网页计划标签/确认区直接展示后端原值。
    rememberBackendPlan(planned);
    if (token.cancelled) {
      var cancelled = Error("已停止等待生成");
      cancelled.code = "CANCELLED";
      throw cancelled;
    }
    emitProgress("正在提交本机生成任务", 0, Math.max(1, Number(input.count) || 1));
    var job = await api("generate", { session: input.session, planId: planned.planId });
    if (!isRecord(job) || typeof job.id !== "string" || !job.id) throw Error("生成接口未返回有效任务编号");
    return { planned: planned, job: job };
  }

  function currentOriginalForJob(jobId) {
    var meta = jobMetaCache[jobId];
    return meta && typeof meta.original === "string" ? meta.original : "";
  }

  function catalogModelName(kind, value) {
    var wanted = normalizedModelName(value);
    if (!wanted) return "";
    var candidates = S.models.filter(function (model) {
      return isRecord(model) && model.kind === kind && normalizedModelName(model.name);
    });
    var exact = candidates.filter(function (model) {
      return normalizedModelName(model.name).toLowerCase() === wanted.toLowerCase();
    });
    if (exact.length === 1) return cleanLine(exact[0].name, 512);
    var leaf = wanted.toLowerCase().split("/").pop();
    var byLeaf = candidates.filter(function (model) {
      return normalizedModelName(model.name).toLowerCase().split("/").pop() === leaf;
    });
    return byLeaf.length === 1 ? cleanLine(byLeaf[0].name, 512) : wanted;
  }

  function configFromJob(job, image, prompt) {
    var record = renderRecordForJob(job, image);
    var selection = normalizeSelection(job.modelSelection);
    var base = record && record.base ? catalogModelName("base", record.base) : "";
    var loras = [];
    if (record) {
      record.loras.forEach(function (entry) {
        if (entry.strength === null) return;
        loras.push({ name: catalogModelName("lora", entry.name), weight: entry.strength });
      });
    } else if (selection && selection !== null) {
      var baseModel = modelById(selection.baseId);
      if (baseModel && baseModel.name) base = cleanLine(baseModel.name, 240);
      selection.loras.forEach(function (entry) {
        var model = modelById(entry.id);
        var name = cleanLine(model && model.name ? model.name : entry.id, 240);
        if (name) loras.push({ name: name, weight: loraWeight(entry.strength, LORA_WEIGHT_DEFAULT) });
      });
    } else if (Array.isArray(job.loras)) {
      job.loras.forEach(function (row) {
        if (!isRecord(row) || row.enabled === false) return;
        var name = cleanLine(row.name, 240);
        if (!name || name === "None") return;
        loras.push({ name: name, weight: loraWeight(row.strength, LORA_WEIGHT_DEFAULT) });
      });
    }
    if (!base && job.template) {
      var profiles = S.profiles.filter(function (profile) { return profile.id === job.template; });
      if (profiles.length === 1) base = profileBaseName(profiles[0]);
    }
    var width = record ? record.width : archiveDimension(job.width);
    var height = record ? record.height : archiveDimension(job.height);
    var steps = record ? record.steps : archiveSteps(job.steps);
    var actualPrompt = record && typeof record.prompt === "string"
      ? cleanPrompt(record.prompt, 16000)
      : cleanPrompt(prompt == null ? (job.prompt || "") : prompt, 16000);
    var actualWorkflow = record && record.workflow ? record.workflow : cleanLine(job.template, 200);
    var actualHash = record && record.workflowHash
      ? record.workflowHash
      : (cleanLine(job.workflowHash, 160) || null);
    var actualSource = record && record.source
      ? record.source
      : (cleanLine(job.source, 80) || null);
    var actualParent = record && record.parentImageId
      ? record.parentImageId
      : (cleanLine(job.parentImageId, 256) || null);
    var actualNegative = record
      ? record.negative
      : optionalText(job.negative, 16000, true);
    var actualCfg = record
      ? record.cfg
      : optionalNumber(job.cfg);
    var actualSampler = record
      ? record.sampler
      : optionalText(job.sampler !== undefined ? job.sampler : job.sampler_name, 120);
    var actualSeed = image && own(image, "seed")
      ? image.seed
      : job.seed;
    var original = currentOriginalForJob(job.id);
    var c2 = Object.assign(defaultC2(), {
      enhance: "关闭",
      override: actualPrompt !== original.trim() ? actualPrompt : "",
      ratio: normalizeRatio(width, height),
      mp: normalizeMp(width, height),
      speed: "自动",
      accel: "自动",
      quality: "快速出图",
      budget: 1
    });
    var config = {
      prompt: actualPrompt,
      mode: "半自动",
      base: base,
      loras: normalizeLoraWeights(loras, true),
      workflow: actualWorkflow,
      width: width,
      height: height,
      steps: steps,
      count: intClamp(job.count, 1, 4, 1),
      seed: actualSeed == null ? "" : String(actualSeed).replace(/\s+/g, "").slice(0, 32),
      ref: "",
      refInfo: null,
      locks: { base: true, loras: true, steps: true, size: true, seed: true, count: true },
      c2: c2,
      project: cleanLine(job.project || "studio", 120) || "studio",
      negative: actualNegative,
      cfg: actualCfg,
      sampler: actualSampler,
      workflowHash: actualHash,
      source: actualSource,
      parentImageId: actualParent
    };
    if (selection !== undefined) config.modelSelection = selection;
    if (job.id) config.jobId = cleanLine(job.id, 256);
    if (image && typeof image.image_id === "string") config.imageId = cleanLine(image.image_id, 256) || null;
    if (record) config.renderRecord = copy(record);
    return config;
  }

  function itemFromJob(job, image, imageIndex) {
    if (!isRecord(job)) return null;
    var imageId = image && typeof image.image_id === "string" ? cleanLine(image.image_id, 256) : "";
    var id = imageId || cleanLine(job.id, 256);
    if (!id) return null;
    var record = renderRecordForJob(job, image);
    var prompt = record && typeof record.prompt === "string"
      ? cleanPrompt(record.prompt, 16000)
      : cleanPrompt(job.prompt || "", 16000);
    var original = currentOriginalForJob(job.id) || prompt;
    var jobMeta = isRecord(jobMetaCache[job.id]) ? jobMetaCache[job.id] : null;
    var parentImageId = record && record.parentImageId
      ? record.parentImageId
      : (cleanLine(job.parentImageId, 256)
        || (jobMeta && jobMeta.parentId ? cleanLine(jobMeta.parentId, 256) : null));
    var config = configFromJob(job, image, prompt);
    if (parentImageId) config.parentImageId = parentImageId;
    var meta = isRecord(itemMetaCache[id]) ? itemMetaCache[id] : null;
    var pendingDefault = Boolean(image && job.stage === "待选片" && image.selected !== true);
    var pending = meta && own(meta, "pending") ? Boolean(meta.pending) : pendingDefault;
    var trash = meta && own(meta, "trash") ? Boolean(meta.trash) : false;
    var title = prompt.trim().replace(/\s+/g, " ").slice(0, 42);
    if (!title) title = imageId ? "作品 " + imageId.slice(0, 10) : "未保存作品";
    if (imageIndex >= 0 && Array.isArray(job.images) && job.images.length > 1) title += " · " + (imageIndex + 1);
    var log = [];
    if (job.stage) log.push("任务 " + cleanLine(job.id || "", 80) + " · " + cleanLine(job.stage, 80));
    if (job.error) log.push("错误：" + safeError(job.error));
    if (!image) log.push("暂无图片");
    // 任务终态分类：完成 / 失败（终态 + 非空错误 + 无可用图）/ 待核对（中断）/
    // 仍在处理。只有真正的失败才出失败卡片，排队与运行中的任务一律正常。
    var jobStateInfo = jobState(job, image);
    var failure = jobStateInfo.failure;
    return {
      id: id,
      src: savedImageSrc(imageId),
      title: title,
      config: config,
      renderRecord: copy(record),
      project:job.project||'studio',
      imageId: imageId || null,
      jobId: cleanLine(job.id, 256) || null,
      original: original,
      effective: prompt,
      parentId: parentImageId,
      parentImageId: parentImageId,
      roundLog: log,
      fav: favoritesCache.has(id),
      trash: trash,
      pending: pending,
      failed: jobStateInfo.status === "failed",
      uncertain: jobStateInfo.uncertain === true,
      jobState: jobStateInfo.status,
      failure: failure,
      review: image && image.selected === true ? "推荐" : (pending ? "待选" : ""),
      round: null,
      lab: job.experiment === true || /^c2lab-/.test(job.project || "")
    };
  }

  /**
   * 任务是否已有终态标记。studio.js 在 finally 里用 `j.end = Date.now()` 收尾，
   * 所以 end 存在（数值或可解析字符串）才代表任务已经结束；排队/运行中的任务
   * 没有 end，绝不能按失败处理。
   */
  function jobEnded(job) {
    if (!isRecord(job)) return false;
    var end = job.end;
    if (end === true) return true;
    if (typeof end === "number") return Number.isFinite(end) && end > 0;
    if (typeof end === "string") {
      var text = end.trim();
      if (!text || text === "0" || text === "false") return false;
      if (/^\d+$/.test(text)) return Number(text) > 0;
      return !Number.isNaN(Date.parse(text));
    }
    return false;
  }

  function usableJobImage(image) {
    return Boolean(image && typeof image.image_id === "string" && image.image_id.trim());
  }

  function jobUncertain(job) {
    if (!isRecord(job)) return false;
    if (job.uncertain === true) return true;
    return cleanLine(job.stage, 40) === "待核对";
  }

  /**
   * 任务状态机（唯一判定入口）：
   * - 有可用图 → done（不再报失败；uncertain 仍然单独标记出来）
   * - 无图 + uncertain / stage「待核对」 → uncertain（待核对卡片，禁止重跑）
   * - 无图 + 已结束 + 非空 error → failed（失败卡片：原因 + 处理办法）
   * - 其余（排队、运行中、没有错误）→ pending（不出任何失败/核对卡片）
   */
  function jobState(job, image) {
    if (!isRecord(job)) return { status: "pending", failure: null, uncertain: false };
    var uncertain = jobUncertain(job);
    if (usableJobImage(image)) {
      return { status: "done", failure: null, uncertain: uncertain };
    }
    if (uncertain) {
      return { status: "uncertain", failure: uncertainFailure(job), uncertain: true };
    }
    var rawError = job.error == null ? "" : String(job.error).trim();
    if (!rawError || !jobEnded(job)) {
      return { status: "pending", failure: null, uncertain: false };
    }
    return { status: "failed", failure: failedJobFailure(rawError), uncertain: false };
  }

  /** 失败任务卡片内容：失败 + 原因 + 处理办法。 */
  function failedJobFailure(rawError) {
    var message = safeError(rawError);
    if (!message) return null;
    var reason = message;
    var advice = "请检查服务状态与提示词后重试。";
    if (/ComfyUI|服务|连接|未就绪|启动/.test(reason)) advice = "到「设置 → 首次启动自检」确认 ComfyUI 已连接，再回到这里重试。";
    else if (/模型|LoRA|底模|缺少/.test(reason)) advice = "到「设置 → 模型目录」重新扫描模型，确认提示里点名的文件已放进模型目录。";
    else if (/提示词|内容|参数|尺寸/.test(reason)) advice = "调整需求或画幅后重试；也可以先把需求写短一点。";
    else if (/额度|超时|网络/.test(reason)) advice = "稍等片刻后重试，或换一个更小的画幅。";
    return {
      title: "生成失败",
      reason: reason.slice(0, 300),
      advice: advice,
      uncertain: false
    };
  }

  /**
   * 中断/待核对任务：后端已明确提示「勿重复提交」，所以这里既不能说"确认连接后重试"，
   * 也不能引导重跑；只给出核对入口（reconcile）。
   */
  function uncertainFailure(job) {
    var message = safeError(job && job.error);
    var known = isRecord(job) && job.error != null && String(job.error).trim() !== "";
    var reason = known
      ? message
      : "任务在提交或等待结果时中断，服务端尚未确认最终产物。";
    return {
      title: "待核对",
      reason: reason.slice(0, 300),
      advice: "请先点「核对任务」让服务端确认队列结果；确认前不要重复提交，以免出现重复作品。",
      uncertain: true
    };
  }

  /**
   * 失败任务的用户可见说明：失败 + 原因 + 处理办法。
   * 只在任务确实失败（已结束、有非空 error、且没有可用图片）时返回；
   * 排队中/运行中/待核对任务一律返回 null —— 待核对不是失败，它有自己的
   * `uncertainCard()` 卡片。以前这里直接返回 `jobState().failure`，于是有图但
   * uncertain 的任务也会拿到一个非空「失败」对象，调用方很容易误判成可重试。
   */
  function jobFailure(job, image) {
    var state = jobState(job, image);
    if (state.uncertain === true || state.status === "uncertain") return null;
    return state.failure;
  }

  /** 待核对任务（uncertain）的卡片内容；普通任务返回 null。 */
  function uncertainCard(job, image) {
    var state = jobState(job, image);
    return state.uncertain ? state.failure : null;
  }

  function mapParentIds(items) {
    var byInternalId = Object.create(null);
    var ambiguous = Object.create(null);
    function register(alias, id) {
      var key = cleanLine(alias, 256);
      if (!key || !id) return;
      if (byInternalId[key] && byInternalId[key] !== id) ambiguous[key] = true;
      else byInternalId[key] = id;
    }
    items.forEach(function (item) {
      register(item.id, item.id);
      register(item.imageId, item.id);
      register(item.jobId, item.id);
    });
    items.forEach(function (item) {
      var raw = cleanLine(item.parentImageId, 256) || null;
      item.parentImageId = raw;
      var mapped = raw && !ambiguous[raw] ? byInternalId[raw] : "";
      item.parentId = mapped && mapped !== item.id ? mapped : null;
      if (item.config) item.config.parentImageId = raw;
    });
    return items;
  }

  function itemsFromJobs(jobs) {
    var items = [];
    var seen = {};
    (Array.isArray(jobs) ? jobs : []).forEach(function (job) {
      if (!isRecord(job)) return;
      var images = Array.isArray(job.images) ? job.images.filter(isRecord) : [];
      if (!images.length) {
        var empty = itemFromJob(job, null, -1);
        if (empty && !seen[empty.id]) { seen[empty.id] = true; items.push(empty); }
        return;
      }
      images.forEach(function (image, index) {
        var item = itemFromJob(job, image, index);
        if (item && !seen[item.id]) { seen[item.id] = true; items.push(item); }
      });
    });
    return mapParentIds(items);
  }

  function applyStateJobs(jobs, options) {
    var settings = isRecord(options) ? options : {};
    var previousActive = settings.preserveActive === false ? "" : S.active;
    S.items = itemsFromJobs(jobs);
    S.c2Alternatives = [];
    var visible = S.items.filter(function (item) { return !item.trash; });
    var focus = visible.find(function (item) { return settings.focusId && item.id === settings.focusId; });
    var previous = visible.find(function (item) { return previousActive && item.id === previousActive; });
    var chosen = focus || previous || visible[0] || null;
    S.active = chosen ? chosen.id : "";
    S.image = chosen ? chosen.src || "" : "";
    normalizeState();
    return chosen;
  }

  async function refreshState(options) {
    var sequence = ++stateSequence;
    var state = await api("state");
    if (sequence !== stateSequence) return state;
    applyStateJobs(state && Array.isArray(state.jobs) ? state.jobs : [], options);
    S.extra.busy = Boolean(state && state.busy);
    return state;
  }

  /**
   * 核对中断（uncertain）任务：只调用后端既有 reconcile 路由确认队列结果，
   * 绝不重新提交生成。返回后端原始结果，调用方按 images / uncertain 展示。
   */
  async function reconcileJob(jobId) {
    var id = cleanLine(jobId, 256);
    if (!id) throw Error("缺少需要核对的任务编号");
    emitProgress("正在核对中断任务", 0, 1);
    var reply = await api("reconcile", { id: id });
    try { await refreshState({ preserveActive: true }); }
    catch (error) {
      try { sync(); } catch (ignored) {}
    }
    var stage = cleanLine(reply && reply.stage, 80);
    var count = Number(reply && reply.images);
    var stillUncertain = Boolean(reply && reply.uncertain === true);
    if (stillUncertain) toast("核对完成：服务端仍在等待结果，请稍后再核对一次；不要重复提交");
    else if (Number.isFinite(count) && count > 0) toast("核对完成：找回 " + Math.round(count) + " 张成图" + (stage ? "（" + stage + "）" : ""));
    else toast("核对完成：任务已结束" + (stage ? "（" + stage + "）" : ""));
    return reply;
  }

  async function init() {
    if (initPromise) return initPromise;
    initPromise = (async function () {
      loadSidecars();
      var saved = readJson(STORE_KEY, null);
      if (saved) restoreConfig(saved);
      normalizeState();
      var calls = [
        api("c2-profiles"),
        api("models"),
        api("catalog"),
        api("state")
      ];
      var settled = await Promise.allSettled(calls);
      var failures = [];
      if (settled[0].status === "fulfilled") S.profiles = normalizeProfilesList(settled[0].value);
      else failures.push("参数配置");
      if (settled[1].status === "fulfilled") S.models = normalizeModelsList(settled[1].value);
      else failures.push("模型档案");
      if (settled[2].status === "fulfilled") S.entries = normalizeEntriesList(settled[2].value);
      else failures.push("工作流目录");
      if (settled[3].status === "fulfilled") {
        var state = settled[3].value;
        syncCatalog();
        applyStateJobs(state && Array.isArray(state.jobs) ? state.jobs : [], { preserveActive: true });
        S.extra.busy = Boolean(state && state.busy);
      } else {
        failures.push("任务历史");
        syncCatalog();
      }
      if (failures.length === 4) {
        var reason = failures.join("、");
        throw Error("工作台数据加载失败：" + reason);
      }
      if (S.profiles.length) auto();
      normalizeState();
      save();
      rememberLoadedCatalog();
      if (failures.length) toast("部分数据暂不可用：" + failures.join("、"));
      return { ok: failures.length === 0, failures: failures, state: S };
    })().catch(function (error) {
      initPromise = null;
      throw error;
    });
    return initPromise;
  }

  function catalogSnapshot() {
    return { workflow: S.workflow, base: S.base, bases: S.bases.slice(), styles: copy(S.styles) };
  }

  function catalogSignature(models, entries, profiles) {
    return JSON.stringify([
      normalizeModelsList(models),
      normalizeEntriesList(entries),
      normalizeProfilesList(profiles)
    ]);
  }

  function currentCatalogSignature() {
    return catalogSignature(S.models, S.entries, S.profiles);
  }

  function rememberLoadedCatalog() {
    loadedCatalogSignature = currentCatalogSignature();
  }

  async function refreshCatalog(prefetched) {
    var sequence = ++catalogSequence;
    var source = isRecord(prefetched) ? prefetched : null;
    var supplied = source
      && Array.isArray(source.models)
      && Array.isArray(source.entries)
      && Array.isArray(source.profiles);
    var loaded = supplied
      ? [source.models, source.entries, source.profiles]
      : await Promise.all([api("models"), api("catalog"), api("c2-profiles")]);
    if (sequence !== catalogSequence) return catalogSnapshot();
    if (!supplied
        && loadedCatalogSignature
        && currentCatalogSignature() !== loadedCatalogSignature
        && catalogSignature(loaded[0], loaded[1], loaded[2]) === loadedCatalogSignature) {
      loadSidecars();
      syncCatalog();
      normalizeState();
      if (S.profiles.length) auto();
      save();
      return catalogSnapshot();
    }
    loadSidecars();
    S.models = normalizeModelsList(loaded[0]).filter(isRecord);
    S.entries = normalizeEntriesList(loaded[1]).filter(isRecord);
    S.profiles = normalizeProfilesList(loaded[2]).filter(isRecord);
    syncCatalog();
    if (S.profiles.length) auto();
    save();
    rememberLoadedCatalog();
    return catalogSnapshot();
  }

  function selectWorkflow(id, baseId) {
    syncCatalog();
    var key = cleanLine(id, 160);
    var requestedBaseId = cleanLine(baseId, 160);
    if (!key) return false;
    var profiles = S.profiles.filter(function (profile) { return profile.id === key; });
    var activeFamily = selectedFamily();
    if (activeFamily) {
      profiles = profiles.filter(function (profile) {
        return modelFamily(profile.family).toLowerCase() === activeFamily;
      });
      if (!profiles.length) {
        toast("所选工作流不属于当前系列，已拒绝跨系列绑定");
        return false;
      }
    }
    if (!profiles.length) {
      var registered = S.entries.some(function (entry) { return entry.id === key && entry.ready !== false; });
      toast(registered ? "该工作流没有已验证的安全参数配置，当前版本不能选用" : "工作流不存在或不可用");
      return false;
    }
    var previous = {
      base: S.base,
      workflow: S.workflow,
      loras: copy(S.loras),
      locks: normalizeLocks(S.locks),
      extra: copy(S.extra)
    };
    var currentBaseId = baseIdForName(S.base);
    var exact = null;
    if (requestedBaseId) {
      var requestedMatches = profiles.filter(function (profile) {
        return cleanLine(profile.baseId, 160) === requestedBaseId;
      });
      if (requestedMatches.length > 1) {
        toast("同一工作流在目标底模下存在重复配置，不能安全绑定");
        return false;
      }
      if (!requestedMatches.length) {
        toast("所选工作流不属于当前底模");
        return false;
      }
      exact = requestedMatches[0];
    } else {
      var exactMatches = profiles.filter(function (profile) {
        return currentBaseId && cleanLine(profile.baseId, 160) === currentBaseId;
      });
      if (exactMatches.length > 1) {
        toast("同一工作流在当前底模下存在重复配置，不能安全绑定");
        return false;
      }
      if (exactMatches.length === 1) exact = exactMatches[0];
      else if (S.locks.base && currentBaseId) {
        toast("当前底模已锁定，不能加载其他底模的工作流");
        return false;
      }
      else if (profiles.length === 1) exact = profiles[0];
      else {
        toast("同一工作流对应多个底模，请先明确选择底模");
        return false;
      }
    }
    if (!exact) {
      toast("工作流配置不可用");
      return false;
    }
    var baseConflicts = analyzeModelConflicts();
    if (baseConflicts["base\0" + cleanLine(exact.baseId, 160)]) {
      toast(baseConflicts["base\0" + cleanLine(exact.baseId, 160)]);
      return false;
    }
    if (currentBaseId && exact.baseId !== currentBaseId && S.locks.base) {
      toast("当前底模已锁定，不能加载其他底模的工作流");
      return false;
    }
    var nextBase = profileBaseName(exact);
    var nextBaseId = baseIdForName(nextBase);
    var hasBaseModels = S.models.some(function (model) { return model && model.kind === "base"; });
    if (!nextBase
        || (nextBaseId && nextBaseId !== cleanLine(exact.baseId, 160))
        || (hasBaseModels && !nextBaseId)) {
      toast("工作流底模档案与真实模型目录不一致");
      return false;
    }
    var allowed = Array.isArray(S.styles[nextBase]) ? S.styles[nextBase] : [];
    if (S.locks.loras && S.loras.some(function (lora) { return !allowed.includes(lora.name); })) {
      toast("已锁定的风格 LoRA 与所选工作流底模不兼容，请先调整风格锁定");
      return false;
    }
    S.base = nextBase || S.base;
    if (!S.locks.loras) {
      S.loras = S.loras.filter(function (lora) { return allowed.includes(lora.name); });
    }
    S.workflow = key;
    S.locks.workflow = true;
    var reason = auto(key);
    if (runtime.policyError || !runtime.meta || runtime.meta.workflow !== key || runtime.meta.baseId !== cleanLine(exact.baseId, 160)) {
      var failure = runtime.policyError || reason || "所选工作流未通过安全参数校验";
      S.base = previous.base;
      S.workflow = previous.workflow;
      S.loras = previous.loras;
      S.locks = previous.locks;
      S.extra = previous.extra;
      runtime.lastPolicy = null;
      auto();
      toast(failure);
      return false;
    }
    runtime.lastPolicy = { baseId: runtime.meta.baseId, accel: S.c2.accel };
    S.locks.workflow = true;
    S.c2.baseMode = "手动";
    save();
    return true;
  }

  function snapshot() {
    normalizeState();
    return {
      prompt: S.prompt,
      mode: S.mode,
      base: S.base,
      loras: copy(S.loras),
      workflow: S.workflow,
      width: S.width,
      height: S.height,
      steps: S.steps,
      count: S.count,
      seed: S.seed,
      ref: S.ref,
      refInfo: copy(S.refInfo),
      locks: copy(S.locks),
      c2: copy(S.c2),
      project: S.project
    };
  }

  function apply(config) {
    if (!isRecord(config)) return false;
    normalizeState();
    if (own(config, "prompt")) S.prompt = cleanPrompt(config.prompt, 16000);
    if (own(config, "mode") && ["自动", "半自动", "手动"].includes(config.mode)) S.mode = config.mode;
    if (own(config, "base")) S.base = cleanLine(config.base, 240);
    if (own(config, "workflow")) S.workflow = cleanLine(config.workflow, 160);
    ["width", "height", "steps", "count", "seed", "ref", "refInfo"].forEach(function (key) {
      if (own(config, key)) S[key] = copy(config[key]);
    });
    if (own(config, "loras")) S.loras = copy(config.loras);
    if (own(config, "project")) S.project = cleanLine(config.project, 120) || "studio";
    var selection = normalizeSelection(config.modelSelection);
    if (selection && selection !== null) {
      var base = modelById(selection.baseId);
      if (base && base.name) S.base = base.name;
      if (!own(config, "loras") && selection.loras.length) {
        S.loras = selection.loras.map(function (entry) {
          var model = modelById(entry.id);
          return { name: model && model.name ? model.name : entry.id, weight: loraWeight(entry.strength, LORA_WEIGHT_DEFAULT) };
        });
      }
    }
    if (own(config, "c2") && isRecord(config.c2)) S.c2 = normalizeC2(config.c2);
    else S.c2 = Object.assign(defaultC2(), { ratio: "自定义", mp: "自动" });
    if (own(config, "locks") && isRecord(config.locks)) S.locks = normalizeLocks(config.locks);
    else S.locks = { workflow: true, base: true, loras: true, steps: true, size: true, seed: true, count: true };
    var familyAutoFlow = Boolean(selectedFamily()) && S.c2.baseMode !== "手动";
    if (S.workflow && !familyAutoFlow) S.locks.workflow = true;
    else if (familyAutoFlow) delete S.locks.workflow;
    if (S.mode === "自动") S.mode = "半自动";
    delete S.extra.autoReason;
    normalizeState();
    if (S.bases.length && S.base && !S.bases.includes(S.base)) S.base = S.bases[0];
    sync();
    return true;
  }

  function pick(id) {
    normalizeState();
    var key = String(id == null ? "" : id);
    var item = S.items.find(function (entry) { return entry.id === key && !entry.trash; });
    if (!item) {
      var alternative = S.c2Alternatives.find(function (entry) { return entry.id === key; });
      if (alternative) return adoptAlternative(key);
      return false;
    }
    S.active = item.id;
    S.image = item.src || "";
    sync();
    return true;
  }

  function fav(id) {
    normalizeState();
    var key = String(id || S.active || "");
    if (!key) return false;
    var item = S.items.find(function (entry) { return entry.id === key; })
      || S.c2Alternatives.find(function (entry) { return entry.id === key; });
    if (!item) return false;
    item.fav = !item.fav;
    if (item.fav) favoritesCache.add(item.id);
    else favoritesCache.delete(item.id);
    sync();
    return item.fav;
  }

  function changeBase(value) {
    normalizeState();
    var key = cleanLine(value, 240);
    if (!key) return false;
    var byId = S.models.filter(function (item) {
      return item.kind === "base" && item.available === true
        && cleanLine(item.id, 160) === key;
    });
    var matches = byId.length ? byId : S.models.filter(function (item) {
      return item.kind === "base" && item.available === true
        && cleanLine(item.name, 240) === key;
    });
    if (matches.length > 1) {
      toast("同名底模对应多个版本，无法安全切换");
      return false;
    }
    var model = matches[0] || null;
    if (model && isUpscalerModel(model)) {
      toast("SeedVR2 属于独立放大阶段，不能作为生图底模");
      return false;
    }
    var next = model ? cleanLine(model.name, 240) : key;
    if (!S.bases.includes(next)) return false;
    var activeFamily = selectedFamily();
    if (activeFamily && baseFamily(next).toLowerCase() !== activeFamily) {
      toast("所选底模不属于当前系列，请切换到对应系列或 AI 自动");
      return false;
    }
    S.base = next;
    delete S.locks.workflow;
    if (!S.locks.loras) {
      var allowed = Array.isArray(S.styles[next]) ? S.styles[next] : [];
      S.loras = S.loras.filter(function (lora) { return allowed.includes(lora.name); });
    }
    S.locks.base = true;
    S.c2.baseMode = "手动";
    if (S.mode === "自动") S.mode = "半自动";
    delete S.extra.autoReason;
    auto();
    sync();
    return true;
  }

  function changeFamily(value) {
    normalizeState();
    var family = normalizeFamilyChoice(value);
    S.c2.family = family;
    S.c2.baseMode = "自动";
    delete S.locks.base;
    delete S.locks.workflow;
    delete S.locks.loras;
    S.workflow = "";
    var active = selectedFamily();
    if (active) {
      var matching = S.bases.filter(function (name) {
        return baseFamily(name).toLowerCase() === active;
      });
      if (!S.base || baseFamily(S.base).toLowerCase() !== active) S.base = matching[0] || "";
      S.loras = [];
    } else {
      if (!S.base || !S.bases.includes(S.base)) S.base = S.bases[0] || "";
      var allowedAll = Array.isArray(S.styles[S.base]) ? S.styles[S.base] : [];
      S.loras = S.loras.filter(function (lora) { return allowedAll.includes(lora.name); });
    }
    delete S.extra.autoReason;
    normalizeState();
    auto();
    sync();
    return true;
  }

  function setBaseMode(value) {
    normalizeState();
    var mode = BASE_MODES.includes(value) ? value : "自动";
    var active = selectedFamily();
    S.c2.baseMode = mode;
    if (mode === "手动") {
      if (active && (!S.base || baseFamily(S.base).toLowerCase() !== active)) {
        var matching = S.bases.filter(function (name) {
          return baseFamily(name).toLowerCase() === active;
        });
        S.base = matching[0] || "";
      }
      S.locks.base = true;
      if (S.mode === "自动") S.mode = "半自动";
    } else {
      delete S.locks.base;
      if (active) {
        delete S.locks.workflow;
        delete S.locks.loras;
        S.workflow = "";
        S.loras = [];
      }
    }
    delete S.extra.autoReason;
    normalizeState();
    auto();
    sync();
    return true;
  }

  function alternatives() {
    normalizeState();
    return copy(S.c2Alternatives);
  }

  function adoptAlternative(id) {
    normalizeState();
    var key = String(id == null ? "" : id);
    var index = S.c2Alternatives.findIndex(function (item) { return item.id === key; });
    if (index < 0) return false;
    var item = S.c2Alternatives.splice(index, 1)[0];
    item.trash = false;
    item.review = "已采用备选";
    item.roundLog = item.roundLog.concat("已采用为当前候选").slice(-40);
    S.items.unshift(item);
    S.active = item.id;
    S.image = item.src || "";
    sync();
    toast("已采用备选方案");
    return true;
  }

  function restoreOriginal() {
    normalizeState();
    var previous = { c2: copy(S.c2), locks: copy(S.locks), extra: copy(S.extra) };
    S.c2.override = "";
    S.c2.enhance = "关闭";
    delete S.locks.text;
    S.extra.enhanceText = "";
    S.extra.enhanceKey = "";
    S.extra.enhanceError = "";
    delete S.extra.autoReason;
    auto();
    sync();
    toast("已恢复原始需求", function () {
      S.c2 = normalizeC2(previous.c2);
      S.locks = normalizeLocks(previous.locks);
      S.extra = previous.extra || {};
      auto();
      sync();
    });
    return true;
  }

  function makeNode(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function closeNodeDialog(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === "function") {
      try { dialog.close(); } catch (error) {}
    } else if (dialog.remove) dialog.remove();
    if (dialog.remove) dialog.remove();
  }

  function openNodeDialog(dialog) {
    if (typeof dialog.showModal === "function") {
      try { dialog.showModal(); return; } catch (error) {}
    }
    dialog.open = true;
  }

  async function check() {
    normalizeState();
    var original = String(S.prompt || "").trim();
    if (!original) {
      toast("请先填写画面需求");
      return plan();
    }
    var sequence = ++runtime.checkSequence;
    if (runtime.checkDialog) {
      closeNodeDialog(runtime.checkDialog);
      runtime.checkDialog = null;
    }
    var hasDocument = typeof document !== "undefined" && document.body && typeof document.createElement === "function";
    var dialog = null;
    var textarea = null;
    var status = null;
    var lockInput = null;
    var applyButton = null;
    var restoreButton = null;
    var preview = plan();
    if (hasDocument) {
      dialog = makeNode("dialog", "c2-api-dialog c2-check-dialog");
      dialog.setAttribute("aria-label", "提示词检查与强化");
      var wrap = makeNode("div", "c2-api-dialog-body");
      wrap.append(makeNode("h2", "", "检查与强化"));
      var meta = makeNode("p", "c2-api-meta", S.base + " · " + S.width + "×" + S.height + " · " + S.steps + " 步 · " + preview.acceleration);
      wrap.append(meta);
      wrap.append(makeNode("p", "", "原始需求保持不变；强化文本只有在你确认采用后才会写入配置。"));
      var originalBox = makeNode("div", "c2-api-original");
      originalBox.setAttribute("aria-label", "原始需求");
      originalBox.textContent = original;
      wrap.append(originalBox);
      textarea = makeNode("textarea", "c2-api-textarea");
      textarea.maxLength = 12000;
      textarea.rows = 8;
      textarea.value = original;
      textarea.disabled = true;
      textarea.setAttribute("aria-label", "优化预览");
      wrap.append(textarea);
      var lockLabel = makeNode("label", "c2-api-lock");
      lockInput = makeNode("input");
      lockInput.type = "checkbox";
      lockInput.checked = Boolean(S.locks.text);
      lockLabel.append(lockInput, makeNode("span", "", "锁定这段文本，后续强化不覆盖"));
      wrap.append(lockLabel);
      status = makeNode("p", "c2-api-status", "正在调用 AI 强化，原始需求不会被覆盖。");
      status.setAttribute("role", "status");
      wrap.append(status);
      var footer = makeNode("footer", "c2-api-dialog-actions");
      restoreButton = makeNode("button", "", "恢复原文");
      restoreButton.type = "button";
      restoreButton.disabled = true;
      var cancelButton = makeNode("button", "", "取消");
      cancelButton.type = "button";
      applyButton = makeNode("button", "", "采用优化");
      applyButton.type = "button";
      applyButton.disabled = true;
      if(S.c2.enhance!=="关闭" && !S.c2.override){
        ["再生成","换个方向"].forEach(function(label,i){
          var button=makeNode("button","",label);
          button.type="button";
          button.addEventListener("click",async function(){
            if(textarea.disabled)return;
            textarea.disabled=applyButton.disabled=restoreButton.disabled=true;
            status.textContent="正在调整提示词…";
            try{
              var result=await requestEnhancement(true,i===0?"same":"different",textarea.value);
              if(result.degraded){status.textContent=result.error;return;}
              textarea.value=result.text;
              status.textContent=(result.skill?"已使用 "+result.skill+" · ":"")+(i?"新方向":"沿原方向")+"，仅更改提示词";
            }finally{textarea.disabled=applyButton.disabled=restoreButton.disabled=false;}
          });
          footer.append(button);
        });
      }
      footer.append(restoreButton, cancelButton, applyButton);
      wrap.append(footer);
      dialog.append(wrap);
      document.body.append(dialog);
      openNodeDialog(dialog);
      runtime.checkDialog = dialog;
      dialog.addEventListener("close", function () {
        if (runtime.checkDialog === dialog) runtime.checkDialog = null;
        if (dialog.remove) dialog.remove();
      });
      cancelButton.addEventListener("click", function () { closeNodeDialog(dialog); });
      restoreButton.addEventListener("click", function () {
        if (!textarea) return;
        textarea.value = original;
        textarea.focus && textarea.focus();
      });
      applyButton.addEventListener("click", function () {
        var value = String(textarea && textarea.value || "").trim();
        if (!value) {
          toast("优化文本不能为空");
          textarea && textarea.focus && textarea.focus();
          return;
        }
        var previous = { c2: copy(S.c2), locks: copy(S.locks), extra: copy(S.extra) };
        if (value === original) {
          S.c2.override = "";
          S.c2.enhance = "关闭";
          delete S.locks.text;
        } else {
          S.c2.override = value;
          S.extra.enhanceText = value;
          S.extra.enhanceKey = enhancementKey();
          if (lockInput && lockInput.checked) S.locks.text = true;
          else delete S.locks.text;
        }
        S.extra.enhanceError = "";
        delete S.extra.autoReason;
        sync();
        closeNodeDialog(dialog);
        toast(value === original ? "已恢复并使用原始需求" : "已采用优化文本");
        return previous;
      });
    }
    var response = await requestEnhancement(true);
    if (sequence !== runtime.checkSequence) return preview;
    if (dialog && dialog.open !== false) {
      var connected = !dialog.isConnected || dialog.isConnected === true;
      if (connected && textarea && status) {
        textarea.disabled = false;
        textarea.value = response.text;
        if (response.degraded) {
          status.textContent = "AI 强化暂不可用，已明确降级为原始需求：" + response.error;
          status.setAttribute("role", "alert");
          if (applyButton) applyButton.textContent = "采用原文";
        } else if (response.source === "override") {
          status.textContent = "当前已采用你确认的文本；可继续编辑后重新采用。";
          if (applyButton) applyButton.textContent = "采用文本";
        } else if (S.c2.enhance === "关闭") {
          status.textContent = "当前强化模式为关闭，将直接使用原始需求。";
          if (applyButton) applyButton.textContent = "采用原文";
        } else {
          status.textContent = (response.skill?"已使用 "+response.skill+" · ":"")+"已取得强化文本，采用后才会写入配置；原始需求保持不变。";
          if (applyButton) applyButton.textContent = "采用优化";
        }
        if (restoreButton) restoreButton.disabled = false;
        if (applyButton) applyButton.disabled = false;
      }
    }
    preview = plan();
    return Object.assign({}, preview, {
      enhanced: response.text,
      degraded: response.degraded,
      enhancementSource: response.source,
      enhancementError: response.error
    });
  }

  function validateWorkflowName(value) {
    var raw = String(value == null ? "" : value).replace(/\r\n?/g, " ").trim();
    if (!raw) return { ok: false, error: "请输入新的工作流名称" };
    if (raw.length > 64 || CONTROL.test(raw)) {
      return { ok: false, error: "工作流名称最多 64 个字符且不能包含控制字符" };
    }
    if (/[\\/:*?"<>|]/.test(raw) || raw.startsWith(".") || raw.includes("..")) {
      return { ok: false, error: "工作流名称不能包含路径、盘符或 .." };
    }
    return { ok: true, name: raw };
  }

  function defaultWorkflowName() {
    var leaf = S.base ? normalizedModelName(S.base).split("/").pop() : "";
    leaf = leaf.replace(/\.(?:safetensors|ckpt|pt|pth)$/i, "")
      .replace(/[\\/:*?"<>|]+/g, " ")
      .replace(/\.+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
    var width = finiteInteger(S.width, 64, 8192) ? Number(S.width) : null;
    var height = finiteInteger(S.height, 64, 8192) ? Number(S.height) : null;
    var size = width && height ? " · " + width + "×" + height : "";
    for (var index = 0; index < 100; index += 1) {
      var candidate = ((leaf || "工作流") + size + " #" + (S.flows.length + index + 1)).slice(0, 64);
      var checked = validateWorkflowName(candidate);
      if (checked.ok && candidate !== S.workflow && !S.flows.some(function (flow) { return flow.name === candidate; })) {
        return candidate;
      }
    }
    return ("工作流 " + Date.now().toString(36)).slice(0, 64);
  }

  function workflowSaveSource() {
    syncCatalog();
    var sourceId = cleanLine(S.workflow, 160);
    var profileMatches = S.profiles.filter(function (item) {
      return isRecord(item) && cleanLine(item.id, 200) === sourceId;
    });
    var baseId = baseIdForName(S.base);
    var exactProfiles = baseId
      ? profileMatches.filter(function (item) { return cleanLine(item.baseId, 160) === baseId; })
      : profileMatches;
    var profile = null;
    if (profileMatches.length) {
      if (exactProfiles.length > 1) {
        throw Error("当前工作流配置存在重复底模，无法安全另存");
      }
      if (!baseId && profileMatches.length > 1) {
        throw Error("当前底模无法唯一绑定工作流配置，请重新选择底模");
      }
      if (baseId && exactProfiles.length !== 1) {
        throw Error("当前工作流配置与所选底模不匹配，请重新选择工作流");
      }
      profile = exactProfiles.length === 1 ? exactProfiles[0] : null;
    }
    var entry = S.entries.find(function (item) { return item.id === sourceId; }) || null;
    if (!sourceId || (!entry && !profile)) {
      throw Error("当前工作流未在真实目录中登记，请刷新资源目录后再试");
    }
    if (entry && entry.ready === false) throw Error("当前工作流不可用，不能另存");
    if (profile) {
      var conflicts = analyzeModelConflicts();
      if (conflicts["base\0" + cleanLine(profile.baseId, 160)]) {
        throw Error(conflicts["base\0" + cleanLine(profile.baseId, 160)]);
      }
    }
    var hash = cleanLine(entry && entry.hash, 128) || cleanLine(profile && profile.hash, 128);
    if (!hash) throw Error("当前工作流缺少版本校验值，请刷新资源目录后再试");
    return { sourceId: sourceId, hash: hash, profile: profile, entry: entry };
  }

  async function persistWorkflowSave(rawName, rawDescription) {
    normalizeState();
    var checked = validateWorkflowName(rawName);
    if (!checked.ok) {
      toast(checked.error);
      return false;
    }
    var description = String(rawDescription == null ? "" : rawDescription).trim();
    if (description.length > 400 || CONTROL.test(description)) {
      toast("工作流说明最多 400 字且不能包含控制字符");
      return false;
    }
    try {
      if (S.profiles.length) {
        auto();
        if (runtime.policyError) throw Error(runtime.policyError);
      }
      var source = workflowSaveSource();
      var request = {
        action: "save-workflow",
        name: checked.name,
        sourceId: source.sourceId,
        hash: source.hash
      };
      if (description) request.description = description;
      var capabilities = source.profile && isRecord(source.profile.parameters)
        ? source.profile.parameters
        : null;
      ["width", "height", "steps"].forEach(function (key) {
        var value = S[key];
        if (!finiteInteger(value, key === "steps" ? 1 : 64, key === "steps" ? 150 : 8192)) return;
        if (capabilities && own(capabilities, key) && capabilities[key] && capabilities[key].supported === false) return;
        request[key] = Number(value);
      });
      var explicit = S.mode === "手动" || Boolean(S.locks.base) || Boolean(S.locks.loras)
        || Boolean(S.locks.workflow) || (Array.isArray(S.loras) && S.loras.length > 0);
      if (explicit) request.modelSelection = explicitSelection();
      var result = await api("v2-create", request);
      if (!isRecord(result) || result.ok === false) {
        throw Error(result && result.message ? result.message : "工作流另存接口未返回成功结果");
      }
      var savedId = cleanLine(result.id, 160);
      if (!savedId) throw Error("工作流另存接口未返回新工作流编号");
      var savedHash = cleanLine(result.hash, 128) || source.hash;
      var config = snapshot();
      config.workflow = savedId;
      S.flows = S.flows.filter(function (flow) { return flow.id !== savedId && flow.name !== checked.name; });
      S.flows.unshift({
        id: savedId,
        hash: savedHash,
        name: checked.name,
        config: config
      });
      S.flows = S.flows.slice(0, 60);
      S.entries = S.entries.filter(function (entry) { return entry.id !== savedId; });
      S.entries.unshift({
        id: savedId,
        hash: savedHash,
        ready: result.ready !== false
      });
      syncCatalog();
      sync();
      if (window.B && typeof window.B.reloadCatalog === "function") {
        try { await window.B.reloadCatalog(); }
        catch (error) { /* 后端已保存；保留本地快照并等待下次目录刷新。 */ }
      }
      toast("已另存为「" + checked.name + "」；原工作流保持不变");
      return true;
    } catch (error) {
      toast("另存工作流失败：" + safeError(error));
      return false;
    }
  }

  function promptWorkflowSave() {
    if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") {
      return Promise.resolve({ name: defaultWorkflowName(), description: "" });
    }
    return new Promise(function (resolve) {
      var settled = false;
      var dialog = makeNode("dialog", "c2-api-dialog c2-save-dialog");
      dialog.setAttribute("aria-label", "另存工作流");
      var wrap = makeNode("div", "c2-api-dialog-body");
      wrap.append(makeNode("h2", "", "另存工作流"));
      wrap.append(makeNode("p", "", "将真实写入新的本机工作流模板，同时保留当前前端参数快照；源工作流不会被覆盖。"));
      var nameLabel = makeNode("label", "c2-api-field");
      nameLabel.append(makeNode("span", "", "名称"));
      var input = makeNode("input");
      input.type = "text";
      input.maxLength = 64;
      input.value = defaultWorkflowName();
      nameLabel.append(input);
      wrap.append(nameLabel);
      var descriptionLabel = makeNode("label", "c2-api-field");
      descriptionLabel.append(makeNode("span", "", "说明（可选）"));
      var descriptionInput = makeNode("textarea");
      descriptionInput.rows = 2;
      descriptionInput.maxLength = 400;
      descriptionInput.value = "";
      descriptionLabel.append(descriptionInput);
      wrap.append(descriptionLabel);
      var footer = makeNode("footer", "c2-api-dialog-actions");
      var cancel = makeNode("button", "", "取消");
      cancel.type = "button";
      var yes = makeNode("button", "", "真实另存");
      yes.type = "button";
      footer.append(cancel, yes);
      wrap.append(footer);
      dialog.append(wrap);
      document.body.append(dialog);
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      openNodeDialog(dialog);
      dialog.addEventListener("close", function () {
        if (!settled) finish(null);
        if (dialog.remove) dialog.remove();
      });
      cancel.addEventListener("click", function () {
        finish(null);
        closeNodeDialog(dialog);
      });
      yes.addEventListener("click", function () {
        var checked = validateWorkflowName(input.value);
        if (!checked.ok) {
          toast(checked.error);
          input.focus && input.focus();
          return;
        }
        finish({ name: checked.name, description: String(descriptionInput.value || "") });
        closeNodeDialog(dialog);
      });
      setTimeout(function () { input.focus && input.focus(); }, 0);
    });
  }

  async function saveFlow(options) {
    if (typeof options === "string") return persistWorkflowSave(options, "");
    if (isRecord(options)) {
      return persistWorkflowSave(options.name, options.description || "");
    }
    var values = await promptWorkflowSave();
    if (!values) return false;
    return persistWorkflowSave(values.name, values.description);
  }

  function zoom() {
    normalizeState();
    var items = S.items.filter(function (item) { return !item.trash && item.src; });
    var current = items.findIndex(function (item) { return item.id === S.active; });
    if (current < 0) current = 0;
    var source = items[current] && items[current].src || S.image;
    if (!source) {
      toast("当前没有可放大的图片");
      return false;
    }
    if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") return false;
    var dialog = makeNode("dialog", "c2-api-dialog c2-zoom-dialog");
    dialog.setAttribute("aria-label", "作品预览");
    var wrap = makeNode("div", "c2-api-dialog-body");
    var image = makeNode("img", "c2-api-zoom-image");
    image.alt = "作品大图";
    var caption = makeNode("p", "c2-api-meta");
    var footer = makeNode("footer", "c2-api-dialog-actions");
    var previous = makeNode("button", "", "上一张");
    previous.type = "button";
    var next = makeNode("button", "", "下一张");
    next.type = "button";
    var close = makeNode("button", "", "关闭");
    close.type = "button";
    footer.append(previous, next, close);
    wrap.append(image, caption, footer);
    dialog.append(wrap);
    document.body.append(dialog);
    openNodeDialog(dialog);
    function draw() {
      if (!items.length) return;
      var item = items[current];
      image.src = safeImage(item.src || S.image);
      caption.textContent = item.title || "当前预览";
    }
    function move(step) {
      if (!items.length) return;
      current = (current + step + items.length) % items.length;
      draw();
    }
    previous.addEventListener("click", function () { move(-1); });
    next.addEventListener("click", function () { move(1); });
    close.addEventListener("click", function () { closeNodeDialog(dialog); });
    dialog.addEventListener("close", function () { if (dialog.remove) dialog.remove(); });
    dialog.addEventListener("keydown", function (event) {
      if (event.key === "ArrowLeft") move(-1);
      if (event.key === "ArrowRight") move(1);
    });
    draw();
    return true;
  }

  function localEditOriginalDimensions(parent) {
    var record = isRecord(parent && parent.renderRecord) ? parent.renderRecord : {};
    var config = isRecord(parent && parent.config) ? parent.config : {};
    var width = archiveDimension(record.width);
    var height = archiveDimension(record.height);
    if (width === null) width = archiveDimension(config.width);
    if (height === null) height = archiveDimension(config.height);
    return width && height ? { width: width, height: height } : null;
  }

  function localEditInputFromState() {
    var revision = isRecord(S.c2Revision) ? S.c2Revision : {};
    var local = isRecord(S.c2LocalEdit) ? S.c2LocalEdit : {};
    var parentId = cleanLine(local.parentImageId || revision.parentImageId, 256);
    var parent = parentId
      ? S.items.find(function (row) { return row.imageId === parentId || row.id === parentId; })
      : null;
    if (!parent) {
      throw blockerError("原图已失效，请重新选择当前 Studio 成图作为局部编辑原图。", "edit_source_unavailable", "editSource");
    }
    var source = editSourceCandidate("studio", parent.imageId || parent.id || parentId);
    if (!source) {
      throw blockerError("当前作品缺少有效的 Studio 原图编号，请重新选择有任务记录的成图。", "edit_source_untrusted", "editSource");
    }
    var instruction = cleanPrompt(revision.instruction || local.instruction, 16000).trim();
    if (!instruction) {
      throw blockerError("请填写局部修改指令，明确描述选区内的变化。", "instruction_required", "prompt");
    }
    var family = cleanLine(local.family, 20).toLowerCase();
    // 「自动」= 不传 family，由后端按 qwen → fibo2 → krea2 → moss 的优先级选择；
    // 只有写了无法识别的系列名时才拦截。
    if (family && !LOCAL_EDIT_FAMILIES.includes(family)) {
      throw blockerError("局部编辑系列无法识别，请选择「自动」、Qwen、FIBO2、MOSS 或 Krea2。", "family_invalid", "family");
    }
    var mode = cleanLine(local.mode, 20).toLowerCase();
    var autoMask = !isRecord(local.mask) && (mode === "online" || mode === "auto");
    if (autoMask) {
      var autoSelection = localEditManualSelection(family);
      if (isRecord(S.c2Revision) && S.c2Revision.kind === "local-edit") delete S.c2Revision;
      var autoInput = {
        prompt: instruction,
        project: cleanLine(parent.project || "studio", 120) || "studio",
        source: "create",
        session: sessionId(),
        autoMask: true,
        editSource: source
      };
      if (family) autoInput.family = family;
      var target = cleanLine(local.target, 80);
      if (target) autoInput.target = target;
      if (autoSelection) autoInput.modelSelection = autoSelection;
      return {
        input: autoInput,
        instruction: instruction,
        parentImageId: source.id
      };
    }
    var originalSize = localEditOriginalDimensions(parent);
    if (!originalSize) {
      throw blockerError(
        "原图尺寸未记录，无法按原图尺寸执行局部重绘；请重新选择有尺寸记录的 Studio 成图。",
        "original_size_required",
        "editSource"
      );
    }
    var mask = normalizeLocalMask(local.mask);
    var modelSelection = localEditManualSelection(family);
    S.c2Revision = {
      kind: "local-edit",
      mode: "revise",
      parentImageId: source.id,
      instruction: instruction
    };
    var input = {
      prompt: instruction,
      project: cleanLine(parent.project || "studio", 120) || "studio",
      source: "create",
      session: sessionId(),
      editSource: source,
      mask: mask,
      width: originalSize.width,
      height: originalSize.height
    };
    if (family) input.family = family;
    if (modelSelection) input.modelSelection = modelSelection;
    return {
      input: input,
      instruction: instruction,
      parentImageId: source.id
    };
  }

  async function generate() {
    var token;
    var revisionSkill = "";
    var localEditRun = false;
    try {
      token = beginRun();
    } catch (error) {
      toast(safeError(error));
      return false;
    }
    var jobId = "";
    try {
      normalizeState();
      runtime.lastLocalEditBlockers = [];
      var localIntent = Boolean(isRecord(S.c2Revision) && S.c2Revision.kind === "local-edit");
      var input;
      var original;
      var parentId;
      if (localIntent || isRecord(S.c2LocalEdit)) {
        localEditRun = true;
        var localEdit = localEditInputFromState();
        input = localEdit.input;
        original = localEdit.instruction;
        parentId = localEdit.parentImageId;
      } else if (S.c2Revision && S.c2Revision.parentImageId) {
        parentId = S.c2Revision.parentImageId;
        var parent = S.items.find(function(row){return row.imageId===parentId||row.id===parentId;});
        if(!parent || !parent.renderRecord)throw Error("请从作品库重新选择有参数记录的原图");
        original = parent.renderRecord.prompt;
        input = {prompt:original,project:parent.project||"studio",source:"create",session:sessionId(),count:1};
        var change = S.c2Revision.instruction || "";
        var manualRevision = S.mode === "手动" || Boolean(S.c2 && S.c2.baseMode === "手动");
        S.c2Revision.manual = manualRevision;
        if(manualRevision && S.c2Revision.mode==="revise"){
          var currentSelection=revisionSelection();
          if(currentSelection)input.modelSelection=currentSelection;
        }
      } else {
      var family = selectedFamily();
      var familyAuto = isFamilyAutoBase();
      if (family === "fibo2" && !S.ref) {
        toast("FIBO2 Edit Turbo 必须有原图，请先添加参考图（来自 Studio 作品、图库作品或参考素材）");
        return false;
      }
      var editSourceInfo = null;
      if (family && REFERENCE_EDIT_FAMILIES.includes(family)) {
        editSourceInfo = editSourceFromReference();
        if (!editSourceInfo.ok) {
          toast(editSourceInfo.error);
          return false;
        }
        if (!String(S.prompt || "").trim()) {
          toast("请填写编辑需求后再生成");
          return false;
        }
      }
      if (!String(S.prompt || "").trim() && !S.ref) {
        toast("写一句需求或添加参考图");
        return false;
      }
      var preview = plan();
      if (!preview.ok || (!preview.familyAuto && runtime.policyError)) {
        toast(runtime.policyError || "没有可用且已验证的安全工作流，请切换底模、工作流或加速设置");
        return false;
      }
      if (preview.rounds > 1) {
        toast("正在转到自动迭代");
        if (window.B && typeof window.B.open === "function") window.B.open("iterate");
        else if (window.P && typeof window.P.open === "function") window.P.open("iterate");
        else toast("请打开自动迭代使用多轮优化");
        return false;
      }
      var enhanced = await requestEnhancement(false);
      if (enhanced.degraded) toast("AI 强化暂不可用，已使用原始需求：" + enhanced.error);
      if (token.cancelled) return false;
      var promptForRun = enhanced.text || String(S.prompt || "").trim();
      var directEdit = Boolean(family && REFERENCE_EDIT_FAMILIES.includes(family) && S.ref);
      if (S.ref && !directEdit) {
        var fused;
        try {
          fused = await fuseReferenceIntoPrompt(promptForRun);
        } catch (error) {
          if (error && error.code === "REFERENCE_CANCELLED") {
            toast(safeError(error));
            return false;
          }
          throw error;
        }
        if (token.cancelled) return false;
        promptForRun = fused.text;
        if (fused.aiReady && !fused.usedAI) {
          toast("视觉 AI 未返回可用反推结果，已明确使用本地规则融合参考图" + (fused.notice ? "：" + fused.notice : ""));
        } else if (fused.usedAI) {
          toast("已按确认完成视觉 AI 参考反推并融合进提示词");
        } else {
          toast("已完成参考图本地规则反推并融合进提示词");
        }
      }
      if (!String(promptForRun || "").trim()) {
        toast(directEdit ? "请填写编辑需求后再生成" : "参考图未产生可用提示词，请补充画面需求后再生成");
        return false;
      }
      preview = plan();
      if (!preview.ok || (!preview.familyAuto && runtime.policyError)) {
        toast(runtime.policyError || "没有可用且已验证的安全工作流，请切换底模、工作流或加速设置");
        return false;
      }
      var selection;
      var explicit = S.mode === "手动"
        || (Boolean(family) && S.c2.baseMode === "手动")
        || (Boolean(family) && Array.isArray(S.loras) && S.loras.length > 0)
        || Boolean(S.locks.base) || Boolean(S.locks.loras) || Boolean(S.locks.workflow);
      if (familyAuto) explicit = false;
      if (explicit) selection = explicitSelection();
      if (family && selection) {
        var selectedBase = modelById(selection.baseId);
        if (!selectedBase || modelFamily(selectedBase.family).toLowerCase() !== family) {
          throw Error("所选底模不属于当前系列，请切换底模或系列");
        }
      }
      var params = {};
      if (!familyAuto) {
        var profile = profileFor(preview.workflow, selection ? selection.baseId : preview.baseId);
        if (!profile) throw Error("当前工作流配置与所选底模不匹配或不可用，请重新选择工作流");
        params = planParams(runtime.meta, profile);
      } else {
        var previewParams = isRecord(preview.params) ? preview.params : {};
        var explicitSize = Boolean(S.locks.size) || S.c2.ratio !== "自动" || S.c2.mp !== "自动";
        if (explicitSize) {
          if (own(previewParams, "width")) params.width = previewParams.width;
          else if (S.locks.size) params.width = S.width;
          if (own(previewParams, "height")) params.height = previewParams.height;
          else if (S.locks.size) params.height = S.height;
        }
        if (S.locks.steps && S.steps != null) params.steps = S.steps;
      }
      validatePlanParams(params);
      var session = sessionId();
      input = {
        prompt: promptForRun || preview.effective || preview.original.trim(),
        count: S.count,
        seed: seedNumber(S.seed),
        project: projectName(),
        session: session,
        source: "create"
      };
      if (family) input.family = family;
      if (editSourceInfo && editSourceInfo.editSource) input.editSource = editSourceInfo.editSource;
      if (!familyAuto) {
        input.workflow = preview.workflow;
        if (explicit) input.modelSelection = selection;
      }
      PARAM_KEYS.forEach(function (key) { if (own(params, key)) input[key] = params[key]; });
      original = S.prompt;
      parentId = S.c2Parent && typeof S.c2Parent === "object" ? S.c2Parent.id : S.c2Parent;
      }
      var created;
      try {
        created = await createJobWithPlan(input, token);
      } catch (failure) {
        if (localEditRun || !S.c2Revision || S.c2Revision.kind === "local-edit"
          || S.c2Revision.mode!=="revise" || !String(failure.message).includes("请提供修改后的完整提示词")) throw failure;
        if(S.c2.enhance==="关闭")throw Error("复杂续改需要开启 AI 强化，或在对话里提供改写后的完整提示词");
        var rewritten=await api("c2-enhance",{prompt:original,change:change,enhance:"忠于原意",family:revisionFamily(parent)||selectedFamily()});
        revisionSkill=cleanLine(rewritten&&rewritten.skill,120);
        if(revisionSkill)toast("已使用提示词 Skill：" + revisionSkill);
        S.c2Revision.rewrittenPrompt=rewritten.text;
        created=await createJobWithPlan(input,token);
      }
      jobId = created.job.id;
      rememberJob(jobId, original, parentId);
      var completed = await waitForJob(created.job, token, 2100000);
      var images = Array.isArray(completed.images) ? completed.images.filter(isRecord) : [];
      if (!images.length) {
        throw Error(completed.error ? safeError(completed.error) : "任务完成但没有返回图片");
      }
      var firstId = cleanLine(images[0].image_id, 256);
      try {
        await refreshState({ preserveActive: false, focusId: firstId });
      } catch (error) {
        applyStateJobs([completed], { preserveActive: false, focusId: firstId });
      }
      sync();
      emitProgress(completed.error ? "生成部分完成，请核对任务" : "生成完成", images.length, Math.max(images.length, S.count));
      if (completed.error) toast("生成部分完成：" + safeError(completed.error));
      else toast("已生成 " + images.length + " 张作品" + (revisionSkill ? "；提示词 Skill：" + revisionSkill : ""));
      return true;
    } catch (error) {
      if (error && error.code === "CANCELLED") {
        emitProgress("已停止等待生成；已提交任务可能继续", 0, 1);
        return false;
      }
      if (localEditRun || (isRecord(S.c2Revision) && S.c2Revision.kind === "local-edit")) {
        var blockers = Array.isArray(error && error.blockers) ? copy(error.blockers) : [];
        runtime.lastLocalEditBlockers = blockers.length ? blockers : [{
          code: "local_edit_failed",
          field: "localEdit",
          message: safeError(error)
        }];
      }
      toast(safeError(error));
      return false;
    } finally {
      if (S.c2LocalEdit !== undefined) delete S.c2LocalEdit;
      if (isRecord(S.c2Revision) && S.c2Revision.kind === "local-edit") delete S.c2Revision;
      endRun(token);
    }
  }

  function validateRunOneSelection(baseId, rawLoras) {
    if (!baseId) {
      if (Array.isArray(rawLoras) && rawLoras.length) throw Error("指定 LoRA 时必须同时指定同架构底模");
      return null;
    }
    var conflicts = analyzeModelConflicts();
    if (conflicts["base\0" + baseId]) throw Error(conflicts["base\0" + baseId]);
    var base = modelById(baseId);
    if (!base || base.kind !== "base" || base.available === false || !base.family || base.family === "unknown") {
      throw Error("实验室所选底模未登记或不可用");
    }
    if (isUpscalerModel(base)) throw Error("SeedVR2 属于独立放大阶段，不能参与生图实验");
    var loras = [];
    var seen = {};
    (Array.isArray(rawLoras) ? rawLoras : []).forEach(function (row) {
      if (!isRecord(row)) throw Error("LoRA 参数无效");
      var id = cleanLine(row.id, 160);
      var strength = Number(row.strength);
      if (!id || id === base.id || seen[id] || !Number.isFinite(strength) || strength < -20 || strength > 20) {
        throw Error("LoRA 或权重不在有效范围内");
      }
      var model = modelById(id);
      if (!model || model.kind !== "lora" || model.available === false || model.family !== base.family) {
        throw Error("LoRA 不属于所选底模架构或不可用");
      }
      if (conflicts["lora\0" + model.id]) throw Error(conflicts["lora\0" + model.id]);
      if (isAcceleratorModel(model)) throw Error("加速件不能作为普通风格 LoRA 参与实验");
      if (!isOrdinaryLora(model)) throw Error("实验只能使用普通风格 LoRA，技术或控制类模型不可参与");
      seen[id] = true;
      loras.push({ id: id, strength: strength === 0 ? 0 : strength });
    });
    return { baseId: base.id, loras: loras };
  }

  function sameSelection(left, right) {
    if (left === null || right === null) return left === right;
    if (!isRecord(left) || !isRecord(right) || left.baseId !== right.baseId) return false;
    if (!Array.isArray(left.loras) || !Array.isArray(right.loras) || left.loras.length !== right.loras.length) return false;
    return left.loras.every(function (item, index) {
      var other = right.loras[index];
      return other && item.id === other.id && Number(item.strength) === Number(other.strength);
    });
  }

  async function runOne(options) {
    var source = isRecord(options) ? options : {};
    var token = beginRun();
    try {
      var workflow = cleanLine(source.workflow, 160);
      if (!workflow) throw Error("实验缺少工作流模板");
      var prompt = cleanPrompt(source.prompt, 16000).trim();
      if (!prompt) throw Error("实验缺少提示词");
      var entry = S.entries.find(function (item) { return item.id === workflow && item.ready !== false; });
      var requestedBaseId = cleanLine(source.baseId, 160);
      var profileMatches = S.profiles.filter(function (item) {
        if (!isRecord(item) || cleanLine(item.id, 200) !== workflow) return false;
        return !requestedBaseId || cleanLine(item.baseId, 160) === requestedBaseId;
      });
      if (profileMatches.length > 1) {
        throw Error(requestedBaseId
          ? "实验工作流在目标底模下存在多个配置，不能安全绑定"
          : "实验工作流对应多个底模，必须明确指定目标底模");
      }
      var profile = profileMatches[0] || null;
      if (!entry && !profile) throw Error("实验工作流未在真实目录中登记");
      if (requestedBaseId && !profile) throw Error("实验工作流与所选底模不匹配或参数配置不可用");
      if (!requestedBaseId && profile && profile.adapted === true) {
        throw Error("适配工作流在实验中必须明确指定目标底模");
      }
      if (profile) {
        var checkedProfile = profileSafety(profile);
        if (!checkedProfile.ok) throw Error("实验工作流配置不安全：" + checkedProfile.reason);
      }
      var seed = source.seed === undefined || source.seed === null || source.seed === "" ? null : Number(source.seed);
      if (seed !== null && (!Number.isSafeInteger(seed) || seed < 0 || seed > 4294967292)) {
        throw Error("实验种子需为 0 至 4294967292 的整数");
      }
      var project = cleanLine(source.project || "studio", 120) || "studio";
      var session = cleanLine(source.session, 180) || sessionId();
      var selection = validateRunOneSelection(requestedBaseId, source.loras);
      var params = {};
      ["width", "height", "steps"].forEach(function (key) {
        if (source[key] === undefined || source[key] === null || source[key] === "") return;
        params[key] = Number(source[key]);
      });
      validatePlanParams(params);
      if (profile && isRecord(profile.parameters)) {
        PARAM_KEYS.forEach(function (key) {
          if (own(params, key) && profile.parameters[key] && profile.parameters[key].supported === false) {
            throw Error("实验工作流不支持所选 " + key + " 参数");
          }
        });
      }
      var input = {
        workflow: workflow,
        prompt: prompt,
        count: 1,
        seed: seed,
        project: project,
        session: session,
        modelSelection: selection
      };
      PARAM_KEYS.forEach(function (key) { if (own(params, key)) input[key] = params[key]; });
      var created = await createJobWithPlan(input, token);
      var wanted = selection === null ? null : selection;
      if (!sameSelection(created.planned.modelSelection, wanted)) {
        throw Error("实验计划未忠实保留所选模型，已拒绝生成");
      }
      rememberJob(created.job.id, prompt, null);
      var timeout = Number(source.timeoutMs) > 0 ? Number(source.timeoutMs) : 900000;
      var completed = await waitForJob(created.job, token, timeout);
      var images = Array.isArray(completed.images) ? completed.images.filter(isRecord) : [];
      if (!images.length) throw Error(completed.error ? safeError(completed.error) : "实验生成完成但没有返回图片");
      var image = images[0];
      var id = cleanLine(image.image_id, 256);
      var src = savedImageSrc(id);
      if (!id || !src) throw Error("实验生成未返回有效图片编号");
      try { await refreshState({ preserveActive: true }); }
      catch (error) { applyStateJobs([completed], { preserveActive: true }); }
      var mapped = S.items.find(function (item) { return item.id === id; });
      var title = mapped && mapped.title ? mapped.title : prompt.replace(/\s+/g, " ").slice(0, 42);
      sync();
      emitProgress("实验单次生成完成", 1, 1);
      return { id: id, src: src, title: title };
    } catch (error) {
      if (error && error.code === "CANCELLED") emitProgress("已停止等待实验生成", 0, 1);
      throw Error(safeError(error));
    } finally {
      endRun(token);
    }
  }

  function reset() {
    normalizeState();
    var items = S.items;
    var flows = S.flows;
    var active = S.active;
    var image = S.image;
    S.prompt = "";
    S.mode = "自动";
    S.loras = [];
    S.width = 1024;
    S.height = 1024;
    S.steps = null;
    S.count = 1;
    S.seed = "";
    S.ref = "";
    S.refInfo = null;
    S.locks = {};
    S.c2 = defaultC2();
    S.extra = {};
    S.items = items;
    S.flows = flows;
    S.active = active;
    S.image = image;
    if (S.profiles.length) auto();
    sync();
    toast("已恢复默认创作配置，历史作品与已存工作流保持不变");
    return true;
  }

  window.U = {
    esc: esc,
    toast: toast,
    init: init,
    save: save,
    sync: sync,
    auto: auto,
    plan: plan,
    accels: accels,
    pick: pick,
    fav: fav,
    changeBase: changeBase,
    changeFamily: changeFamily,
    setBaseMode: setBaseMode,
    selectedFamily: selectedFamily,
    generate: generate,
    stop: stop,
    uploadLocalMask: uploadLocalMask,
    localEditBlockers: function () { return copy(runtime.lastLocalEditBlockers); },
    check: check,
    saveFlow: saveFlow,
    zoom: zoom,
    snapshot: snapshot,
    apply: apply,
    load: apply,
    restoreOriginal: restoreOriginal,
    alternatives: alternatives,
    adoptAlternative: adoptAlternative,
    reset: reset,
    runOne: runOne,
    profileFor: profileFor,
    baseIdForName: baseIdForName,
    modelCatalog: modelCatalogSnapshot,
    preflightAdaptation: preflightAdaptation,
    workflowSearchRequest: workflowSearchRequest,
    workflowSearchUrl: function (family) {
      var checked = workflowSearchRequest(family);
      return checked.ok ? checked.url : "";
    },
    reloadCatalog: refreshCatalog,
    refreshCatalog: refreshCatalog,
    refreshState: refreshState,
    refreshTasks: refreshState,
    selectWorkflow: selectWorkflow,
    reconcileJob: reconcileJob,
    backendPlan: function () { return backendPlanView(); },
    localEditFamilies: function () { return LOCAL_EDIT_FAMILIES.slice(); },
    // 仅供测试读取内部实现（真实 safeError / 状态机，不用替身）。
    __test: {
      safeError: safeError,
      jobState: jobState,
      jobFailure: jobFailure,
      uncertainCard: uncertainCard,
      itemFromJob: itemFromJob,
      itemsFromJobs: itemsFromJobs,
      normalizeItem: normalizeItem,
      normalizeFailure: normalizeFailure,
      normalizeState: normalizeState,
      normalizeBackendPlan: normalizeBackendPlan,
      backendPlanView: backendPlanView,
      setBackendPlan: function (planned) { runtime.backendPlan = planned || null; },
      submissionKey: submissionKey,
      state: function () { return S; },
      runtime: function () { return runtime; }
    }
  };

  loadSidecars();
  var restored = readJson(STORE_KEY, null);
  if (restored) restoreConfig(restored);
  normalizeState();
  if (typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", function () { save(); });
  }
})();
