(function () {
  "use strict";

  var C2_DEFAULT = {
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

  var RATIOS = ["自动", "1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4", "自定义"];
  var MPS = ["自动", 0.5, 1, 2, 4];
  var SPEEDS = ["自动", "快速预览", "标准", "精细"];
  var ACCELS = ["自动", "原生", "加速"];
  var FAMILY_OPTIONS = [
    { value: "自动", label: "AI 自动" },
    { value: "krea2", label: "Krea2" },
    { value: "moss", label: "MOSS" },
    { value: "qwen", label: "Qwen" },
    { value: "fibo2", label: "FIBO2" }
  ];
  var FAMILY_LABELS = { krea2: "Krea2", moss: "MOSS", qwen: "Qwen Image", fibo2: "FIBO2" };
  var BASE_MODE_OPTIONS = [
    { value: "自动", label: "AI 自动选底模" },
    { value: "手动", label: "手动选底模" }
  ];
  var EDIT_FAMILIES = ["qwen", "fibo2"];
  var QUALITIES = ["快速出图", "智能创作", "深度优化"];
  var ENHANCES = ["关闭", "忠于原意", "智能补全", "创意发挥"];
  var ENHANCE_TAGS = ["光影", "构图", "镜头", "细节"];
  var LOCK_LABELS = {
    base: "底模",
    loras: "风格",
    steps: "步数",
    size: "画幅",
    seed: "种子",
    count: "张数"
  };
  var PURPOSE_PRESETS = [
    { name: "手机", ratio: "9:16", mp: 2 },
    { name: "桌面", ratio: "16:9", mp: 2 },
    { name: "头像", ratio: "1:1", mp: 1 },
    { name: "海报", ratio: "3:4", mp: 2 }
  ];
  var CATALOG_STATUSES = ["已验证", "兼容", "待适配", "冲突"];
  var CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  var FAMILY = /^[a-z][a-z0-9_-]{0,63}$/i;
  var BAD_ACCELERATION = /(?:未核实|不明确|不可用|不兼容|重复|未知|冲突)/;
  var FIXED_COMBINATION = /^已出图的固定组合/;
  var ACCELERATOR_ROLE = /加速|accelerator/i;
  var ACCELERATOR_NAME = /(^|[^a-z0-9])(accelerat(?:or|ed|ion)|(?:4|6|8)[-_ ]?steps?[-_ ]?lora|4step|four[-_ ]?step|4[-_ ]?step|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|distill(?:ed)?|speed[-_ ]?lora|schnell)(?=$|[^a-z0-9])|加速/i;
  var ACCELERATOR_TAG = /^(accelerator|accelerated|acceleration|speed[-_ ]?lora|distill(?:ed)?|4[-_ ]?step|4step|four[-_ ]?step|fourstep|turbo|lightning|hyper|lcm|dmd2?|pcm|tcd|schnell|加速|加速件|加速底模|加速组件|加速lora)$/i;
  var SPECIAL_ROLE = /加速|控制|编辑|一致|滑块|滑杆|视频|放大|修复|身份|人体|身体|换脸|技术|结构|姿态|参考|重绘|accelerator|control|edit|identity|slider|inpaint|upscale/i;
  var LORA_WEIGHT_MIN = -20;
  var LORA_WEIGHT_MAX = 20;
  var LORA_WEIGHT_DEFAULT = 0.65;
  var LORA_SUGGESTED_MIN = -2;
  var LORA_SUGGESTED_MAX = 2;

  var root = null;
  var state = {
    menuOpen: false,
    composing: false,
    openDetails: {},
    restoreToken: 0,
    checking: false,
    planError: "",
    modelSearch: "",
    modelStatus: "",
    workflowSearch: "",
    workflowStatus: "",
    loraSearch: "",
    loraFilter: "all",
    preflighting: "",
    preflightResults: {}
  };

  function S() {
    return window.S || {};
  }

  function U() {
    return window.U || {};
  }

  function esc(value) {
    if (window.B && typeof window.B.esc === "function") {
      return window.B.esc(value);
    }
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      }[char];
    });
  }

  function number(value, fallback) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function clamp(value, min, max, fallback) {
    var parsed = number(value, fallback);
    return Math.min(max, Math.max(min, parsed));
  }

  function firstFinite(values, fallback) {
    for (var index = 0; index < values.length; index += 1) {
      var parsed = Number(values[index]);
      if (Number.isFinite(parsed)) return parsed;
    }
    return fallback;
  }

  function safeSrc(value) {
    var helper = window.B;
    if (helper && typeof helper.image === "function") {
      try {
        var checked = helper.image(value);
        return typeof checked === "string" ? checked : "";
      } catch (error) {
        return "";
      }
    }
    var raw = String(value == null ? "" : value).trim();
    if (!raw || CONTROL.test(raw) || raw.indexOf("\\") >= 0 || raw.slice(0, 2) === "//") return "";
    var relative = raw.replace(/^\.\//, "");
    if (/^(?:image|gallery-image|reference|upscale-image)\?id=[^&#\s]+$/i.test(relative)) return relative;
    try {
      var url = new URL(raw, window.location.href);
      if (url.origin !== window.location.origin) return "";
      if (!/^https?:$/.test(url.protocol)) return "";
      var route = url.pathname.split("/").pop();
      if (!["image", "gallery-image", "reference", "upscale-image"].includes(route)) return "";
      if (!url.searchParams.get("id")) return "";
      return url.pathname + url.search;
    } catch (error) {
      return "";
    }
  }

  function ensureState() {
    var studio = S();
    if (!studio.c2 || typeof studio.c2 !== "object" || Array.isArray(studio.c2)) {
      studio.c2 = {};
    }
    Object.keys(C2_DEFAULT).forEach(function (key) {
      if (typeof studio.c2[key] === "undefined") {
        studio.c2[key] = Array.isArray(C2_DEFAULT[key])
          ? C2_DEFAULT[key].slice()
          : C2_DEFAULT[key];
      }
    });
    if (!Array.isArray(studio.c2.tags)) studio.c2.tags = [];
    studio.c2.tags = studio.c2.tags.map(function (tag) {
      return String(tag || "").trim();
    }).filter(Boolean);
    if (!ENHANCES.includes(studio.c2.enhance)) studio.c2.enhance = C2_DEFAULT.enhance;
    if (!RATIOS.includes(studio.c2.ratio)) studio.c2.ratio = C2_DEFAULT.ratio;
    if (!SPEEDS.includes(studio.c2.speed)) studio.c2.speed = C2_DEFAULT.speed;
    if (!ACCELS.includes(studio.c2.accel)) studio.c2.accel = C2_DEFAULT.accel;
    if (!FAMILY_OPTIONS.some(function (option) { return option.value === studio.c2.family; })) {
      studio.c2.family = C2_DEFAULT.family;
    }
    if (!BASE_MODE_OPTIONS.some(function (option) { return option.value === studio.c2.baseMode; })) {
      studio.c2.baseMode = C2_DEFAULT.baseMode;
    }
    if (!QUALITIES.includes(studio.c2.quality)) studio.c2.quality = C2_DEFAULT.quality;
    if (studio.c2.mp !== "自动") {
      var mp = number(studio.c2.mp, "自动");
      studio.c2.mp = MPS.includes(mp) ? mp : "自动";
    }
    studio.c2.budget = Math.round(clamp(studio.c2.budget, 1, 4, 1));
    studio.c2.override = String(studio.c2.override || "");
    if (!studio.locks || typeof studio.locks !== "object" || Array.isArray(studio.locks)) {
      studio.locks = {};
    }
    return studio.c2;
  }

  function selectedFamily() {
    var family = S().c2 && S().c2.family != null ? String(S().c2.family) : "自动";
    return FAMILY_OPTIONS.some(function (option) { return option.value === family && family !== "自动"; }) ? family : "";
  }

  function familyLabel(family) {
    return FAMILY_LABELS[family] || family || "AI 自动";
  }

  function baseName(item) {
    if (typeof item === "string") return item;
    if (item && typeof item === "object") return String(item.name || item.id || item.label || "");
    return String(item || "");
  }

  function baseModels() {
    return Array.isArray(S().models) ? S().models.filter(function (model) {
      return model && model.kind === "base" && model.available !== false && model.name && !isUpscalerModel(model);
    }) : [];
  }

  function profileList() {
    return Array.isArray(S().profiles) ? S().profiles.filter(function (profile) {
      return profile && profile.id && !isUpscalerModel(profile);
    }) : [];
  }

  function modelFamily(value) {
    var family = String(value == null ? "" : value).trim();
    if (!family || !FAMILY.test(family) || family.toLowerCase() === "unknown") return "";
    return family;
  }

  function modelRole(model) {
    if (model && model.knowledge && typeof model.knowledge.role === "string") return model.knowledge.role;
    if (model && typeof model.role === "string") return model.role;
    return "";
  }

  function isUpscalerModel(model) {
    if (!model || typeof model !== "object") return false;
    if (modelFamily(model.family).toLowerCase() === "seedvr2") return true;
    if (/upscal|放大|seedvr/i.test(modelRole(model))) return true;
    var name = typeof model.name === "string" ? model.name.replace(/\\/g, "/") : "";
    return /seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name);
  }

  function isAcceleratedBase(model) {
    if (!model || typeof model !== "object") return false;
    if (ACCELERATOR_ROLE.test(modelRole(model))) return true;
    if (Array.isArray(model.tags) && model.tags.some(function (tag) {
      return typeof tag === "string" && ACCELERATOR_TAG.test(tag.trim());
    })) return true;
    var name = String(model.name || "").replace(/\\/g, "/");
    return ACCELERATOR_NAME.test(name.slice(name.lastIndexOf("/") + 1));
  }

  function workflowFamilyLocal(id) {
    var match = /^studio23-(krea2|moss|qwen|fibo2)(?:$|[-_.])/.exec(String(id == null ? "" : id));
    return match ? match[1] : "";
  }

  function isNativeTurboBaseLocal(model) {
    if (!model || typeof model !== "object") return false;
    if (model.kind && model.kind !== "base") return false;
    if (Array.isArray(model.tags) && model.tags.some(function (tag) {
      return typeof tag === "string" && /(?:^|[^a-z0-9])(?:native[-_ ]?)?turbo(?=$|[^a-z0-9])/i.test(tag.trim());
    })) return true;
    var name = String(model.name || "").replace(/\\/g, "/").toLowerCase();
    var leaf = name.slice(name.lastIndexOf("/") + 1);
    return /(?:^|[^a-z0-9])turbo(?=$|[^a-z0-9])/.test(leaf);
  }

  function isMossNativeTurboBaseLocal(model) {
    return isNativeTurboBaseLocal(model) && modelFamily(model.family).toLowerCase() === "moss";
  }

  function mossTurboAccelerationLocal(profile, target, fixedAccelerator) {
    if (!profile || !isMossNativeTurboBaseLocal(target)) return "";
    if (workflowFamilyLocal(profile.id) !== "moss" || modelFamily(profile.family).toLowerCase() !== "moss") return "";
    var steps = Number(profile.steps);
    if (fixedAccelerator) {
      if (Number.isInteger(steps) && steps > 0) {
        return "原生 Turbo 加速（加速件未启用，沿用默认 " + steps + " 步）";
      }
      return "原生 Turbo 加速（加速件未启用，步数按模板默认）";
    }
    if (Number.isInteger(steps) && steps > 0) return "原生 Turbo 加速（沿用默认 " + steps + " 步）";
    return "原生 Turbo 加速（步数按模板默认）";
  }

  function isAcceleratorModel(model) {
    if (!model || typeof model !== "object") return false;
    if (ACCELERATOR_ROLE.test(modelRole(model))) return true;
    if (Array.isArray(model.tags) && model.tags.some(function (tag) {
      return typeof tag === "string" && (ACCELERATOR_TAG.test(tag.trim()) || /加速组件|accelerator/i.test(tag));
    })) return true;
    if (Array.isArray(model.triggerWords) && model.triggerWords.some(function (word) {
      return typeof word === "string" && ACCELERATOR_NAME.test(word);
    })) return true;
    var name = String(model.name || "");
    return ACCELERATOR_NAME.test(name.slice(name.lastIndexOf("/") + 1));
  }

  function isOrdinaryLoraModel(model) {
    if (!model || model.kind !== "lora" || model.available === false) return false;
    if (isUpscalerModel(model)) return false;
    if (isAcceleratorModel(model)) return false;
    return !SPECIAL_ROLE.test(modelRole(model));
  }

  function profileBaseNameLocal(profile) {
    if (!profile || typeof profile !== "object") return "";
    var models = Array.isArray(S().models) ? S().models : [];
    var id = String(profile.baseId == null ? "" : profile.baseId);
    var model = models.find(function (item) {
      return item && item.id === id && item.kind === "base";
    });
    return String(model && model.name ? model.name : (profile.baseName || ""));
  }

  function localModelConflicts(models) {
    var conflicts = Object.create(null);
    var byKindId = Object.create(null);
    var byId = Object.create(null);
    var byName = Object.create(null);
    function mark(key, reason) {
      if (key && !conflicts[key]) conflicts[key] = reason;
    }
    (Array.isArray(models) ? models : []).forEach(function (model) {
      if (!model || typeof model !== "object") return;
      var id = String(model.id == null ? "" : model.id).trim();
      var name = String(model.name == null ? "" : model.name).replace(/\\/g, "/").trim().toLowerCase();
      var kind = model.kind === "base" || model.kind === "lora" ? model.kind : "";
      if (!id || !name || !kind) return;
      var key = kind + "\0" + id;
      var family = modelFamily(model.family) || String(model.family || "").trim().toLowerCase();
      var available = model.available === true;
      var prior = byKindId[key];
      if (prior) {
        if (prior.name !== name || prior.family !== family || prior.available !== available) {
          mark(key, "同一模型编号对应了互相冲突的档案");
        }
      } else {
        byKindId[key] = { family: family, available: available };
      }
      if (byId[id] && byId[id].kind !== kind) {
        mark(key, "同一编号同时出现在底模与 LoRA 中");
        mark(byId[id].kind + "\0" + id, "同一编号同时出现在底模与 LoRA 中");
      } else if (!byId[id]) {
        byId[id] = { kind: kind };
      }
      if (!available) return;
      var nameKey = kind + "\0" + name;
      if (!byName[nameKey]) byName[nameKey] = [];
      if (!byName[nameKey].some(function (row) { return row.id === id; })) {
        byName[nameKey].push({ id: id, key: key });
      }
    });
    Object.keys(byName).forEach(function (nameKey) {
      var group = byName[nameKey];
      if (group.length > 1) {
        group.forEach(function (row) { mark(row.key, "同名模型对应多个版本，无法安全绑定"); });
      }
    });
    return conflicts;
  }

  function profileSafetyLocal(profile) {
    if (!profile || typeof profile !== "object") return { ok: false, reason: "工作流档案无效" };
    if (!String(profile.id || "").trim() || !String(profile.baseId || "").trim()) {
      return { ok: false, reason: "工作流档案不完整" };
    }
    if (!modelFamily(profile.family)) return { ok: false, reason: "工作流架构未知" };
    var acceleration = String(profile.acceleration || "").trim();
    if (profile.accelerated === true) {
      if (/^(?:原生|内置|专属)/.test(acceleration) && !BAD_ACCELERATION.test(acceleration)) return { ok: true };
      if (/^已出图的固定组合 · \d+ 步$/.test(acceleration)) return { ok: true };
      return { ok: false, reason: acceleration ? "加速配置不可安全复用：" + acceleration : "加速配置未核实" };
    }
    if (acceleration === "原生") return { ok: true };
    return { ok: false, reason: acceleration ? "加速状态不可用：" + acceleration : "加速状态未核实" };
  }

  function adaptationAccelerationLocal(profile, target) {
    var acceleration = String(profile && profile.acceleration || "").trim();
    if (FIXED_COMBINATION.test(acceleration)) {
      return { ok: false, reason: "已出图的固定组合只在原底模成立，不能直接换底模复用" };
    }
    if (!acceleration || BAD_ACCELERATION.test(acceleration)) {
      return { ok: false, reason: "来源工作流的加速状态未通过安全核验" };
    }
    if (profile.accelerated !== true) {
      if (acceleration !== "原生") return { ok: false, reason: "来源工作流加速状态不明确" };
      var inheritedMoss = mossTurboAccelerationLocal(profile, target, false);
      if (inheritedMoss) return { ok: true, acceleration: inheritedMoss };
      if (isAcceleratedBase(target)) return { ok: false, reason: "普通模板未验证可用于加速底模" };
      return { ok: true, acceleration: "原生" };
    }
    if (/^原生/.test(acceleration)) {
      if (!isAcceleratedBase(target)) return { ok: false, reason: "原生加速模板换到普通底模后无法保持安全结论" };
      return { ok: true, acceleration: mossTurboAccelerationLocal(profile, target, false) || (target && target.name || "原生加速底模") };
    }
    if (/^(?:内置|专属)/.test(acceleration)) {
      if (isAcceleratedBase(target)) {
        var mossAcceleration = mossTurboAccelerationLocal(profile, target, true);
        if (mossAcceleration) return { ok: true, acceleration: mossAcceleration };
        return { ok: false, reason: "加速底模不能再叠加模板内加速配置" };
      }
      return { ok: true, acceleration: acceleration };
    }
    return { ok: false, reason: "来源工作流的加速配置不属于可复用安全类型" };
  }

  function localWorkflowsForBase(base, models, profiles, entries, conflicts) {
    var rows = Object.create(null);
    var family = modelFamily(base.family);
    function put(row) {
      var key = row.id + "\0" + base.id;
      var prior = rows[key];
      if (!prior || (row.selectable && !prior.selectable)) rows[key] = row;
    }
    profiles.forEach(function (profile) {
      if (!profile || String(profile.baseId || "") !== base.id) return;
      var id = String(profile.id || "");
      if (!id) return;
      var checked = profileSafetyLocal(profile);
      var sameFamily = family && modelFamily(profile.family) === family;
      var status = !sameFamily ? "冲突" : checked.ok ? (profile.adapted === true ? "兼容" : "已验证") : "冲突";
      put({
        id: id,
        baseId: base.id,
        baseName: base.name,
        family: String(profile.family || ""),
        hash: String(profile.hash || ""),
        steps: profile.steps,
        width: profile.width,
        height: profile.height,
        accelerated: profile.accelerated === true,
        acceleration: String(profile.acceleration || ""),
        adapted: profile.adapted === true,
        adaptation: String(profile.adaptation || ""),
        sourceBaseId: String(profile.sourceBaseId || ""),
        sourceBaseName: String(profile.sourceBaseName || ""),
        status: status,
        selectable: status !== "冲突",
        reason: !sameFamily ? "工作流档案架构与底模不一致" : checked.ok ? "" : checked.reason,
        ownProfile: true
      });
    });
    if (!family) return Object.keys(rows).map(function (key) { return rows[key]; });
    profiles.forEach(function (profile) {
      if (!profile || profile.adapted === true) return;
      var id = String(profile.id || "");
      var sourceBaseId = String(profile.baseId || "");
      if (!id || !sourceBaseId || sourceBaseId === base.id) return;
      if (modelFamily(profile.family) !== family) return;
      if (rows[id + "\0" + base.id]) return;
      var checked = profileSafetyLocal(profile);
      var sourceBase = models.find(function (model) {
        return model && model.id === sourceBaseId && model.kind === "base";
      });
      var entryList = (Array.isArray(entries) ? entries : []).filter(function (entry) {
        return entry && String(entry.id || "") === id;
      });
      var entry = entryList.length === 1 ? entryList[0] : null;
      var acceleration = checked.ok ? adaptationAccelerationLocal(profile, base) : { ok: false, reason: checked.reason };
      var status = "待适配";
      var reason = "";
      if (!checked.ok) {
        status = "冲突";
        reason = checked.reason;
      } else if (!sourceBase || sourceBase.available !== true) {
        status = "冲突";
        reason = "来源底模档案缺失或不可用";
      } else if (!profile.hash || !entry || entry.ready === false) {
        status = "冲突";
        reason = !profile.hash ? "来源工作流缺少版本校验值" : "工作流模板缺失或不可用";
      } else if (entry.hash && entry.hash !== profile.hash) {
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
        hash: String(profile.hash || ""),
        steps: profile.steps,
        width: profile.width,
        height: profile.height,
        accelerated: profile.accelerated === true,
        acceleration: acceleration.ok ? acceleration.acceleration : String(profile.acceleration || ""),
        adapted: true,
        adaptation: "same-family-template",
        sourceBaseId: sourceBaseId,
        sourceBaseName: profileBaseNameLocal(profile),
        status: status,
        selectable: false,
        reason: reason || "需换底模试算通过后启用",
        ownProfile: false
      });
    });
    var rank = { "已验证": 0, "兼容": 1, "待适配": 2, "冲突": 3 };
    return Object.keys(rows).map(function (key) { return rows[key]; }).sort(function (left, right) {
      var delta = (rank[left.status] == null ? 9 : rank[left.status])
        - (rank[right.status] == null ? 9 : rank[right.status]);
      return delta || String(left.id).localeCompare(String(right.id));
    });
  }

  function localCatalog() {
    var models = Array.isArray(S().models) ? S().models.filter(function (model) {
      return model && typeof model === "object";
    }) : [];
    var profiles = profileList();
    var entries = Array.isArray(S().entries) ? S().entries : [];
    var conflicts = localModelConflicts(models);
    var bases = [];
    var seenBases = Object.create(null);
    models.forEach(function (model) {
      if (model.kind !== "base" || model.available !== true) return;
      if (isUpscalerModel(model)) return;
      var id = String(model.id || "").trim();
      var name = String(model.name || "").trim();
      if (!id || !name || seenBases[id]) return;
      seenBases[id] = true;
      var family = modelFamily(model.family) || String(model.family || "").trim();
      var conflict = conflicts["base\0" + id] || (!modelFamily(model.family) ? "底模架构未知" : "");
      var row = {
        id: id,
        name: name,
        family: family,
        available: true,
        accelerated: isAcceleratedBase(model),
        status: "待适配",
        reason: "",
        selectable: !conflict,
        workflows: []
      };
      row.workflows = localWorkflowsForBase(row, models, profiles, entries, conflicts);
      var verified = row.workflows.some(function (item) { return item.ownProfile && item.status === "已验证"; });
      var compatible = row.workflows.some(function (item) { return item.ownProfile && item.status === "兼容"; });
      var ownConflict = row.workflows.some(function (item) { return item.ownProfile && item.status === "冲突"; });
      if (conflict) {
        row.status = "冲突";
        row.reason = conflict;
        row.selectable = false;
      } else if (verified) row.status = "已验证";
      else if (compatible) row.status = "兼容";
      else if (ownConflict) {
        row.status = "冲突";
        row.reason = row.workflows.find(function (item) { return item.ownProfile && item.status === "冲突"; }).reason;
      } else {
        row.status = "待适配";
        row.reason = family ? "尚无已验证或适配通过的工作流模板" : "底模架构未确认，无法适配或联网搜索";
      }
      bases.push(row);
    });
    var loras = [];
    var seenLoras = Object.create(null);
    models.forEach(function (model) {
      if (model.kind !== "lora" || model.available !== true) return;
      if (isUpscalerModel(model)) return;
      var id = String(model.id || "").trim();
      var name = String(model.name || "").trim();
      if (!id || !name || seenLoras[id]) return;
      seenLoras[id] = true;
      var family = modelFamily(model.family) || String(model.family || "").trim();
      var conflict = conflicts["lora\0" + id] || (!modelFamily(model.family) ? "模型架构未知" : "");
      var accelerator = isAcceleratorModel(model);
      var ordinary = !accelerator && isOrdinaryLoraModel(model);
      var category = accelerator ? "accelerator" : ordinary ? "ordinary" : "technical";
      var knowledge = model.knowledge && typeof model.knowledge === "object" ? model.knowledge : {};
      var uses = Number(knowledge.uses);
      loras.push({
        id: id,
        name: name,
        family: family,
        category: category,
        role: String(modelRole(model) || ""),
        tags: Array.isArray(model.tags) ? model.tags.slice(0, 12) : [],
        status: conflict ? "冲突" : "兼容",
        reason: conflict,
        selectable: category === "ordinary" && !conflict && Boolean(modelFamily(model.family)),
        tested: Number.isFinite(uses) && uses > 0
      });
    });
    return { statuses: CATALOG_STATUSES.slice(), bases: bases, loras: loras };
  }

  function catalogSnapshot() {
    var helper = U();
    if (typeof helper.modelCatalog === "function") {
      try {
        var value = helper.modelCatalog();
        if (value && typeof value === "object" && Array.isArray(value.bases) && Array.isArray(value.loras)) {
          return {
            statuses: Array.isArray(value.statuses) ? value.statuses.slice() : CATALOG_STATUSES.slice(),
            bases: value.bases.filter(function (row) { return row && !isUpscalerModel(row); }),
            loras: value.loras.filter(function (item) { return item && !isUpscalerModel(item); })
          };
        }
      } catch (error) { /* Fall back to local projection from real state. */ }
    }
    return localCatalog();
  }

  function baseRows() {
    var catalog = catalogSnapshot();
    var rows = Array.isArray(catalog.bases) ? catalog.bases.filter(function (row) {
      return row && !isUpscalerModel(row);
    }) : [];
    if (rows.length) return rows;
    var names = Array.isArray(S().bases) && S().bases.length
      ? S().bases.map(baseName)
      : baseModels().map(baseName);
    if (!names.length) {
      names = profileList().map(function (profile) { return profileBaseNameLocal(profile); });
    }
    var seen = {};
    return names.filter(Boolean).filter(function (name) {
      if (seen[name]) return false;
      seen[name] = true;
      return true;
    }).map(function (name) {
      var profile = profileList().find(function (item) { return profileBaseNameLocal(item) === name; });
      return {
        id: profile && profile.baseId || name,
        name: name,
        family: profile && profile.family || "",
        available: true,
        accelerated: false,
        status: profile ? (profile.adapted ? "兼容" : "已验证") : "待适配",
        reason: "",
        selectable: Boolean(profile),
        workflows: profile ? [{
          id: String(profile.id),
          baseId: String(profile.baseId || ""),
          baseName: name,
          status: profile.adapted ? "兼容" : "已验证",
          selectable: true,
          accelerated: profile.accelerated === true,
          acceleration: String(profile.acceleration || ""),
          steps: profile.steps
        }] : []
      };
    });
  }

  function baseOptions() {
    var names = baseRows().map(function (row) { return baseName(row); }).filter(Boolean);
    var current = baseName(S().base);
    if (current && !names.includes(current)) names.unshift(current);
    return names.filter(function (name, index, list) { return list.indexOf(name) === index; });
  }

  function baseRowFor(value) {
    var key = baseName(value);
    if (!key) return null;
    var rows = baseRows();
    var byId = rows.filter(function (row) { return String(row.id || "") === key; });
    if (byId.length === 1) return byId[0];
    var byName = rows.filter(function (row) { return baseName(row) === key; });
    return byName.length === 1 ? byName[0] : null;
  }

  function resolveBaseId(name) {
    var value = baseName(name);
    if (!value) return "";
    var helper = U();
    if (typeof helper.baseIdForName === "function") {
      try {
        var checked = helper.baseIdForName(value);
        if (typeof checked === "string" && checked) return checked;
      } catch (error) { /* Fall through to real state. */ }
    }
    var models = Array.isArray(S().models) ? S().models : [];
    var baseMatches = models.filter(function (model) {
      return model && model.kind === "base" && model.available !== false && baseName(model) === value;
    });
    if (baseMatches.length === 1) return String(baseMatches[0].id || "");
    if (baseMatches.length > 1) return "";
    var row = baseRowFor(value);
    if (row && row.id) return String(row.id);
    var profiles = profileList().filter(function (profile) { return profileBaseNameLocal(profile) === value; });
    return profiles.length === 1 ? String(profiles[0].baseId || "") : "";
  }

  function profileFor(id, baseId) {
    var workflowId = String(id == null ? "" : id);
    if (!workflowId) return null;
    var wantedBase = String(baseId == null ? "" : baseId).trim();
    if (!wantedBase) wantedBase = resolveBaseId(S().base);
    var matches = profileList().filter(function (profile) {
      if (String(profile.id) !== workflowId) return false;
      if (wantedBase) return String(profile.baseId || "") === wantedBase;
      return !S().base || profileBaseNameLocal(profile) === baseName(S().base);
    });
    if (matches.length === 1) return matches[0];
    if (!matches.length && !wantedBase && !baseName(S().base)) {
      var all = profileList().filter(function (profile) { return String(profile.id) === workflowId; });
      return all.length === 1 ? all[0] : null;
    }
    return null;
  }

  function workflowOptions() {
    var currentBase = baseName(S().base);
    var row = baseRowFor(currentBase);
    var activeFamily = selectedFamily();
    var rows = row && Array.isArray(row.workflows) ? row.workflows.map(function (item) {
      return {
        id: String(item.id || ""),
        baseId: String(item.baseId || row.id || ""),
        baseName: String(item.baseName || row.name || ""),
        family: String(item.family || row.family || ""),
        hash: String(item.hash || ""),
        accelerated: Boolean(item.accelerated),
        acceleration: item.acceleration ? String(item.acceleration) : "",
        adapted: item.adapted === true,
        sourceBaseId: String(item.sourceBaseId || ""),
        sourceBaseName: String(item.sourceBaseName || ""),
        status: CATALOG_STATUSES.includes(item.status) ? item.status : "冲突",
        selectable: item.selectable !== false && item.status !== "待适配" && item.status !== "冲突",
        reason: String(item.reason || ""),
        steps: item.steps
      };
    }) : [];
    if (!rows.length && !row) {
      var currentId = resolveBaseId(currentBase);
      profileList().forEach(function (profile) {
        if (activeFamily && modelFamily(profile.family).toLowerCase() !== activeFamily) return;
        var matchesBase = currentId
          ? String(profile.baseId || "") === currentId
          : Boolean(currentBase) && profileBaseNameLocal(profile) === currentBase;
        if (currentBase && !matchesBase) return;
        var checked = profileSafetyLocal(profile);
        var status = checked.ok ? (profile.adapted === true ? "兼容" : "已验证") : "冲突";
        rows.push({
          id: String(profile.id),
          baseId: String(profile.baseId || ""),
          baseName: profileBaseNameLocal(profile),
          family: String(profile.family || ""),
          hash: String(profile.hash || ""),
          accelerated: Boolean(profile.accelerated),
          acceleration: profile.acceleration ? String(profile.acceleration) : "",
          adapted: profile.adapted === true,
          sourceBaseId: String(profile.sourceBaseId || ""),
          sourceBaseName: String(profile.sourceBaseName || ""),
          status: status,
          selectable: status !== "冲突",
          reason: checked.ok ? "" : checked.reason,
          steps: profile.steps
        });
      });
      if (!rows.length && !activeFamily && Array.isArray(S().entries)) {
        S().entries.forEach(function (entry) {
          if (!entry || !entry.id || entry.ready === false) return;
          rows.push({
            id: String(entry.id),
            baseId: currentId || "",
            baseName: currentBase || "",
            family: row && row.family || "",
            hash: String(entry.hash || ""),
            accelerated: false,
            acceleration: "",
            adapted: false,
            sourceBaseId: "",
            sourceBaseName: "",
            status: "待适配",
            selectable: false,
            reason: "缺少已验证的安全参数配置",
            steps: entry.steps
          });
        });
      }
    }
    var seen = {};
    rows = rows.filter(function (item) {
      var key = item.id + "\0" + item.baseId;
      if (!item.id || seen[key]) return false;
      seen[key] = true;
      return true;
    });
    var current = S().workflow == null ? "" : String(S().workflow);
    var currentKey = current + "\0" + (row && row.id || resolveBaseId(currentBase) || "");
    if (current && !seen[currentKey]) {
      rows.unshift({
        id: current,
        baseId: row && row.id || resolveBaseId(currentBase) || "",
        baseName: currentBase,
        family: row && row.family || "",
        hash: "",
        accelerated: false,
        acceleration: "",
        adapted: false,
        sourceBaseId: "",
        sourceBaseName: "",
        status: "冲突",
        selectable: false,
        reason: "当前工作流与所选底模不匹配或目录未登记",
        steps: null
      });
    }
    return rows;
  }

  function styleInfoForBase(base) {
    var row = baseRowFor(base);
    var name = row ? row.name : baseName(base);
    var activeFamily = selectedFamily();
    var family = activeFamily || (row ? modelFamily(row.family) : "");
    var catalog = catalogSnapshot();
    var loras = Array.isArray(catalog.loras) ? catalog.loras : [];
    var ordinary = loras.filter(function (item) {
      return item && item.category === "ordinary" && item.selectable !== false
        && (!family || String(item.family || "").toLowerCase() === family.toLowerCase());
    });
    if (ordinary.length || loras.length) return ordinary;
    var styles = S().styles && Array.isArray(S().styles[name]) ? S().styles[name] : [];
    return styles.map(baseName).filter(Boolean).map(function (style) {
      return {
        id: style,
        name: style,
        family: family,
        category: "ordinary",
        role: "",
        tags: [],
        status: "兼容",
        reason: "",
        selectable: true,
        tested: false
      };
    });
  }

  function styleOptionsFor(base) {
    var seen = {};
    return styleInfoForBase(base).map(function (item) {
      var value = baseName(item);
      if (!value || seen[value]) return "";
      seen[value] = true;
      return value;
    }).filter(Boolean);
  }

  function styleOptions() {
    return styleOptionsFor(S().base);
  }

  function loraList() {
    var list = Array.isArray(S().loras) ? S().loras : [];
    return list.filter(function (item) {
      return item && item.name;
    });
  }

  function loraWeightValue(value, fallback) {
    if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
      return fallback === undefined ? LORA_WEIGHT_DEFAULT : fallback;
    }
    return clamp(value, LORA_WEIGHT_MIN, LORA_WEIGHT_MAX,
      fallback === undefined ? LORA_WEIGHT_DEFAULT : fallback);
  }

  function weight(value) {
    var normalized = loraWeightValue(value);
    if (Number.isInteger(normalized)) return String(normalized === 0 ? 0 : normalized);
    var text = String(normalized);
    var decimal = text.indexOf(".");
    if (decimal >= 0 && text.length - decimal - 1 < 2) {
      return text + "0".repeat(2 - (text.length - decimal - 1));
    }
    return text;
  }

  function loraSummary(list) {
    var loras = Array.isArray(list) ? list : loraList();
    if (!loras.length) return "未叠加风格";
    if (loras.length === 1) return loras[0].name + " " + weight(loras[0].weight);
    return loras[0].name + " +" + (loras.length - 1);
  }

  function paintLoraWeight(index, value, updateNumber) {
    if (!root) return;
    var output = root.querySelector('[data-ct-lora-output="' + index + '"]');
    if (output) output.textContent = weight(value);
    var slider = root.querySelector('[data-ct-lora-slider="' + index + '"]');
    if (slider && document.activeElement !== slider) {
      slider.value = String(clamp(value, LORA_SUGGESTED_MIN, LORA_SUGGESTED_MAX, LORA_WEIGHT_DEFAULT));
    }
    var numeric = root.querySelector('[data-ct-lora-number="' + index + '"]');
    if (updateNumber && numeric && document.activeElement !== numeric) numeric.value = String(value);
    var weightBaseRow = baseRowFor(S().base);
    setText('[data-ct-summary="model"]', (baseName(S().base) || "未选择底模")
      + (weightBaseRow && weightBaseRow.status ? " · " + weightBaseRow.status : "")
      + " · " + loraSummary());
  }

  function refLabel() {
    var info = S().refInfo;
    if (!info || typeof info !== "object") return "已选参考图";
    var parts = [
      info.source ? String(info.source) : "",
      info.usage ? String(info.usage) : "",
      info.id ? "#" + String(info.id).slice(0, 10) : ""
    ].filter(Boolean);
    return parts.join(" · ") || "已选参考图";
  }

  function normalizePlan(raw) {
    if (raw && raw.plan && typeof raw.plan === "object" && !raw.workflow) raw = raw.plan;
    if (!raw || typeof raw !== "object") raw = {};
    var studio = S();
    var c2 = ensureState();
    var params = raw.params && typeof raw.params === "object" ? raw.params : {};
    var original = String(raw.original != null
      ? raw.original
      : (raw.prompt != null ? raw.prompt : (studio.prompt || "")));
    var rawEffective = raw.effective != null
      ? raw.effective
      : (raw.effectivePrompt != null ? raw.effectivePrompt : null);
    var effective = String(rawEffective != null
      ? rawEffective
      : (c2.override || original));
    var width = Math.round(firstFinite([params.width, raw.width, studio.width], 1024));
    var height = Math.round(firstFinite([params.height, raw.height, studio.height], 1024));
    var steps = studio.steps == null ? null : Math.round(firstFinite([params.steps, raw.steps, studio.steps], studio.steps));
    var megapixels = firstFinite([raw.megapixels, width * height / 1000000], width * height / 1000000);
    var acceleration = raw.acceleration != null
      ? String(raw.acceleration)
      : (c2.accel === "自动" ? "自动匹配" : c2.accel);
    var reason = raw.reason != null ? String(raw.reason) : "";
    return {
      original: original,
      effective: effective,
      optimized: Boolean(raw.optimized != null
        ? raw.optimized
        : (c2.override && effective !== original)),
      reason: reason,
      detailReason: String(raw.detailReason || reason || ""),
      stepReason: String(raw.stepReason || raw.accelerationReason || ""),
      acceleration: acceleration,
      megapixels: megapixels.toFixed(2).replace(/\.?0+$/, ""),
      width: width,
      height: height,
      steps: steps,
      workflow: raw.workflow != null
        ? String(raw.workflow)
        : (raw.workflowId != null ? String(raw.workflowId) : String(studio.workflow || "")),
      baseId: raw.baseId != null ? String(raw.baseId) : "",
      base: raw.base != null ? String(raw.base) : baseName(studio.base),
      family: raw.family != null ? String(raw.family) : "",
      familyAuto: Boolean(raw.familyAuto),
      accelerated: Boolean(raw.accelerated),
      rounds: Math.round(clamp(raw.rounds == null ? c2.budget : raw.rounds, 1, 4, c2.budget)),
      optimizedText: Boolean(raw.optimizedText != null ? raw.optimizedText : (c2.override && effective !== original)),
      // 方案来源：有后端 /plan 原值时标签一律用后端字段；本机 c2-policy 只作
      // 「参考」提示，提交计划以服务端为准。
      planSource: raw.planSource === "backend" ? "backend" : "local",
      planSourceLabel: raw.planSourceLabel != null
        ? String(raw.planSourceLabel)
        : (raw.planSource === "backend" ? "服务端方案" : "本机参考"),
      planSignature: raw.planSignature != null ? String(raw.planSignature) : "",
      backendPlan: raw.backendPlan && typeof raw.backendPlan === "object" ? raw.backendPlan : null
    };
  }

  function readPlan(triggerAuto) {
    var u = U();
    var raw = null;
    state.planError = "";
    if (typeof u.plan === "function") {
      try {
        raw = u.plan();
      } catch (error) {
        state.planError = String(error && error.message ? error.message : "参数决策暂不可用");
      }
    }
    if (!raw && triggerAuto !== false && typeof u.auto === "function") {
      try {
        var automatic = u.auto();
        if (automatic && typeof automatic === "object") raw = automatic;
        else if (typeof automatic === "string" && automatic) raw = { reason: automatic };
        else raw = {};
      } catch (error) {
        state.planError = String(error && error.message ? error.message : "参数决策暂不可用");
      }
    }
    return normalizePlan(raw || {});
  }

  function runAuto() {
    if (typeof U().auto !== "function") return "";
    try {
      var result = U().auto();
      if (result && typeof result === "object") return String(result.reason || "");
      return typeof result === "string" ? result : "";
    } catch (error) {
      state.planError = String(error && error.message ? error.message : "参数决策暂不可用");
      return "";
    }
  }

  function saveOnly() {
    if (typeof U().save !== "function") return;
    try {
      U().save();
    } catch (error) {
      return;
    }
  }

  function toast(message, undo) {
    if (window.B && typeof window.B.toast === "function") {
      window.B.toast(String(message || ""));
      return;
    }
    if (typeof U().toast === "function") {
      try {
        U().toast(message, undo);
      } catch (error) {
        return;
      }
    }
  }

  function paintIcons() {
    if (window.lucide && typeof window.lucide.createIcons === "function") {
      try {
        window.lucide.createIcons();
      } catch (error) {
        return;
      }
    }
  }

  function nextFrame(callback) {
    var run = typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame.bind(window)
      : function (fn) { return window.setTimeout(fn, 16); };
    run(function () { run(callback); });
  }

  function leftScroll() {
    return document.getElementById("leftScroll");
  }

  function captureScroll() {
    var scroller = leftScroll();
    return scroller ? scroller.scrollTop : 0;
  }

  function captureFocus() {
    var active = document.activeElement;
    if (!active || !root || !root.contains(active)) return "";
    if (active.id) return "id:" + active.id;
    if (active.dataset && active.dataset.ctFocus) return "focus:" + active.dataset.ctFocus;
    return "";
  }

  function findFocus(descriptor) {
    if (!root || !descriptor) return null;
    if (descriptor.indexOf("id:") === 0) {
      return document.getElementById(descriptor.slice(3));
    }
    if (descriptor.indexOf("focus:") === 0) {
      var key = descriptor.slice(6);
      return Array.from(root.querySelectorAll("[data-ct-focus]")).find(function (node) {
        return node.dataset.ctFocus === key;
      }) || null;
    }
    return null;
  }

  function scheduleRestore(scrollTop, focusDescriptor) {
    var token = ++state.restoreToken;
    nextFrame(function () {
      if (token !== state.restoreToken) return;
      var scroller = leftScroll();
      if (scroller) scroller.scrollTop = scrollTop;
      var target = findFocus(focusDescriptor);
      if (target && target !== document.activeElement) {
        try {
          target.focus({ preventScroll: true });
        } catch (error) {
          return;
        }
      }
    });
  }

  function captureOpenDetails() {
    if (!root) return;
    Array.from(root.querySelectorAll("details[data-ct-details]")).forEach(function (node) {
      if (node.dataset.ctDetails) state.openDetails[node.dataset.ctDetails] = node.open;
    });
  }

  function detailsOpen(key) {
    return state.openDetails[key] ? " open" : "";
  }

  function syncDiscrete(mutator) {
    var scrollTop = captureScroll();
    var focusDescriptor = captureFocus();
    captureOpenDetails();
    if (typeof mutator === "function") mutator();
    var u = U();
    if (typeof u.sync === "function") {
      try {
        u.sync();
      } catch (error) {
        toast(error && error.message ? error.message : "保存失败");
        return;
      }
    } else {
      saveOnly();
      if (root) root.innerHTML = render();
      paintIcons();
    }
    if (window.C2Shell && typeof window.C2Shell.refreshHeader === "function") {
      try { window.C2Shell.refreshHeader(); } catch (error) { /* Header refresh is optional. */ }
    }
    scheduleRestore(scrollTop, focusDescriptor);
  }

  function markManual(keys) {
    var studio = S();
    ensureState();
    if (studio.mode === "自动") studio.mode = "半自动";
    (Array.isArray(keys) ? keys : [keys]).forEach(function (key) {
      if (key) studio.locks[key] = true;
    });
  }

  function openPanel(key) {
    var options = arguments.length > 1 && arguments[1] && typeof arguments[1] === "object"
      ? arguments[1]
      : undefined;
    if (window.B && typeof window.B.open === "function") {
      return options ? window.B.open(key, options) : window.B.open(key);
    }
    if (window.P && typeof window.P.open === "function") {
      return options ? window.P.open(key, options) : window.P.open(key);
    }
    toast("导航服务尚未就绪");
    return false;
  }

  // 扫描模型的唯一落点：设置的「模型目录」面板。控制台与画布两处入口必须一致，
  // 否则同一句话在两个按钮上去到两个不同页面（建议 7 的残留）。
  var MODEL_DIR_SETTINGS = Object.freeze({ focus: "model-dirs" });

  function openModelDirectories() {
    return openPanel("settings", MODEL_DIR_SETTINGS);
  }

  /** 手动锁定的项数（画幅只在自定义时可锁，和其它键同一口径）。 */
  function lockedKeys() {
    var locks = S().locks || {};
    return Object.keys(LOCK_LABELS).filter(function (key) {
      return Boolean(locks[key]);
    });
  }

  /**
   * 「高级」折叠摘要：参数被手动锁过时如实说明锁了几项 / 是否手动模式，
   * 而不是永远写「模型、风格、采样与决策依据」。
   */
  function advancedSummary() {
    var locked = lockedKeys();
    var manualMode = S().mode === "手动" || ensureState().baseMode === "手动";
    if (locked.length) {
      return "已锁定 " + locked.length + " 项（" + locked.map(function (key) {
        return LOCK_LABELS[key];
      }).join("、") + "）";
    }
    if (manualMode) return "手动模式 · 参数不再由 AI 自动选择";
    return "模型、风格、采样与决策依据";
  }

  function friendlyReason(plan, c2) {
    if (plan.reason) return plan.reason;
    if (state.planError) return "参数决策暂不可用：" + state.planError;
    if (c2.override) return "已采用当前优化文本，原始需求仍保留。";
    if (Object.keys(S().locks || {}).some(function (key) { return Boolean(S().locks[key]); })) {
      return "已保留手动锁定项，其余参数等待决策接口匹配。";
    }
    return "等待参数决策接口返回本次生成说明。";
  }

  function techSummary(plan, c2) {
    var parts = [];
    if (plan.workflow) parts.push(plan.workflow);
    if (plan.family) parts.push(plan.family);
    parts.push(plan.width + "×" + plan.height);
    parts.push(plan.steps == null
      ? (plan.familyAuto ? "步数由后端系列规划决定" : "步数不可用")
      : plan.steps + " 步");
    parts.push(plan.acceleration || (c2.accel === "自动" ? "自动匹配" : c2.accel));
    var joined = parts.filter(Boolean).join(" · ");
    // 只有本机参考时才明确标注「参考」，避免把本地 c2-policy 的结论当成提交方案。
    if (plan.planSource !== "backend" && joined) return "参考 · " + joined;
    return joined;
  }

  /**
   * 计划标签：有后端 /plan 返回时逐字展示后端字段（steps / accelerated /
   * acceleration / family / workflow / planSignature）；否则明确标注这只是
   * 提交前「参考」的本机提示，最终方案以服务端返回为准。
   */
  function renderPlanLabel(plan) {
    var backend = plan.backendPlan && typeof plan.backendPlan === "object" ? plan.backendPlan : null;
    var source = plan.planSource === "backend" && backend ? "backend" : "local";
    var fields = [];
    if (source === "backend") {
      if (backend.steps !== undefined) fields.push(["steps", String(backend.steps) + " 步"]);
      if (backend.accelerated !== undefined) fields.push(["accelerated", backend.accelerated === true ? "已加速" : "未加速"]);
      if (backend.acceleration !== undefined) fields.push(["acceleration", String(backend.acceleration)]);
      if (backend.family !== undefined) fields.push(["family", String(backend.family)]);
      if (backend.workflow !== undefined) fields.push(["workflow", String(backend.workflow)]);
      if (backend.planSignature !== undefined) fields.push(["planSignature", String(backend.planSignature)]);
    } else {
      if (plan.steps != null) fields.push(["steps", String(plan.steps) + " 步"]);
      if (plan.family) fields.push(["family", String(plan.family)]);
      if (plan.workflow) fields.push(["workflow", String(plan.workflow)]);
      if (plan.acceleration) fields.push(["acceleration", String(plan.acceleration)]);
    }
    var label = source === "backend" ? "服务端方案" : "参考（本机预估，提交以服务端为准）";
    return '<div class="ct-plan-label is-' + source + '" data-ct-plan-label data-plan-source="' + source + '">'
      + '<span class="ct-plan-source" data-ct-live="plan-source">' + esc(label) + "</span>"
      + (fields.length
        ? '<ul class="ct-plan-fields">' + fields.map(function (pair) {
          return '<li data-plan-field="' + esc(pair[0]) + '"><span>' + esc(pair[0]) + "</span><strong>"
            + esc(pair[1]) + "</strong></li>";
        }).join("") + "</ul>"
        : '<p class="ct-plan-empty">服务端返回计划后这里会显示真实步数、加速与工作流。</p>')
      + "</div>";
  }

  /**
   * 「参考」标记的唯一来源：本机 c2-policy 算出来的数字（步数、加速、工作流）
   * 在拿到当前参数的后端 /plan 之前一律只是预估，必须在界面上说清楚。
   */
  function isLocalPlan(plan) {
    return !(plan && plan.planSource === "backend" && plan.backendPlan);
  }

  function referencePrefix(plan) {
    return isLocalPlan(plan) ? "参考 · " : "";
  }

  /**
   * 步数依据：本机策略的结论要标「参考（本机预估）」，后端方案才逐字呈现。
   */
  function stepReasonText(plan) {
    var reason = String(plan && plan.stepReason || "");
    if (!reason) return "";
    if (!isLocalPlan(plan)) return reason;
    return "参考（本机预估）· " + reason;
  }

  function renderEnhanceMenu(c2) {
    var known = {};
    ENHANCE_TAGS.forEach(function (tag) { known[tag] = true; });
    var chips = ENHANCE_TAGS.map(function (tag, index) {
      var active = c2.tags.includes(tag);
      return '<button class="ct-chip' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="toggle-tag" data-tag="' + esc(tag) + '" '
        + 'data-ct-focus="tag-' + index + '" aria-pressed="' + (active ? "true" : "false") + '">'
        + esc(tag) + "</button>";
    }).join("");
    var extra = c2.tags.filter(function (tag) { return !known[tag]; }).map(function (tag, index) {
      return '<button class="ct-chip is-active" type="button" data-ct-action="toggle-tag" data-tag="'
        + esc(tag) + '" data-ct-focus="tag-extra-' + index + '" aria-pressed="true">' + esc(tag) + "</button>";
    }).join("");
    var modes = ENHANCES.map(function (mode, index) {
      var active = c2.enhance === mode;
      return '<button class="ct-segment' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="set-enhance" data-value="' + esc(mode) + '" '
        + 'data-ct-focus="enhance-mode-' + index + '" aria-pressed="' + (active ? "true" : "false") + '">'
        + esc(mode) + "</button>";
    }).join("");
    return '<div class="ct-enhance-panel" id="ctEnhanceMenu" role="region" aria-label="AI 强化选项"'
      + (state.menuOpen ? "" : " hidden") + ">"
      + '<div class="ct-enhance-head"><strong>强化方式</strong>'
      + '<button class="ct-text-btn" type="button" data-ct-action="clear-tags" data-ct-focus="clear-tags"'
      + (c2.tags.length ? "" : " disabled") + ">清除标签</button></div>"
      + '<div class="ct-segment-row ct-enhance-modes" role="group" aria-label="强化方式">' + modes + "</div>"
      + '<div class="ct-tag-groups"><div class="ct-tag-group"><span class="ct-tag-label">补充标签</span>'
      + '<div class="ct-chip-row">' + chips + extra + "</div></div></div>"
      + '<p class="ct-enhance-note">强化文本由后端真实接口生成；采用前会保留原始需求。</p>'
      + "</div>";
  }

  function renderPrompt(plan, c2) {
    var studio = S();
    var refRaw = studio.ref ? String(studio.ref) : "";
    var ref = safeSrc(refRaw);
    var flows = Array.isArray(studio.flows) ? studio.flows.length : 0;
    var enhanceLabel = c2.enhance === "关闭" ? "AI 强化" : "AI 强化 · " + c2.enhance;
    var refArea = refRaw
      ? '<span class="ct-ref-chip">'
        + (ref ? '<img src="' + esc(ref) + '" alt="已选参考图">' : "")
        + '<span class="ct-ref-name" title="' + esc(refLabel()) + '">' + esc(refLabel()) + "</span>"
        + '<button class="ct-mini-btn" type="button" data-ct-action="open-ref" data-ct-focus="ref-change">更换</button>'
        + '<button class="ct-icon-btn" type="button" data-ct-action="clear-ref" data-ct-focus="ref-clear" '
        + 'aria-label="取消参考图" title="取消参考图"><i data-lucide="x" aria-hidden="true"></i></button></span>'
      : '<button class="ct-inline-btn" type="button" data-ct-action="open-ref" data-ct-focus="ref-open">'
        + '<i data-lucide="image-plus" aria-hidden="true"></i><span>添加参考图</span></button>';
    var overrideBar = c2.override
      ? '<div class="ct-override-bar"><span><i data-lucide="sparkles" aria-hidden="true"></i>'
        + "已采用优化文本，原始需求仍保留</span>"
        + '<button class="ct-text-btn" type="button" data-ct-action="clear-override" data-ct-focus="clear-override">清除</button></div>'
      : "";
    return '<section class="ct-card ct-prompt-card" aria-labelledby="ctPromptLabel">'
      + '<div class="ct-prompt-head"><label class="ct-label" id="ctPromptLabel" for="prompt">'
      + '<span class="ct-label-icon"><i data-lucide="sparkles" aria-hidden="true"></i></span>画面需求</label>'
      + '<div class="ct-prompt-actions">'
      + '<button class="ct-tool-btn ct-enhance-toggle" type="button" data-ct-action="toggle-enhance" '
      + 'data-ct-focus="toggle-enhance" aria-expanded="' + (state.menuOpen ? "true" : "false") + '">'
      + '<i data-lucide="wand-sparkles" aria-hidden="true"></i><span>' + esc(enhanceLabel) + "</span></button>"
      + '<button class="ct-tool-btn" type="button" data-ct-action="check" data-ct-focus="check"'
      + (state.checking ? " disabled" : "") + '>'
      + '<i data-lucide="scan-search" aria-hidden="true"></i><span>' + (state.checking ? "优化中" : "预览优化") + "</span></button>"
      + "</div></div>"
      + '<textarea class="ct-prompt-input" id="prompt" maxlength="12000" spellcheck="false" '
      + 'placeholder="描述画面、情绪与用途，例如：清晨雪山湖泊，冷蓝电影感旅行海报" '
      + 'aria-label="画面需求">' + esc(studio.prompt || "") + "</textarea>"
      + renderEnhanceMenu(c2)
      + overrideBar
      + '<div class="ct-prompt-foot"><div class="ct-ref-slot">' + refArea + "</div>"
      + '<button class="ct-inline-btn" type="button" data-ct-action="open-flows" data-ct-focus="open-flows">'
      + '<i data-lucide="workflow" aria-hidden="true"></i><span>载入工作流</span>'
      + (flows ? '<span class="ct-count">' + flows + "</span>" : "") + "</button></div>"
      + "</section>";
  }

  function renderQuick(plan, c2) {
    var studio = S();
    var width = Math.round(firstFinite([plan.width, studio.width], 1024));
    var height = Math.round(firstFinite([plan.height, studio.height], 1024));
    var purposeButtons = PURPOSE_PRESETS.map(function (preset) {
      var active = c2.ratio === preset.ratio && String(c2.mp) === String(preset.mp);
      return '<button class="ct-purpose-btn' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="use-purpose" data-ratio="' + esc(preset.ratio) + '" data-mp="' + esc(preset.mp) + '" '
        + 'data-ct-focus="purpose-' + esc(preset.name) + '" aria-pressed="' + (active ? "true" : "false") + '" '
        + 'title="' + esc(preset.ratio + " · " + preset.mp + " MP") + '">'
        + esc(preset.name) + "</button>";
    }).join("");
    var ratioOptions = RATIOS.map(function (ratio) {
      return '<option value="' + esc(ratio) + '"' + (c2.ratio === ratio ? " selected" : "") + ">"
        + esc(ratio) + "</option>";
    }).join("");
    var mpOptions = MPS.map(function (mp) {
      var label = mp === "自动" ? "自动" : mp + " MP";
      return '<option value="' + esc(mp) + '"' + (String(c2.mp) === String(mp) ? " selected" : "") + ">"
        + esc(label) + "</option>";
    }).join("");
    var custom = c2.ratio === "自定义"
      ? '<div class="ct-custom-size" data-ct-custom-size>'
        + '<label class="ct-size-field"><span>宽</span><input type="number" min="256" max="4096" step="8" '
        + 'value="' + width + '" inputmode="numeric" data-ct-size="width" data-ct-focus="width-input" aria-label="自定义宽度"></label>'
        + '<span class="ct-size-x" aria-hidden="true">×</span>'
        + '<label class="ct-size-field"><span>高</span><input type="number" min="256" max="4096" step="8" '
        + 'value="' + height + '" inputmode="numeric" data-ct-size="height" data-ct-focus="height-input" aria-label="自定义高度"></label>'
        + "</div>"
      : "";
    return '<section class="ct-card ct-quick-card" aria-labelledby="ctQuickLabel">'
      + '<div class="ct-quick-head"><strong id="ctQuickLabel">画幅与用途</strong>'
      + '<span class="ct-size-readout"><span data-ct-live="size">' + width + "×" + height + "</span>"
      + '<span class="ct-size-dot">·</span><span data-ct-live="mp">' + esc(plan.megapixels) + " MP</span></span></div>"
      + '<div class="ct-purpose-row" role="group" aria-label="用途预设">' + purposeButtons + "</div>"
      + '<div class="ct-quick-controls">'
      + '<label class="ct-select-field"><span>画幅</span><select data-ct-change="ratio" data-ct-focus="ratio-select" '
      + 'aria-label="画幅比例">' + ratioOptions + "</select></label>"
      + '<label class="ct-select-field"><span>总像素</span><select data-ct-change="mp" data-ct-focus="mp-select" '
      + 'aria-label="总像素面积">' + mpOptions + "</select></label>"
      + "</div>" + custom + "</section>";
  }

  function lockSummary() {
    var locks = S().locks || {};
    var names = Object.keys(LOCK_LABELS).filter(function (key) {
      return Boolean(locks[key]);
    }).map(function (key) {
      return LOCK_LABELS[key];
    });
    return names.length ? "已锁定：" + names.join("、") : "未锁定参数";
  }

  function renderAi(plan, c2) {
    var samePrompt = plan.original === plan.effective;
    var reason = friendlyReason(plan, c2);
    var technical = techSummary(plan, c2);
    var optimized = Boolean(plan.optimized || plan.optimizedText);
    return '<section class="ct-card ct-ai-card" aria-labelledby="ctAiLabel">'
      + '<div class="ct-ai-head"><span class="ct-label" id="ctAiLabel">'
      + '<span class="ct-label-icon is-accent"><i data-lucide="sparkles" aria-hidden="true"></i></span>AI 决策</span>'
      + '<span class="ct-status-pill' + (optimized ? " is-optimized" : "") + '" data-ct-status>'
      + (optimized ? "已增强" : "原始需求") + "</span></div>"
      + '<p class="ct-reason" data-ct-live="reason">' + esc(reason) + "</p>"
      + '<p class="ct-tech-line" data-ct-live="tech" title="' + esc(technical) + '">' + esc(technical) + "</p>"
      + renderPlanLabel(plan)
      + '<details class="ct-inline-details" data-ct-details="promptCompare"' + detailsOpen("promptCompare") + ">"
      + '<summary data-ct-focus="details-promptCompare"><span>依据与实际提示</span>'
      + '<i data-lucide="chevron-down" aria-hidden="true"></i></summary>'
      + '<div class="ct-ai-detail">'
      + '<div class="ct-detail-block"><span>决策依据</span><p data-ct-live="detail-reason">'
      + esc(plan.detailReason || reason) + "</p></div>"
      + '<div class="ct-detail-block" data-ct-live="step-reason-block"'
      + (plan.stepReason ? "" : " hidden") + '><span>步数依据</span><p data-ct-live="step-reason">'
      + esc(stepReasonText(plan)) + "</p></div>"
      + '<div class="ct-detail-block"><span>工作流</span><p data-ct-live="workflow">'
      + esc(plan.workflow || "等待模板匹配") + "</p></div>"
      + '<div class="ct-detail-block"><span>锁定状态</span><p data-ct-live="locks">'
      + esc(lockSummary()) + "</p></div>"
      + '<div class="ct-detail-block"><span>原始需求</span><p data-ct-live="original">'
      + esc(plan.original || "尚未填写") + "</p></div>"
      + '<div class="ct-detail-block"><span>实际提示</span><p data-ct-live="effective">'
      + esc(plan.effective || "尚未填写") + "</p></div>"
      + '<em data-ct-live="same-prompt"' + (samePrompt ? "" : " hidden") + ">当前实际提示与原始需求一致</em>"
      + "</div></details></section>";
  }

  function renderSegmentButtons(action, key, values, current, focusPrefix, formatter, disabled) {
    return values.map(function (value, index) {
      var label = formatter ? formatter(value) : String(value);
      var active = String(current) === String(value);
      return '<button class="ct-segment' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="' + esc(action) + '" data-key="' + esc(key) + '" data-value="' + esc(value) + '" '
        + 'data-ct-focus="' + esc(focusPrefix) + "-" + index + '" aria-pressed="' + (active ? "true" : "false") + '"'
        + (disabled ? " disabled" : "") + ">" + esc(label) + "</button>";
    }).join("");
  }

  function renderStrategy(plan, c2) {
    var quickLocked = c2.speed === "快速预览" || c2.quality === "快速出图";
    var summary = c2.speed + " · " + c2.quality + " · 预算 " + c2.budget + " 轮";
    return '<details class="ct-card ct-details" data-ct-details="strategy"' + detailsOpen("strategy") + ">"
      + '<summary class="ct-details-summary" data-ct-focus="details-strategy">'
      + '<span class="ct-summary-icon"><i data-lucide="gauge" aria-hidden="true"></i></span>'
      + '<span class="ct-summary-copy"><strong>生成策略</strong>'
      + '<span data-ct-summary="strategy">' + esc(summary) + "</span></span>"
      + '<i class="ct-chevron" data-lucide="chevron-down" aria-hidden="true"></i></summary>'
      + '<div class="ct-details-body">'
      + '<div class="ct-field"><span class="ct-field-label">速度</span>'
      + '<div class="ct-segment-row" role="group" aria-label="生成速度">'
      + renderSegmentButtons("set-strategy", "speed", SPEEDS, c2.speed, "speed") + "</div></div>"
      + '<div class="ct-field"><span class="ct-field-label">加速'
      + (plan.acceleration ? '<span class="ct-field-hint">' + esc(plan.acceleration) + "</span>" : "")
      + "</span>"
      + '<div class="ct-segment-row" role="group" aria-label="加速方式">'
      + renderSegmentButtons("set-strategy", "accel", ACCELS, c2.accel, "accel") + "</div></div>"
      + '<div class="ct-field"><span class="ct-field-label">质量</span>'
      + '<div class="ct-segment-row" role="group" aria-label="创作质量">'
      + renderSegmentButtons("set-strategy", "quality", QUALITIES, c2.quality, "quality") + "</div></div>"
      + '<div class="ct-field"><span class="ct-field-label">预算'
      + (quickLocked ? '<span class="ct-field-hint">当前按 1 轮生成</span>' : '<span class="ct-field-hint">最大轮数</span>')
      + "</span>"
      + '<div class="ct-segment-row" role="group" aria-label="最大生成轮数">'
      + renderSegmentButtons("set-strategy", "budget", [1, 2, 3, 4], c2.budget, "budget", function (value) {
        return value + " 轮";
      }) + "</div></div>"
      + '<p class="ct-multiround-note"><span>当前创作台一次提交一次真实生成；自动多轮请前往自动迭代。</span>'
      + '<button class="ct-inline-link" type="button" data-ct-action="open-iterate" data-ct-focus="open-iterate">打开自动多轮</button></p>'
      + "</div></details>";
  }

  function renderLoraRows() {
    var rows = loraList();
    if (!rows.length) return '<p class="ct-empty">未叠加风格，底模独立工作。</p>';
    var byName = {};
    loraInfoForBase(true).forEach(function (item) { byName[item.name] = item; });
    var legend = '<p class="ct-lora-weight-legend">滑块使用建议范围 '
      + LORA_SUGGESTED_MIN + "～" + LORA_SUGGESTED_MAX
      + "；右侧数字框按节点允许的 " + LORA_WEIGHT_MIN + "～" + LORA_WEIGHT_MAX + " 精确保存，不做百分比换算。</p>";
    return legend + rows.map(function (lora, index) {
      var value = loraWeightValue(lora.weight);
      var sliderValue = clamp(value, LORA_SUGGESTED_MIN, LORA_SUGGESTED_MAX, LORA_WEIGHT_DEFAULT);
      var info = byName[lora.name];
      var meta = info
        ? statusBadge(info.status, info.status === "冲突" ? "冲突" : (info.tested === true ? "兼容 · 已测试" : "兼容 · 未测试"))
        : "";
      return '<div class="ct-lora-row"><div class="ct-lora-head"><strong title="' + esc(lora.name) + '">' + esc(lora.name) + "</strong>"
        + meta
        + '<output data-ct-lora-output="' + index + '">' + esc(weight(value)) + "</output>"
        + '<button class="ct-icon-btn" type="button" data-ct-action="remove-lora" data-index="' + index + '" '
        + 'data-ct-focus="lora-remove-' + index + '" aria-label="移除 ' + esc(lora.name) + '" title="移除风格">'
        + '<i data-lucide="x" aria-hidden="true"></i></button></div>'
        + '<div class="ct-lora-weight-controls">'
        + '<input type="range" min="' + LORA_SUGGESTED_MIN + '" max="' + LORA_SUGGESTED_MAX
        + '" step="0.05" value="' + esc(String(sliderValue)) + '" '
        + 'data-ct-lora="' + index + '" data-ct-lora-slider="' + index + '" '
        + 'data-ct-focus="lora-weight-' + index + '" title="建议范围 ' + LORA_SUGGESTED_MIN
        + "～" + LORA_SUGGESTED_MAX + '" aria-label="' + esc(lora.name) + ' 建议范围权重">'
        + '<input type="number" min="' + LORA_WEIGHT_MIN + '" max="' + LORA_WEIGHT_MAX
        + '" step="any" inputmode="decimal" value="' + esc(String(value)) + '" '
        + 'data-ct-lora="' + index + '" data-ct-lora-number="' + index + '" '
        + 'data-ct-focus="lora-number-' + index + '" title="节点允许 -20 到 20，保留精确值" '
        + 'aria-label="' + esc(lora.name) + ' 精确权重">'
        + "</div></div>";
    }).join("");
  }

  function statusClass(status) {
    if (status === "已验证") return "is-verified";
    if (status === "兼容") return "is-compatible";
    if (status === "待适配") return "is-pending";
    return "is-conflict";
  }

  function statusBadge(status, label) {
    var text = label || status || "冲突";
    return '<span class="ct-status-badge ' + statusClass(status) + '">' + esc(text) + "</span>";
  }

  function matchesSearch(parts, query) {
    var text = String(query || "").trim().toLowerCase();
    if (!text) return true;
    var haystack = parts.map(function (part) {
      return String(part == null ? "" : part);
    }).join(" ").toLowerCase();
    return text.split(/\s+/).every(function (word) { return haystack.includes(word); });
  }

  function workflowSearchRequestLocal(family) {
    var architecture = modelFamily(family).toLowerCase();
    if (!architecture) return { ok: false, error: "当前底模架构未确认，不能发起联网搜索" };
    var helper = U();
    if (typeof helper.workflowSearchRequest === "function") {
      try {
        var checked = helper.workflowSearchRequest(architecture);
        if (checked && typeof checked === "object" && typeof checked.ok === "boolean") return checked;
      } catch (error) { /* Use the same architecture-only query locally. */ }
    }
    var query = architecture + " ComfyUI workflow";
    return {
      ok: true,
      architecture: architecture,
      query: query,
      url: "https://www.google.com/search?q=" + encodeURIComponent(query)
    };
  }

  function renderWorkflowSearchLink(row, key) {
    if (!row) return "";
    var family = modelFamily(row.family);
    if (!family) {
      return '<p class="ct-search-note">当前底模架构未确认，不能发起联网搜索。</p>';
    }
    var request = workflowSearchRequestLocal(family);
    if (!request || request.ok !== true || typeof request.url !== "string") {
      return '<p class="ct-search-note">' + esc(request && request.error || "当前不能发起联网搜索") + "</p>";
    }
    return '<div class="ct-search-entry">'
      + '<a class="ct-search-link" href="' + esc(request.url) + '" target="_blank" rel="noopener noreferrer" '
      + 'data-ct-search-link="' + esc(key) + '">在浏览器搜索 ' + esc(request.architecture) + " 工作流</a>"
      + '<span class="ct-search-note">仅在浏览器打开搜索页，只发送架构关键词；不会发送文件名、路径、提示词或账号，也不会自动执行外部文件。</span>'
      + "</div>";
  }

  function filteredBaseRows() {
    var query = state.modelSearch;
    var status = state.modelStatus;
    var activeFamily = selectedFamily();
    return baseRows().filter(function (row) {
      if (activeFamily && modelFamily(row.family).toLowerCase() !== activeFamily) return false;
      if (status && row.status !== status) return false;
      return matchesSearch([row.name, row.family, row.id, row.status, row.reason, row.accelerated ? "加速" : ""], query);
    });
  }

  function filteredWorkflowRows(rows) {
    var query = state.workflowSearch;
    var status = state.workflowStatus;
    return rows.filter(function (row) {
      if (status && row.status !== status) return false;
      return matchesSearch([
        row.id, row.baseName, row.sourceBaseName, row.family, row.status, row.reason,
        row.accelerated ? "加速" : "原生", row.adaptation
      ], query);
    });
  }

  function loraInfoForBase(includeConflicts) {
    var row = baseRowFor(S().base);
    var activeFamily = selectedFamily();
    var family = activeFamily || (row ? modelFamily(row.family) : "");
    var loras = catalogSnapshot().loras;
    if (Array.isArray(loras) && loras.length) {
      return loras.filter(function (item) {
        if (!item || item.category !== "ordinary") return false;
        if (!includeConflicts && item.selectable === false) return false;
        return !family || String(item.family || "").toLowerCase() === family.toLowerCase();
      });
    }
    return styleInfoForBase(S().base).map(function (item) {
      return Object.assign({}, item);
    });
  }

  function filteredLoraInfo() {
    var used = {};
    loraList().forEach(function (lora) { used[lora.name] = true; });
    var all = loraInfoForBase(true);
    return all.filter(function (item) {
      var filter = state.loraFilter;
      if (filter === "conflict") {
        if (item.status !== "冲突") return false;
      } else {
        if (item.selectable === false || item.status === "冲突") return false;
        if (filter === "compatible" && item.status !== "兼容") return false;
        if (filter === "tested" && item.tested !== true) return false;
        if (filter === "untested" && item.tested === true) return false;
      }
      if (used[item.name]) return false;
      return matchesSearch([
        item.name, item.family, item.role, item.status,
        item.tested === true ? "已测试" : "未测试"
      ], state.loraSearch);
    });
  }

  function renderBaseSelectOptions(rows, currentBase) {
    if (!rows.length) return '<option value="">暂无可用底模</option>';
    var hasCurrent = rows.some(function (row) { return baseName(row) === currentBase; });
    var prefix = hasCurrent ? "" : '<option value="" selected>请选择可用底模</option>';
    return prefix + rows.map(function (row) {
      var name = baseName(row);
      var selected = name === currentBase;
      var label = name
        + (row.family ? " · " + row.family : "")
        + " · " + (row.status || "待适配")
        + (row.accelerated ? " · 加速底模" : "");
      return '<option value="' + esc(name) + '"' + (selected ? " selected" : "")
        + (row.selectable === false && !selected ? " disabled" : "") + ">"
        + esc(label) + "</option>";
    }).join("");
  }

  function renderBaseList() {
    var currentBase = baseName(S().base);
    var currentId = resolveBaseId(currentBase);
    var rows = filteredBaseRows();
    if (!rows.length) {
      // 空状态引导：一条路是去扫描模型，另一条是清掉筛选条件。
      var noModelsAtAll = baseRows().length === 0;
      var html = '<div class="ct-empty-block">'
        + '<p class="ct-empty">' + (noModelsAtAll
          ? "还没有扫到任何底模。先把模型目录加进「资源库」，再点一次「重新扫描模型」。"
          : "没有符合当前搜索或状态条件的底模。") + "</p>";
      if (noModelsAtAll) {
        var presetCount = Array.isArray(S().entries) ? S().entries.length : 0;
        html += '<div class="ct-empty-actions">'
          + '<button type="button" data-ct-action="open-resources" data-ct-focus="empty-resources" class="ct-empty-primary">去资源库扫描</button>'
          + "</div>"
          + '<p class="ct-empty-note">' + (presetCount
            ? "工作台已内置 " + presetCount + " 个预置工作流，扫描到模型后即可直接开画。"
            : "还没有可用工作流；添加模型目录并扫描后会自动出现预置工作流。") + "</p>";
      } else {
        html += '<div class="ct-empty-actions">'
          + '<button type="button" data-ct-action="clear-model-filter" data-ct-focus="empty-clear" class="ct-empty-primary">清除筛选条件</button>'
          + "</div>";
      }
      return html + "</div>";
    }
    return rows.map(function (row, index) {
      var name = baseName(row);
      var current = name === currentBase || (currentId && String(row.id || "") === currentId);
      // 模型卡片展示真实识别到的架构名；识别不到时明确说明来源，而不是只写"未确认"。
      var rawFamily = String(row.family || "").trim();
      var knownFamily = rawFamily && rawFamily.toLowerCase() !== "unknown" && rawFamily !== "自动";
      var family = knownFamily ? familyLabel(rawFamily) : "";
      var meta = [
        family ? "架构：" + family : "架构：待识别（扫描模型后自动判断）",
        row.accelerated ? "加速底模" : "普通底模",
      ].filter(Boolean).join(" · ");
      return '<div class="ct-model-row' + (current ? " is-current" : "") + '">'
        + '<div class="ct-model-row-head"><strong title="' + esc(name) + '">' + esc(name) + "</strong>"
        + statusBadge(row.status) + (current ? '<span class="ct-current-tag">当前</span>' : "") + "</div>"
        + '<p class="ct-model-meta">' + esc(meta) + "</p>"
        + (row.reason ? '<p class="ct-model-reason">' + esc(row.reason) + "</p>" : "")
        + (!current && row.selectable !== false
          ? '<button class="ct-small-btn" type="button" data-ct-action="choose-base" data-base-id="'
            + esc(row.id || name) + '" data-ct-focus="choose-base-' + index + '">选择底模</button>'
          : "")
        + "</div>";
    }).join("");
  }

  function workflowLabel(row) {
    var parts = [];
    parts.push(row.id);
    if (row.status) parts.push(row.status);
    if (row.sourceBaseName) parts.push("来自 " + row.sourceBaseName.split("/").pop());
    if (row.accelerated) parts.push(row.acceleration || "加速");
    return parts.join(" · ");
  }

  function renderWorkflowSelectOptions(rows, currentWorkflow) {
    var selectable = rows.filter(function (row) { return row.selectable !== false; });
    if (!selectable.length) return '<option value="">当前底模暂无可用工作流</option>';
    return selectable.map(function (row) {
      return '<option value="' + esc(row.id) + '"' + (row.id === currentWorkflow ? " selected" : "") + ">"
        + esc(workflowLabel(row)) + "</option>";
    }).join("");
  }

  function preflightKey(row) {
    return String(row.id || "") + "\0" + String(row.baseId || "") + "\0" + String(row.sourceBaseId || "");
  }

  function renderPreflightSummary(result, row) {
    if (!result) return "";
    if (result.ok) {
      return '<p class="ct-preflight-line is-ok" role="status">检查通过：'
        + esc(result.reason || "已加入可运行候选") + "</p>";
    }
    return '<p class="ct-preflight-line is-error" role="alert">检查未通过：'
      + esc(result.error || "未能安全替换底模") + "</p>"
      + renderWorkflowSearchLink(row, "preflight-" + String(result.workflow || ""));
  }

  function renderWorkflowCandidates() {
    var currentWorkflow = S().workflow == null ? "" : String(S().workflow);
    var rows = filteredWorkflowRows(workflowOptions());
    if (!rows.length) {
      return '<p class="ct-empty">没有符合搜索或状态条件的工作流候选。</p>';
    }
    return rows.map(function (row, index) {
      var key = preflightKey(row);
      var stored = state.preflightResults[key];
      var busy = state.preflighting === key;
      var meta = [
        row.sourceBaseName ? "来源 " + row.sourceBaseName : (row.baseName ? "底模 " + row.baseName : ""),
        row.family || "",
        row.accelerated ? (row.acceleration || "加速") : "原生",
        row.steps == null ? "" : row.steps + " 步"
      ].filter(Boolean).join(" · ");
      var action = "";
      if (row.status === "待适配") {
        action = '<button class="ct-small-btn ct-preflight-btn" type="button" data-ct-action="preflight-adapt" '
          + 'data-workflow="' + esc(row.id) + '" data-base-id="' + esc(row.baseId) + '" '
          + 'data-source-base-id="' + esc(row.sourceBaseId || "") + '" data-ct-focus="preflight-' + index + '"'
          + (busy ? " disabled" : "") + ">" + (busy ? "检查中…" : "检查并适配") + "</button>";
      } else if (row.selectable !== false) {
        action = row.id === currentWorkflow
          ? '<span class="ct-current-tag">当前工作流</span>'
          : '<button class="ct-small-btn" type="button" data-ct-action="choose-workflow" data-workflow="'
            + esc(row.id) + '" data-base-id="' + esc(row.baseId) + '" data-ct-focus="choose-workflow-'
            + index + '">选用工作流</button>';
      }
      return '<div class="ct-candidate ' + statusClass(row.status) + '">'
        + '<div class="ct-candidate-head"><strong title="' + esc(row.id) + '">' + esc(row.id) + "</strong>"
        + statusBadge(row.status)
        + (row.adapted && row.ownProfile ? '<span class="ct-adapted-tag">适配档案</span>' : "")
        + "</div>"
        + '<p class="ct-candidate-meta">' + esc(meta) + "</p>"
        + (row.reason ? '<p class="ct-candidate-reason">' + esc(row.reason) + "</p>" : "")
        + (action ? '<div class="ct-candidate-actions">' + action + "</div>" : "")
        + (stored ? renderPreflightSummary(stored.result, baseRowFor(stored.baseId) || row) : "")
        + "</div>";
    }).join("");
  }

  function renderWorkflowStatus() {
    var studio = S();
    var c2 = ensureState();
    var workflowId = studio.workflow == null ? "" : String(studio.workflow).trim();
    var baseRow = baseRowFor(studio.base);
    if (!workflowId) {
      var family = selectedFamily();
      var badge = "";
      var reason = "";
      var status = "待适配";
      if (family && c2.baseMode !== "手动") {
        status = "兼容";
        badge = statusBadge(status, "系列自动");
        reason = "当前由后端按系列「" + familyLabel(family) + "」规划工作流，界面不固定模板。";
      } else if (baseRow && baseRow.status === "冲突") {
        status = "冲突";
        badge = statusBadge(status);
        reason = baseRow.reason || "当前底模存在冲突，无法选择可用工作流。";
      } else if (baseRow && baseRow.status === "待适配") {
        badge = statusBadge(status);
        reason = baseRow.reason || "当前底模尚无已验证或适配通过的工作流。";
      } else {
        badge = statusBadge(status);
        reason = "尚未选定工作流；请选择当前底模下已验证或兼容的候选。";
      }
      return '<div class="ct-workflow-status ' + statusClass(status) + '" role="status" data-ct-workflow-status="empty">'
        + '<div class="ct-workflow-status-head"><strong>当前工作流</strong>' + badge + "</div>"
        + '<p class="ct-workflow-status-reason">' + esc(reason) + "</p></div>";
    }
    var baseId = resolveBaseId(studio.base);
    var rows = workflowOptions();
    var row = rows.find(function (item) {
      return String(item.id) === workflowId && (!baseId || !item.baseId || String(item.baseId) === baseId);
    }) || rows.find(function (item) { return String(item.id) === workflowId; }) || null;
    if (!row) {
      return '<div class="ct-workflow-status is-conflict" role="alert" data-ct-workflow-status="unregistered">'
        + '<div class="ct-workflow-status-head"><strong>当前工作流</strong>' + statusBadge("冲突") + "</div>"
        + '<p class="ct-workflow-status-name">' + esc(workflowId) + "</p>"
        + '<p class="ct-workflow-status-reason">该工作流未登记在当前底模的可用模板中，生成前必须重新选择。</p></div>';
    }
    var statusText = row.status || "冲突";
    var detail = "";
    if (statusText === "冲突") {
      detail = row.reason || "工作流存在安全或版本冲突，当前不可执行。";
      if (/未登记|不匹配/.test(detail) && !/重新选择/.test(detail)) {
        detail += " 生成前请重新选择可用工作流。";
      }
    } else if (statusText === "待适配") {
      detail = row.reason || "需先通过真实换底模试算，通过后才会加入可用候选。";
    } else if (statusText === "兼容") {
      detail = row.adapted
        ? "适配档案已通过同架构换底模试算，可复用。"
        : "工作流与当前底模兼容，可执行。";
    } else {
      detail = "模板版本与真实目录已核对，可直接执行。";
    }
    if (row.reason && statusText !== "冲突" && statusText !== "待适配") detail += " " + row.reason;
    var acceleration = row.accelerated
      ? '<p class="ct-workflow-accel">当前生效加速：' + esc(row.acceleration || "加速") + "</p>"
      : '<p class="ct-workflow-accel">当前未叠加额外加速件</p>';
    return '<div class="ct-workflow-status ' + statusClass(statusText) + '" role="status" data-ct-workflow-status="'
      + esc(statusText) + '">'
      + '<div class="ct-workflow-status-head"><strong>当前工作流</strong>' + statusBadge(statusText) + "</div>"
      + '<p class="ct-workflow-status-name">' + esc(workflowId) + "</p>"
      + acceleration
      + '<p class="ct-workflow-status-reason">' + esc(detail) + "</p></div>";
  }

  function renderLatestPreflight() {
    var key = state.lastPreflightKey;
    var stored = key && state.preflightResults[key];
    if (!stored) {
      return '<p class="ct-preflight-empty">换底模前会先调用真实检查；通过后才加入可运行候选，不会直接生成图片。</p>';
    }
    var row = baseRowFor(stored.baseId) || baseRowFor(S().base);
    return '<div class="ct-preflight-result">'
      + '<strong>换底模试算 · ' + esc(stored.workflow) + "</strong>"
      + renderPreflightSummary(stored.result, row)
      + "</div>";
  }

  function hasLocalFamilyTemplate(family) {
    if (!family) return false;
    var profiles = profileList();
    if (profiles.some(function (profile) {
      return modelFamily(profile.family).toLowerCase() === family
        || String(profile.id || "").toLowerCase() === "studio23-" + family
        || String(profile.id || "").toLowerCase().indexOf("studio23-" + family + "-") === 0;
    })) return true;
    var entries = Array.isArray(S().entries) ? S().entries : [];
    return entries.some(function (entry) {
      if (!entry || entry.ready === false) return false;
      var id = String(entry.id || "").toLowerCase();
      return modelFamily(entry.family).toLowerCase() === family
        || id === "studio23-" + family || id.indexOf("studio23-" + family + "-") === 0;
    });
  }

  function renderFamilyNotice() {
    var family = selectedFamily();
    var studio = S();
    if (!family) {
      return '<p class="ct-family-note">未限定系列时由 AI 自动决策；选择系列可先筛出同系列底模、模板与全部普通 LoRA。</p>';
    }
    var label = familyLabel(family);
    var hasTemplate = hasLocalFamilyTemplate(family);
    var parts = [];
    parts.push("当前系列：" + label + "。");
    if (!hasTemplate) {
      parts.push("该系列尚无本地模板档案，将按系列搭建；后端已准备好四个默认工作流，可直接承接自动规划。");
    } else {
      parts.push("已筛选同系列底模与全部普通 LoRA，默认自动工作流。");
    }
    if (studio.c2 && studio.c2.baseMode !== "手动") {
      parts.push("底模为 AI 自动，生成时只按系列规划，不固定底模、LoRA 或工作流。");
    } else {
      parts.push("底模为手动，将绑定所选底模并同步可用工作流与普通 LoRA。");
    }
    if (family === "qwen") {
      parts.push(studio.ref
        ? "已选参考图将直接作为编辑原图传入，无需视觉反推。"
        : "无参考图时按文生图执行；添加参考图后直接作为原图编辑。");
    } else if (family === "fibo2") {
      parts.push(studio.ref
        ? "已选参考图将直接作为编辑原图传入，无需视觉反推。"
        : "FIBO2 Edit Turbo 必须有原图；未添加参考图时会明确提示需要原图。");
    }
    return '<p class="ct-family-note is-active" role="status">' + esc(parts.join("")) + "</p>";
  }

  function renderFamilyControls(c2) {
    var family = selectedFamily();
    var familyButtons = FAMILY_OPTIONS.map(function (option, index) {
      var active = (option.value === "自动" && !family) || option.value === family;
      return '<button class="ct-segment' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="set-family" data-value="' + esc(option.value) + '" '
        + 'data-ct-focus="family-' + index + '" aria-pressed="' + (active ? "true" : "false") + '">'
        + esc(option.label) + "</button>";
    }).join("");
    var baseModeButtons = BASE_MODE_OPTIONS.map(function (option, index) {
      var active = String(c2.baseMode || "自动") === option.value;
      return '<button class="ct-segment' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="set-base-mode" data-value="' + esc(option.value) + '" '
        + 'data-ct-focus="base-mode-' + index + '" aria-pressed="' + (active ? "true" : "false") + '">'
        + esc(option.label) + "</button>";
    }).join("");
    return '<div class="ct-family-section">'
      + '<div class="ct-field"><span class="ct-field-label">系列<span class="ct-field-hint">'
      + esc(family ? familyLabel(family) : "AI 自动") + "</span></span>"
      + '<div class="ct-segment-row ct-family-row" role="group" aria-label="选择系列">' + familyButtons + "</div></div>"
      + '<div class="ct-field"><span class="ct-field-label">底模选择方式<span class="ct-field-hint">'
      + esc(c2.baseMode === "手动" ? "手动绑定" : "AI 自动") + "</span></span>"
      + '<div class="ct-segment-row ct-base-mode-row" role="group" aria-label="底模选择方式">' + baseModeButtons + "</div></div>"
      + '<div id="ctFamilyNotice" aria-live="polite">' + renderFamilyNotice() + "</div>"
      + "</div>";
  }

  function renderModelNotice() {
    var activeFamily = selectedFamily();
    if (activeFamily) {
      var familyRows = baseRows().filter(function (row) {
        return modelFamily(row.family).toLowerCase() === activeFamily;
      });
      if (!familyRows.length) {
        return '<p class="ct-model-note">' + esc(familyLabel(activeFamily))
          + " 系列暂无本地底模档案，将按系列搭建；后端已准备好四个默认工作流，可直接承接自动规划。</p>";
      }
      if (S().c2 && S().c2.baseMode !== "手动") {
        return '<p class="ct-model-note">' + esc(familyLabel(activeFamily))
          + " 系列已限定；底模由 AI 自动选择，生成时只发送系列约束。切换为手动选底模后可固定底模并多选同系列普通 LoRA。</p>";
      }
    }
    var row = baseRowFor(S().base);
    if (!row) {
      return '<p class="ct-model-note">底模来自真实模型档案；当前底模尚无法唯一绑定，请先选择可用底模。</p>';
    }
    var note = "";
    if (row.status === "待适配") {
      note = "当前底模暂无已验证模板，可从同架构来源检查适配；适配前不会直接执行。";
    } else if (row.status === "冲突") {
      note = "当前底模存在安全或档案冲突：" + (row.reason || "无法安全绑定");
    } else {
      note = "底模、工作流和普通风格均来自真实档案；切换底模会同步可用的工作流与风格。";
    }
    return '<p class="ct-model-note">' + esc(note) + "</p>"
      + (row.status === "待适配" || row.status === "冲突"
        ? renderWorkflowSearchLink(row, "base-" + String(row.id || ""))
        : "");
  }

  function renderLoraAddOptions(info) {
    var selectable = info.filter(function (item) {
      return item.selectable !== false && item.status !== "冲突";
    });
    if (!selectable.length) {
      var message = state.loraFilter === "conflict"
        ? "冲突的普通 LoRA 不能叠加"
        : (loraInfoForBase(false).length ? "没有符合搜索或筛选的普通 LoRA" : "当前底模暂无可用同架构普通 LoRA");
      return '<option value="">' + esc(message) + "</option>";
    }
    return selectable.map(function (item) {
      var label = item.name + (item.tested === true ? " · 已测试" : " · 未测试");
      return '<option value="' + esc(item.name) + '">' + esc(label) + "</option>";
    }).join("");
  }

  function renderLoraAddArea() {
    var all = loraInfoForBase(false);
    var conflicts = loraInfoForBase(true).filter(function (item) { return item.status === "冲突"; });
    var filtered = filteredLoraInfo();
    var selectable = filtered.filter(function (item) {
      return item.selectable !== false && item.status !== "冲突";
    });
    var untested = all.filter(function (item) { return item.tested !== true; }).length;
    var countText = all.length
      ? "同架构普通 LoRA 共 " + all.length + " 个，其中未测试 " + untested + " 个；全部可选，可一次叠加多个。"
      : "当前底模架构暂无可用普通 LoRA。";
    var conflictHtml = conflicts.length
      ? '<div class="ct-lora-conflicts"><span>冲突普通 LoRA（不可选用）</span>'
        + conflicts.map(function (item) {
          return '<p>' + statusBadge("冲突") + " " + esc(item.name)
            + (item.reason ? " · " + esc(item.reason) : "") + "</p>";
        }).join("") + "</div>"
      : "";
    return '<div class="ct-lora-add"><select data-ct-focus="lora-add" aria-label="选择要添加的普通 LoRA"'
      + (selectable.length ? "" : " disabled") + ">" + renderLoraAddOptions(filtered) + "</select>"
      + '<button class="ct-small-btn" type="button" data-ct-action="add-lora" data-ct-focus="lora-add-btn"'
      + (selectable.length ? "" : " disabled") + ">添加</button></div>"
      + '<p class="ct-lora-count">' + esc(countText) + "</p>" + conflictHtml;
  }

  function renderSpecialModels() {
    var studio = S();
    var loras = Array.isArray(catalogSnapshot().loras) ? catalogSnapshot().loras : [];
    var activeNames = Object.create(null);
    var activeIds = Object.create(null);
    var activeWeights = Object.create(null);
    function refKeys(row) {
      if (!row || row.enabled === false) return [];
      var keys = [];
      var name = String(row.name == null ? "" : row.name).trim().toLowerCase();
      if (name) {
        keys.push(name);
        var leaf = name.split("/").pop();
        if (leaf && leaf !== name) keys.push(leaf);
      }
      return keys;
    }
    function addLoras(list) {
      (Array.isArray(list) ? list : []).forEach(function (row) {
        if (!row || typeof row !== "object" || row.enabled === false) return;
        var keys = refKeys(row);
        keys.forEach(function (key) { activeNames[key] = true; });
        var id = String(row.id == null ? "" : row.id).trim().toLowerCase();
        if (id) activeIds[id] = true;
        var raw = row.weight !== undefined ? row.weight : row.strength;
        if (raw !== undefined && raw !== null && raw !== "" && Number.isFinite(Number(raw))) {
          keys.forEach(function (key) {
            if (activeWeights[key] === undefined) activeWeights[key] = Number(raw);
          });
        }
      });
    }
    function addSelection(selection) {
      if (selection && typeof selection === "object") addLoras(selection.loras);
    }
    addLoras(studio.loras);
    var items = Array.isArray(studio.items) ? studio.items : [];
    var activeItem = items.find(function (item) { return item && item.id === studio.active; });
    if (activeItem) {
      var config = activeItem.config && typeof activeItem.config === "object" ? activeItem.config : {};
      addLoras(config.loras);
      addLoras(config.renderRecord && config.renderRecord.loras);
      addLoras(activeItem.renderRecord && activeItem.renderRecord.loras);
      addSelection(config.modelSelection);
      addSelection(activeItem.modelSelection);
    }
    function isEnabled(item) {
      if (!item) return false;
      var id = String(item.id == null ? "" : item.id).trim().toLowerCase();
      if (id && activeIds[id]) return true;
      var name = String(item.name == null ? "" : item.name).trim().toLowerCase();
      if (!name) return false;
      return Boolean(activeNames[name] || activeNames[name.split("/").pop()]);
    }
    function activeWeight(item) {
      var name = String(item && item.name == null ? "" : item.name).trim().toLowerCase();
      if (!name) return null;
      var leaf = name.split("/").pop();
      if (activeWeights[name] !== undefined) return activeWeights[name];
      return activeWeights[leaf] === undefined ? null : activeWeights[leaf];
    }
    var accelerators = loras.filter(function (item) {
      return item.category === "accelerator" && isEnabled(item);
    }).map(function (item) {
      return Object.assign({}, item, { activeWeight: activeWeight(item) });
    });
    var technical = loras.filter(function (item) {
      return item.category === "technical" && isEnabled(item);
    }).map(function (item) {
      return Object.assign({}, item, { activeWeight: activeWeight(item) });
    });
    var currentBase = baseRowFor(studio.base);
    if (currentBase && currentBase.accelerated) {
      var baseKey = String(currentBase.name || "").trim().toLowerCase();
      if (!accelerators.some(function (item) { return String(item.name || "").trim().toLowerCase() === baseKey; })) {
        accelerators.unshift({
          id: currentBase.id,
          name: currentBase.name,
          family: currentBase.family,
          role: "当前生效加速底模",
          status: currentBase.status || "兼容",
          reason: currentBase.reason || "",
          activeWeight: null
        });
      }
    }
    function group(title, note, rows, badge) {
      if (!rows.length) return "";
      return '<div class="ct-special-group"><strong>' + esc(title) + '</strong>'
        + '<p class="ct-special-note">' + esc(note) + "</p>"
        + '<ul class="ct-special-list">' + rows.map(function (item) {
          var detail = [
            item.family || "架构未确认",
            item.role || "",
            item.activeWeight === null || item.activeWeight === undefined ? "" : "权重 " + weight(item.activeWeight),
            item.reason || ""
          ].filter(Boolean).join(" · ");
          return '<li class="ct-special-row"><div class="ct-special-head"><strong title="' + esc(item.name) + '">'
            + esc(item.name) + "</strong>" + statusBadge(item.status, badge) + "</div>"
            + '<span class="ct-special-meta">' + esc(detail || "不能作为普通风格叠加") + "</span></li>";
        }).join("") + "</ul></div>";
    }
    var html = group("加速模型", "这里只列出当前配置或当前作品实际启用的加速组件与底模；未启用项不展示。", accelerators, "加速")
      + group("技术模型", "这里只列出当前配置或当前作品实际启用的控制、编辑、结构等技术模型；未启用项不展示。", technical, "技术");
    return html || '<p class="ct-empty">当前没有已生效的加速件或技术模型；模板内置加速以工作流状态为准。</p>';
  }

  function renderModelTools(kind, searchValue, statusValue, options, label) {
    var selectHtml = options.map(function (option) {
      return '<option value="' + esc(option.value) + '"' + (String(statusValue) === String(option.value) ? " selected" : "")
        + ">" + esc(option.label) + "</option>";
    }).join("");
    var data = kind === "model" ? "data-ct-model-search" : "data-ct-workflow-search";
    var filterAttr = kind === "model" ? "data-ct-model-status" : "data-ct-workflow-status";
    return '<div class="ct-model-tools">'
      + '<label class="ct-search-field"><span>' + esc(label) + '</span>'
      + '<input type="search" value="' + esc(searchValue) + '" ' + data + ' data-ct-focus="' + kind
      + '-search" placeholder="搜索名称、架构或状态" aria-label="' + esc(label) + '"></label>'
      + '<label class="ct-select-field is-compact"><span>状态</span><select ' + filterAttr
      + ' data-ct-focus="' + kind + '-status" aria-label="' + esc(label) + '状态">' + selectHtml + "</select></label>"
      + "</div>";
  }

  function renderModel(c2) {
    var studio = S();
    var currentBase = baseName(studio.base);
    var currentRow = baseRowFor(currentBase);
    var activeFamily = selectedFamily();
    var bases = baseRows().filter(function (row) {
      return !activeFamily || modelFamily(row.family).toLowerCase() === activeFamily;
    });
    var workflows = workflowOptions();
    var currentWorkflow = studio.workflow == null ? "" : String(studio.workflow);
    var baseHtml = renderBaseSelectOptions(bases, currentBase);
    var workflowHtml = renderWorkflowSelectOptions(workflows, currentWorkflow);
    var lockAutoBase = Boolean(activeFamily) && c2.baseMode !== "手动";
    var statusOptions = [{ value: "", label: "全部状态" }].concat(CATALOG_STATUSES.map(function (status) {
      return { value: status, label: status };
    }));
    var loraOptions = [
      { value: "all", label: "全部" },
      { value: "compatible", label: "兼容" },
      { value: "conflict", label: "冲突" },
      { value: "tested", label: "已测试" },
      { value: "untested", label: "未测试" }
    ];
    var loraFilterHtml = loraOptions.map(function (option) {
      return '<option value="' + esc(option.value) + '"' + (state.loraFilter === option.value ? " selected" : "")
        + ">" + esc(option.label) + "</option>";
    }).join("");
    var summary = (currentBase || "未选择底模")
      + (activeFamily ? " · " + familyLabel(activeFamily) : "")
      + (currentRow && currentRow.status ? " · " + currentRow.status : "")
      + " · " + loraSummary();
    return '<details class="ct-card ct-details" data-ct-details="model"' + detailsOpen("model") + ">"
      + '<summary class="ct-details-summary" data-ct-focus="details-model">'
      + '<span class="ct-summary-icon"><i data-lucide="cpu" aria-hidden="true"></i></span>'
      + '<span class="ct-summary-copy"><strong>模型与风格</strong>'
      + '<span data-ct-summary="model">' + esc(summary) + "</span></span>"
      + '<i class="ct-chevron" data-lucide="chevron-down" aria-hidden="true"></i></summary>'
      + '<div class="ct-details-body ct-model-body">'
      + '<div id="ctFamilyControls">' + renderFamilyControls(c2) + "</div>"
      + renderModelTools("model", state.modelSearch, state.modelStatus, statusOptions, "搜索底模")
      + '<label class="ct-select-field is-wide"><span>底模</span><select id="ctBaseSelect" data-ct-change="base" '
      + 'data-ct-focus="base-select" aria-label="选择底模"'
      + ((bases.length && !lockAutoBase) ? "" : " disabled")
      + (lockAutoBase ? ' title="底模由 AI 自动选择，切换为手动选底模后可绑定具体底模"' : "") + ">"
      + baseHtml + "</select></label>"
      + '<div class="ct-base-list" id="ctBaseList">' + renderBaseList() + "</div>"
      + renderModelTools("workflow", state.workflowSearch, state.workflowStatus, statusOptions, "搜索工作流")
      + '<label class="ct-select-field is-stack"><span>当前底模可用工作流</span><select id="ctWorkflowSelect" '
      + 'data-ct-change="workflow" data-ct-focus="workflow-select" aria-label="选择工作流"'
      + (workflows.some(function (row) { return row.selectable !== false; }) ? "" : " disabled") + ">"
      + workflowHtml + "</select></label>"
      + '<div id="ctWorkflowStatus" aria-live="polite">' + renderWorkflowStatus() + "</div>"
      + '<div class="ct-workflow-list" id="ctWorkflowList">' + renderWorkflowCandidates() + "</div>"
      + '<div class="ct-preflight-host" id="ctPreflightResult" aria-live="polite">' + renderLatestPreflight() + "</div>"
      + '<div id="ctModelNotice">' + renderModelNotice() + "</div>"
      + '<div class="ct-lora-section"><div class="ct-section-head"><strong>普通风格 LoRA</strong>'
      + '<span class="ct-section-note">' + (activeFamily ? esc(familyLabel(activeFamily)) + " 同系列" : "同架构")
      + " · 含未测试 · 多选</span></div>"
      + '<div class="ct-model-tools"><label class="ct-search-field"><span>搜索普通 LoRA</span>'
      + '<input type="search" value="' + esc(state.loraSearch) + '" data-ct-lora-search '
      + 'data-ct-focus="lora-search" placeholder="搜索名称、角色或状态" aria-label="搜索普通 LoRA"></label>'
      + '<label class="ct-select-field is-compact"><span>状态</span><select data-ct-lora-filter '
      + 'data-ct-focus="lora-filter" aria-label="普通 LoRA 状态筛选">' + loraFilterHtml + "</select></label></div>"
      + '<div class="ct-lora-list" id="ctLoraList">' + renderLoraRows() + "</div>"
      + '<div class="ct-lora-add-region" id="ctLoraAddArea">' + renderLoraAddArea() + "</div>"
      + '<p class="ct-lora-note">普通 LoRA 可以叠加多个并分别调权重；技术或加速模型不会出现在这里。'
      + (activeFamily && c2.baseMode !== "手动" ? "手动添加同系列 LoRA 会自动切换为手动选底模。" : "")
      + "</p></div>"
      + '<div class="ct-special-models" id="ctSpecialModels">' + renderSpecialModels() + "</div>"
      + "</div></details>";
  }

  function renderLocks() {
    var studio = S();
    var c2 = ensureState();
    var custom = c2.ratio === "自定义";
    return Object.keys(LOCK_LABELS).map(function (key, index) {
      var active = Boolean(studio.locks && studio.locks[key]);
      var disabled = key === "size" && !custom;
      return '<button class="ct-lock-btn' + (active ? " is-active" : "") + '" type="button" '
        + 'data-ct-action="toggle-lock" data-key="' + key + '" data-ct-focus="lock-' + index + '" '
        + 'aria-pressed="' + (active ? "true" : "false") + '"'
        + (disabled ? ' disabled title="仅在自定义画幅时锁定尺寸">' : ' title="' + (active ? "点击解锁" : "点击锁定") + '">')
        + '<i data-lucide="' + (active ? "lock-keyhole" : "lock-keyhole-open") + '" aria-hidden="true"></i>'
        + "<span>" + esc(LOCK_LABELS[key]) + "</span></button>";
    }).join("");
  }

  /**
   * 「手动参数」摘要里的步数在提交前同样是本机策略算出来的，
   * 所以要跟其它本地数字用同一条「参考」规则（B-10）。
   */
  function manualSummary(steps, count, seed, plan) {
    return referencePrefix(plan) + (steps == null ? "步数不可用" : steps + " 步")
      + " · " + count + " 张 · " + (seed ? "种子 " + seed : "随机种子");
  }

  function renderManual(plan) {
    var studio = S();
    var steps = studio.steps == null ? null : Math.round(clamp(studio.steps, 1, 150, 24));
    var count = Math.round(clamp(studio.count, 1, 4, 1));
    var seed = String(studio.seed == null ? "" : studio.seed);
    var summary = manualSummary(steps, count, seed, plan);
    return '<details class="ct-card ct-details" data-ct-details="manual"' + detailsOpen("manual") + ">"
      + '<summary class="ct-details-summary" data-ct-focus="details-manual">'
      + '<span class="ct-summary-icon"><i data-lucide="sliders-horizontal" aria-hidden="true"></i></span>'
      + '<span class="ct-summary-copy"><strong>手动参数</strong>'
      + '<span data-ct-summary="manual">' + esc(summary) + "</span></span>"
      + '<i class="ct-chevron" data-lucide="chevron-down" aria-hidden="true"></i></summary>'
      + '<div class="ct-details-body">'
      + '<div class="ct-field"><span class="ct-field-label">手动锁定</span>'
      + '<div class="ct-lock-grid" id="ctLockGrid">' + renderLocks() + "</div></div>"
      + '<label class="ct-field"><span class="ct-field-label">采样步数<span class="ct-field-value" data-ct-steps-output>'
      + (steps == null ? "不可用" : steps) + "</span></span>"
      + '<input type="range" min="1" max="150" step="1" value="' + steps + '" data-ct-steps ' + (steps == null ? "disabled " : "")
      + 'data-ct-focus="steps-range" aria-label="采样步数"></label>'
      + '<div class="ct-field"><span class="ct-field-label">生成张数</span>'
      + '<div class="ct-segment-row" role="group" aria-label="生成张数">'
      + renderSegmentButtons("set-count", "count", [1, 2, 3, 4], count, "count", function (value) {
        return value + " 张";
      }) + "</div></div>"
      + '<label class="ct-field"><span class="ct-field-label">随机种子</span>'
      + '<div class="ct-inline-control"><input type="text" inputmode="numeric" maxlength="10" '
      + 'placeholder="留空即随机" value="' + esc(seed) + '" data-ct-seed data-ct-focus="seed-input" aria-label="随机种子">'
      + '<button class="ct-small-btn" type="button" data-ct-action="random-seed" data-ct-focus="random-seed">随机</button>'
      + "</div></label></div></details>";
  }

  function render() {
    ensureState();
    if (root && root.childElementCount) captureOpenDetails();
    var scrollTop = captureScroll();
    var focusDescriptor = captureFocus();
    var plan = readPlan(true);
    var c2 = ensureState();
    // 创作页默认只保留「需求 + 画幅 + 生成」；其余（AI 决策、策略、模型、参数）
    // 统一收进「高级」，需要时再展开，避免首屏被开发细节淹没。
    var advanced = '<details class="ct-card ct-details ct-advanced" data-ct-details="advanced"' + detailsOpen("advanced") + ">"
      + '<summary class="ct-details-summary" data-ct-focus="details-advanced">'
      + '<span class="ct-summary-icon"><i data-lucide="sliders-horizontal" aria-hidden="true"></i></span>'
      + '<span class="ct-summary-copy"><strong>高级</strong>'
      + '<span data-ct-summary="advanced">' + esc(advancedSummary()) + '</span></span>'
      + '<i class="ct-chevron" data-lucide="chevron-down" aria-hidden="true"></i></summary>'
      + '<div class="ct-advanced-body">'
      + renderAi(plan, c2)
      + renderStrategy(plan, c2)
      + renderModel(c2)
      + renderManual(plan)
      + "</div></details>";
    var html = renderPrompt(plan, c2)
      + renderQuick(plan, c2)
      + advanced;
    if (root && root.childElementCount) scheduleRestore(scrollTop, focusDescriptor);
    window.setTimeout(paintIcons, 0);
    return html;
  }

  function setText(selector, value) {
    if (!root) return;
    var node = root.querySelector(selector);
    if (node && node.textContent !== value) node.textContent = value;
  }

  function setSelectValue(selector, value) {
    if (!root) return;
    var node = root.querySelector(selector);
    if (node && node.value !== String(value)) node.value = String(value);
  }

  function updateModelParts() {
    if (!root) return;
    var scrollTop = captureScroll();
    var focusDescriptor = captureFocus();
    var studio = S();
    var c2 = ensureState();
    var activeFamily = selectedFamily();
    var currentBase = baseName(studio.base);
    var bases = baseRows().filter(function (row) {
      return !activeFamily || modelFamily(row.family).toLowerCase() === activeFamily;
    });
    var lockAutoBase = Boolean(activeFamily) && c2.baseMode !== "手动";
    var familyHost = root.querySelector("#ctFamilyControls");
    if (familyHost) familyHost.innerHTML = renderFamilyControls(c2);
    var baseSelect = root.querySelector("#ctBaseSelect");
    if (baseSelect) {
      baseSelect.innerHTML = renderBaseSelectOptions(bases, currentBase);
      baseSelect.disabled = !bases.length || lockAutoBase;
      baseSelect.title = lockAutoBase
        ? "底模由 AI 自动选择，切换为手动选底模后可绑定具体底模"
        : "";
      if (document.activeElement !== baseSelect) {
        baseSelect.value = bases.some(function (row) { return baseName(row) === currentBase; }) ? currentBase : "";
      }
    }
    var baseHost = root.querySelector("#ctBaseList");
    if (baseHost) baseHost.innerHTML = renderBaseList();
    var workflows = workflowOptions();
    var workflowSelect = root.querySelector("#ctWorkflowSelect");
    if (workflowSelect) {
      workflowSelect.innerHTML = renderWorkflowSelectOptions(workflows, studio.workflow || "");
      workflowSelect.disabled = !workflows.some(function (row) { return row.selectable !== false; });
      if (document.activeElement !== workflowSelect) workflowSelect.value = studio.workflow || "";
    }
    var workflowHost = root.querySelector("#ctWorkflowList");
    if (workflowHost) workflowHost.innerHTML = renderWorkflowCandidates();
    var workflowStatusHost = root.querySelector("#ctWorkflowStatus");
    if (workflowStatusHost) workflowStatusHost.innerHTML = renderWorkflowStatus();
    var preflightHost = root.querySelector("#ctPreflightResult");
    if (preflightHost) preflightHost.innerHTML = renderLatestPreflight();
    var notice = root.querySelector("#ctModelNotice");
    if (notice) notice.innerHTML = renderModelNotice();
    var loraHost = root.querySelector("#ctLoraList");
    if (loraHost) loraHost.innerHTML = renderLoraRows();
    var loraAddHost = root.querySelector("#ctLoraAddArea");
    if (loraAddHost) loraAddHost.innerHTML = renderLoraAddArea();
    var specialHost = root.querySelector("#ctSpecialModels");
    if (specialHost) specialHost.innerHTML = renderSpecialModels();
    paintIcons();
    scheduleRestore(scrollTop, focusDescriptor);
  }

  function updateLive(plan) {
    if (!root) return;
    var studio = S();
    var c2 = ensureState();
    var width = Math.round(firstFinite([plan.width, studio.width], 1024));
    var height = Math.round(firstFinite([plan.height, studio.height], 1024));
    var seed = String(studio.seed == null ? "" : studio.seed);
    var steps = studio.steps == null ? null : Math.round(clamp(studio.steps, 1, 150, 24));
    var count = Math.round(clamp(studio.count, 1, 4, 1));
    var technical = techSummary(plan, c2);
    setText('[data-ct-live="size"]', width + "×" + height);
    setText('[data-ct-live="mp"]', plan.megapixels + " MP");
    setText('[data-ct-live="reason"]', friendlyReason(plan, c2));
    setText('[data-ct-live="tech"]', technical);
    var techNode = root.querySelector('[data-ct-live="tech"]');
    if (techNode) techNode.title = technical;
    setText('[data-ct-live="detail-reason"]', plan.detailReason || friendlyReason(plan, c2));
    setText('[data-ct-live="workflow"]', plan.workflow || "等待模板匹配");
    setText('[data-ct-live="locks"]', lockSummary());
    var stepBlock = root.querySelector('[data-ct-live="step-reason-block"]');
    if (stepBlock) {
      stepBlock.hidden = !plan.stepReason;
      setText('[data-ct-live="step-reason"]', stepReasonText(plan));
    }
    setText('[data-ct-live="original"]', plan.original || "尚未填写");
    setText('[data-ct-live="effective"]', plan.effective || "尚未填写");
    var samePrompt = root.querySelector('[data-ct-live="same-prompt"]');
    if (samePrompt) samePrompt.hidden = plan.original !== plan.effective;
    var status = root.querySelector("[data-ct-status]");
    var optimized = Boolean(plan.optimized || plan.optimizedText);
    if (status) {
      status.textContent = optimized ? "已增强" : "原始需求";
      status.classList.toggle("is-optimized", optimized);
    }
    setText('[data-ct-summary="strategy"]', c2.speed + " · " + c2.quality + " · 预算 " + c2.budget + " 轮");
    var currentBaseRow = baseRowFor(S().base);
    setText('[data-ct-summary="model"]', (baseName(studio.base) || "未选择底模")
      + (currentBaseRow && currentBaseRow.status ? " · " + currentBaseRow.status : "")
      + " · " + loraSummary());
    setText('[data-ct-summary="manual"]', manualSummary(steps, count, seed, plan));
    setText('[data-ct-summary="advanced"]', advancedSummary());
    setSelectValue('[data-ct-change="ratio"]', c2.ratio);
    setSelectValue('[data-ct-change="mp"]', c2.mp);
    root.querySelectorAll('[data-ct-action="use-purpose"]').forEach(function (button) {
      var active = button.dataset.ratio === c2.ratio && String(button.dataset.mp) === String(c2.mp);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    root.querySelectorAll('[data-ct-action="set-strategy"]').forEach(function (button) {
      var key = button.dataset.key;
      var active = key === "budget"
        ? number(button.dataset.value, 1) === c2.budget
        : String(button.dataset.value) === String(c2[key]);
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    root.querySelectorAll('[data-ct-action="set-count"]').forEach(function (button) {
      var active = number(button.dataset.value, 1) === count;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    });
    var stepsRange = root.querySelector("[data-ct-steps]");
    if (stepsRange) stepsRange.disabled = steps == null;
    if (stepsRange && steps != null && document.activeElement !== stepsRange) stepsRange.value = steps;
    setText("[data-ct-steps-output]", steps == null ? "不可用" : String(steps));
    var seedInput = root.querySelector("[data-ct-seed]");
    if (seedInput && document.activeElement !== seedInput) seedInput.value = seed;
    var customRow = root.querySelector("[data-ct-custom-size]");
    if (customRow) customRow.hidden = c2.ratio !== "自定义";
    var widthInput = root.querySelector('[data-ct-size="width"]');
    var heightInput = root.querySelector('[data-ct-size="height"]');
    if (widthInput && document.activeElement !== widthInput) widthInput.value = width;
    if (heightInput && document.activeElement !== heightInput) heightInput.value = height;
    var lockHost = root.querySelector("#ctLockGrid");
    if (lockHost) lockHost.innerHTML = renderLocks();
    updateModelParts();
    paintIcons();
  }

  function refreshLive() {
    var plan = readPlan(false);
    updateLive(plan);
  }

  function handlePromptInput(target) {
    var studio = S();
    ensureState();
    studio.prompt = target.value;
    if (state.composing) {
      saveOnly();
      return;
    }
    runAuto();
    var plan = readPlan(true);
    saveOnly();
    updateLive(plan);
    if (window.C2Shell && typeof window.C2Shell.refreshHeader === "function") {
      try { window.C2Shell.refreshHeader(); } catch (error) { /* Optional. */ }
    }
  }

  function randomSeed() {
    if (window.crypto && typeof window.crypto.getRandomValues === "function") {
      var values = new Uint32Array(1);
      window.crypto.getRandomValues(values);
      return String(values[0] % 900000000 + 100000000);
    }
    return String(Math.floor(Math.random() * 900000000) + 100000000);
  }

  function validFamilyValue(value) {
    var text = String(value == null ? "" : value);
    return FAMILY_OPTIONS.some(function (option) { return option.value === text; }) ? text : "自动";
  }

  /**
   * 把系列筛选恢复成「AI 自动」。只在本地清筛选时使用：真实切换系列还要连带
   * 处理底模与 LoRA 的兼容性，那条路径仍然走 `applyFamilyChoice`。
   */
  function clearFamilyFilter() {
    if (!selectedFamily()) return;
    ensureState().family = "自动";
  }

  /** 「清除筛选条件」：搜索词、状态、LoRA 过滤与系列筛选一起复位。 */
  function clearModelFilters() {
    state.loraSearch = "";
    state.loraFilter = "all";
    state.modelSearch = "";
    state.modelStatus = "";
    state.workflowSearch = "";
    state.workflowStatus = "";
    // filteredBaseRows 仍在按 activeFamily 过滤，只清搜索词会留下空列表。
    clearFamilyFilter();
    saveOnly();
  }

  function applyFamilyChoice(value) {
    var next = validFamilyValue(value);
    var studio = S();
    var u = U();
    if (typeof u.changeFamily === "function") {
      try {
        var changed = u.changeFamily(next);
        if (changed === false) {
          toast("无法切换系列");
          return;
        }
      } catch (error) {
        toast(error && error.message ? error.message : "切换系列失败");
        return;
      }
    }
    var c2 = ensureState();
    c2.family = next;
    c2.baseMode = "自动";
    if (!studio.locks || typeof studio.locks !== "object" || Array.isArray(studio.locks)) studio.locks = {};
    delete studio.locks.base;
    delete studio.locks.workflow;
    delete studio.locks.loras;
    studio.workflow = "";
    var activeFamily = next === "自动" ? "" : next;
    if (activeFamily) {
      var matching = baseRows().filter(function (row) {
        return modelFamily(row.family).toLowerCase() === activeFamily;
      });
      if (!studio.base || !matching.some(function (row) { return baseName(row) === studio.base; })) {
        studio.base = matching.length ? baseName(matching[0]) : "";
      }
      studio.loras = [];
    } else {
      var available = baseOptions();
      if (!studio.base || !available.includes(studio.base)) studio.base = available[0] || "";
      var allowed = styleOptions();
      studio.loras = loraList().filter(function (lora) { return allowed.includes(lora.name); });
    }
    runAuto();
    syncDiscrete();
  }

  function applyBaseModeChoice(value) {
    var next = BASE_MODE_OPTIONS.some(function (option) { return option.value === value; })
      ? value
      : "自动";
    var studio = S();
    var u = U();
    if (typeof u.setBaseMode === "function") {
      try {
        var changed = u.setBaseMode(next);
        if (changed === false) {
          toast("无法切换底模选择方式");
          return;
        }
      } catch (error) {
        toast(error && error.message ? error.message : "切换底模选择方式失败");
        return;
      }
    }
    var c2 = ensureState();
    c2.baseMode = next;
    if (!studio.locks || typeof studio.locks !== "object" || Array.isArray(studio.locks)) studio.locks = {};
    if (next === "手动") {
      studio.locks.base = true;
      if (studio.mode === "自动") studio.mode = "半自动";
      var activeFamily = selectedFamily();
      if (activeFamily) {
        var familyBases = baseRows().filter(function (row) {
          return modelFamily(row.family).toLowerCase() === activeFamily;
        });
        if (!studio.base || !familyBases.some(function (row) { return baseName(row) === studio.base; })) {
          studio.base = familyBases.length ? baseName(familyBases[0]) : "";
        }
      }
    } else {
      delete studio.locks.base;
      var family = selectedFamily();
      if (family) {
        delete studio.locks.workflow;
        delete studio.locks.loras;
        studio.workflow = "";
        studio.loras = [];
        var matches = baseRows().filter(function (row) {
          return modelFamily(row.family).toLowerCase() === family;
        });
        if (!studio.base || !matches.some(function (row) { return baseName(row) === studio.base; })) {
          studio.base = matches.length ? baseName(matches[0]) : "";
        }
      }
    }
    runAuto();
    syncDiscrete();
  }

  function ensureManualModeForLora() {
    var studio = S();
    var c2 = ensureState();
    if (!selectedFamily() || c2.baseMode === "手动") return;
    c2.baseMode = "手动";
    if (!studio.locks || typeof studio.locks !== "object" || Array.isArray(studio.locks)) studio.locks = {};
    studio.locks.base = true;
    if (studio.mode === "自动") studio.mode = "半自动";
  }

  function applyBaseChoice(next, explicit, baseId) {
    var studio = S();
    var u = U();
    var row = baseId ? baseRowFor(baseId) : baseRowFor(next);
    var targetName = row ? row.name : next;
    if (!targetName || (!row && !baseOptions().includes(targetName))) return;
    var activeFamily = selectedFamily();
    if (activeFamily && row && modelFamily(row.family).toLowerCase() !== activeFamily) {
      toast("所选底模不属于当前系列，请切换到对应系列或 AI 自动");
      return;
    }
    if (row && row.selectable === false) {
      toast(row.reason || "当前底模存在冲突，不能安全切换");
      return;
    }
    if (explicit && studio.mode === "自动") studio.mode = "半自动";
    if (typeof u.changeBase === "function") {
      try {
        var changed = u.changeBase(row && row.id ? row.id : targetName);
        if (changed === false) {
          toast("无法切换到所选底模");
          return;
        }
      } catch (error) {
        toast(error && error.message ? error.message : "切换底模失败");
        return;
      }
    }
    studio.base = targetName;
    ensureState().baseMode = "手动";
    var allowed = styleOptionsFor(targetName);
    if (!studio.locks || !studio.locks.loras) {
      studio.loras = loraList().filter(function (lora) {
        return allowed.includes(lora.name);
      });
    }
    if (studio.workflow) {
      var currentProfile = profileFor(studio.workflow, row && row.id || resolveBaseId(targetName));
      var currentRow = workflowOptions().find(function (item) { return item.id === String(studio.workflow); });
      if (!currentProfile || !currentRow || currentRow.selectable === false) {
        studio.workflow = "";
      }
    }
    if (explicit) markManual("base");
    runAuto();
    syncDiscrete();
  }

  function applyWorkflowChoice(next, baseId) {
    if (!next) return;
    var studio = S();
    var u = U();
    var currentBase = baseName(studio.base);
    var currentBaseId = resolveBaseId(currentBase);
    var requestedBaseId = String(baseId == null ? "" : baseId).trim();
    if (requestedBaseId && currentBaseId && requestedBaseId !== currentBaseId) {
      toast("所选工作流不属于当前底模，已拒绝跨底模绑定");
      return;
    }
    var activeFamily = selectedFamily();
    var rows = workflowOptions();
    var row = rows.find(function (item) {
      return String(item.id) === String(next)
        && (!requestedBaseId || String(item.baseId || "") === requestedBaseId);
    }) || null;
    if (activeFamily && row && modelFamily(row.family).toLowerCase() !== activeFamily) {
      toast("所选工作流不属于当前系列，已拒绝跨系列绑定");
      return;
    }
    if (row && row.selectable === false) {
      toast(row.reason || (row.status === "待适配" ? "请先通过换底模试算，再选用该工作流" : "该工作流存在冲突，不能选用"));
      return;
    }
    if (row && currentBase && row.baseName && String(row.baseName) !== currentBase) {
      toast("所选工作流不属于当前底模，已拒绝跨底模绑定");
      return;
    }
    if (row && currentBaseId && row.baseId && String(row.baseId) !== currentBaseId) {
      toast("所选工作流不属于当前底模，已拒绝跨底模绑定");
      return;
    }
    var previousWorkflow = studio.workflow || "";
    studio.workflow = next;
    if (typeof u.selectWorkflow === "function") {
      try {
        var selected = u.selectWorkflow(next, row && row.baseId || requestedBaseId || currentBaseId);
        if (selected === false) {
          studio.workflow = previousWorkflow;
          return;
        }
      } catch (error) {
        studio.workflow = previousWorkflow;
        toast(error && error.message ? error.message : "切换工作流失败");
        return;
      }
    }
    ensureState().baseMode = "手动";
    markManual("workflow");
    runAuto();
    syncDiscrete();
  }

  function chooseBaseById(baseId) {
    var row = baseRowFor(baseId);
    if (!row) return;
    applyBaseChoice(row.name, true, row.id);
  }

  async function runPreflight(target) {
    var workflow = String(target && target.dataset.workflow || "");
    var baseId = String(target && target.dataset.baseId || "");
    var sourceBaseId = String(target && target.dataset.sourceBaseId || "");
    if (!workflow || !baseId || state.preflighting) return;
    var key = workflow + "\0" + baseId + "\0" + sourceBaseId;
    var helper = U();
    state.preflighting = key;
    state.lastPreflightKey = key;
    state.openDetails.model = true;
    updateModelParts();
    var result;
    if (typeof helper.preflightAdaptation !== "function") {
      result = { ok: false, error: "真实检查接口尚未就绪" };
    } else {
      try {
        result = await helper.preflightAdaptation({
          workflow: workflow,
          baseId: baseId,
          sourceBaseId: sourceBaseId
        });
      } catch (error) {
        result = { ok: false, error: String(error && error.message || "换底模试算失败") };
      }
    }
    if (!result || typeof result !== "object") {
      result = { ok: false, error: "检查接口未返回有效结果" };
    }
    state.preflighting = "";
    state.preflightResults[key] = { workflow: workflow, baseId: baseId, result: result };
    state.lastPreflightKey = key;
    updateModelParts();
    if (result.ok) toast(result.reason || "换底模试算通过");
    else toast("换底模试算未通过：" + (result.error || "无法安全适配"));
  }

  async function runCheck() {
    if (state.checking) return;
    if (typeof U().check !== "function") {
      toast("提示强化接口尚未就绪");
      return;
    }
    state.checking = true;
    var button = root && root.querySelector('[data-ct-action="check"]');
    if (button) {
      button.disabled = true;
      var label = button.querySelector("span");
      if (label) label.textContent = "优化中";
    }
    try {
      await U().check();
    } catch (error) {
      toast(error && error.message ? error.message : "提示强化失败");
    } finally {
      state.checking = false;
      if (button) {
        button.disabled = false;
        var restore = button.querySelector("span");
        if (restore) restore.textContent = "预览优化";
      }
      refreshLive();
    }
  }

  function onClick(event) {
    var target = event.target && event.target.closest
      ? event.target.closest("[data-ct-action]")
      : null;
    if (!target || !root || !root.contains(target) || target.disabled) return;
    var action = target.dataset.ctAction;
    event.stopPropagation();
    if (action === "toggle-enhance") {
      state.menuOpen = !state.menuOpen;
      var menu = root.querySelector("#ctEnhanceMenu");
      target.classList.toggle("is-active", state.menuOpen);
      target.setAttribute("aria-expanded", state.menuOpen ? "true" : "false");
      if (menu) menu.hidden = !state.menuOpen;
      if (state.menuOpen) {
        window.requestAnimationFrame(function () {
          var first = menu && menu.querySelector("button:not(:disabled)");
          if (first) first.focus({ preventScroll: true });
        });
      }
      return;
    }
    if (action === "check") {
      runCheck();
      return;
    }
    if (action === "open-ref") {
      openPanel("reference");
      return;
    }
    if (action === "open-flows") {
      openPanel("flows");
      return;
    }
    // 空状态引导：没有模型时给出显式入口，而不是只说"没有可用底模"。
    if (action === "open-resources") {
      openModelDirectories();
      return;
    }
    if (action === "clear-model-filter") {
      clearModelFilters();
      render();
      return;
    }
    if (action === "open-iterate") {
      openPanel("iterate");
      return;
    }
    if (action === "set-family") {
      applyFamilyChoice(target.dataset.value);
      return;
    }
    if (action === "set-base-mode") {
      applyBaseModeChoice(target.dataset.value);
      return;
    }
    if (action === "choose-base") {
      chooseBaseById(target.dataset.baseId);
      return;
    }
    if (action === "choose-workflow") {
      applyWorkflowChoice(target.dataset.workflow, target.dataset.baseId);
      return;
    }
    if (action === "preflight-adapt") {
      runPreflight(target);
      return;
    }
    if (action === "clear-ref") {
      syncDiscrete(function () {
        S().ref = "";
        S().refInfo = null;
        runAuto();
      });
      toast("已取消参考图");
      return;
    }
    if (action === "clear-override") {
      syncDiscrete(function () {
        ensureState().override = "";
        delete S().locks.text;
        runAuto();
      });
      return;
    }
    if (action === "set-enhance") {
      var mode = target.dataset.value;
      if (!ENHANCES.includes(mode)) return;
      syncDiscrete(function () {
        ensureState().enhance = mode;
        runAuto();
      });
      return;
    }
    if (action === "toggle-tag") {
      var tag = String(target.dataset.tag || "");
      if (!tag) return;
      syncDiscrete(function () {
        var c2 = ensureState();
        var index = c2.tags.indexOf(tag);
        if (index >= 0) c2.tags.splice(index, 1);
        else c2.tags.push(tag);
        runAuto();
      });
      return;
    }
    if (action === "clear-tags") {
      syncDiscrete(function () {
        ensureState().tags = [];
        runAuto();
      });
      return;
    }
    if (action === "use-purpose") {
      var ratio = target.dataset.ratio;
      var rawMp = target.dataset.mp;
      if (!RATIOS.includes(ratio)) return;
      var mp = number(rawMp, "自动");
      syncDiscrete(function () {
        var c2 = ensureState();
        c2.ratio = ratio;
        c2.mp = MPS.includes(mp) ? mp : "自动";
        S().locks.size = false;
        runAuto();
      });
      return;
    }
    if (action === "set-strategy") {
      var key = target.dataset.key;
      var value = target.dataset.value;
      if (!["speed", "accel", "quality", "budget"].includes(key)) return;
      syncDiscrete(function () {
        var c2 = ensureState();
        if (key === "budget") c2.budget = Math.round(clamp(value, 1, 4, 1));
        else if (key === "accel") c2.accel = ACCELS.includes(value) ? value : "自动";
        else c2[key] = String(value);
        runAuto();
      });
      return;
    }
    if (action === "toggle-lock") {
      var lockKey = target.dataset.key;
      if (!LOCK_LABELS[lockKey]) return;
      if (lockKey === "size" && ensureState().ratio !== "自定义") return;
      syncDiscrete(function () {
        var studio = S();
        ensureState();
        studio.locks[lockKey] = !studio.locks[lockKey];
        runAuto();
      });
      return;
    }
    if (action === "add-lora") {
      var select = root.querySelector('[data-ct-focus="lora-add"]');
      var name = select ? select.value : "";
      if (!name || !styleOptions().includes(name)) return;
      syncDiscrete(function () {
        var studio = S();
        ensureManualModeForLora();
        if (!Array.isArray(studio.loras)) studio.loras = [];
        if (!studio.loras.some(function (lora) { return lora.name === name; })) {
          studio.loras.push({ name: name, weight: 0.65 });
        }
        markManual("loras");
        runAuto();
      });
      return;
    }
    if (action === "remove-lora") {
      var removeIndex = number(target.dataset.index, -1);
      syncDiscrete(function () {
        var loras = S().loras;
        if (!Array.isArray(loras) || removeIndex < 0 || removeIndex >= loras.length) return;
        loras.splice(removeIndex, 1);
        markManual("loras");
        runAuto();
      });
      return;
    }
    if (action === "random-seed") {
      syncDiscrete(function () {
        S().seed = randomSeed();
        markManual("seed");
      });
      return;
    }
    if (action === "set-count") {
      var nextCount = Math.round(clamp(target.dataset.value, 1, 4, 1));
      syncDiscrete(function () {
        S().count = nextCount;
        markManual("count");
      });
    }
  }

  function onInput(event) {
    var target = event.target;
    if (!target || !root || !root.contains(target)) return;
    if (target.matches("[data-ct-model-search]")) {
      event.stopPropagation();
      state.modelSearch = String(target.value || "");
      updateModelParts();
      return;
    }
    if (target.matches("[data-ct-workflow-search]")) {
      event.stopPropagation();
      state.workflowSearch = String(target.value || "");
      updateModelParts();
      return;
    }
    if (target.matches("[data-ct-lora-search]")) {
      event.stopPropagation();
      state.loraSearch = String(target.value || "");
      updateModelParts();
      return;
    }
    if (target.id === "prompt") {
      event.stopPropagation();
      handlePromptInput(target);
      return;
    }
    if (target.matches("[data-ct-steps]")) {
      event.stopPropagation();
      var steps = Math.round(clamp(target.value, 1, 150, 24));
      S().steps = steps;
      markManual("steps");
      saveOnly();
      setText("[data-ct-steps-output]", steps == null ? "不可用" : String(steps));
      var studio = S();
      var seed = String(studio.seed == null ? "" : studio.seed);
      var count = Math.round(clamp(studio.count, 1, 4, 1));
      setText('[data-ct-summary="manual"]', manualSummary(steps, count, seed, readPlan(false)));
      setText('[data-ct-summary="advanced"]', advancedSummary());
      return;
    }
    if (target.matches("[data-ct-size]")) {
      event.stopPropagation();
      var value = number(target.value, NaN);
      if (!Number.isFinite(value)) return;
      value = Math.round(clamp(value, 256, 4096, 1024));
      S()[target.dataset.ctSize] = value;
      S().locks.size = true;
      saveOnly();
      return;
    }
    if (target.matches("[data-ct-lora-number]")) {
      event.stopPropagation();
      var numberIndex = number(target.dataset.ctLora, -1);
      var numericLoras = S().loras;
      if (!Array.isArray(numericLoras) || !numericLoras[numberIndex]) return;
      var rawWeight = String(target.value == null ? "" : target.value).trim();
      if (!rawWeight || rawWeight === "-" || rawWeight === "+" || rawWeight === "." || rawWeight === "-.") return;
      var typedWeight = Number(rawWeight);
      if (!Number.isFinite(typedWeight) || typedWeight < LORA_WEIGHT_MIN || typedWeight > LORA_WEIGHT_MAX) return;
      var normalizedWeight = Object.is(typedWeight, -0) ? 0 : typedWeight;
      ensureManualModeForLora();
      numericLoras[numberIndex].weight = normalizedWeight;
      markManual("loras");
      saveOnly();
      paintLoraWeight(numberIndex, normalizedWeight, false);
      return;
    }
    if (target.matches("[data-ct-lora]")) {
      event.stopPropagation();
      var index = number(target.dataset.ctLora, -1);
      var loras = S().loras;
      if (!Array.isArray(loras) || !loras[index]) return;
      ensureManualModeForLora();
      loras[index].weight = loraWeightValue(target.value);
      markManual("loras");
      saveOnly();
      paintLoraWeight(index, loras[index].weight, true);
      return;
    }
    if (target.matches("[data-ct-seed]")) {
      event.stopPropagation();
      S().seed = target.value.trim();
      if (S().seed) markManual("seed");
      saveOnly();
      var manualSeed = S().seed;
      var stepsValue = Math.round(clamp(S().steps, 1, 150, 24));
      var countValue = Math.round(clamp(S().count, 1, 4, 1));
      setText('[data-ct-summary="manual"]', manualSummary(S().steps == null ? null : stepsValue, countValue, manualSeed, readPlan(false)));
      setText('[data-ct-summary="advanced"]', advancedSummary());
    }
  }

  function onChange(event) {
    var target = event.target;
    if (!target || !root || !root.contains(target)) return;
    if (target.matches("[data-ct-model-status]")) {
      event.stopPropagation();
      state.modelStatus = CATALOG_STATUSES.includes(target.value) ? target.value : "";
      updateModelParts();
      return;
    }
    if (target.matches("[data-ct-workflow-status]")) {
      event.stopPropagation();
      state.workflowStatus = CATALOG_STATUSES.includes(target.value) ? target.value : "";
      updateModelParts();
      return;
    }
    if (target.matches("[data-ct-lora-filter]")) {
      event.stopPropagation();
      state.loraFilter = ["all", "compatible", "conflict", "tested", "untested"].includes(target.value)
        ? target.value : "all";
      updateModelParts();
      return;
    }
    var change = target.dataset.ctChange;
    if (change === "ratio") {
      event.stopPropagation();
      syncDiscrete(function () {
        var c2 = ensureState();
        c2.ratio = RATIOS.includes(target.value) ? target.value : "自动";
        S().locks.size = c2.ratio === "自定义";
        runAuto();
      });
      return;
    }
    if (change === "mp") {
      event.stopPropagation();
      syncDiscrete(function () {
        var c2 = ensureState();
        var raw = target.value;
        var parsed = raw === "自动" ? "自动" : number(raw, "自动");
        c2.mp = MPS.includes(parsed) ? parsed : "自动";
        runAuto();
      });
      return;
    }
    if (change === "base") {
      event.stopPropagation();
      applyBaseChoice(target.value, true);
      return;
    }
    if (change === "workflow") {
      event.stopPropagation();
      applyWorkflowChoice(target.value, resolveBaseId(S().base));
      return;
    }
    if (target.matches("[data-ct-steps]")) {
      event.stopPropagation();
      target.value = clamp(target.value, 1, 150, 24);
      S().steps = Math.round(number(target.value, 24));
      markManual("steps");
      runAuto();
      syncDiscrete();
      return;
    }
    if (target.matches("[data-ct-size]")) {
      event.stopPropagation();
      var sizeValue = Math.round(clamp(target.value, 256, 4096, 1024));
      target.value = sizeValue;
      S()[target.dataset.ctSize] = sizeValue;
      S().locks.size = true;
      runAuto();
      syncDiscrete();
      return;
    }
    if (target.matches("[data-ct-lora-number]")) {
      event.stopPropagation();
      var numberIndex = number(target.dataset.ctLora, -1);
      var numberLoras = S().loras;
      if (!Array.isArray(numberLoras) || !numberLoras[numberIndex]) return;
      var fallbackWeight = loraWeightValue(numberLoras[numberIndex].weight);
      var nextWeight = loraWeightValue(target.value, fallbackWeight);
      target.value = String(nextWeight);
      ensureManualModeForLora();
      numberLoras[numberIndex].weight = nextWeight;
      markManual("loras");
      paintLoraWeight(numberIndex, nextWeight, false);
      runAuto();
      syncDiscrete();
      return;
    }
    if (target.matches("[data-ct-lora]")) {
      event.stopPropagation();
      var rangeIndex = number(target.dataset.ctLora, -1);
      var rangeLoras = S().loras;
      if (!Array.isArray(rangeLoras) || !rangeLoras[rangeIndex]) return;
      var rangeWeight = loraWeightValue(target.value);
      ensureManualModeForLora();
      rangeLoras[rangeIndex].weight = rangeWeight;
      markManual("loras");
      paintLoraWeight(rangeIndex, rangeWeight, true);
      runAuto();
      syncDiscrete();
      return;
    }
    if (target.matches("[data-ct-seed]")) {
      event.stopPropagation();
      S().seed = target.value.trim();
      if (S().seed) markManual("seed");
      runAuto();
      syncDiscrete();
      return;
    }
    if (target.id === "prompt") {
      event.stopPropagation();
      handlePromptInput(target);
    }
  }

  function onKeyDown(event) {
    if (!state.menuOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      state.menuOpen = false;
      var menu = root && root.querySelector("#ctEnhanceMenu");
      var toggle = root && root.querySelector('[data-ct-action="toggle-enhance"]');
      if (menu) menu.hidden = true;
      if (toggle) {
        toggle.classList.remove("is-active");
        toggle.setAttribute("aria-expanded", "false");
        toggle.focus({ preventScroll: true });
      }
    }
  }

  function onToggle(event) {
    var target = event.target;
    if (!target || !target.matches || !target.matches("details[data-ct-details]")) return;
    var key = target.dataset.ctDetails;
    if (key) state.openDetails[key] = target.open;
  }

  function onCompositionStart(event) {
    if (event.target && event.target.id === "prompt") {
      state.composing = true;
      event.stopPropagation();
    }
  }

  function onCompositionEnd(event) {
    if (event.target && event.target.id === "prompt") {
      state.composing = false;
      event.stopPropagation();
      handlePromptInput(event.target);
    }
  }

  function init() {
    root = document.getElementById("thread");
    if (!root || root.dataset.ctBound === "1") return false;
    root.dataset.ctBound = "1";
    root.addEventListener("click", onClick);
    root.addEventListener("input", onInput);
    root.addEventListener("change", onChange);
    root.addEventListener("keydown", onKeyDown);
    root.addEventListener("toggle", onToggle, true);
    root.addEventListener("compositionstart", onCompositionStart, true);
    root.addEventListener("compositionend", onCompositionEnd, true);
    return true;
  }

  window.C2Controls = {
    init: init,
    render: render,
    refreshLive: refreshLive,
    // 仅供测试读取内部真实实现（计划标签 / 渲染），不用替身。
    __test: {
      normalizePlan: normalizePlan,
      readPlan: readPlan,
      techSummary: techSummary,
      renderPlanLabel: renderPlanLabel,
      render: render
    },
    openEnhance: function (open) {
      state.menuOpen = open !== false;
      root = root || document.getElementById("thread");
      var menu = root && root.querySelector("#ctEnhanceMenu");
      var toggle = root && root.querySelector('[data-ct-action="toggle-enhance"]');
      if (menu) menu.hidden = !state.menuOpen;
      if (toggle) {
        toggle.classList.toggle("is-active", state.menuOpen);
        toggle.setAttribute("aria-expanded", state.menuOpen ? "true" : "false");
      }
    }
  };
})();
