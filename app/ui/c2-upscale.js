(function () {
  "use strict";

  var MODE_KEY = "studio22.upscale.mode";
  var MODE_VALUES = ["manual", "adopted", "best"];
  var MODE_SETTINGS = {
    manual: "关闭自动超分",
    adopted: "采用后自动超分",
    best: "最佳结果后自动超分"
  };
  var SCALES = [1.5, 2, 4];
  var SEEDVR2_ENGINE = "seedvr2-7b";
  var SEEDVR2_LABEL = "SeedVR2 7B";
  var LEGACY_LABEL = "旧版通用放大";
  var LEGACY_MODE_LABELS = { auto: "自动", faithful: "忠实", detail: "细节" };
  var CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  var POLL_DELAY = 900;
  var activeController = null;
  var infoPromise = null;
  var jobStates = Object.create(null);
  var startingTargets = Object.create(null);
  var autoSeen = Object.create(null);

  var DIALOG_HTML = ''
    + '<div class="c2u-panel">'
    + '<header class="c2u-head">'
    + '<div class="c2u-title"><span>本机超分</span><h2 id="c2uTitle">原图与衍生版本</h2></div>'
    + '<button class="c2u-close" type="button" data-c2u-focus="close">关闭</button>'
    + '</header>'
    + '<div class="c2u-layout">'
    + '<section class="c2u-stage" aria-label="原图与衍生版本预览">'
    + '<div class="c2u-stage-bar">'
    + '<div class="c2u-view-switch" role="group" aria-label="预览方式">'
    + '<button type="button" data-c2u-view="single" data-c2u-focus="view-single">单图</button>'
    + '<button type="button" data-c2u-view="compare" data-c2u-focus="view-compare">滑动对比</button>'
    + '</div>'
    + '<span class="c2u-meta" data-c2u-meta></span>'
    + '</div>'
    + '<div class="c2u-canvas" data-c2u-canvas>'
    + '<img class="c2u-img-base" data-c2u-base alt="原图" draggable="false">'
    + '<img class="c2u-img-result" data-c2u-result alt="当前版本" draggable="false">'
    + '<span class="c2u-tag c2u-tag-base" data-c2u-base-tag>原图</span>'
    + '<span class="c2u-tag c2u-tag-result" data-c2u-result-tag>衍生版本</span>'
    + '<span class="c2u-divider" data-c2u-divider></span>'
    + '<input class="c2u-range" data-c2u-range type="range" min="0" max="100" step="1" value="50" aria-label="拖动对比原图和衍生版本">'
    + '<div class="c2u-empty" data-c2u-empty hidden></div>'
    + '</div>'
    + '<div class="c2u-versions" data-c2u-versions role="group" aria-label="同一作品的原图与版本"></div>'
    + '<div class="c2u-actions">'
    + '<button type="button" data-c2u-action="download" data-c2u-focus="download">下载</button>'
    + '<button type="button" data-c2u-action="cover" data-c2u-focus="cover">设为封面</button>'
    + '<button type="button" data-c2u-action="trash" data-c2u-focus="trash">移入回收站</button>'
    + '</div>'
    + '</section>'
    + '<aside class="c2u-side">'
    + '<section class="c2u-card">'
    + '<h3>生成新版本</h3>'
    + '<div class="c2u-engine" data-c2u-engine><span>放大引擎</span><strong data-c2u-engine-name>自动选择</strong></div>'
    + '<fieldset class="c2u-field"><legend>倍率</legend><div class="c2u-scale-group" data-c2u-scales></div></fieldset>'
    + '<p class="c2u-hint c2u-engine-hint" data-c2u-engine-hint></p>'
    + '<div class="c2u-submit-row">'
    + '<button class="c2u-primary" type="button" data-c2u-action="start" data-c2u-focus="start">开始超分</button>'
    + '<button class="c2u-cancel" type="button" data-c2u-action="cancel" data-c2u-focus="cancel" hidden>取消任务</button>'
    + '</div>'
    + '<div class="c2u-progress" data-c2u-progress hidden><span></span></div>'
    + '<p class="c2u-status" data-c2u-status role="status" aria-live="polite"></p>'
    + '</section>'
    + '<section class="c2u-card">'
    + '<h3>自动超分</h3>'
    + '<label class="c2u-field"><span>触发时机</span><select data-c2u-auto data-c2u-focus="auto"></select></label>'
    + '<p class="c2u-hint" data-c2u-info-hint>手动模式不会自动触发。触发前会确认可用超分引擎，自动结果只使用已有评价。</p>'
    + '</section>'
    + '</aside>'
    + '</div>'
    + '</div>';

  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function helper() {
    return window.B && typeof window.B === "object" ? window.B : {};
  }

  function esc(value) {
    if (typeof helper().esc === "function") return helper().esc(value);
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (char) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char];
    });
  }

  function node(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text == null ? "" : text);
    return element;
  }

  function cleanNotice(value) {
    var text = String(value == null ? "" : value)
      .replace(CONTROL, " ")
      .replace(/\s+/g, " ")
      .trim();
    return text.length > 360 ? text.slice(0, 359) + "…" : text;
  }

  function errorMessage(error) {
    var text = error && typeof error.message === "string"
      ? error.message
      : String(error == null ? "" : error);
    text = text
      .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
      .replace(/\b(?:https?|ftp|file|data|javascript|vbscript):(?:\/\/)?[^\s"'<>]+/gi, "［链接已隐藏］")
      .replace(/\bwww\.[^\s"'<>]+/gi, "［链接已隐藏］")
      .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s"'<>|，。；;：:]*/g, "［路径已隐藏］")
      .replace(/(^|[^A-Za-z0-9_.-])\/(?:[^\s"'<>/]+\/)+[^\s"'<>|，。；;：:]*/g, "$1［路径已隐藏］")
      .replace(/\s+/g, " ")
      .trim();
    if (text.length > 360) text = text.slice(0, 359) + "…";
    return text || "请求未完成，请稍后重试";
  }

  function toast(message) {
    var notice = cleanNotice(message);
    if (!notice) return;
    if (typeof helper().toast === "function") {
      helper().toast(notice);
      return;
    }
    var live = document.getElementById("liveRegion");
    if (live) live.textContent = notice;
  }

  function api(body) {
    if (typeof helper().api !== "function") {
      return Promise.reject(Error("Studio 接口尚未就绪"));
    }
    try {
      return Promise.resolve(helper().api("upscale", body));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function safeId(value) {
    if (typeof value !== "string") return "";
    var text = value.trim();
    if (!text || text.length > 512 || CONTROL.test(text)) return "";
    return text;
  }

  function targetFrom(input) {
    if (!isRecord(input)) throw Error("请选择要超分的作品");
    var imageId = safeId(input.imageId);
    var galleryId = safeId(input.galleryId);
    if ((imageId && galleryId) || (!imageId && !galleryId)) {
      throw Error("imageId 与 galleryId 必须二选一");
    }
    return imageId ? { imageId: imageId } : { galleryId: galleryId };
  }

  function targetKey(target) {
    return target.imageId ? "image:" + target.imageId : "gallery:" + target.galleryId;
  }

  function withTarget(action, target, extra) {
    var body = { action: action };
    if (target.imageId) body.imageId = target.imageId;
    else body.galleryId = target.galleryId;
    if (isRecord(extra)) {
      Object.keys(extra).forEach(function (key) {
        if (extra[key] !== undefined) body[key] = extra[key];
      });
    }
    return body;
  }

  function imageSrc(value) {
    if (typeof helper().image !== "function") return "";
    var source = helper().image(value);
    return typeof source === "string" ? source : "";
  }

  function defaultOriginalSrc(target) {
    if (target.imageId) return imageSrc("image?id=" + encodeURIComponent(target.imageId));
    return imageSrc("gallery-image?id=" + encodeURIComponent(target.galleryId));
  }

  function dimension(value) {
    var number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
  }

  function formatScale(value) {
    var number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return "衍生";
    return String(number) + "×";
  }

  function legacyModeLabel(value) {
    var key = cleanNotice(value).slice(0, 40);
    if (!key) return "";
    return LEGACY_MODE_LABELS[key] || key;
  }

  function versionLabel(entry) {
    if (entry && (entry.engine === SEEDVR2_ENGINE || entry.engine === "upscale-model")) {
      return (entry.engine === SEEDVR2_ENGINE ? SEEDVR2_LABEL : cleanNotice(entry.model) || "通用放大模型") + " · " + formatScale(entry.scale);
    }
    var parts = [LEGACY_LABEL];
    var mode = legacyModeLabel(entry && entry.mode);
    if (mode) parts.push(mode);
    parts.push(formatScale(entry && entry.scale));
    return parts.join(" · ");
  }

  function formatDimensions(width, height) {
    return width > 0 && height > 0 ? width + "×" + height : "尺寸未记录";
  }

  function normalizeSettingMode(value) {
    return MODE_VALUES.indexOf(value) >= 0 ? value : "manual";
  }

  function getMode() {
    try {
      var raw = window.localStorage && typeof window.localStorage.getItem === "function"
        ? window.localStorage.getItem(MODE_KEY)
        : null;
      return normalizeSettingMode(raw);
    } catch (error) {
      return "manual";
    }
  }

  function setMode(value) {
    var mode = normalizeSettingMode(value);
    try {
      if (window.localStorage && typeof window.localStorage.setItem === "function") {
        window.localStorage.setItem(MODE_KEY, mode);
      }
    } catch (error) {
      return mode;
    }
    broadcast("c2:upscale-mode", { mode: mode });
    return mode;
  }

  function broadcast(type, detail) {
    try {
      var event;
      if (typeof window.CustomEvent === "function") {
        event = new window.CustomEvent(type, { detail: detail });
      } else if (document && typeof document.createEvent === "function") {
        event = document.createEvent("CustomEvent");
        event.initCustomEvent(type, false, false, detail);
      }
      if (event && typeof window.dispatchEvent === "function") window.dispatchEvent(event);
    } catch (error) {
      return;
    }
  }

  function normalizeInfo(raw) {
    var source = isRecord(raw) ? raw : {};
    var available = source.available === true;
    var reason = cleanNotice(source.reason).slice(0, 360);
    if (!available && !reason) reason = "当前未检测到可用的超分引擎（SeedVR2 7B 或通用放大模型）。";
    var scales = [];
    (Array.isArray(source.scales) ? source.scales : []).forEach(function (entry) {
      var value = Number(entry);
      if (SCALES.indexOf(value) >= 0 && scales.indexOf(value) < 0) scales.push(value);
    });
    if (!scales.length) scales = SCALES.slice();
    var engines = [];
    (Array.isArray(source.engines) ? source.engines : []).forEach(function (entry) {
      if (!isRecord(entry)) return;
      var id = entry.id === SEEDVR2_ENGINE ? SEEDVR2_ENGINE : (entry.id === "upscale-model" ? "upscale-model" : "");
      if (!id) return;
      var fallback = id === SEEDVR2_ENGINE ? "SeedVR2 7B" : "通用放大模型";
      var models = [];
      (Array.isArray(entry.models) ? entry.models : []).forEach(function (item) {
        var name = isRecord(item) ? cleanNotice(item.name) : cleanNotice(item);
        if (name && models.indexOf(name) < 0) models.push(name.slice(0, 512));
      });
      engines.push({
        id: id,
        label: cleanNotice(entry.label).slice(0, 60) || fallback,
        available: entry.available === true,
        models: models,
        reason: cleanNotice(entry.reason).slice(0, 360)
      });
    });
    var upscaleModels = [];
    (Array.isArray(source.upscaleModels) ? source.upscaleModels : []).forEach(function (entry) {
      if (!isRecord(entry)) return;
      var name = cleanNotice(entry.name);
      if (!name) return;
      // 0 = 文件名没标倍率（未知），如实保留，不要伪装成 4x。
      upscaleModels.push({ name: name.slice(0, 512), scale: Number(entry.scale) || 0 });
    });
    var active = engines.filter(function (entry) { return entry.available; });
    return {
      available: available,
      engine: active.length && active[0].id === SEEDVR2_ENGINE ? SEEDVR2_ENGINE : (active.length ? "upscale-model" : SEEDVR2_ENGINE),
      upscaler: active.length ? active[0].label : SEEDVR2_LABEL,
      engines: engines,
      upscaleModels: upscaleModels,
      scales: scales,
      reason: available ? "" : reason
    };
  }

  function loadInfo(force) {
    if (!infoPromise || force) {
      infoPromise = api({ action: "info" }).then(normalizeInfo, function (error) {
        infoPromise = null;
        throw error;
      });
    }
    return infoPromise;
  }

  function normalizeList(raw, target) {
    var source = isRecord(raw) ? raw : {};
    var versions = [];
    var seen = Object.create(null);
    (Array.isArray(source.versions) ? source.versions : []).forEach(function (entry) {
      if (!isRecord(entry)) return;
      var id = safeId(entry.id);
      if (!id || seen[id]) return;
      seen[id] = true;
      var scale = parseFloat(entry.scale);
      versions.push({
        id: id,
        src: imageSrc(entry.src),
        width: dimension(entry.width),
        height: dimension(entry.height),
        scale: Number.isFinite(scale) ? scale : 0,
        mode: cleanNotice(entry.mode).slice(0, 40),
        model: cleanNotice(entry.model).slice(0, 120),
        engine: entry.engine === SEEDVR2_ENGINE ? SEEDVR2_ENGINE : (entry.engine === "upscale-model" ? "upscale-model" : "legacy"),
        trashed: Boolean(entry.trashed)
      });
    });
    var coverId = safeId(source.coverId);
    if (coverId && !seen[coverId]) coverId = "";
    var original = isRecord(source.original) ? source.original : {};
    return {
      versions: versions,
      coverId: coverId,
      original: {
        src: imageSrc(original.src) || defaultOriginalSrc(target),
        width: dimension(original.width),
        height: dimension(original.height)
      }
    };
  }

  function list(input) {
    var target;
    try {
      target = targetFrom(input);
    } catch (error) {
      return Promise.reject(error);
    }
    return api(withTarget("list", target)).then(function (raw) {
      return normalizeList(raw, target);
    });
  }

  function isActiveStatus(status) {
    return status === "running" || status === "pending" || status === "queued";
  }

  function notifyJob(job, detail) {
    (job.listeners || []).slice().forEach(function (listener) {
      try {
        listener(job, detail || {});
      } catch (error) {
        return;
      }
    });
  }

  function clearJobTimer(job) {
    if (!job || !job.timer) return;
    clearTimeout(job.timer);
    job.timer = null;
  }

  function finishJob(job, status, payload) {
    clearJobTimer(job);
    job.status = status;
    if (isRecord(payload)) {
      if (payload.error) job.error = errorMessage(payload.error);
      if (payload.versionId) job.versionId = safeId(payload.versionId) || job.versionId;
    }
    if (jobStates[job.key] === job) delete jobStates[job.key];
    notifyJob(job, { terminal: true });
    if (!job.notified) {
      job.notified = true;
      if (status === "done") toast("已超分，已加入同一作品");
      else if (status === "cancelled") toast("已取消超分");
      else if (status === "error") toast("超分失败：" + (job.error || "请稍后重试"));
    }
    if (status === "done") {
      list(job.target).then(function (data) {
        job.listData = data;
        notifyJob(job, { terminal: true, listData: data });
        broadcast("c2:upscale-change", {
          target: job.target,
          status: job.status,
          versionId: job.versionId,
          list: data
        });
      }, function () {
        broadcast("c2:upscale-change", {
          target: job.target,
          status: job.status,
          versionId: job.versionId
        });
      });
      return;
    }
    broadcast("c2:upscale-change", {
      target: job.target,
      status: job.status,
      error: job.error || ""
    });
  }

  function schedulePoll(job) {
    if (!job || job.timer || !isActiveStatus(job.status)) return;
    job.timer = setTimeout(function () {
      job.timer = null;
      if (!isActiveStatus(job.status)) return;
      api({ action: "status", jobId: job.jobId }).then(function (raw) {
        if (!isRecord(raw)) throw Error("超分状态响应无效");
        applyJobResponse(job, raw);
      }, function (error) {
        job.failures = (job.failures || 0) + 1;
        if (job.failures >= 3) {
          job.error = errorMessage(error);
          finishJob(job, "error", null);
        } else {
          schedulePoll(job);
        }
      });
    }, POLL_DELAY);
  }

  function applyJobResponse(job, raw) {
    if (!isRecord(raw)) throw Error("超分任务响应无效");
    var status = String(raw.status || "");
    if (raw.jobId) job.jobId = safeId(raw.jobId) || job.jobId;
    if (raw.versionId) job.versionId = safeId(raw.versionId) || job.versionId;
    if (!status) status = isActiveStatus(job.status) ? "running" : job.status;
    if (status === "error") {
      job.error = errorMessage(raw.error || "超分失败");
    } else if (status === "done" || status === "cancelled" || status === "running") {
      job.error = "";
    } else {
      status = "running";
    }
    job.status = status;
    notifyJob(job, {});
    if (isActiveStatus(status)) schedulePoll(job);
    else finishJob(job, status, raw);
  }

  function launchJob(target, options) {
    var key = targetKey(target);
    if (startingTargets[key]) return Promise.reject(Error("正在提交该作品的超分任务"));
    if (jobStates[key] && isActiveStatus(jobStates[key].status)) {
      return Promise.reject(Error("该作品正在超分，请等待完成或先取消"));
    }
    startingTargets[key] = true;
    var body = withTarget("start", target, {
      scale: options.scale
    });
    return api(body).then(function (raw) {
      if (!isRecord(raw)) throw Error("超分接口未返回有效任务");
      var jobId = safeId(raw.jobId);
      if (!jobId && raw.status !== "done") throw Error("超分接口未返回任务编号");
      var job = jobStates[key];
      if (!job) {
        job = {
          key: key,
          target: target,
          jobId: jobId,
          status: "running",
          scale: options.scale,
          error: "",
          versionId: "",
          listeners: [],
          timer: null,
          failures: 0,
          notified: false
        };
        jobStates[key] = job;
      } else if (jobId && job.jobId !== jobId) {
        throw Error("该作品已有另一项超分任务");
      }
      applyJobResponse(job, raw);
      return job;
    }).then(function (job) {
      startingTargets[key] = false;
      return job;
    }, function (error) {
      startingTargets[key] = false;
      throw error;
    });
  }

  function addJobListener(job, listener) {
    if (!job || typeof listener !== "function") return function () {};
    job.listeners.push(listener);
    return function () {
      job.listeners = job.listeners.filter(function (entry) { return entry !== listener; });
    };
  }

  function cancelCurrent(job) {
    if (!job || !job.jobId || !isActiveStatus(job.status)) return Promise.resolve(job || null);
    return api({ action: "cancel", jobId: job.jobId }).then(function (raw) {
      applyJobResponse(job, raw);
      return job;
    });
  }

  function auto(input, strategy) {
    var strategyValue = String(strategy == null ? "" : strategy);
    if (strategyValue !== "adopted" && strategyValue !== "best") {
      return Promise.resolve({ ok: false, skipped: true, reason: "strategy" });
    }
    var mode = getMode();
    if (mode === "manual" || mode !== strategyValue) {
      return Promise.resolve({ ok: false, skipped: true, reason: "mode" });
    }
    var target;
    try {
      target = targetFrom(input);
    } catch (error) {
      return Promise.resolve({ ok: false, skipped: true, reason: "target", error: errorMessage(error) });
    }
    var key = targetKey(target);
    var seenKey = key + ":" + strategyValue;
    if (autoSeen[seenKey]) return Promise.resolve({ ok: false, skipped: true, reason: "duplicate" });
    if (startingTargets[key] || (jobStates[key] && isActiveStatus(jobStates[key].status))) {
      return Promise.resolve({ ok: false, skipped: true, reason: "running" });
    }
    autoSeen[seenKey] = true;
    return loadInfo().then(function (info) {
      if (!info || !info.available) {
        var unavailableReason = info && info.reason ? info.reason : "无法读取本机超分能力";
        toast("超分引擎当前不可用：" + unavailableReason);
        return { ok: false, skipped: true, reason: "unavailable", error: unavailableReason };
      }
      return list(target).then(function (data) {
        var existing = completedVersion(data, 2, false);
        if (existing) {
          delete autoSeen[seenKey];
          toast("该作品已有 2× 超分结果，已跳过自动提交");
          return { ok: false, skipped: true, reason: "existing", versionId: existing.id };
        }
        return launchJob(target, { scale: 2 }).then(function (job) {
          toast(strategyValue === "adopted" ? "已按采用结果自动开始超分" : "已按最佳结果自动开始超分");
          return { ok: true, jobId: job.jobId, status: job.status };
        }, function (error) {
          delete autoSeen[seenKey];
          var message = errorMessage(error);
          toast("自动超分未能启动：" + message);
          return { ok: false, skipped: true, reason: "start-failed", error: message };
        });
      }, function (error) {
        delete autoSeen[seenKey];
        var message = errorMessage(error);
        toast("未能确认 2× 超分记录，已跳过自动提交：" + message);
        return { ok: false, skipped: true, reason: "list-failed", error: message };
      });
    }, function (error) {
      delete autoSeen[seenKey];
      var message = errorMessage(error);
      toast("超分引擎当前不可用：" + message);
      return { ok: false, skipped: true, reason: "unavailable", error: message };
    });
  }

  function reconcileSelection(state, preserve) {
    var data = state.data;
    if (!data) return;
    if (preserve && state.selectedId && (state.selectedId === "__original__"
      || data.versions.some(function (entry) { return entry.id === state.selectedId; }))) {
      return;
    }
    var preferred = data.coverId
      ? data.versions.find(function (entry) { return entry.id === data.coverId && !entry.trashed; })
      : null;
    if (!preferred) preferred = data.versions.find(function (entry) { return !entry.trashed; }) || null;
    if (!preferred) preferred = data.versions[0] || null;
    state.selectedId = preferred ? preferred.id : "__original__";
    state.view = preferred ? "compare" : "single";
  }

  function selectedEntry(state) {
    if (state.selectedId && state.selectedId !== "__original__") {
      var version = state.data.versions.find(function (entry) {
        return entry.id === state.selectedId;
      });
      if (version) return { kind: "version", entry: version };
    }
    return { kind: "original", entry: state.data.original };
  }

  function completedVersion(data, scale, seedvr2Only) {
    var source = isRecord(data) ? data : {};
    var wanted = Number(scale);
    if (!Number.isFinite(wanted) || wanted <= 0) return null;
    var versions = Array.isArray(source.versions) ? source.versions : [];
    var matches = versions.filter(function (entry) {
      if (!isRecord(entry) || entry.trashed) return false;
      if (seedvr2Only && entry.engine !== SEEDVR2_ENGINE && entry.engine !== "upscale-model") return false;
      var actual = Number(entry.scale);
      return Number.isFinite(actual) && Math.abs(actual - wanted) < 0.001;
    });
    if (!matches.length) return null;
    if (!seedvr2Only) {
      var seedvr2 = matches.find(function (entry) { return entry.engine === SEEDVR2_ENGINE; });
      if (seedvr2) return seedvr2;
    }
    var coverId = safeId(source.coverId);
    if (coverId) {
      var cover = matches.find(function (entry) { return entry.id === coverId; });
      if (cover) return cover;
    }
    return matches[0] || null;
  }

  function existingVersionForScale(state, scale) {
    return completedVersion(state && state.data, scale, false);
  }

  function createVersionButton(entry, options, selectedId) {
    var button = node("button", "c2u-version");
    button.type = "button";
    button.dataset.c2uVersion = options.original ? "__original__" : entry.id;
    button.setAttribute("aria-pressed", String(
      options.original ? selectedId === "__original__" : selectedId === entry.id
    ));
    if (options.original ? selectedId === "__original__" : selectedId === entry.id) {
      button.classList.add("is-active");
    }
    if (!options.original && entry.trashed) button.classList.add("is-trashed");

    var thumb = node("span", "c2u-version-thumb");
    if (entry.src) {
      var image = node("img");
      image.src = entry.src;
      image.alt = "";
      image.draggable = false;
      thumb.append(image);
    } else {
      thumb.append(node("span", "c2u-version-missing", "无预览"));
    }
    button.append(thumb);

    var copy = node("span", "c2u-version-copy");
    var title = options.original
      ? "原图"
      : versionLabel(entry);
    copy.append(node("strong", "", title));
    var detail = formatDimensions(entry.width, entry.height);
    copy.append(node("small", "", detail));

    var badges = node("span", "c2u-version-badges");
    if (!options.original && options.coverId === entry.id) {
      badges.append(node("span", "c2u-badge is-cover", "封面"));
    }
    if (!options.original && !entry.trashed) {
      badges.append(node("span", "c2u-badge is-upscaled", "已超分"));
    }
    if (!options.original && entry.trashed) {
      badges.append(node("span", "c2u-badge is-trash", "已回收"));
    }
    if (badges.childNodes.length) copy.append(badges);
    button.append(copy);
    return button;
  }

  function createController(target) {
    var key = targetKey(target);
    var dialog = document.createElement("dialog");
    dialog.className = "c2u-dialog";
    dialog.setAttribute("aria-labelledby", "c2uTitle");
    dialog.innerHTML = DIALOG_HTML;

    var refs = {
      close: dialog.querySelector(".c2u-close"),
      viewSingle: dialog.querySelector('[data-c2u-view="single"]'),
      viewCompare: dialog.querySelector('[data-c2u-view="compare"]'),
      meta: dialog.querySelector("[data-c2u-meta]"),
      canvas: dialog.querySelector("[data-c2u-canvas]"),
      base: dialog.querySelector("[data-c2u-base]"),
      result: dialog.querySelector("[data-c2u-result]"),
      baseTag: dialog.querySelector("[data-c2u-base-tag]"),
      resultTag: dialog.querySelector("[data-c2u-result-tag]"),
      divider: dialog.querySelector("[data-c2u-divider]"),
      range: dialog.querySelector("[data-c2u-range]"),
      empty: dialog.querySelector("[data-c2u-empty]"),
      versions: dialog.querySelector("[data-c2u-versions]"),
      download: dialog.querySelector('[data-c2u-action="download"]'),
      cover: dialog.querySelector('[data-c2u-action="cover"]'),
      trash: dialog.querySelector('[data-c2u-action="trash"]'),
      scales: dialog.querySelector("[data-c2u-scales]"),
      engineHint: dialog.querySelector("[data-c2u-engine-hint]"),
      engineName: dialog.querySelector("[data-c2u-engine-name]"),
      start: dialog.querySelector('[data-c2u-action="start"]'),
      cancel: dialog.querySelector('[data-c2u-action="cancel"]'),
      progress: dialog.querySelector("[data-c2u-progress]"),
      status: dialog.querySelector("[data-c2u-status]"),
      auto: dialog.querySelector("[data-c2u-auto]"),
      infoHint: dialog.querySelector("[data-c2u-info-hint]")
    };

    var state = {
      target: target,
      key: key,
      data: normalizeList({}, target),
      selectedId: "__original__",
      view: "single",
      split: 50,
      scale: 2,
      info: null,
      infoError: "",
      initializing: true,
      starting: false,
      mutating: false,
      statusText: "正在读取超分记录…",
      error: "",
      job: null,
      removeJobListener: null,
      closed: false,
      cleaned: false,
      opener: document.activeElement || null
    };

    var controller = {
      dialog: dialog,
      target: target,
      key: key,
      state: state,
      close: close,
      focus: focus
    };

    function renderScales() {
      refs.scales.replaceChildren();
      SCALES.forEach(function (scale) {
        var button = node("button", "c2u-scale");
        button.type = "button";
        button.dataset.c2uScale = String(scale);
        button.dataset.c2uFocus = "scale-" + String(scale).replace(".", "-");
        button.textContent = formatScale(scale);
        var existing = existingVersionForScale(state, scale);
        if (existing) {
          button.classList.add("is-existing");
          button.append(node("span", "c2u-scale-state", "已超分"));
        }
        button.setAttribute("aria-label", formatScale(scale) + (existing ? " 已超分" : ""));
        button.setAttribute("aria-pressed", String(state.scale === scale));
        if (state.scale === scale) button.classList.add("is-active");
        refs.scales.append(button);
      });
    }

    function renderAutoSetting() {
      refs.auto.replaceChildren();
      MODE_VALUES.forEach(function (value) {
        var option = document.createElement("option");
        option.value = value;
        option.textContent = MODE_SETTINGS[value];
        refs.auto.append(option);
      });
      refs.auto.value = getMode();
    }

    function renderControls() {
      renderScales();
      renderAutoSetting();
    }

    function renderVersions() {
      var focused = document.activeElement && document.activeElement.dataset
        ? document.activeElement.dataset.c2uVersion
        : "";
      refs.versions.replaceChildren();
      refs.versions.append(createVersionButton(state.data.original, {
        original: true,
        coverId: state.data.coverId
      }, state.selectedId));
      state.data.versions.forEach(function (entry) {
        refs.versions.append(createVersionButton(entry, {
          original: false,
          coverId: state.data.coverId
        }, state.selectedId));
      });
      if (focused) {
        var buttons = refs.versions.querySelectorAll("[data-c2u-version]");
        var targetButton = Array.prototype.find.call(buttons, function (button) {
          return button.dataset.c2uVersion === focused;
        });
        if (targetButton) {
          try { targetButton.focus({ preventScroll: true }); } catch (error) { /* best effort */ }
        }
      }
    }

    function applySplit(value) {
      var split = Number(value);
      if (!Number.isFinite(split)) split = 50;
      state.split = Math.min(100, Math.max(0, Math.round(split)));
      refs.range.value = String(state.split);
      refs.range.setAttribute("aria-valuetext", "左侧原图占 " + state.split + "%");
      if (state.view !== "compare") return;
      refs.result.style.clipPath = "inset(0 0 0 " + state.split + "%)";
      refs.divider.style.left = state.split + "%";
      refs.baseTag.hidden = state.split >= 96;
      refs.resultTag.hidden = state.split <= 4;
      refs.divider.hidden = state.split <= 0 || state.split >= 100;
    }

    function renderPreview() {
      var selected = selectedEntry(state);
      var entry = selected.entry;
      var original = state.data.original;
      var isVersion = selected.kind === "version";
      var canCompare = Boolean(isVersion && original.src && entry.src);
      if (!canCompare) state.view = "single";
      var comparing = canCompare && state.view === "compare";

      refs.viewSingle.setAttribute("aria-pressed", String(!comparing));
      refs.viewCompare.setAttribute("aria-pressed", String(comparing));
      refs.viewSingle.classList.toggle("is-active", !comparing);
      refs.viewCompare.classList.toggle("is-active", comparing);
      refs.viewCompare.disabled = !canCompare;

      if (selected.kind === "original") {
        refs.meta.textContent = "原图 · " + formatDimensions(entry.width, entry.height);
      } else {
        var parts = [
          versionLabel(entry),
          formatDimensions(entry.width, entry.height)
        ];
        if (state.data.coverId === entry.id) parts.push("封面");
        if (entry.trashed) parts.push("已回收");
        refs.meta.textContent = parts.join(" · ");
      }

      if (!entry.src) {
        refs.base.hidden = true;
        refs.result.hidden = true;
        refs.empty.hidden = false;
        refs.empty.textContent = "图片暂不可用，原图不会被修改。";
        refs.divider.hidden = true;
        refs.range.hidden = true;
        refs.baseTag.hidden = true;
        refs.resultTag.hidden = true;
        return;
      }

      refs.empty.hidden = true;
      refs.canvas.classList.toggle("is-compare", comparing);
      if (comparing) {
        refs.base.src = original.src;
        refs.base.hidden = false;
        refs.result.src = entry.src;
        refs.result.hidden = false;
        refs.result.style.clipPath = "inset(0 0 0 " + state.split + "%)";
        refs.baseTag.textContent = "原图";
        refs.resultTag.textContent = formatScale(entry.scale) + " 衍生";
        refs.range.hidden = false;
        refs.divider.hidden = state.split <= 0 || state.split >= 100;
        applySplit(state.split);
      } else {
        refs.base.hidden = true;
        refs.base.removeAttribute("src");
        refs.result.src = entry.src;
        refs.result.hidden = false;
        refs.result.style.clipPath = "none";
        refs.resultTag.textContent = selected.kind === "original"
          ? "原图"
          : formatScale(entry.scale) + " 衍生";
        refs.resultTag.hidden = false;
        refs.baseTag.hidden = true;
        refs.divider.hidden = true;
        refs.range.hidden = true;
      }
    }

    function jobRunning() {
      return Boolean(state.job && isActiveStatus(state.job.status));
    }

    function renderActions() {
      var selected = selectedEntry(state);
      var entry = selected.entry;
      var busy = state.mutating || jobRunning();
      var derivative = selected.kind === "version";
      refs.download.hidden = derivative;
      refs.download.disabled = derivative || !entry.src;
      refs.download.textContent = derivative ? "衍生版本不提供下载" : "下载原图";
      refs.download.title = derivative ? "衍生版本不提供下载" : "下载原图";
      if (selected.kind === "original") {
        refs.cover.disabled = true;
        refs.cover.textContent = "设为封面";
        refs.cover.title = "请选择衍生版本";
        refs.trash.disabled = true;
        refs.trash.textContent = "原图不可回收";
        refs.trash.title = "超分不会移动或删除原图";
        refs.trash.classList.remove("is-danger");
        refs.trash.classList.remove("is-restore");
        return;
      }
      var isCover = state.data.coverId === entry.id;
      refs.cover.disabled = busy || entry.trashed || isCover;
      refs.cover.textContent = isCover ? "当前封面" : "设为封面";
      refs.cover.title = entry.trashed ? "回收站中的版本不能设为封面" : "";
      refs.trash.disabled = busy;
      refs.trash.textContent = entry.trashed ? "恢复版本" : "移入回收站";
      refs.trash.title = entry.trashed ? "恢复到原作品" : "只移入回收站，不删除原图";
      refs.trash.classList.toggle("is-danger", !entry.trashed);
      refs.trash.classList.toggle("is-restore", entry.trashed);
    }

    function renderStatus() {
      var available = Boolean(state.info && state.info.available);
      var running = jobRunning();
      var existing = existingVersionForScale(state, state.scale);
      var canOpenExisting = Boolean(existing && existing.src);
      refs.start.disabled = state.initializing || state.starting || state.mutating
        || running || !available || Boolean(existing && !existing.src);
      if (canOpenExisting) refs.start.disabled = state.starting || state.mutating || running;
      refs.start.textContent = running
        ? "超分中…"
        : state.starting
          ? "正在提交…"
          : existing
            ? (existing.src ? "打开已有结果" : "已有结果不可用")
            : "开始超分";
      refs.start.title = existing ? "该倍率已超分，点击打开已有结果，不会重复提交" : "";
      refs.start.classList.toggle("is-existing", Boolean(existing));
      refs.cancel.hidden = !(running && state.job && state.job.jobId);
      refs.cancel.disabled = state.starting || state.mutating;
      refs.progress.hidden = !running;
      refs.status.classList.toggle("is-error", Boolean(state.error));
      refs.status.setAttribute("role", state.error ? "alert" : "status");
      if (state.error) {
        refs.status.textContent = state.error;
      } else if (running && state.job) {
        var label = state.job.scale ? formatScale(state.job.scale) + " " : "";
        refs.status.textContent = "正在处理 " + label + "超分任务，可随时取消。";
      } else if (existing && existing.src) {
        refs.status.textContent = formatScale(existing.scale) + " 已超分，可打开已有结果；不会重复提交。";
      } else if (existing) {
        refs.status.textContent = formatScale(existing.scale) + " 已有超分记录，但图片暂不可用；不会重复提交。";
      } else if (state.statusText) {
        refs.status.textContent = state.statusText;
      } else {
        refs.status.textContent = "选择倍率后开始。原图不会被修改。";
      }
      if (state.infoError) {
        refs.engineHint.textContent = "无法确认本机超分能力：" + state.infoError;
        refs.infoHint.textContent = "超分引擎能力暂不可用，自动超分不会触发。";
      } else if (state.info && !state.info.available) {
        refs.engineHint.textContent = "超分引擎当前不可用：" + (state.info.reason || "请检查本机节点与模型。");
        refs.infoHint.textContent = "当前没有可用超分引擎，自动超分不会触发。";
      } else if (state.info) {
        var engineNames = (state.info.engines || []).filter(function (entry) { return entry.available; })
          .map(function (entry) { return entry.label; });
        var modelNames = (state.info.upscaleModels || []).slice(0, 3).map(function (entry) { return entry.name; });
        var modelScales = [];
        (state.info.upscaleModels || []).forEach(function (entry) {
          var value = Number(entry.scale);
          if (Number.isFinite(value) && value > 0 && modelScales.indexOf(value) < 0) modelScales.push(value);
        });
        modelScales.sort(function (left, right) { return left - right; });
        // 示例文案按实际检测到的倍率生成，不能写死「4x 优先」（模型列表里可能只有 2x）。
        var modelHint = modelNames.length
          ? (modelScales.length
            ? "；按倍率优先选用通用放大模型（已检测 " + modelScales.map(formatScale).join("、") + "）：" + modelNames.join("、")
            : "；已检测到通用放大模型（文件名未标注倍率，按目标尺寸精确缩放）：" + modelNames.join("、"))
          : "";
        refs.engineHint.textContent = "可用引擎：" + (engineNames.join(" / ") || state.info.upscaler || SEEDVR2_LABEL)
          + modelHint
          + "。选择倍率即可，原图不会被修改。";
        if (refs.engineName) refs.engineName.textContent = engineNames.join(" / ") || state.info.upscaler || "自动选择";
        refs.infoHint.textContent = "自动结果只使用已有评价，不会伪造 AI 选择。触发前会确认可用超分引擎。";
      } else {
        refs.engineHint.textContent = "正在确认超分引擎能力…";
        refs.infoHint.textContent = "自动结果只使用已有评价，不会伪造 AI 选择。";
      }
    }

    function renderAll() {
      renderControls();
      renderVersions();
      renderPreview();
      renderActions();
      renderStatus();
    }

    function renderSelection() {
      renderScales();
      renderVersions();
      renderPreview();
      renderActions();
      renderStatus();
    }

    function updateData(data, preserve, selectVersionId) {
      state.data = data;
      reconcileSelection(state, preserve);
      if (selectVersionId && data.versions.some(function (entry) { return entry.id === selectVersionId; })) {
        state.selectedId = selectVersionId;
        state.view = "compare";
      }
      renderSelection();
    }

    function setJob(job) {
      if (state.removeJobListener) state.removeJobListener();
      state.removeJobListener = null;
      state.job = job || null;
      if (!job) {
        renderActions();
        renderStatus();
        return;
      }
      state.job.scale = state.job.scale || state.scale;
      state.removeJobListener = addJobListener(job, function (current, detail) {
        if (state.closed) return;
        if (current.error) state.error = current.error;
        if (detail && detail.listData) {
          updateData(detail.listData, true, current.versionId || "");
          return;
        }
        if (current.status === "done") {
          state.statusText = "已超分，衍生版本已加入同一作品。";
        } else if (current.status === "cancelled") {
          state.statusText = "已取消本次超分。";
        } else if (current.status === "error") {
          state.statusText = "";
        }
        renderActions();
        renderStatus();
      });
      if (job.status === "done") {
        list(target).then(function (data) {
          if (!state.closed) updateData(data, true, job.versionId || "");
        }, function () {});
      }
    }

    function selectVersion(id) {
      var previous = selectedEntry(state).kind;
      if (id !== "__original__" && !state.data.versions.some(function (entry) { return entry.id === id; })) {
        id = "__original__";
      }
      state.selectedId = id;
      if (id !== "__original__") {
        var chosen = state.data.versions.find(function (entry) { return entry.id === id; });
        var chosenScale = chosen ? Number(chosen.scale) : NaN;
        if (SCALES.indexOf(chosenScale) >= 0) state.scale = chosenScale;
      }
      if (id === "__original__") {
        state.view = "single";
      } else if (previous === "original") {
        state.view = "compare";
      }
      renderSelection();
    }

    function setView(view) {
      if (view !== "single" && view !== "compare") return;
      var selected = selectedEntry(state);
      if (view === "compare" && !(selected.kind === "version" && selected.entry.src && state.data.original.src)) return;
      state.view = view;
      renderPreview();
    }

    function downloadSelected() {
      var selected = selectedEntry(state);
      var entry = selected.entry;
      if (selected.kind === "version") {
        toast("衍生版本不提供下载");
        return;
      }
      if (!entry.src) {
        toast("当前版本没有可下载的图片");
        return;
      }
      var anchor = document.createElement("a");
      anchor.className = "c2u-download-proxy";
      anchor.hidden = true;
      anchor.href = entry.src;
      anchor.download = selected.kind === "original"
        ? "studio-original.png"
        : "studio-upscale-" + formatScale(entry.scale).replace("×", "x") + ".png";
      anchor.rel = "noopener";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      toast("已开始下载" + (selected.kind === "original" ? "原图" : "衍生版本"));
    }

    function mutate(action, versionId, successText) {
      if (state.mutating || jobRunning()) return Promise.resolve(false);
      state.mutating = true;
      state.error = "";
      renderActions();
      renderStatus();
      return api(withTarget(action, target, { versionId: versionId })).then(function (raw) {
        if (isRecord(raw) && Array.isArray(raw.versions)) return normalizeList(raw, target);
        return list(target);
      }).then(function (data) {
        state.mutating = false;
        if (state.closed) return false;
        updateData(data, true, "");
        broadcast("c2:upscale-change", {
          target: target,
          action: action,
          versionId: versionId,
          list: data
        });
        toast(successText);
        return true;
      }, function (error) {
        state.mutating = false;
        state.error = errorMessage(error);
        renderActions();
        renderStatus();
        toast("操作失败：" + state.error);
        return false;
      });
    }

    function startManual() {
      if (state.initializing || state.starting || state.mutating || jobRunning()) return;
      var existing = existingVersionForScale(state, state.scale);
      if (existing) {
        openExisting(existing);
        return;
      }
      if (!state.info || !state.info.available) {
        var reason = state.infoError
          || (state.info && state.info.reason)
          || "无法确认本机超分能力";
        toast("超分引擎当前不可用：" + reason);
        return;
      }
      state.starting = true;
      state.error = "";
      state.statusText = "正在提交超分任务…";
      renderActions();
      renderStatus();
      launchJob(target, {
        scale: state.scale
      }).then(function (job) {
        state.starting = false;
        if (state.closed) return;
        setJob(job);
        renderActions();
        renderStatus();
      }, function (error) {
        state.starting = false;
        state.error = errorMessage(error);
        state.statusText = "";
        renderActions();
        renderStatus();
        toast("超分未能启动：" + state.error);
      });
    }

    function openExisting(entry) {
      if (!entry) return;
      if (!entry.src) {
        toast("该倍率已有超分记录，但图片暂不可用，不会重复提交");
        return;
      }
      state.error = "";
      selectVersion(entry.id);
      state.statusText = formatScale(entry.scale) + " 已超分，已打开已有结果。";
      renderStatus();
      toast("已打开已有 " + formatScale(entry.scale) + " 结果");
    }

    function cancelManual() {
      if (!state.job || !jobRunning()) return;
      state.error = "";
      state.statusText = "正在取消超分任务…";
      renderStatus();
      cancelCurrent(state.job).then(function () {
        if (state.closed) return;
        renderActions();
        renderStatus();
      }, function (error) {
        state.error = errorMessage(error);
        state.statusText = "";
        renderStatus();
        toast("取消失败：" + state.error);
      });
    }

    function focus() {
      if (state.closed) return;
      try { refs.close.focus({ preventScroll: true }); } catch (error) { /* best effort */ }
    }

    function cleanup() {
      if (state.cleaned) return;
      state.cleaned = true;
      state.closed = true;
      if (state.removeJobListener) state.removeJobListener();
      state.removeJobListener = null;
      if (activeController === controller) activeController = null;
      if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
      if (state.opener && document.contains(state.opener) && typeof state.opener.focus === "function") {
        try { state.opener.focus({ preventScroll: true }); } catch (error) { /* best effort */ }
      }
    }

    function close() {
      if (state.closed) return;
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
        return;
      }
      cleanup();
    }

    dialog.addEventListener("close", cleanup);
    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) close();
    });
    refs.close.addEventListener("click", close);
    refs.viewSingle.addEventListener("click", function () { setView("single"); });
    refs.viewCompare.addEventListener("click", function () { setView("compare"); });
    refs.range.addEventListener("input", function () { applySplit(refs.range.value); });
    refs.versions.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("[data-c2u-version]") : null;
      if (button) selectVersion(button.dataset.c2uVersion);
    });
    refs.scales.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("[data-c2u-scale]") : null;
      if (!button) return;
      var value = Number(button.dataset.c2uScale);
      if (SCALES.indexOf(value) < 0) return;
      state.scale = value;
      renderScales();
      renderStatus();
    });
    refs.auto.addEventListener("change", function () {
      var saved = setMode(refs.auto.value);
      refs.auto.value = saved;
      toast(saved === "manual" ? "已关闭自动超分" : MODE_SETTINGS[saved]);
    });
    refs.download.addEventListener("click", downloadSelected);
    refs.cover.addEventListener("click", function () {
      var selected = selectedEntry(state);
      if (selected.kind !== "version" || selected.entry.trashed) return;
      mutate("cover", selected.entry.id, "已将衍生版本设为封面");
    });
    refs.trash.addEventListener("click", function () {
      var selected = selectedEntry(state);
      if (selected.kind !== "version") return;
      if (selected.entry.trashed) {
        mutate("restore", selected.entry.id, "已恢复衍生版本");
      } else {
        mutate("trash", selected.entry.id, "已移入回收站，原图未删除");
      }
    });
    refs.start.addEventListener("click", startManual);
    refs.cancel.addEventListener("click", cancelManual);

    controller.render = renderAll;
    return controller;
  }

  function open(input) {
    var target;
    try {
      target = targetFrom(input);
    } catch (error) {
      return Promise.reject(error);
    }
    var key = targetKey(target);
    if (activeController && activeController.key === key && !activeController.state.closed) {
      activeController.focus();
      return Promise.resolve(activeController);
    }
    if (activeController) activeController.close();
    var controller = createController(target);
    activeController = controller;
    document.body.append(controller.dialog);
    if (typeof controller.dialog.showModal === "function") controller.dialog.showModal();
    else controller.dialog.setAttribute("open", "");
    controller.focus();

    var existing = jobStates[key];
    if (existing && isActiveStatus(existing.status)) {
      existing.scale = existing.scale || controller.state.scale;
      setControllerJob(controller, existing);
    }

    var infoTask = loadInfo().then(function (info) {
      controller.state.info = info;
      controller.state.infoError = "";
    }, function (error) {
      controller.state.info = null;
      controller.state.infoError = errorMessage(error);
    });
    var listTask = list(target).then(function (data) {
      controller.state.data = data;
      reconcileSelection(controller.state, false);
    }, function (error) {
      controller.state.error = errorMessage(error);
    });
    controller.ready = Promise.all([infoTask, listTask]).then(function () {
      controller.state.initializing = false;
      if (controller.state.closed) return controller;
      if (!controller.state.error) controller.state.statusText = "";
      controller.render();
      return controller;
    });
    return controller.ready;
  }

  function setControllerJob(controller, job) {
    controller.state.job = job;
    job.scale = job.scale || controller.state.scale;
    controller.state.removeJobListener = addJobListener(job, function (current, detail) {
      if (controller.state.closed) return;
      if (current.error) controller.state.error = current.error;
      if (detail && detail.listData) {
        controller.state.data = detail.listData;
        reconcileSelection(controller.state, true);
        if (current.versionId) {
          controller.state.selectedId = current.versionId;
          controller.state.view = "compare";
        }
        controller.render();
        return;
      }
      if (current.status === "done") controller.state.statusText = "已超分，衍生版本已加入同一作品。";
      else if (current.status === "cancelled") controller.state.statusText = "已取消本次超分。";
      else if (current.status === "error") controller.state.statusText = "";
      controller.render();
    });
  }

  function close() {
    if (activeController) activeController.close();
  }

  window.C2Upscale = {
    open: open,
    close: close,
    auto: auto,
    list: list,
    info: function (force) { return loadInfo(Boolean(force)); },
    getMode: getMode,
    setMode: setMode
  };
})();
