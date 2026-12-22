(function (root) {
  "use strict";

  var RATIOS = ["自动", "1:1", "3:2", "2:3", "16:9", "9:16", "4:3", "3:4", "自定义"];
  var MP_VALUES = [0.5, 1, 2, 4];
  var SPEEDS = ["自动", "快速预览", "标准", "精细"];
  var ACCELS = ["自动", "原生", "加速"];
  var FAMILY = /^[a-z][a-z0-9_-]{0,63}$/i;
  var AUTO_DIMENSIONS = {
    "1:1": [1024, 1024],
    "3:2": [1344, 896],
    "2:3": [816, 1224],
    "16:9": [1408, 792],
    "9:16": [720, 1280],
    "4:3": [1024, 768],
    "3:4": [768, 1024]
  };
  var RATIO_NUMBERS = {
    "1:1": [1, 1],
    "3:2": [3, 2],
    "2:3": [2, 3],
    "16:9": [16, 9],
    "9:16": [9, 16],
    "4:3": [4, 3],
    "3:4": [3, 4]
  };
  var BAD_ACCELERATION = /(?:未核实|不明确|不可用|不兼容|重复|未知|冲突)/;

  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function cleanText(value, max) {
    if (typeof value !== "string") return "";
    var text = value.trim();
    if (!text || text.length > max || /[\u0000-\u001f\u007f-\u009f]/.test(text)) return "";
    return text;
  }

  function numericValue(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) {
      var parsed = Number(value.trim());
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  function finiteInteger(value, min, max) {
    var number = numericValue(value);
    if (number === null || !Number.isInteger(number) || number < min || number > max) return null;
    return Object.is(number, -0) ? 0 : number;
  }

  function normalizedMultiple(value) {
    var number = numericValue(value);
    if (number === null || number < 1 || number > 2048) return 8;
    return Math.max(8, Math.round(number));
  }

  function normalizeRatio(value) {
    return RATIOS.indexOf(value) >= 0 ? value : "自动";
  }

  function normalizeMp(value) {
    var number = numericValue(value);
    if (number !== null && MP_VALUES.indexOf(number) >= 0) return number;
    return "自动";
  }

  function normalizeSpeed(value) {
    return SPEEDS.indexOf(value) >= 0 ? value : "自动";
  }

  function normalizeAccel(value) {
    return ACCELS.indexOf(value) >= 0 ? value : "自动";
  }

  function normalizeLocks(value) {
    if (!isRecord(value)) return { base: false, steps: false, size: false };
    return {
      base: value.base === true,
      steps: value.steps === true,
      size: value.size === true
    };
  }

  function inferRatio(prompt) {
    var text = String(prompt || "").split(/[；;]/).reverse().find(function (part) {
      return /头像|方图|正方|手机|竖屏|桌面|横屏|横版|宽银幕|海报|立幅|竖版|竖构图|人像|肖像|\d+:\d+/.test(part);
    }) || "";
    if (/横版|3:2/.test(text)) return "3:2";
    if (/头像|1:1|方图|正方/.test(text)) return "1:1";
    if (/手机|竖屏|9:16/.test(text)) return "9:16";
    if (/桌面|横屏|宽银幕|16:9/.test(text)) return "16:9";
    if (/4:3/.test(text)) return "4:3";
    if (/3:4/.test(text)) return "3:4";
    if (/海报|2:3/.test(text)) return "2:3";
    if (/人像|肖像|立幅|竖版|竖构图/.test(text)) return "2:3";
    return "3:2";
  }

  function clampToGrid(value, multiple) {
    var number = numericValue(value);
    if (number === null) return null;
    var step = normalizedMultiple(multiple);
    var minimum = Math.ceil(256 / step) * step;
    var maximum = Math.floor(4096 / step) * step;
    if (maximum < minimum) return null;
    var clamped = Math.min(4096, Math.max(256, Math.round(number)));
    var aligned = Math.round(clamped / step) * step;
    return Math.min(maximum, Math.max(minimum, aligned));
  }

  function computedDimensions(ratioName, megapixels, multiple) {
    var numbers = RATIO_NUMBERS[ratioName] || RATIO_NUMBERS["3:2"];
    var step = normalizedMultiple(multiple);
    var aspect = numbers[0] / numbers[1];
    var area = megapixels * 1000000;
    var minimum = Math.ceil(256 / step) * step;
    var maximum = Math.floor(4096 / step) * step;
    if (maximum < minimum) return null;
    var idealWidth = Math.sqrt(area * aspect);
    var idealHeight = Math.sqrt(area / aspect);
    var best = null;
    var cost = Infinity;
    for (var widthIndex = -8; widthIndex <= 8; widthIndex += 1) {
      for (var heightIndex = -8; heightIndex <= 8; heightIndex += 1) {
        var width = step * (Math.round(idealWidth / step) + widthIndex);
        var height = step * (Math.round(idealHeight / step) + heightIndex);
        if (width < minimum || height < minimum || width > maximum || height > maximum) continue;
        var ratioError = Math.log((width / height) / aspect);
        var areaError = Math.log((width * height) / area);
        var score = 3 * ratioError * ratioError + areaError * areaError;
        if (score < cost) {
          best = [width, height];
          cost = score;
        }
      }
    }
    return best;
  }

  function dimensions(ratio, mp, multiple) {
    var normalizedRatio = normalizeRatio(ratio);
    var normalizedMp = normalizeMp(mp);
    var step = normalizedMultiple(multiple);
    if (normalizedRatio === "自定义") {
      return { ratio: "自定义", mp: normalizedMp, width: null, height: null, multiple: step };
    }
    var actualRatio = normalizedRatio === "自动" ? "3:2" : normalizedRatio;
    var size = null;
    if (normalizedMp === "自动") {
      var preset = AUTO_DIMENSIONS[actualRatio] || AUTO_DIMENSIONS["3:2"];
      if (step === 8) {
        size = [preset[0], preset[1]];
      } else {
        size = computedDimensions(actualRatio, (preset[0] * preset[1]) / 1000000, step);
      }
    } else {
      size = computedDimensions(actualRatio, normalizedMp, step);
    }
    return {
      ratio: actualRatio,
      mp: normalizedMp,
      width: size ? size[0] : null,
      height: size ? size[1] : null,
      multiple: step
    };
  }

  function normalizeParameter(value, withMultiple) {
    var record = isRecord(value) ? value : {};
    var result = { supported: record.supported === true };
    if (withMultiple) result.multiple = normalizedMultiple(record.multiple);
    return result;
  }

  function profileMultiple(profile) {
    var widthMultiple = profile.parameters.width.multiple;
    var heightMultiple = profile.parameters.height.multiple;
    return normalizedMultiple(widthMultiple !== 8 ? widthMultiple : heightMultiple);
  }

  function normalizeProfile(value) {
    if (!isRecord(value)) return null;
    var id = cleanText(value.id, 200);
    var baseId = cleanText(value.baseId, 128);
    var family = cleanText(value.family, 64);
    if (!id || !baseId || !family) return null;
    var parameters = isRecord(value.parameters) ? value.parameters : {};
    var acceleration = cleanText(value.acceleration, 160);
    var accelerated = value.accelerated === true;
    if (!acceleration) acceleration = accelerated ? "加速" : "原生";
    return {
      id: id,
      hash: cleanText(value.hash, 128),
      baseId: baseId,
      baseName: cleanText(value.baseName, 512),
      family: family,
      width: finiteInteger(value.width, 1, 16384),
      height: finiteInteger(value.height, 1, 16384),
      steps: finiteInteger(value.steps, 1, 10000),
      accelerated: accelerated,
      acceleration: acceleration,
      parameters: {
        width: normalizeParameter(parameters.width, true),
        height: normalizeParameter(parameters.height, true),
        steps: normalizeParameter(parameters.steps, false)
      }
    };
  }

  function modelIndex(models) {
    if (!Array.isArray(models)) return null;
    var byId = new Map();
    var invalid = new Set();
    for (var index = 0; index < models.length; index += 1) {
      var model = models[index];
      if (!isRecord(model)) continue;
      var id = cleanText(model.id, 128);
      if (!id || invalid.has(id)) continue;
      var row = {
        name: cleanText(model.name, 512),
        kind: cleanText(model.kind, 16),
        family: cleanText(model.family, 64),
        role: cleanText(isRecord(model.knowledge) && typeof model.knowledge.role === "string"
          ? model.knowledge.role
          : (typeof model.role === "string" ? model.role : ""), 120),
        available: model.available === true
      };
      var prior = byId.get(id);
      if (!prior) {
        byId.set(id, row);
      } else if (prior.name !== row.name || prior.kind !== row.kind || prior.family !== row.family || prior.available !== row.available) {
        invalid.add(id);
        byId.delete(id);
      }
    }
    return { byId: byId, invalid: invalid };
  }

  function modelAllows(profile, index) {
    if (!index) return true;
    if (index.invalid.has(profile.baseId)) return false;
    var model = index.byId.get(profile.baseId);
    if (!model || model.kind !== "base" || model.available !== true || model.family !== profile.family) return false;
    if (isUpscaler(model)) return false;
    return true;
  }

  function isUpscaler(model) {
    if (!isRecord(model)) return false;
    var family = typeof model.family === "string" ? model.family.toLowerCase() : "";
    if (family === "seedvr2") return true;
    var role = typeof model.role === "string"
      ? model.role
      : (isRecord(model.knowledge) && typeof model.knowledge.role === "string" ? model.knowledge.role : "");
    if (/upscal|放大|seedvr/i.test(role)) return true;
    var name = typeof model.name === "string" ? model.name.replace(/\\/g, "/") : "";
    return /seed[\s_.-]*vr[\s_.-]*2(?!\d)/i.test(name);
  }

  function isSafeProfile(profile) {
    if (profile.accelerated) {
      return (/^(?:原生|内置|专属)/.test(profile.acceleration)
        || /^已出图的固定组合 · \d+ 步$/.test(profile.acceleration))
        && !BAD_ACCELERATION.test(profile.acceleration);
    }
    return profile.acceleration === "原生";
  }

  function isIntrinsicTurbo(profile) {
    return profile.accelerated === true && /^原生/.test(profile.acceleration) && !BAD_ACCELERATION.test(profile.acceleration);
  }

  function lockedStepValue(input, locks) {
    if (!locks.steps) return null;
    return finiteInteger(input.steps, 1, 200);
  }

  function satisfiesLocks(profile, locks, input, requestedBaseId, lockedSteps) {
    if (locks.base && requestedBaseId && profile.baseId !== requestedBaseId) return false;
    if (lockedSteps !== null) {
      if (profile.accelerated && profile.steps !== null && profile.steps !== lockedSteps) return false;
      var stepsWritable = profile.parameters.steps.supported;
      if (!stepsWritable && profile.steps !== lockedSteps) return false;
    }
    if (locks.size) {
      var multiple = profileMultiple(profile);
      var width = clampToGrid(input.width, multiple);
      var height = clampToGrid(input.height, multiple);
      if (width !== null && !profile.parameters.width.supported && profile.width !== width) return false;
      if (height !== null && !profile.parameters.height.supported && profile.height !== height) return false;
    }
    return true;
  }

  function emptyResolution(reason, baseId) {
    return {
      workflow: null,
      baseId: baseId || null,
      family: "",
      width: null,
      height: null,
      steps: null,
      accelerated: false,
      acceleration: "原生",
      reason: reason,
      params: {}
    };
  }

  function firstByBase(profiles) {
    var seen = new Set();
    var output = [];
    profiles.forEach(function (profile) {
      if (seen.has(profile.baseId)) return;
      seen.add(profile.baseId);
      output.push(profile.baseId);
    });
    return output;
  }

  function resolve(input) {
    var args = isRecord(input) ? input : {};
    var modelLookup = modelIndex(args.models);
    var rawFamily = cleanText(args.family, 64);
    var requestedFamily = rawFamily.toLowerCase();
    if (rawFamily && (!FAMILY.test(rawFamily) || requestedFamily === "unknown")) {
      return emptyResolution("系列参数无效", null);
    }
    if (requestedFamily === "seedvr2") {
      return emptyResolution("SeedVR2 属于独立放大阶段，不参与生图", null);
    }
    var allProfiles = (Array.isArray(args.profiles) ? args.profiles : [])
      .map(normalizeProfile)
      .filter(Boolean)
      .filter(function (profile) { return modelAllows(profile, modelLookup); })
      .filter(function (profile) {
        if (profile.family.toLowerCase() === "seedvr2") return false;
        return !requestedFamily || profile.family.toLowerCase() === requestedFamily;
      });
    var profiles = allProfiles.filter(isSafeProfile);
    if (!profiles.length) {
      return emptyResolution(requestedFamily
        ? "当前系列没有可用且已验证的安全工作流"
        : "没有可用且已验证的安全工作流", null);
    }

    var lab = args.lab !== false;
    var ratio = normalizeRatio(args.ratio);
    var mp = normalizeMp(args.mp);
    var speed = normalizeSpeed(args.speed);
    var accel = normalizeAccel(args.accel);
    var locks = normalizeLocks(args.locks);
    var requestedBaseId = cleanText(args.baseId, 128);
    var explicitWorkflow = cleanText(args.workflow, 200);
    var lockedSteps = lockedStepValue(args, locks);
    var notes = [];

    var explicit = null;
    if (explicitWorkflow) {
      var explicitMatches = allProfiles.filter(function (profile) {
        return profile.id === explicitWorkflow
          && (!requestedBaseId || profile.baseId === requestedBaseId);
      });
      if (explicitMatches.length > 1) {
        return emptyResolution(
          requestedBaseId
            ? "同一工作流在当前底模下存在多个配置，不能安全绑定"
            : "同一工作流对应多个底模配置，必须明确指定底模",
          requestedBaseId || null
        );
      } else {
        var rawExplicit = explicitMatches[0] || null;
        var safeExplicit = rawExplicit && isSafeProfile(rawExplicit) ? rawExplicit : null;
        if (safeExplicit && satisfiesLocks(safeExplicit, locks, args, requestedBaseId, lockedSteps)) {
          explicit = safeExplicit;
        } else if (rawExplicit && !safeExplicit) {
          notes.push("显式工作流含未核实或冲突的加速配置，未采用");
        } else if (explicitWorkflow) {
          notes.push("显式工作流不可用或与锁定条件不兼容");
        }
      }
    }

    var compatible = profiles.filter(function (profile) {
      return satisfiesLocks(profile, locks, args, requestedBaseId, lockedSteps);
    });

    var selected = null;
    var baseId = null;
    var fallbackNative = false;
    if (explicit) {
      selected = explicit;
      baseId = selected.baseId;
    } else {
      var availableBaseIds = firstByBase(compatible);
      if (requestedBaseId) {
        baseId = profiles.some(function (profile) { return profile.baseId === requestedBaseId; })
          ? requestedBaseId
          : null;
      } else {
        baseId = availableBaseIds[0] || null;
      }
      if (!baseId) return emptyResolution("没有满足锁定条件的安全工作流", requestedBaseId);
      var baseProfiles = compatible.filter(function (profile) { return profile.baseId === baseId; });
      if (!baseProfiles.length) {
        return emptyResolution("当前底模没有满足条件的安全工作流", baseId);
      }

      var plainNative = baseProfiles.filter(function (profile) {
        return profile.accelerated === false && profile.acceleration === "原生";
      });
      var intrinsicTurbo = baseProfiles.filter(isIntrinsicTurbo);
      var acceleratedRoute = baseProfiles.filter(function (profile) { return profile.accelerated === true; });
      var nativeRoute = baseProfiles.filter(function (profile) {
        return (profile.accelerated === false && profile.acceleration === "原生") || isIntrinsicTurbo(profile);
      });

      if (accel === "加速") {
        if (acceleratedRoute.length) {
          selected = acceleratedRoute[0];
        } else if (nativeRoute.length) {
          selected = nativeRoute[0];
          fallbackNative = true;
        }
      } else if (accel === "原生") {
        if (plainNative.length) selected = plainNative[0];
        else if (intrinsicTurbo.length) selected = intrinsicTurbo[0];
      } else if (lab) {
        if (acceleratedRoute.length) {
          selected = acceleratedRoute[0];
        } else if (nativeRoute.length) {
          selected = nativeRoute[0];
          fallbackNative = true;
        }
      } else {
        if (plainNative.length) selected = plainNative[0];
        else if (intrinsicTurbo.length) selected = intrinsicTurbo[0];
        else if (nativeRoute.length) selected = nativeRoute[0];
        else if (acceleratedRoute.length) selected = acceleratedRoute[0];
      }
    }

    if (!selected) {
      return emptyResolution(
        accel === "原生" ? "当前底模没有可用的原生工作流" : "当前底模没有已验证的安全工作流",
        baseId
      );
    }

    var multiple = profileMultiple(selected);
    var targetWidth = null;
    var targetHeight = null;
    var dimensionReason = "";
    var ratioUsed = ratio;
    var mpUsed = mp;

    if (locks.size) {
      targetWidth = clampToGrid(args.width, multiple);
      targetHeight = clampToGrid(args.height, multiple);
      if (targetWidth !== null || targetHeight !== null) dimensionReason = "锁定尺寸";
    }

    if (targetWidth === null && targetHeight === null) {
      if (ratio === "自定义") {
        targetWidth = clampToGrid(args.width, multiple);
        targetHeight = clampToGrid(args.height, multiple);
        ratioUsed = "自定义";
        if (targetWidth !== null || targetHeight !== null) dimensionReason = "自定义尺寸";
      } else if (lab) {
        ratioUsed = ratio === "自动" ? inferRatio(args.prompt) : ratio;
        mpUsed = mp === "自动" ? 0.5 : mp;
        var labSize = dimensions(ratioUsed, mpUsed, multiple);
        targetWidth = labSize.width;
        targetHeight = labSize.height;
        dimensionReason = ratioUsed + " · " + mpUsed + "MP · " + multiple + "px";
      } else {
        var ratioExplicit = ratio !== "自动";
        var mpExplicit = mp !== "自动";
        if (ratioExplicit || mpExplicit) {
          ratioUsed = ratioExplicit ? ratio : inferRatio(args.prompt);
          mpUsed = mpExplicit ? mp : "自动";
          var mainSize = dimensions(ratioUsed, mpUsed, multiple);
          targetWidth = mainSize.width;
          targetHeight = mainSize.height;
          dimensionReason = ratioUsed + " · " + (mpUsed === "自动" ? "自动面积" : mpUsed + "MP") + " · " + multiple + "px";
        }
      }
    }

    var width = selected.width;
    var height = selected.height;
    if (selected.parameters.width.supported && targetWidth !== null) width = targetWidth;
    if (selected.parameters.height.supported && targetHeight !== null) height = targetHeight;

    var steps = selected.steps;
    var stepsReason = "";
    if (lockedSteps !== null) {
      if (selected.parameters.steps.supported || selected.steps === lockedSteps) steps = lockedSteps;
      stepsReason = "锁定 " + steps + " 步";
    } else if (selected.steps === null) {
      stepsReason = "模板未提供可确认的采样步数";
    } else if (selected.accelerated) {
      stepsReason = "加速模板保留真实 " + selected.steps + " 步";
    } else if (!selected.parameters.steps.supported) {
      stepsReason = "模板固定 " + selected.steps + " 步";
    } else if (speed === "快速预览") {
      steps = Math.max(1, Math.min(selected.steps, 12));
      stepsReason = steps === selected.steps ? "模板默认 " + steps + " 步" : "按快速预览调整为 " + steps + " 步";
    } else if (speed === "精细") {
      steps = Math.min(200, selected.steps + 8);
      stepsReason = "按精细档调整为 " + steps + " 步";
    } else {
      stepsReason = "采用模板默认 " + steps + " 步";
    }

    var params = {};
    if (selected.parameters.width.supported && width !== null) params.width = width;
    if (selected.parameters.height.supported && height !== null) params.height = height;
    if (selected.parameters.steps.supported && steps !== null) params.steps = steps;

    var reasons = [];
    if (explicit) reasons.push("按显式工作流「" + selected.id + "」执行");
    else if (fallbackNative) reasons.push("未找到该底模已验证的兼容加速工作流，回退原生工作流「" + selected.id + "」");
    else if (accel === "原生" && selected.accelerated) reasons.push("按原生设置保留 Turbo 底模模板「" + selected.id + "」");
    else if (accel === "原生") reasons.push("按原生设置选择工作流「" + selected.id + "」");
    else if (accel === "加速" && selected.accelerated) reasons.push("按同底模已验证加速工作流「" + selected.id + "」执行");
    else if (lab && selected.accelerated) reasons.push("实验室默认优先同底模加速工作流「" + selected.id + "」");
    else if (lab) reasons.push("同底模没有已验证的安全加速工作流，回退原生工作流「" + selected.id + "」");
    else if (selected.accelerated) reasons.push("采用模板默认加速工作流「" + selected.id + "」");
    else reasons.push("采用模板默认工作流「" + selected.id + "」");

    if (explicit && accel === "加速" && !selected.accelerated) reasons.push("显式工作流优先，未切换加速模板");
    if (explicit && accel === "原生" && selected.accelerated) reasons.push("显式工作流包含原生加速，保留模板");
    notes.forEach(function (note) { reasons.push(note); });
    reasons.push(selected.accelerated ? "加速：" + selected.acceleration : "加速：原生");

    if (selected.parameters.width.supported || selected.parameters.height.supported) {
      if (width !== null && height !== null) {
        if (dimensionReason) reasons.push(dimensionReason + "，实际 " + width + "×" + height);
        else reasons.push("采用模板默认尺寸 " + width + "×" + height);
      } else if ((targetWidth !== null || targetHeight !== null) && dimensionReason) {
        reasons.push("模板固定尺寸，未改写");
      } else {
        reasons.push("模板未提供可确认尺寸");
      }
    } else if (width !== null && height !== null) {
      if (targetWidth !== null || targetHeight !== null) {
        reasons.push("模板不支持改写尺寸，保留固定 " + width + "×" + height);
      } else {
        reasons.push("采用模板固定尺寸 " + width + "×" + height);
      }
    } else {
      reasons.push("模板未提供可确认尺寸");
    }
    reasons.push(stepsReason);

    return {
      workflow: selected.id,
      baseId: selected.baseId,
      family: selected.family,
      width: width,
      height: height,
      steps: steps,
      accelerated: selected.accelerated,
      acceleration: selected.acceleration,
      reason: reasons.join("；"),
      params: params
    };
  }

  function bases(profiles, models, family) {
    var lookup = modelIndex(models);
    var requestedFamily = cleanText(family, 64).toLowerCase();
    var rows = (Array.isArray(profiles) ? profiles : [])
      .map(normalizeProfile)
      .filter(Boolean)
      .filter(function (profile) { return modelAllows(profile, lookup); })
      .filter(function (profile) {
        if (profile.family.toLowerCase() === "seedvr2") return false;
        return !requestedFamily || profile.family.toLowerCase() === requestedFamily;
      })
      .filter(isSafeProfile);
    var map = new Map();
    rows.forEach(function (profile) {
      var row = map.get(profile.baseId);
      if (!row) {
        row = {
          baseId: profile.baseId,
          baseName: profile.baseName,
          family: profile.family,
          hasAccelerated: false
        };
        map.set(profile.baseId, row);
      }
      if (profile.accelerated) row.hasAccelerated = true;
    });
    return Array.from(map.values());
  }

  var Policy = {
    RATIOS: RATIOS.slice(),
    MPS: MP_VALUES.slice(),
    SPEEDS: SPEEDS.slice(),
    ACCELS: ACCELS.slice(),
    inferRatio: inferRatio,
    dimensions: dimensions,
    bases: bases,
    resolve: resolve
  };

  root.Policy = Policy;
})(typeof window !== "undefined" ? window : globalThis);
