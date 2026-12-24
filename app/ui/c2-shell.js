(function () {
  "use strict";

  var LOCAL_EDIT_FAMILIES = ["qwen", "fibo2", "moss", "krea2"];
  // 局部编辑系列默认「自动」：值为空串 = 不传 family，由后端按
  // qwen → fibo2 → krea2 → moss 的优先级选择，而不是网页写死 qwen。
  var LOCAL_EDIT_FAMILY_AUTO = "";

  var state = {
    bound: false,
    generating: false,
    cancelRequested: false,
    progress: { text: "", round: 0, total: 0, percent: null },
    dockMode: "idle",
    compare: "single",
    split: 50,
    iterationDraft: "",
    draftItemId: null,
    keepSeed: true,
    keepComposition: true,
    promptDetailsOpen: false,
    showAlternatives: false,
    moreOpen: false,
    lastActiveId: null,
    hasRendered: false,
    pendingThumbFocus: "",
    localEdit: {
      open: false,
      mode: "online",
      onlineConsent: false,
      family: LOCAL_EDIT_FAMILY_AUTO,
      polarity: "white_edit",
      mask: null,
      uploading: false,
      blockers: []
    }
  };
  var localMaskUploadGeneration = 0;
  var ONLINE_CONSENT_KEY = "dsh-studio-online-local-consent";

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

  function clone(value) {
    if (value === undefined || value === null) return value;
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (error) {
      return value;
    }
  }

  function numberOr(value, fallback) {
    var parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  function positiveDimension(value) {
    var parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  function clamp(value, min, max, fallback) {
    var parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  }

  function safeSrc(value) {
    if (!window.B || typeof window.B.image !== "function") return "";
    var source = window.B.image(value);
    return typeof source === "string" ? source : "";
  }

  function ensureC2() {
    var studio = S();
    if (!studio.c2 || typeof studio.c2 !== "object" || Array.isArray(studio.c2)) {
      studio.c2 = {
        enhance: "智能补全",
        tags: [],
        override: "",
        ratio: "自动",
        mp: "自动",
        speed: "自动",
        accel: "自动",
        quality: "快速出图",
        budget: 1
      };
    }
    return studio.c2;
  }

  function ensureLocks() {
    var studio = S();
    if (!studio.locks || typeof studio.locks !== "object" || Array.isArray(studio.locks)) {
      studio.locks = {};
    }
    return studio.locks;
  }

  function allItems() {
    return Array.isArray(S().items) ? S().items.filter(Boolean) : [];
  }

  function visibleItems() {
    return allItems().filter(function (item) {
      return !item.trash;
    });
  }

  function alternativeItems() {
    return Array.isArray(S().c2Alternatives) ? S().c2Alternatives.filter(function (item) {
      return item && item.id != null;
    }) : [];
  }

  function findItem(id) {
    if (id === undefined || id === null) return null;
    return allItems().find(function (item) {
      return String(item.id) === String(id);
    }) || null;
  }

  function activeItem() {
    var items = visibleItems();
    return items.find(function (item) {
      return String(item.id) === String(S().active);
    }) || items[0] || null;
  }

  function activeIndex(items) {
    var list = items || visibleItems();
    var index = list.findIndex(function (item) {
      return String(item.id) === String(S().active);
    });
    return index >= 0 ? index : (list.length ? 0 : -1);
  }

  function activeSource(active) {
    if (active !== undefined) {
      if (!active) return "";
      return safeSrc(active.src);
    }
    var item = activeItem();
    if (item) return safeSrc(item.src);
    return safeSrc(S().image);
  }

  function itemConfig(item) {
    return item && item.config && typeof item.config === "object" ? item.config : {};
  }

  function itemOriginal(item) {
    if (!item) return "";
    var config = itemConfig(item);
    return String(
      item.original !== undefined && item.original !== null ? item.original
        : config.original !== undefined && config.original !== null ? config.original
          : config.prompt !== undefined && config.prompt !== null ? config.prompt
            : item.effective !== undefined && item.effective !== null ? item.effective
              : ""
    );
  }

  function itemEffective(item) {
    if (!item) return "";
    var config = itemConfig(item);
    var c2 = config.c2 || {};
    return String(
      item.effective !== undefined && item.effective !== null ? item.effective
        : config.effective !== undefined && config.effective !== null ? config.effective
          : c2.override || itemOriginal(item)
    );
  }

  function itemRoundLog(item) {
    if (!item) return [];
    var log = item.roundLog;
    if (!Array.isArray(log)) log = itemConfig(item).roundLog;
    if (!Array.isArray(log)) return [];
    return log.map(function (entry) {
      return String(entry == null ? "" : entry);
    }).filter(Boolean);
  }

  // 真实成品：有真实图片地址/图片编号，且不是失败或待核对卡片。
  // 失败卡、待核对卡、无图占位都不参与 v1/v2/v3 编号。
  function hasRealImage(item) {
    if (!item || item.failed === true) return false;
    if (String(item.src || "").trim()) return true;
    return Boolean(String(item.imageId || "").trim());
  }

  function isUncertainItem(item) {
    return Boolean(item && (item.uncertain === true || (item.failure && item.failure.uncertain === true)));
  }

  function versionNumber(items, index) {
    // 版本号只统计真正出图的记录：失败/待核对任务不占用 v1/v2/v3，
    // 从而不会出现"v3 是失败占位、v4 才是第三张图"的错位。
    if (index < 0) return 0;
    var counted = 0;
    for (var cursor = index; cursor < items.length; cursor += 1) {
      if (hasRealImage(items[cursor])) counted += 1;
    }
    return counted;
  }

  function finishedCount(items) {
    return (Array.isArray(items) ? items : []).filter(hasRealImage).length;
  }

  function comparisonItem(items, index, active) {
    if (!active) return null;
    if (active.parentId) {
      var parent = findItem(active.parentId);
      if (parent && String(parent.id) !== String(active.id)) return parent;
    }
    if (items.length < 2 || index < 0) return null;
    if (index + 1 < items.length) return items[index + 1];
    return items.find(function (item, itemIndex) {
      return itemIndex !== index;
    }) || null;
  }

  function baseLabel(value) {
    if (value && typeof value === "object") return String(value.name || value.id || "");
    return String(value || "");
  }

  function configSummary(item) {
    if (!item) return "";
    var config = itemConfig(item);
    var base = baseLabel(config.base || config.baseName || S().base);
    var width = numberOr(config.width, numberOr(S().width, 0));
    var height = numberOr(config.height, numberOr(S().height, 0));
    var steps = numberOr(config.steps, numberOr(S().steps, 0));
    var parts = [];
    if (base) parts.push(base);
    if (width > 0 && height > 0) parts.push(Math.round(width) + "×" + Math.round(height));
    if (steps > 0) parts.push(Math.round(steps) + " 步");
    return parts.length ? parts.join(" · ") : "参数未记录";
  }

  function createIcons() {
    if (window.lucide && typeof window.lucide.createIcons === "function") {
      try {
        window.lucide.createIcons();
      } catch (error) {
        return;
      }
    }
  }

  function toast(message) {
    if (window.B && typeof window.B.toast === "function") {
      window.B.toast(String(message || ""));
      return;
    }
    if (typeof U().toast === "function") {
      try {
        U().toast(message);
      } catch (error) {
        return;
      }
    }
    announce(message);
  }

  function announce(message) {
    var live = document.getElementById("liveRegion");
    if (live) live.textContent = String(message || "");
  }

  function saveOnly() {
    if (typeof U().save !== "function") return;
    try {
      U().save();
    } catch (error) {
      return;
    }
  }

  function syncNow() {
    if (typeof U().sync === "function") {
      try {
        U().sync();
        return;
      } catch (error) {
        toast(error && error.message ? error.message : "保存失败");
      }
    }
    saveOnly();
    renderAll();
  }

  function autoNow() {
    if (typeof U().auto !== "function") return "";
    try {
      var result = U().auto();
      if (result && typeof result === "object") return String(result.reason || "");
      return typeof result === "string" ? result : "";
    } catch (error) {
      return "";
    }
  }

  function captureFocus(container) {
    if (!container) return null;
    var active = document.activeElement;
    if (!active || !container.contains(active)) return null;
    var path = [];
    var node = active;
    while (node && node !== container) {
      var parent = node.parentElement;
      if (!parent) return null;
      path.unshift(Array.prototype.indexOf.call(parent.children, node));
      node = parent;
    }
    return {
      path: path,
      start: typeof active.selectionStart === "number" ? active.selectionStart : null,
      end: typeof active.selectionEnd === "number" ? active.selectionEnd : null
    };
  }

  function restoreFocus(container, snapshot) {
    if (!container || !snapshot || !snapshot.path || !snapshot.path.length) return;
    var node = container;
    for (var index = 0; index < snapshot.path.length; index += 1) {
      var child = node && node.children ? node.children[snapshot.path[index]] : null;
      if (!child) return;
      node = child;
    }
    if (!node || typeof node.focus !== "function") return;
    try {
      node.focus({ preventScroll: true });
      if (snapshot.start !== null && typeof node.setSelectionRange === "function") {
        node.setSelectionRange(snapshot.start, snapshot.end === null ? snapshot.start : snapshot.end);
      }
    } catch (error) {
      return;
    }
  }

  function fallbackThreadHtml() {
    return '<section class="ct-card c2-fallback">'
      + '<label class="c2-fallback-label" for="prompt">你的需求</label>'
      + '<textarea id="prompt" class="c2-fallback-input" maxlength="12000" rows="5" '
      + 'placeholder="描述画面、情绪和用途">' + esc(S().prompt || "") + "</textarea>"
      + '<p class="c2-fallback-note">直接写一句想法，其余参数由可用模型与工作流匹配。</p>'
      + "</section>";
  }

  function renderThread() {
    var thread = document.getElementById("thread");
    if (!thread) return;
    var html = "";
    if (window.C2Controls && typeof window.C2Controls.render === "function") {
      try {
        html = window.C2Controls.render();
      } catch (error) {
        html = fallbackThreadHtml();
        toast(error && error.message ? error.message : "参数面板渲染失败");
      }
    } else {
      html = fallbackThreadHtml();
    }
    thread.innerHTML = String(html == null ? "" : html);
    createIcons();
  }

  function renderHeader() {
    var badge = document.getElementById("aiStateBadge");
    if (!badge) return;
    var studio = S();
    var c2 = studio.c2 || {};
    var text = "AI 决策";
    var icon = "sparkles";
    var manual = false;
    if (state.generating) {
      text = "正在生成";
      icon = "loader-circle";
    } else if (c2.quality === "深度优化") {
      text = "深度优化";
    } else if (c2.quality === "快速出图") {
      text = "快速出图";
    } else if (c2.enhance === "创意发挥") {
      text = "创意增强";
    } else if (Object.keys(studio.locks || {}).some(function (key) {
      return Boolean(studio.locks[key]);
    })) {
      text = "保留手动项";
      icon = "lock-keyhole";
      manual = true;
    }
    badge.classList.toggle("is-manual", manual);
    badge.innerHTML = '<i data-lucide="' + icon + '" aria-hidden="true"></i><span>' + esc(text) + "</span>";
  }

  function renderToolbar(active, version, pending, previous) {
    var toolbar = document.getElementById("stageToolbar");
    if (!toolbar) return;
    var source = activeSource(active);
    var previousSource = previous ? activeSource(previous) : "";
    var failedActive = Boolean(active && active.failed === true);
    var uncertainActive = Boolean(active && isUncertainItem(active));
    var title = (failedActive && "生成失败")
      || (uncertainActive && "待核对")
      || (active && active.title)
      || (source ? "当前画面" : "等待第一张画面");
    // 失败/待核对卡片用文字标题，绝不显示 v0。
    var sub = failedActive
      ? "失败 · 未出图，可按处理办法重试"
      : uncertainActive
        ? "待核对 · 请勿重复提交"
        : active
          ? (hasRealImage(active) ? "v" + version : "暂无成图") + " · " + (pending ? "待选作品" : "Studio 输出")
          : "输入需求后直接生成";
    var canCompare = Boolean(source && previousSource);
    var compareHtml = canCompare
      ? '<div class="c-compare-switch" role="group" aria-label="对比视图">'
        + '<button class="c-compare-btn' + (state.compare === "single" ? " is-active" : "") + '" type="button" '
        + 'data-view="single" aria-label="单图查看" title="单图查看" aria-pressed="' + (state.compare === "single" ? "true" : "false") + '">'
        + '<i data-lucide="image" aria-hidden="true"></i></button>'
        + '<button class="c-compare-btn' + (state.compare === "before" ? " is-active" : "") + '" type="button" '
        + 'data-view="before" aria-label="只看修改前" title="只看修改前" aria-pressed="' + (state.compare === "before" ? "true" : "false") + '">'
        + '<i data-lucide="history" aria-hidden="true"></i></button>'
        + '<button class="c-compare-btn' + (state.compare === "split" ? " is-active" : "") + '" type="button" '
        + 'data-view="split" aria-label="分屏对比" title="分屏对比" aria-pressed="' + (state.compare === "split" ? "true" : "false") + '">'
        + '<i data-lucide="columns-2" aria-hidden="true"></i></button>'
        + '<button class="c-compare-btn' + (state.compare === "after" ? " is-active" : "") + '" type="button" '
        + 'data-view="after" aria-label="只看当前版本" title="只看当前版本" aria-pressed="' + (state.compare === "after" ? "true" : "false") + '">'
        + '<i data-lucide="sparkles" aria-hidden="true"></i></button>'
        + "</div>"
      : "";
    toolbar.innerHTML = '<div class="c-version-identity">'
      + '<span class="c-version-dot"><i data-lucide="image" aria-hidden="true"></i></span>'
      + '<span class="c-version-copy"><strong title="' + esc(title) + '">' + esc(title) + "</strong>"
      + "<span>" + esc(sub) + "</span></span></div>"
      + compareHtml
      + '<div class="c-toolbar-actions">'
      + '<button class="c-tool-btn" type="button" data-action="zoom" aria-label="放大查看当前画面" title="放大查看"'
      + (source ? "" : " disabled") + '><i data-lucide="maximize-2" aria-hidden="true"></i></button>'
      + "</div>";
  }

  function compareSplit() {
    if (state.compare === "before") return 100;
    if (state.compare === "after") return 0;
    return clamp(state.split, 0, 100, 50);
  }

  function renderViewerBody(items, active, index, previous) {
    var body = document.getElementById("viewerBody");
    if (!body) return;
    var source = activeSource(active);
    var previousSource = previous ? activeSource(previous) : "";
    var comparing = state.compare !== "single" && Boolean(source && previousSource);

    // 无图任务按状态直出画布：失败给「原因 + 处理办法」；中断的「待核对」任务
    // 只给核对入口，绝不引导重跑（后端已写「勿重复提交」）。
    if (active && !source && (active.failed === true || isUncertainItem(active))) {
      var failure = active.failure && typeof active.failure === "object" ? active.failure : {};
      var reviewing = active.failed !== true && isUncertainItem(active);
      if (reviewing) {
        body.innerHTML = '<div class="c-viewer-failure is-review" role="status" data-viewer-review>'
          + '<span class="c-viewer-failure-icon"><i data-lucide="shield-question" aria-hidden="true"></i></span>'
          + "<strong>" + esc(failure.title || "待核对") + "</strong>"
          + '<p class="c-viewer-failure-reason"><span>原因</span>' + esc(failure.reason || "任务在提交或等待结果时中断，服务端尚未确认最终产物。") + "</p>"
          + '<p class="c-viewer-failure-advice"><span>下一步</span>' + esc(failure.advice || "请先核对任务，让服务端确认队列结果；确认前不要重复提交，以免出现重复作品。") + "</p>"
          + '<div class="c-viewer-empty-actions">'
          + '<button class="c-small-btn is-primary" type="button" data-action="reconcile-job">'
          + '<i data-lucide="search-check" aria-hidden="true"></i><span>核对任务</span></button>'
          + '<button class="c-small-btn" type="button" data-action="focus-prompt">'
          + '<i data-lucide="pen-line" aria-hidden="true"></i><span>回到需求</span></button>'
          + '<button class="c-small-btn" type="button" data-action="gallery">'
          + '<i data-lucide="layout-grid" aria-hidden="true"></i><span>打开作品库</span></button>'
          + "</div></div>";
        return;
      }
      body.innerHTML = '<div class="c-viewer-failure" role="alert" data-viewer-failure>'
        + '<span class="c-viewer-failure-icon"><i data-lucide="triangle-alert" aria-hidden="true"></i></span>'
        + "<strong>" + esc(failure.title || "生成失败") + "</strong>"
        + '<p class="c-viewer-failure-reason"><span>原因</span>' + esc(failure.reason || "本次任务没有完成，具体原因未记录。") + "</p>"
        + '<p class="c-viewer-failure-advice"><span>处理办法</span>' + esc(failure.advice || "请检查服务状态后重试。") + "</p>"
        + '<div class="c-viewer-empty-actions">'
        + '<button class="c-small-btn" type="button" data-action="retry-failed">'
        + '<i data-lucide="rotate-ccw" aria-hidden="true"></i><span>用相同需求重试</span></button>'
        + '<button class="c-small-btn" type="button" data-action="focus-prompt">'
        + '<i data-lucide="pen-line" aria-hidden="true"></i><span>回到需求</span></button>'
        + '<button class="c-small-btn" type="button" data-action="gallery">'
        + '<i data-lucide="layout-grid" aria-hidden="true"></i><span>打开作品库</span></button>'
        + "</div></div>";
      return;
    }

    if (!source) {
      var hasRecord = Boolean(active);
      var unsafe = hasRecord && active.src && !safeSrc(active.src);
      var emptyTitle = !items.length ? "还没有作品" : (unsafe ? "图片地址未通过同源校验" : "当前作品暂无可用图片");
      var noModels = !(Array.isArray(S().models) && S().models.some(function (model) {
        return model && model.kind === "base" && model.available !== false;
      }));
      var presetCount = Array.isArray(S().entries) ? S().entries.length : 0;
      var emptyCopy = !items.length
        ? (noModels
          ? "还没有扫到模型：到资源库添加模型目录并扫描，工作台已内置 " + presetCount + " 个预置工作流。"
          : "输入一句需求开始真实生成，或从作品库选择历史作品继续创作。")
        : (unsafe ? "外部图片地址已阻止加载。" : "这张记录没有可显示的图片；如果是刚提交的任务，生成完成后会自动出现。");
      body.innerHTML = '<div class="c-viewer-empty">'
        + '<span class="c-viewer-empty-icon"><i data-lucide="' + (hasRecord ? "image-off" : "sparkles") + '" aria-hidden="true"></i></span>'
        + "<strong>" + esc(emptyTitle) + "</strong>"
        + "<p>" + esc(emptyCopy) + "</p>"
        + '<div class="c-viewer-empty-actions">'
        + (noModels && !items.length ? '<button class="c-small-btn" type="button" data-action="open-resources">'
          + '<i data-lucide="scan" aria-hidden="true"></i><span>去资源库扫描模型</span></button>' : "")
        + '<button class="c-small-btn" type="button" data-action="focus-prompt">'
        + '<i data-lucide="pen-line" aria-hidden="true"></i><span>回到需求</span></button>'
        + (items.length ? '<button class="c-small-btn" type="button" data-action="gallery">'
          + '<i data-lucide="layout-grid" aria-hidden="true"></i><span>打开作品库</span></button>' : "")
        + "</div></div>";
      return;
    }

    if (!comparing) {
      var title = (active && active.title) || "当前画面";
      body.innerHTML = '<img class="c-single-image" id="singlePreview" src="' + esc(source)
        + '" alt="' + esc(title) + '" draggable="false">';
      return;
    }

    var split = compareSplit();
    var currentVersion = versionNumber(items, index);
    var previousIndex = items.findIndex(function (item) {
      return item && String(item.id) === String(previous.id);
    });
    var previousVersion = previousIndex >= 0 ? versionNumber(items, previousIndex) : Math.max(1, currentVersion - 1);
    body.innerHTML = '<div class="c-compare-stage" id="compareStage">'
      + '<img class="c-compare-img" src="' + esc(previousSource) + '" alt="修改前版本 v'
      + previousVersion + '" draggable="false">'
      + '<img class="c-compare-overlay" id="compareOverlay" src="' + esc(source)
      + '" alt="当前版本 v' + currentVersion + '" draggable="false">'
      + '<span class="c-compare-tag is-before" id="beforeTag">'
      + '<i data-lucide="history" aria-hidden="true"></i>修改前 · v' + previousVersion + "</span>"
      + '<span class="c-compare-tag is-after" id="afterTag">'
      + '<i data-lucide="sparkles" aria-hidden="true"></i>当前 · v' + currentVersion + "</span>"
      + '<div class="c-compare-line" id="compareLine">'
      + '<span class="c-compare-knob"><i data-lucide="chevrons-left-right" aria-hidden="true"></i></span></div>'
      + '<input class="c-compare-hit" id="compareRange" type="range" min="0" max="100" step="1" value="'
      + split + '" aria-label="拖动查看修改前后" aria-valuetext="左侧修改前占 ' + split + '%">'
      + "</div>";
    applySplitToDom(split);
  }

  function renderViewerFoot(active, previous) {
    var foot = document.getElementById("viewerFoot");
    if (!foot) return;
    if (!active) {
      foot.innerHTML = "";
      return;
    }
    var meta = configSummary(active);
    var comparing = state.compare !== "single" && previous && activeSource(previous);
    foot.innerHTML = '<span class="c-meta-chip"><i data-lucide="sliders-horizontal" aria-hidden="true"></i>'
      + esc(meta) + "</span>"
      + (comparing
        ? '<span class="c-meta-chip is-compare"><i data-lucide="columns-2" aria-hidden="true"></i>拖动对比修改前后</span>'
        : "")
      // 已出图但任务被标记「待核对」时，仍然只给核对入口，不给重跑入口。
      + (active && isUncertainItem(active) && activeSource(active)
        ? '<button class="c-meta-chip is-review" type="button" data-action="reconcile-job">'
          + '<i data-lucide="shield-question" aria-hidden="true"></i>任务待核对，先核对结果</button>'
        : "");
  }

  function renderPromptLog(active) {
    var original = itemOriginal(active);
    var effective = itemEffective(active);
    var rounds = itemRoundLog(active);
    var originalText = original || "未填写文字需求";
    var effectiveText = effective || originalText;
    var roundsHtml = rounds.length
      ? '<ol class="c2-round-list">' + rounds.map(function (entry) {
        return "<li>" + esc(entry) + "</li>";
      }).join("") + "</ol>"
      : '<p class="c2-log-empty">暂无轮次记录</p>';
    return '<details class="c2-log" data-c2-log' + (state.promptDetailsOpen ? " open" : "") + ">"
      + '<summary><span><i data-lucide="list-tree" aria-hidden="true"></i>提示与轮次</span>'
      + "<small>" + (rounds.length ? rounds.length + " 轮" : "可查看") + "</small></summary>"
      + '<div class="c2-log-body">'
      + '<div class="c2-prompt-block">'
      + '<div class="c2-prompt-head"><span>原始需求</span>'
      + '<button type="button" data-action="restore-original"' + (original ? "" : " disabled") + ">恢复</button></div>"
      + '<p class="' + (original ? "" : "is-empty") + '">' + esc(originalText) + "</p>"
      + "</div>"
      + '<div class="c2-prompt-block">'
      + '<div class="c2-prompt-head"><span>实际提示</span>'
      + '<button type="button" data-action="apply-effective"' + (effective ? "" : " disabled") + ">采用</button></div>"
      + '<p class="' + (effective ? "" : "is-empty") + '">' + esc(effectiveText) + "</p>"
      + "</div>"
      + '<div class="c2-round-block">'
      + '<div class="c2-prompt-head"><span>轮次记录</span></div>'
      + roundsHtml
      + "</div></div></details>";
  }

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function localEditState() {
    if (!isObject(state.localEdit)) {
      state.localEdit = {
        open: false,
        mode: "online",
        onlineConsent: false,
        // 异常兜底重建同样走「自动」：空串表示不传 family，由后端按
        // qwen → fibo2 → krea2 → moss 的顺序选择，不能写死某个系列。
        family: LOCAL_EDIT_FAMILY_AUTO,
        polarity: "white_edit",
        mask: null,
        uploading: false,
        blockers: []
      };
    }
    if (!Array.isArray(state.localEdit.blockers)) state.localEdit.blockers = [];
    if (!["online", "manual"].includes(state.localEdit.mode)) state.localEdit.mode = "online";
    var storedConsent = false;
    try {
      storedConsent = Boolean(window.localStorage && window.localStorage.getItem(ONLINE_CONSENT_KEY) === "1");
    } catch (error) {
      storedConsent = false;
    }
    if (storedConsent) state.localEdit.onlineConsent = true;
    else if (state.localEdit.onlineConsent !== true) state.localEdit.onlineConsent = false;
    if (state.localEdit.family && !LOCAL_EDIT_FAMILIES.includes(state.localEdit.family)) {
      state.localEdit.family = LOCAL_EDIT_FAMILY_AUTO;
    }
    if (!["white_edit", "black_edit"].includes(state.localEdit.polarity)) {
      state.localEdit.polarity = "white_edit";
    }
    return state.localEdit;
  }

  function rememberOnlineConsent() {
    var local = localEditState();
    local.onlineConsent = true;
    try {
      if (window.localStorage) window.localStorage.setItem(ONLINE_CONSENT_KEY, "1");
    } catch (error) {
      /* Session consent still applies when storage is unavailable. */
    }
    return local;
  }

  function revokeOnlineConsent() {
    var local = localEditState();
    local.onlineConsent = false;
    try {
      if (window.localStorage) window.localStorage.removeItem(ONLINE_CONSENT_KEY);
    } catch (error) {
      /* Session consent is cleared even when storage is unavailable. */
    }
    return local;
  }

  function effectiveLocalMode(local) {
    var resolved = local || localEditState();
    if (isObject(resolved.mask)) return "manual";
    return resolved.mode === "manual" ? "manual" : "online";
  }

  function sharedLocalIntent(text) {
    try {
      var scope = typeof globalThis !== "undefined" ? globalThis : window;
      var intent = scope && scope.StudioAutoIntent;
      return Boolean(intent && typeof intent.isLocal === "function" && intent.isLocal(String(text || "")));
    } catch (error) {
      return false;
    }
  }

  function localParentId(active) {
    if (!active) return "";
    return String(active.imageId || active.image_id || active.id || "").trim();
  }

  function originalDimensions(active) {
    var record = active && isObject(active.renderRecord) ? active.renderRecord : {};
    var config = itemConfig(active);
    var width = positiveDimension(record.width) || positiveDimension(config.width);
    var height = positiveDimension(record.height) || positiveDimension(config.height);
    return width && height ? { width: width, height: height } : null;
  }

  function validTrustedMaskId(source, id) {
    if (source === "reference") return /^[0-9a-f]{64}\.(?:png|jpg|webp)$/i.test(id);
    if (source === "gallery") return /^[0-9a-f]{64}$/i.test(id);
    if (source === "studio") {
      return /^[a-zA-Z0-9_-]{1,160}$/.test(id)
        && !/^[0-9a-f]{64}\.(?:png|jpg|webp)$/i.test(id);
    }
    return false;
  }

  function currentReferenceCandidate() {
    var studio = S();
    var source = safeSrc(studio.ref);
    if (!source) return null;
    var info = isObject(studio.refInfo) ? studio.refInfo : {};
    var parsed;
    try {
      parsed = new window.URL(source, window.location && window.location.href || "about:blank");
    } catch (error) {
      return null;
    }
    var route = parsed.pathname.split("/").pop() || "";
    var queryId = parsed.searchParams.get("id") || "";
    var declared = String(info.source || "").trim().toLowerCase();
    var kind = "";
    if (declared === "reference") kind = "reference";
    else if (declared === "gallery" || declared === "remote") kind = "gallery";
    else if (declared === "studio" || declared === "task") kind = "studio";
    if (route === "reference") kind = "reference";
    else if (route === "gallery-image") kind = "gallery";
    else if (route === "image" && !kind) kind = "studio";
    var ids = [queryId, String(info.id || "").trim()].filter(Boolean);
    var id = ids.find(function (value) { return validTrustedMaskId(kind, value); }) || "";
    if (!kind || !id) return null;
    var width = numberOr(info.width, 0);
    var height = numberOr(info.height, 0);
    return {
      source: kind,
      id: id,
      width: width > 0 ? Math.round(width) : null,
      height: height > 0 ? Math.round(height) : null,
      label: kind === "reference" ? "当前参考素材" : kind === "gallery" ? "当前图库作品" : "当前 Studio 成图"
    };
  }

  function maskDimensions(mask) {
    if (!isObject(mask)) return null;
    var width = Number(mask.width);
    var height = Number(mask.height);
    return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0
      ? { width: width, height: height }
      : null;
  }

  function maskMismatch(active, mask) {
    var original = originalDimensions(active);
    var selected = maskDimensions(mask);
    if (!original || !selected) return null;
    if (original.width === selected.width && original.height === selected.height) return null;
    return {
      original: original,
      mask: selected
    };
  }

  function maskSourceLabel(mask) {
    if (!isObject(mask)) return "未选择遮罩";
    if (mask.label) return String(mask.label);
    if (mask.source === "reference") return "参考素材遮罩";
    if (mask.source === "gallery") return "图库遮罩";
    if (mask.source === "studio") return "Studio 遮罩";
    return "遮罩";
  }

  function localEditHint(active) {
    var local = localEditState();
    var mode = effectiveLocalMode(local);
    var online = mode === "online";
    var repaint = local.family === "moss" || local.family === "krea2";
    var familyLabel = local.family === "krea2" ? "Krea2"
      : local.family === "moss" ? "MOSS"
        : local.family === "fibo2" ? "FIBO2"
          : local.family === "qwen" ? "Qwen"
            : "自动（Qwen → FIBO2 → Krea2 → MOSS）";
    if (!active) return "先选择一张 Studio 成图。";
    if (!localParentId(active)) return "当前作品缺少有效编号，不能作为局部编辑原图。";
    var original = originalDimensions(active);
    var familyNote = repaint
      ? familyLabel + " 为局部重绘，将使用原图"
        + (original ? " " + original.width + "×" + original.height : "") + " 尺寸。"
      : (local.family ? "" : familyLabel + "：由后端按本机可用模型挑选，失败会自动换下一个系列。");
    if (online && !local.onlineConsent) {
      return familyNote + "首次线上识别需征得同意：会把当前图缩略图和修改要求发送给 DSH 已配置的视觉模型，用于识别修改轮廓并交给 Studio 直接生成遮罩；不同意不会调用或生成。";
    }
    if (online) {
      return familyNote + "线上识别轮廓，Studio 直接生成遮罩；可随时改用手动遮罩。";
    }
    if (!active.renderRecord) return "当前作品缺少可核实的任务记录，请选择有参数记录的 Studio 成图。";
    if (!original) return "原图尺寸未记录，无法按原图尺寸执行局部重绘；请重新选择有尺寸记录的 Studio 成图。";
    if (!isObject(local.mask)) {
      return familyNote + "尚未选择遮罩：选择本机 PNG，或使用当前参考素材作遮罩。";
    }
    var mismatch = maskMismatch(active, local.mask);
    if (mismatch) {
      return familyNote + "遮罩 " + mismatch.mask.width + "×" + mismatch.mask.height
        + " 与原图 " + mismatch.original.width + "×" + mismatch.original.height
        + " 尺寸不一致，请选择同尺寸二值 PNG。";
    }
    return familyNote + (local.mode === "online" ? "已有手动遮罩优先，不会被线上识别替换。" : "") + (repaint
      ? "已选择遮罩，提交后由计划检查核对局部重绘能力与原图尺寸。"
      : "已选择遮罩，提交后由计划检查核对尺寸、二值化与像素合成节点。");
  }

  function localEditBlocker(active, text) {
    var local = localEditState();
    var mode = effectiveLocalMode(local);
    if (!active) {
      return { code: "parent_required", field: "editSource", message: "先选择一张 Studio 成图。" };
    }
    if (!localParentId(active)) {
      return {
        code: "parent_record_required",
        field: "editSource",
        message: "当前作品缺少有效的 Studio 成图编号，请重新选择成图。"
      };
    }
    if (mode === "online") {
      if (!local.onlineConsent) {
        return {
          code: "online_consent_required",
          field: "onlineConsent",
          message: "首次线上识别需要同意：会把当前图的缩略图和修改要求发送给 DSH 已配置的视觉模型。请选择“同意并记住”，或改用手动遮罩。"
        };
      }
      if (!String(text || "").trim()) {
        return {
          code: "instruction_required",
          field: "prompt",
          message: "先补一句局部想改什么。"
        };
      }
      return null;
    }
    if (!active.renderRecord) {
      return {
        code: "parent_record_required",
        field: "editSource",
        message: "当前作品缺少可核实的 Studio 任务记录，请选择有参数记录的成图。"
      };
    }
    if (!originalDimensions(active)) {
      return {
        code: "original_size_required",
        field: "editSource",
        message: "原图尺寸未记录，无法按原图尺寸执行局部重绘；请重新选择有尺寸记录的 Studio 成图。"
      };
    }
    if (!isObject(local.mask)) {
      return {
        code: "mask_required",
        field: "mask",
        message: "缺遮罩：请选择本机 PNG 遮罩，或使用当前参考素材作遮罩。"
      };
    }
    if (!validTrustedMaskId(local.mask.source, String(local.mask.id || ""))) {
      return {
        code: "mask_untrusted",
        field: "mask",
        message: "遮罩来源未登记或编号无效，请重新选择本机 PNG 或本机参考素材。"
      };
    }
    var mismatch = maskMismatch(active, local.mask);
    if (mismatch) {
      return {
        code: "mask_size_mismatch",
        field: "mask",
        message: "遮罩 " + mismatch.mask.width + "×" + mismatch.mask.height
          + " 与原图 " + mismatch.original.width + "×" + mismatch.original.height
          + " 尺寸不一致，请选择同尺寸二值 PNG。"
      };
    }
    if (!String(text || "").trim()) {
      return {
        code: "instruction_required",
        field: "prompt",
        message: "先补一句局部想改什么。"
      };
    }
    return null;
  }

  function renderLocalEdit(active) {
    var local = localEditState();
    if (!local.open) return "";
    var mode = effectiveLocalMode(local);
    var onlineMode = mode === "online";
    var parentId = localParentId(active);
    var original = originalDimensions(active);
    var mask = isObject(local.mask) ? local.mask : null;
    var dims = maskDimensions(mask);
    var reference = currentReferenceCandidate();
    var uploading = Boolean(local.uploading);
    var blockers = Array.isArray(local.blockers) ? local.blockers : [];
    var maskText = mask
      ? maskSourceLabel(mask) + " · " + (dims ? dims.width + "×" + dims.height : "尺寸待检查")
      : onlineMode
        ? "线上识别（未选择手动遮罩）"
        : "尚未选择遮罩";
    var hint = localEditHint(active);
    var mismatch = maskMismatch(active, mask);
    var repaintFamily = local.family === "moss" || local.family === "krea2";
    var consentNeeded = onlineMode && !local.onlineConsent;
    var statusReady = mask
      ? Boolean(!mismatch && original)
      : Boolean(onlineMode && local.onlineConsent);
    var referenceUsed = Boolean(mask && reference
      && mask.source === reference.source && String(mask.id) === String(reference.id));

    return '<div class="c2-local-edit" id="localEditPanel" role="region" aria-label="局部编辑设置">'
      + '<div class="c2-local-row c2-local-mode-row">'
      + '<span class="c2-local-label">选区方式</span>'
      + '<div class="c2-local-segment c2-local-mode-segment" role="group" aria-label="选区方式">'
      + '<button type="button" data-action="set-local-mode" data-value="online" aria-pressed="'
      + (local.mode === "online" ? "true" : "false") + '">线上识别 <small>默认</small></button>'
      + '<button type="button" data-action="set-local-mode" data-value="manual" aria-pressed="'
      + (local.mode === "manual" ? "true" : "false") + '">手动遮罩</button>'
      + "</div>"
      + '<span class="c2-local-note">'
      + (mask ? "已有手动遮罩优先，清除后才使用线上识别" : "仅使用线上识别或手动遮罩，不自动切换")
      + (local.onlineConsent
        ? ' <button class="c2-local-link" type="button" data-action="revoke-online-consent">撤销线上授权</button>'
        : "")
      + "</span>"
      + "</div>"
      + (consentNeeded
        ? '<div class="c2-local-consent" role="note">'
          + '<div class="c2-local-consent-copy"><strong>首次线上识别需同意</strong>'
          + "<span>会把当前图的缩略图和修改要求发送给 DSH 已配置的视觉模型，用于线上识别轮廓，Studio 直接生成遮罩，不自动切换。</span></div>"
          + '<div class="c2-local-consent-actions">'
          + '<button class="c2-local-btn is-primary" type="button" data-action="grant-online-consent">同意并记住</button>'
          + '<button class="c2-local-btn" type="button" data-action="set-local-mode" data-value="manual">改用手动</button>'
          + "</div></div>"
        : "")
      + '<div class="c2-local-row">'
      + '<span class="c2-local-label">编辑系列</span>'
      + '<div class="c2-local-segment c2-local-family-segment" role="group" aria-label="局部编辑系列">'
      + '<button type="button" data-action="set-local-family" data-value="auto" aria-pressed="'
      + (local.family ? "false" : "true") + '" title="不指定系列，由服务端按本机可用模型挑选">自动 <small>默认</small></button>'
      + '<button type="button" data-action="set-local-family" data-value="qwen" aria-pressed="'
      + (local.family === "qwen" ? "true" : "false") + '">Qwen <small>首选</small></button>'
      + '<button type="button" data-action="set-local-family" data-value="fibo2" aria-pressed="'
      + (local.family === "fibo2" ? "true" : "false") + '">FIBO2</button>'
      + '<button type="button" data-action="set-local-family" data-value="moss" aria-pressed="'
      + (local.family === "moss" ? "true" : "false") + '" title="MOSS 局部重绘，使用原图尺寸">MOSS <small>局部重绘</small></button>'
      + '<button type="button" data-action="set-local-family" data-value="krea2" aria-pressed="'
      + (local.family === "krea2" ? "true" : "false") + '" title="Krea2 局部重绘，使用原图尺寸">Krea2 <small>局部重绘</small></button>'
      + "</div>"
      + '<span class="c2-local-note">明确选定，不自动切换；MOSS/Krea2 按局部重绘并使用原图尺寸</span>'
      + "</div>"
      + '<div class="c2-local-row c2-local-mask-row">'
      + '<span class="c2-local-label">' + (onlineMode ? "手动遮罩（优先）" : "选区遮罩") + "</span>"
      + '<input class="c2-local-file" id="localMaskFile" type="file" accept="image/png,.png" '
      + 'aria-label="选择本机 PNG 遮罩">'
      + '<button class="c2-local-btn" type="button" data-action="choose-local-mask"'
      + (uploading ? " disabled" : "") + ">"
      + '<i data-lucide="file-image" aria-hidden="true"></i><span>'
      + (uploading ? "读取中…" : "选择遮罩 PNG") + "</span></button>"
      + (reference
        ? '<button class="c2-local-btn" type="button" data-action="use-reference-mask">'
          + '<i data-lucide="image-plus" aria-hidden="true"></i><span>'
          + (referenceUsed ? "已用当前参考素材" : "用当前参考素材作遮罩") + "</span></button>"
        : "")
      + (mask
        ? '<button class="c2-local-btn is-quiet" type="button" data-action="clear-local-mask">清除</button>'
        : "")
      + (mask && local.mode === "online" ? '<span class="c2-local-note">已有手动遮罩优先</span>' : "")
      + (reference ? '<span class="c2-local-note">已有参考素材保留</span>' : "")
      + "</div>"
      + '<div class="c2-local-status' + (statusReady ? " is-ready" : " is-warning") + '">'
      + '<span><i data-lucide="image" aria-hidden="true"></i>原图 '
      + esc(parentId ? parentId.slice(0, 16) : "未选择") + " · "
      + esc(original
        ? original.width + "×" + original.height
        : (onlineMode ? "尺寸由服务端按原图核对" : "尺寸未记录")) + "</span>"
      + '<span><i data-lucide="scan-search" aria-hidden="true"></i>遮罩 ' + esc(maskText) + "</span>"
      + '<strong>' + esc(hint) + "</strong>"
      + "</div>"
      + '<div class="c2-local-row">'
      + '<span class="c2-local-label">选区含义</span>'
      + '<div class="c2-local-segment" role="group" aria-label="遮罩极性">'
      + '<button type="button" data-action="set-local-polarity" data-value="white_edit" aria-pressed="'
      + (local.polarity === "white_edit" ? "true" : "false") + '">白色选区（默认）</button>'
      + '<button type="button" data-action="set-local-polarity" data-value="black_edit" aria-pressed="'
      + (local.polarity === "black_edit" ? "true" : "false") + '">反相选择</button>'
      + "</div>"
      + '<span class="c2-local-note">'
      + (onlineMode && !mask
        ? (repaintFamily
          ? "线上识别轮廓后由 Studio 直接生成局部重绘遮罩；MOSS/Krea2 沿用原图尺寸"
          : "手动遮罩可选白色/反相；线上识别轮廓后由 Studio 直接生成选区")
        : (repaintFamily ? "仅重绘选区；MOSS/Krea2 为局部重绘，沿用原图尺寸" : "白色/反相后可改，其余由合成链保留"))
      + "</span>"
      + "</div>"
      + (blockers.length
        ? '<ul class="c2-local-blockers" role="alert">' + blockers.map(function (item) {
          return "<li>" + esc(item && (item.message || item.code) || "局部编辑被阻止") + "</li>";
        }).join("") + "</ul>"
        : "")
      + "</div>";
  }

  function clearLocalMaskTransfer() {
    localMaskUploadGeneration += 1;
    var local = localEditState();
    local.mask = null;
    local.mode = "online";
    local.uploading = false;
    local.blockers = [];
  }

  async function handleLocalMaskFile(file) {
    var local = localEditState();
    if (!file) return false;
    var upload = U().uploadLocalMask;
    if (typeof upload !== "function") {
      var unavailable = "本机遮罩接口尚未就绪。";
      local.blockers = [{ code: "mask_upload_unavailable", field: "mask", message: unavailable }];
      toast(unavailable);
      renderStage();
      return false;
    }
    localMaskUploadGeneration += 1;
    var generation = localMaskUploadGeneration;
    var parentId = localParentId(activeItem());
    local.uploading = true;
    local.blockers = [];
    renderStage();
    try {
      var uploaded = await upload(file);
      if (generation !== localMaskUploadGeneration || parentId !== localParentId(activeItem())) {
        return false;
      }
      var result = isObject(uploaded) ? uploaded : {};
      if (result.source !== "reference" || !validTrustedMaskId(result.source, String(result.id || ""))) {
        throw Error("本机遮罩接口返回的来源或编号无效");
      }
      var width = Number(result.width);
      var height = Number(result.height);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw Error("本机遮罩接口未返回有效尺寸");
      }
      var fileName = String(file.name || "").trim().slice(0, 120) || "本机 PNG 遮罩";
      local.uploading = false;
      local.mode = "manual";
      local.mask = {
        source: "reference",
        id: String(result.id),
        width: width,
        height: height,
        label: "本机遮罩 · " + fileName,
        fileName: fileName
      };
      local.blockers = [];
      renderStage();
      return true;
    } catch (error) {
      if (generation !== localMaskUploadGeneration) return false;
      var message = error && error.message ? String(error.message) : "读取本机 PNG 遮罩失败，请重试";
      local.uploading = false;
      local.blockers = [{ code: "mask_upload_failed", field: "mask", message: message }];
      toast(message);
      renderStage();
      return false;
    }
  }

  function useReferenceMask() {
    var reference = currentReferenceCandidate();
    if (!reference) {
      toast("当前没有可用的本机参考素材，请选择本机 PNG 或先添加参考素材");
      return false;
    }
    var local = localEditState();
    local.mode = "manual";
    local.mask = {
      source: reference.source,
      id: reference.id,
      width: reference.width,
      height: reference.height,
      label: reference.label
    };
    local.blockers = [];
    renderStage();
    return true;
  }

  function renderIteration(items, index, active, previous) {
    var panel = document.getElementById("iterationPanel");
    if (!panel) return;
    var hasActive = Boolean(active);
    var local = localEditState();
    var localOpen = Boolean(local.open);
    var source = activeSource(active);
    var comparing = state.compare !== "single";
    var canCompare = Boolean(hasActive && previous && source && activeSource(previous));
    var pending = Boolean(active && active.pending);
    var fav = Boolean(active && active.fav);
    var title = (active && active.title) || "尚无当前作品";
    var disabled = hasActive ? "" : " disabled";
    // 待核对任务：后端已写「勿重复提交」，有图也一样。迭代/复刻都是重新提交，
    // 必须和「重试」一样被拦下，只保留核对入口。
    var uncertain = Boolean(active && isUncertainItem(active));
    var rerunDisabled = hasActive && !uncertain ? "" : " disabled";
    var rerunTitle = uncertain ? ' title="任务待核对，请先点「核对任务」，确认前不要重复提交"' : "";
    var draft = state.iterationDraft || "";
    var submitDisabled = state.generating || !hasActive || uncertain || !draft.trim() ? " disabled" : "";
    if (panel.classList && typeof panel.classList.toggle === "function") {
      panel.classList.toggle("has-local-edit", localOpen);
    }
    panel.innerHTML = '<div class="c2-iter-head">'
      + '<div class="c2-iter-heading">'
      + '<strong>继续修改当前作品</strong>'
      + '<span title="' + esc(title) + '">' + esc(title) + "</span></div>"
      + (uncertain
        ? '<button class="c2-iter-bind is-review" type="button" data-action="reconcile-job">'
          + '<i data-lucide="shield-question" aria-hidden="true"></i>任务待核对，先核对再继续</button>'
        : '<span class="c2-iter-bind"><i data-lucide="link-2" aria-hidden="true"></i>已绑定所选作品</span>')
      + "</div>"
      + '<div class="c2-iter-compose">'
      + '<textarea class="c2-iter-input" id="iterationInput" rows="1" maxlength="160" '
      + 'placeholder="说说怎么改，例如更冷一些" title="同种子重新生成也可能改变构图细节" aria-label="修改当前作品的指令"'
      + (hasActive ? "" : " disabled") + ">" + esc(draft) + "</textarea>"
      + '<button class="c2-iter-submit" type="button" data-action="iterate"' + submitDisabled + rerunTitle + ">"
      + '<i data-lucide="arrow-up" aria-hidden="true"></i><span>生成新版</span></button>'
      + "</div>"
      + '<div class="c2-iter-options">'
      + '<label class="c2-check"><input type="checkbox" id="keepSeed"' + (state.keepSeed ? " checked" : "") + ">"
      + "<span>保持种子</span></label>"
      + '<label class="c2-check"><input type="checkbox" id="keepComposition"' + (state.keepComposition ? " checked" : "") + ">"
      + "<span>保持画幅</span></label>"
      + '<button class="c2-inline-link" type="button" data-action="open-iterate">自动多轮</button>'
      + '<button class="c2-local-toggle" type="button" data-action="toggle-local-edit" aria-expanded="'
      + (localOpen ? "true" : "false") + '" aria-controls="localEditPanel">'
      + '<i data-lucide="scan-search" aria-hidden="true"></i><span>'
      + (localOpen ? "收起局部" : "局部编辑") + "</span></button>"
      + '<span class="c2-iter-shortcut">Ctrl ↵</span>'
      + "</div>"
      + renderLocalEdit(active)
      + '<div class="c2-iter-actions" role="group" aria-label="当前作品操作">'
      + '<button type="button" data-action="retry"' + rerunDisabled + rerunTitle + '><i data-lucide="refresh-cw" aria-hidden="true"></i><span>复刻</span></button>'
      + '<button class="c2-upscale-trigger" type="button" data-action="upscale"' + (hasActive && source ? "" : " disabled") + '><i data-lucide="image-upscale" aria-hidden="true"></i><span>超分</span></button>'
      + '<button type="button" id="compareLatestBtn" data-action="compare-latest"'
      + (canCompare ? "" : " disabled") + ' aria-pressed="' + (comparing && canCompare ? "true" : "false") + '">'
      + '<i data-lucide="columns-2" aria-hidden="true"></i><span>' + (comparing && canCompare ? "退出对比" : "对比上一版") + "</span></button>"
      + '<button type="button" data-action="toggle-fav"' + disabled + ' aria-pressed="' + fav + '">'
      + '<i data-lucide="heart" aria-hidden="true"></i><span>' + (fav ? "已收藏" : "收藏") + "</span></button>"
      + '<button class="c2-more-toggle" type="button" data-action="toggle-more" aria-expanded="' + (state.moreOpen ? "true" : "false") + '" aria-controls="moreActions">'
      + '<i data-lucide="ellipsis" aria-hidden="true"></i><span>' + (state.moreOpen ? "收起" : "更多") + "</span></button>"
      + "</div>"
      + '<div class="c2-more-menu" id="moreActions" role="group" aria-label="更多作品操作"' + (state.moreOpen ? "" : " hidden") + ">"
      + '<button type="button" data-action="open-reference"' + disabled + '><i data-lucide="image-plus" aria-hidden="true"></i><span>参考</span></button>'
      + '<button type="button" data-action="history-versions"' + disabled + '><i data-lucide="history" aria-hidden="true"></i><span>历史版本</span></button>'
      + '<button type="button" data-action="reuse-config"' + (hasActive && active.config ? "" : " disabled") + '><i data-lucide="copy-check" aria-hidden="true"></i><span>采用参数</span></button>'
      + (pending
        ? '<button type="button" data-action="keep-item"' + disabled + '><i data-lucide="check" aria-hidden="true"></i><span>保留</span></button>'
        : '<button type="button" data-action="set-pending"' + disabled + '><i data-lucide="circle-dot" aria-hidden="true"></i><span>待选</span></button>')
      + '<button class="is-danger" type="button" data-action="trash-item"' + disabled + ">"
      + '<i data-lucide="trash-2" aria-hidden="true"></i><span>移入回收站</span></button>'
      + "</div>"
      + renderPromptLog(active);
  }

  function thumbImage(item) {
    var source = safeSrc(item && item.src);
    if (!source && item && item.failed === true) {
      return '<span class="c-thumb-unavailable is-failed">生成失败</span>';
    }
    if (!source && isUncertainItem(item)) {
      return '<span class="c-thumb-unavailable is-review">待核对</span>';
    }
    return source
      ? '<img src="' + esc(source) + '" alt="" draggable="false">'
      : '<span class="c-thumb-unavailable">图片不可用</span>';
  }

  function renderThumbRail(items, index, activeChanged) {
    var rail = document.getElementById("thumbRail");
    if (!rail) return;
    var focusedPending = false;
    var previousScroll = rail.scrollLeft;
    var alternatives = alternativeItems();
    var showAlternatives = state.showAlternatives && alternatives.length > 0;
    if (!alternatives.length) state.showAlternatives = false;
    var toggle = document.getElementById("alternativesBtn");
    if (toggle) {
      toggle.hidden = alternatives.length === 0;
      toggle.textContent = showAlternatives
        ? "返回版本"
        : "备选 " + alternatives.length;
      toggle.setAttribute("aria-pressed", showAlternatives ? "true" : "false");
    }
    if (showAlternatives) {
      rail.innerHTML = alternatives.map(function (item, itemIndex) {
        var round = numberOr(item.round, 0);
        var label = (round ? "第 " + round + " 轮" : "备选") + (item.fav ? " · 收藏" : "");
        return '<button class="c-thumb-card c2-alt-thumb" type="button" role="listitem" '
          + 'data-alt-id="' + esc(item.id) + '" aria-label="采用备选 ' + (itemIndex + 1) + " " + esc(item.title || "") + '">'
          + thumbImage(item)
          + (item.fav ? '<span class="c-thumb-state is-fav" aria-hidden="true"><i data-lucide="heart"></i></span>' : "")
          + '<span class="c-thumb-tag">' + esc(label) + "</span>"
          + "</button>";
      }).join("");
      rail.scrollLeft = 0;
      updateRailButtons();
      return false;
    }
    var total = items.length;
    if (!total) {
      rail.innerHTML = '<div class="c-empty-thumbs">还没有历史版本，生成后会在这里保留</div>';
      updateRailButtons();
      return false;
    }
    rail.innerHTML = items.map(function (item, itemIndex) {
      var version = total - itemIndex;
      var active = itemIndex === index;
      var stateIcon = item.fav
        ? '<span class="c-thumb-state is-fav" aria-hidden="true"><i data-lucide="heart"></i></span>'
        : item.pending
          ? '<span class="c-thumb-state is-pending" aria-hidden="true"><i data-lucide="circle-dot"></i></span>'
          : "";
      // 失败/待核对任务不占版本号：缩略图直接写状态，不显示 v0。
      var tag;
      if (item.failed === true) tag = "失败";
      else if (!hasRealImage(item) && isUncertainItem(item)) tag = "待核对";
      else if (hasRealImage(item)) tag = "v" + versionNumber(items, itemIndex);
      else tag = "无图";
      if (item.failed === true || (!hasRealImage(item) && isUncertainItem(item))) {
        // 状态标签保持原样，不叠加待选/推荐。
      } else if (item.pending) tag += " · 待选";
      else if (item.review === "推荐") tag += " · 推荐";
      else if (item.review === "备选") tag += " · 备选";
      else if (item.fav) tag += " · 收藏";
      return '<button class="c-thumb-card' + (active ? " is-active" : "") + '" type="button" role="listitem" '
        + 'data-thumb-id="' + esc(item.id) + '" aria-label="查看 ' + esc(tag) + " " + esc(item.title || "历史版本") + '"'
        + (active ? ' aria-current="true"' : "") + ">"
        + thumbImage(item)
        + stateIcon
        + '<span class="c-thumb-tag">' + esc(tag) + "</span>"
        + "</button>";
    }).join("");
    rail.scrollLeft = previousScroll;
    var current = rail.querySelector(".is-active");
    if (current && (activeChanged || previousScroll === 0)) {
      centerThumb(rail, current, activeChanged ? "smooth" : "auto");
    }
    updateRailButtons();
    if (state.pendingThumbFocus) {
      var target = Array.from(rail.querySelectorAll("[data-thumb-id]")).find(function (node) {
        return node.dataset.thumbId === String(state.pendingThumbFocus);
      });
      state.pendingThumbFocus = "";
      if (target) {
        try {
          target.focus({ preventScroll: true });
          focusedPending = true;
        } catch (error) {
          /* Focus is best-effort. */
        }
      }
    }
    return focusedPending;
  }

  function renderStage() {
    var stage = document.querySelector(".c-stage-panel");
    var focusSnapshot = captureFocus(stage);
    var items = visibleItems();
    var index = activeIndex(items);
    var active = index >= 0 ? items[index] : null;
    var activeId = active ? String(active.id) : "";
    var activeChanged = state.lastActiveId !== activeId;
    var previous = comparisonItem(items, index, active);
    var source = activeSource(active);

    if (activeChanged && state.hasRendered) {
      state.compare = "single";
      state.split = 50;
      state.iterationDraft = "";
      state.draftItemId = activeId;
      state.moreOpen = false;
      clearLocalMaskTransfer();
    } else if (state.draftItemId !== activeId) {
      state.iterationDraft = "";
      state.draftItemId = activeId;
      state.moreOpen = false;
      clearLocalMaskTransfer();
    }
    if (!active) state.moreOpen = false;
    if (state.compare !== "single" && (!previous || !source || !activeSource(previous))) {
      state.compare = "single";
    }

    var version = versionNumber(items, index);
    renderToolbar(active, version, Boolean(active && active.pending), previous);
    renderViewerBody(items, active, index, previous);
    renderViewerFoot(active, previous);
    renderIteration(items, index, active, previous);
    var focusedThumb = renderThumbRail(items, index, activeChanged);

    var hint = document.getElementById("historyHint");
    if (hint) {
      var altCount = alternativeItems().length;
      var finished = finishedCount(items);
      var failedCount = items.filter(function (item) { return item && item.failed === true; }).length;
      hint.textContent = state.showAlternatives && altCount
        ? "点选备选即可采用"
        : (finished || failedCount)
          ? "共 " + finished + " 个成品"
            + (failedCount ? " · 失败 " + failedCount + " 项" : "")
            + (active && hasRealImage(active) ? " · 当前 v" + version : "")
          : "生成后保留每个历史版本";
    }

    state.lastActiveId = activeId;
    if (!focusedThumb) restoreFocus(stage, focusSnapshot);
    createIcons();
  }

  function dockMode() {
    if (!state.generating) return "idle";
    return state.cancelRequested ? "canceling" : "busy";
  }

  function progressPercent() {
    if (Number.isFinite(Number(state.progress.percent))) {
      return clamp(state.progress.percent, 0, 100, 0);
    }
    var round = numberOr(state.progress.round, 0);
    var total = numberOr(state.progress.total, 0);
    if (total > 0) return clamp(Math.round(round / total * 100), 4, 100);
    return 0;
  }

  function progressCopy() {
    var text = state.progress.text || "正在准备生成";
    var round = numberOr(state.progress.round, 0);
    var total = numberOr(state.progress.total, 0);
    if (state.cancelRequested) return "正在取消本次生成";
    if (/^正在识别目标/.test(text)) return text;
    if (total > 0 && round > 0) return "第 " + Math.min(round, total) + " / " + total + " 轮 · " + text;
    return "正在准备 · " + text;
  }

  function rebuildGenerateButton(mode) {
    var button = document.getElementById("generateBtn");
    if (!button) return;
    var focused = document.activeElement === button;
    if (mode === "idle") {
      button.dataset.action = "generate";
      button.classList.remove("is-busy");
      button.setAttribute("aria-busy", "false");
      button.innerHTML = '<i data-lucide="sparkles" aria-hidden="true"></i>'
        + '<span class="c-generate-copy"><strong>开始生成</strong>'
        + '<small id="generateSubline">AI 自动决定参数</small></span>';
    } else {
      button.dataset.action = "cancel-generate";
      button.classList.add("is-busy");
      button.setAttribute("aria-busy", "true");
      button.innerHTML = '<i data-lucide="' + (mode === "canceling" ? "loader-circle" : "square") + '" aria-hidden="true"></i>'
        + '<span class="c-generate-copy"><strong>' + (mode === "canceling" ? "正在取消" : "取消生成") + "</strong>"
        + '<small id="generateSubline">' + (mode === "canceling" ? "等待当前步骤结束" : "停止后保留已有作品") + "</small></span>";
    }
    createIcons();
    if (focused) {
      try { button.focus({ preventScroll: true }); } catch (error) { /* Focus is best-effort. */ }
    }
  }

  function updateDock() {
    var mode = dockMode();
    var button = document.getElementById("generateBtn");
    var saveButton = document.querySelector(".c2-save");
    var progress = document.getElementById("generateProgress");
    var progressText = document.getElementById("progressText");
    var progressTrack = document.getElementById("progressTrack");
    var progressFill = document.getElementById("progressFill");
    var subline = document.getElementById("generateSubline");
    if (state.dockMode !== mode) {
      state.dockMode = mode;
      rebuildGenerateButton(mode);
    }
    if (button) {
      button.disabled = !state.generating && typeof U().generate !== "function";
      button.setAttribute("aria-label", state.generating ? "取消当前生成" : "开始生成");
    }
    if (saveButton) saveButton.disabled = state.generating || typeof U().saveFlow !== "function";
    if (subline) {
      if (state.generating) subline.textContent = "点击上方按钮可取消";
      else if (typeof U().generate !== "function") subline.textContent = "生成接口尚未就绪";
      else subline.textContent = "AI 自动决定参数";
    }
    if (progress) progress.hidden = !state.generating;
    if (progressText) progressText.textContent = progressCopy();
    if (progressTrack) {
      var percent = progressPercent();
      progressTrack.classList.toggle("is-indeterminate", percent === 0 && state.generating);
      progressTrack.setAttribute("role", "progressbar");
      progressTrack.setAttribute("aria-valuemin", "0");
      progressTrack.setAttribute("aria-valuemax", "100");
      progressTrack.setAttribute("aria-valuenow", String(percent));
      progressTrack.setAttribute("aria-valuetext", progressCopy());
    }
    if (progressFill) progressFill.style.width = (progressPercent() || 24) + "%";
  }

  function updateIterationSubmit() {
    var input = document.getElementById("iterationInput");
    var button = document.querySelector('[data-action="iterate"]');
    if (!button) return;
    button.disabled = state.generating || !activeItem() || !String((input && input.value) || state.iterationDraft || "").trim();
  }

  function renderAll() {
    renderHeader();
    renderThread();
    renderStage();
    updateDock();
    createIcons();
    state.hasRendered = true;
    state.lastActiveId = S().active ? String(S().active) : "";
  }

  function applySplitToDom(value) {
    var split = clamp(value, 0, 100, 50);
    state.split = split;
    var overlay = document.getElementById("compareOverlay");
    var line = document.getElementById("compareLine");
    var range = document.getElementById("compareRange");
    var beforeTag = document.getElementById("beforeTag");
    var afterTag = document.getElementById("afterTag");
    if (overlay) overlay.style.clipPath = "inset(0 0 0 " + split + "%)";
    if (line) {
      line.style.left = split + "%";
      line.hidden = split <= 0 || split >= 100;
    }
    if (range) {
      range.value = String(split);
      range.setAttribute("aria-valuetext", "左侧修改前占 " + split + "%");
    }
    if (beforeTag) beforeTag.hidden = split <= 8;
    if (afterTag) afterTag.hidden = split >= 92;
  }

  function openPanel(key) {
    var options = arguments.length > 1 && arguments[1] && typeof arguments[1] === "object"
      ? arguments[1]
      : undefined;
    var result;
    if (window.B && typeof window.B.open === "function") {
      result = options ? window.B.open(key, options) : window.B.open(key);
    } else if (window.P && typeof window.P.open === "function") {
      result = options ? window.P.open(key, options) : window.P.open(key);
    } else if (key === "lab" && window.Lab && typeof window.Lab.open === "function") {
      result = window.Lab.open();
    } else {
      toast("导航服务尚未就绪");
      return false;
    }
    if (result && typeof result.catch === "function") {
      result.catch(function (error) {
        toast(error && error.message ? error.message : "打开页面失败");
      });
    }
    return result;
  }

  function openIterate() {
    return openPanel("iterate");
  }

  function pickItem(id) {
    if (!id) return;
    state.pendingThumbFocus = String(id);
    if (typeof U().pick === "function") {
      try {
        U().pick(id);
        return;
      } catch (error) {
        toast(error && error.message ? error.message : "切换作品失败");
        return;
      }
    }
    var item = findItem(id);
    if (!item || item.trash) return;
    S().active = item.id;
    S().image = item.src || "";
    syncNow();
  }

  function toggleCompare() {
    var items = visibleItems();
    var index = activeIndex(items);
    var active = index >= 0 ? items[index] : null;
    var previous = comparisonItem(items, index, active);
    if (!active || !previous || !activeSource(active) || !activeSource(previous)) return;
    state.compare = state.compare === "single" ? "split" : "single";
    state.split = 50;
    renderStage();
    announce(state.compare === "single" ? "已退出对比" : "正在对比上一版");
  }

  function setCompareView(view) {
    if (["single", "before", "split", "after"].indexOf(view) < 0) return;
    var items = visibleItems();
    var index = activeIndex(items);
    var active = index >= 0 ? items[index] : null;
    var previous = comparisonItem(items, index, active);
    if (view !== "single" && (!active || !previous || !activeSource(active) || !activeSource(previous))) return;
    state.compare = view;
    if (view === "before") state.split = 100;
    else if (view === "after") state.split = 0;
    else if (view === "split") state.split = 50;
    renderStage();
  }

  function zoomCurrent() {
    if (typeof U().zoom === "function") {
      try {
        var result = U().zoom();
        if (result && typeof result.catch === "function") {
          result.catch(function (error) {
            toast(error && error.message ? error.message : "无法打开大图");
          });
        }
        return;
      } catch (error) {
        toast(error && error.message ? error.message : "无法打开大图");
        return;
      }
    }
    var active = activeItem();
    var source = activeSource(active);
    if (!source) return;
    var dialog = document.createElement("dialog");
    dialog.className = "c2-zoom-dialog";
    dialog.setAttribute("aria-label", "作品预览");
    dialog.innerHTML = '<div class="c2-zoom-shell"><header><h2>' + esc((active && active.title) || "作品预览")
      + '</h2><button type="button" data-close>关闭</button></header>'
      + '<img alt="作品大图" src="' + esc(source) + '"></div>';
    document.body.appendChild(dialog);
    dialog.querySelector("[data-close]").addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("close", function () { dialog.remove(); });
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  function openUpscale() {
    var active = activeItem();
    if (!active || !activeSource(active)) {
      toast("先选择一张有图片的作品");
      return false;
    }
    if (!active.id) {
      toast("当前作品缺少有效编号");
      return false;
    }
    var upscale = window.C2Upscale;
    if (!upscale || typeof upscale.open !== "function") {
      toast("超分服务尚未就绪");
      return false;
    }
    try {
      var result = upscale.open({ imageId: String(active.id) });
      if (result && typeof result.catch === "function") {
        result.catch(function (error) {
          toast(error && error.message ? error.message : "无法打开超分");
        });
      }
      return true;
    } catch (error) {
      toast(error && error.message ? error.message : "无法打开超分");
      return false;
    }
  }

  function centerThumb(rail, target, behavior) {
    if (!rail || !target) return;
    var left = target.offsetLeft - (rail.clientWidth - target.offsetWidth) / 2;
    var max = Math.max(0, rail.scrollWidth - rail.clientWidth);
    var next = clamp(left, 0, max, 0);
    try {
      rail.scrollTo({ left: next, behavior: behavior || "smooth" });
    } catch (error) {
      rail.scrollLeft = next;
    }
  }

  function updateRailButtons() {
    var rail = document.getElementById("thumbRail");
    var prev = document.getElementById("railPrev");
    var next = document.getElementById("railNext");
    if (!rail || !prev || !next) return;
    var max = Math.max(0, rail.scrollWidth - rail.clientWidth);
    var noItems = !rail.querySelector("[data-thumb-id], [data-alt-id]");
    prev.disabled = noItems || max <= 1 || rail.scrollLeft <= 1;
    next.disabled = noItems || max <= 1 || rail.scrollLeft >= max - 1;
  }

  function revealHistory() {
    var rail = document.getElementById("thumbRail");
    if (!rail) return;
    var current = rail.querySelector(".is-active");
    if (!current) return;
    centerThumb(rail, current, "smooth");
    state.pendingThumbFocus = current.dataset.thumbId || "";
    renderStage();
  }

  function focusPrompt() {
    var scroller = document.getElementById("leftScroll");
    if (scroller) scroller.scrollTop = 0;
    var prompt = document.getElementById("prompt");
    if (!prompt) return;
    try {
      prompt.focus({ preventScroll: true });
      var length = String(prompt.value || "").length;
      if (typeof prompt.setSelectionRange === "function") prompt.setSelectionRange(length, length);
    } catch (error) {
      return;
    }
  }

  function toggleFav() {
    var active = activeItem();
    if (!active) return;
    var next = !active.fav;
    if (typeof U().fav === "function") {
      try {
        U().fav(active.id);
      } catch (error) {
        toast(error && error.message ? error.message : "收藏状态更新失败");
        return;
      }
    } else {
      active.fav = next;
      syncNow();
    }
    toast(next ? "已收藏当前作品" : "已取消收藏");
  }

  function setPending() {
    var active = activeItem();
    if (!active) return;
    active.pending = true;
    active.trash = false;
    syncNow();
    toast("已标为待选");
  }

  function keepCurrent() {
    var active = activeItem();
    if (!active) return;
    active.pending = false;
    active.trash = false;
    syncNow();
    toast("已保留当前作品");
  }

  function closeMoreMenu() {
    state.moreOpen = false;
    var menu = document.getElementById("moreActions");
    var toggle = document.querySelector('[data-action="toggle-more"]');
    if (menu) menu.hidden = true;
    if (toggle) {
      toggle.setAttribute("aria-expanded", "false");
      var label = toggle.querySelector("span");
      if (label) label.textContent = "更多";
    }
  }

  function toggleMoreMenu() {
    state.moreOpen = !state.moreOpen;
    renderStage();
  }

  function toggleAlternatives() {
    if (!alternativeItems().length) return;
    state.showAlternatives = !state.showAlternatives;
    renderStage();
  }

  function adoptAlternative(id) {
    if (!id) return;
    state.showAlternatives = false;
    if (typeof U().adoptAlternative === "function") {
      try {
        U().adoptAlternative(id);
        return;
      } catch (error) {
        toast(error && error.message ? error.message : "采用备选失败");
        return;
      }
    }
    var alternatives = Array.isArray(S().c2Alternatives) ? S().c2Alternatives : [];
    var index = alternatives.findIndex(function (item) {
      return item && String(item.id) === String(id);
    });
    if (index < 0) return;
    var item = alternatives.splice(index, 1)[0];
    item.alternate = false;
    item.recommended = false;
    item.review = "已采用备选";
    if (!Array.isArray(S().items)) S().items = [];
    S().items.unshift(item);
    S().active = item.id;
    S().image = item.src || "";
    syncNow();
  }

  function trashCurrent() {
    var active = activeItem();
    if (!active) return;
    var confirmed = typeof window.confirm !== "function"
      ? true
      : window.confirm("仅从当前列表移入回收站，不会删除本机文件。确认继续？");
    if (!confirmed) return;
    var remaining = visibleItems().filter(function (item) {
      return String(item.id) !== String(active.id);
    });
    var fallback = remaining[0] || null;
    active.trash = true;
    active.pending = false;
    if (String(S().active) === String(active.id)) {
      S().active = fallback ? fallback.id : "";
      S().image = fallback ? fallback.src || "" : "";
    }
    syncNow();
    toast("已移入回收站，本机文件未删除");
  }

  function adoptParams() {
    var active = activeItem();
    if (!active || !active.config) {
      toast("当前作品没有可采用的参数");
      return;
    }
    var previousPrompt = S().prompt;
    var previousOverride = ensureC2().override;
    var previousParent = S().c2Parent;
    if (typeof U().apply === "function") {
      try {
        U().apply(clone(active.config));
      } catch (error) {
        toast(error && error.message ? error.message : "采用参数失败");
        return;
      }
    } else {
      ["base", "loras", "width", "height", "steps", "count", "seed", "ref", "workflow"].forEach(function (key) {
        if (active.config[key] !== undefined) S()[key] = clone(active.config[key]);
      });
      if (active.config.c2) S().c2 = Object.assign({}, S().c2 || {}, clone(active.config.c2));
      var locks = ensureLocks();
      ["base", "loras", "steps", "size", "seed", "count"].forEach(function (key) {
        locks[key] = true;
      });
      if (S().mode === "自动") S().mode = "半自动";
    }
    S().prompt = previousPrompt;
    ensureC2().override = previousOverride || "";
    S().c2Parent = previousParent || "";
    syncNow();
    toast("已采用当前作品参数");
  }

  function restoreOriginal() {
    var active = activeItem();
    if (!active) return;
    var original = itemOriginal(active);
    if (!original) {
      toast("当前作品没有文字原始需求");
      return;
    }
    S().prompt = original;
    ensureC2().override = "";
    S().c2Parent = "";
    autoNow();
    syncNow();
    toast("已恢复当前作品的原始需求");
  }

  function applyEffective() {
    var active = activeItem();
    if (!active) return;
    var original = itemOriginal(active);
    var effective = itemEffective(active);
    if (!effective) {
      toast("当前作品没有可采用的提示词");
      return;
    }
    S().prompt = original;
    ensureC2().override = effective;
    S().c2Parent = "";
    autoNow();
    syncNow();
    toast("已采用当前作品的实际提示");
  }

  function applySeedFrom(item) {
    if (!item) return;
    var config = itemConfig(item);
    var seed = item.seed !== undefined && item.seed !== null && item.seed !== ""
      ? item.seed
      : config.seed;
    if (seed === undefined || seed === null || seed === "") return;
    S().seed = String(seed);
    ensureLocks().seed = true;
  }

  function applyCompositionFrom(item) {
    if (!item) return;
    var config = itemConfig(item);
    var width = numberOr(config.width, numberOr(S().width, 0));
    var height = numberOr(config.height, numberOr(S().height, 0));
    if (!(width > 0 && height > 0)) return;
    S().width = Math.round(width);
    S().height = Math.round(height);
    var c2 = ensureC2();
    c2.ratio = "自定义";
    c2.mp = "自动";
    ensureLocks().size = true;
  }

  function onProgress(event) {
    var detail = (event && event.detail) || {};
    state.progress = {
      text: String(detail.text || "正在生成"),
      round: numberOr(detail.round, 0),
      total: numberOr(detail.total, 0),
      percent: detail.percent === undefined || detail.percent === null ? null : numberOr(detail.percent, null)
    };
    updateDock();
    announce(progressCopy());
  }

  function cancelGeneration() {
    if (!state.generating) return;
    state.cancelRequested = true;
    state.progress.text = "正在取消";
    if (typeof U().stop === "function") {
      try {
        var result = U().stop();
        if (result && typeof result.catch === "function") {
          result.catch(function (error) {
            state.cancelRequested = false;
            toast(error && error.message ? error.message : "取消请求失败");
            updateDock();
          });
        }
      } catch (error) {
        state.cancelRequested = false;
        toast(error && error.message ? error.message : "取消请求失败");
      }
    }
    updateDock();
    announce("正在取消本次生成");
  }

  async function runGenerate() {
    if (state.generating) return false;
    if (typeof U().generate !== "function") {
      toast("生成接口尚未就绪，请稍后重试");
      return false;
    }
    var knownIds = {};
    visibleItems().forEach(function (item) {
      if (item && item.id != null) knownIds[String(item.id)] = true;
    });
    state.generating = true;
    state.cancelRequested = false;
    state.progress = { text: "正在准备生成", round: 0, total: 0, percent: null };
    renderHeader();
    updateDock();
    updateIterationSubmit();
    var result = false;
    var cancelled = false;
    try {
      result = await U().generate();
    } catch (error) {
      if (!state.cancelRequested) {
        toast(error && error.message ? error.message : "生成失败，请稍后重试");
      }
      result = false;
    } finally {
      cancelled = state.cancelRequested;
      state.generating = false;
      state.cancelRequested = false;
      state.progress = { text: "", round: 0, total: 0, percent: null };
      S().c2Parent = "";
      delete S().c2Revision;
      saveOnly();
      renderAll();
      if (cancelled) {
        toast("已取消生成，已有作品保持不变");
        announce("已取消生成");
      }
    }
    if (result !== false && !cancelled) {
      triggerBestUpscale(knownIds);
    }
    return result !== false;
  }

  function triggerBestUpscale(knownIds) {
    var upscale = window.C2Upscale;
    if (!upscale || typeof upscale.auto !== "function") return;
    var candidates = visibleItems().filter(function (item) {
      if (!item || item.id == null || !activeSource(item)) return false;
      if (knownIds[String(item.id)]) return false;
      return item.best === true || item.review === "推荐" || item.review === "最佳";
    });
    if (candidates.length !== 1) return;
    try {
      var result = upscale.auto({ imageId: String(candidates[0].id) }, "best");
      if (result && typeof result.catch === "function") result.catch(function () {});
    } catch (error) {
      return;
    }
  }

  async function submitIteration() {
    if (state.generating) return false;
    var active = activeItem();
    var input = document.getElementById("iterationInput");
    var text = String((input && input.value) || state.iterationDraft || "").trim();
    if (!active) {
      toast("先生成或选择一张作品");
      return false;
    }
    // 待核对任务一律不许再提交：迭代、局部重绘与自动多轮全部走这里。
    if (isUncertainItem(active)) {
      toast("这条任务正在等待核对，请先点「核对任务」，不要重复提交");
      return false;
    }
    if (!text) {
      toast("先补一句想改的地方");
      if (input) input.focus();
      return false;
    }
    var local = localEditState();
    var localRequested = Boolean(local.open || sharedLocalIntent(text));
    if (localRequested) {
      var blocked = localEditBlocker(active, text);
      if (blocked) {
        local.open = true;
        local.blockers = [blocked];
        toast(blocked.message);
        renderStage();
        if (input) input.focus();
        return false;
      }
      var parentId = localParentId(active);
      var mode = effectiveLocalMode(local);
      S().c2Parent = active.id;
      if (mode === "online") {
        delete S().c2Revision;
        S().c2LocalEdit = {
          parentImageId: parentId,
          instruction: text,
          family: local.family,
          mode: "online",
          mask: null
        };
      } else {
        S().c2Revision = {
          kind: "local-edit",
          mode: "revise",
          parentImageId: parentId,
          instruction: text
        };
        S().c2LocalEdit = {
          parentImageId: parentId,
          instruction: text,
          family: local.family,
          mode: "manual",
          mask: {
            source: local.mask.source,
            id: local.mask.id,
            polarity: local.polarity
          }
        };
      }
      local.blockers = [];
      var done = await runGenerate();
      var reported = typeof U().localEditBlockers === "function" ? U().localEditBlockers() : [];
      delete S().c2LocalEdit;
      if (S().c2Revision && S().c2Revision.kind === "local-edit") delete S().c2Revision;
      if (!done) {
        local.blockers = Array.isArray(reported) ? clone(reported) : [];
        if (local.blockers.length) {
          local.open = true;
          renderStage();
        }
        return false;
      }
      state.iterationDraft = "";
      local.mask = null;
      local.mode = "online";
      local.uploading = false;
      local.blockers = [];
      renderAll();
      return true;
    }
    if (active.renderRecord && active.renderRecord.prompt) {
      var instruction = text;
      var rev = { mode:"revise", parentImageId:active.imageId || active.id, instruction:instruction,
        keepSeed:state.keepSeed, keepSize:state.keepComposition, manual:ensureC2().baseMode==="手动" };
      S().c2Parent=active.id;
      S().c2Revision=rev;
      var done=await runGenerate();
      if(done){state.iterationDraft="";renderAll();}
      return done;
    }
    toast("原图缺少可核实的提交参数，请在创作区参考原图重新规划");
    return false;
  }

  async function retrySelected() {
    if (state.generating) return false;
    var active = activeItem();
    if (!active) {
      toast("先生成或选择一张作品");
      return false;
    }
    // 待核对（uncertain）：后端没有确认这次任务的产物，复刻会重复提交同一张。
    if (isUncertainItem(active)) {
      toast("这条任务正在等待核对，请先点「核对任务」，不要重复提交");
      return false;
    }
    if(active.renderRecord && active.renderRecord.prompt){
      S().c2Parent=active.id;
      S().c2Revision={mode:"replay",parentImageId:active.imageId||active.id};
      return runGenerate();
    }
    toast("未记录完整参数，无法精确复刻");
    return false;
  }

  /**
   * 失败任务重试：按「这条记录的原始需求」原样重新提交一次。
   * 关键点：
   * 1) 无条件把 original 填回输入框（不再只在输入框为空时才填，避免重试的是草稿）；
   * 2) 清掉 c2Parent / c2Revision / c2LocalEdit 与遮罩来源状态，避免被当成续改/局部重绘；
   * 3) 最后才提交。
   */
  async function retryFailed() {
    if (state.generating) return false;
    var active = activeItem();
    if (!active) {
      toast("先选择一条失败记录");
      return false;
    }
    if (isUncertainItem(active)) {
      toast("这条任务正在等待核对，请先点「核对任务」，不要重复提交");
      return false;
    }
    var prompt = itemOriginal(active) || String(active.effective || "");
    if (!String(prompt || "").trim()) {
      toast("这条失败记录没有留下原始需求，请回到需求重新填写");
      focusPrompt();
      return false;
    }
    var studio = S();
    studio.prompt = prompt;
    delete studio.c2Parent;
    delete studio.c2Revision;
    delete studio.c2LocalEdit;
    var local = localEditState();
    local.mask = null;
    local.mode = "online";
    local.family = "";
    local.uploading = false;
    local.blockers = [];
    clearLocalMaskTransfer();
    try { if (typeof U().sync === "function") U().sync(); } catch (error) { /* 需求已恢复，同步失败也继续提交 */ }
    renderAll();
    focusPrompt();
    return runGenerate();
  }

  /** 「待核对」任务的唯一动作：调用后端 reconcile 确认队列结果，不重新提交。 */
  async function reconcileActive() {
    if (state.generating) return false;
    var active = activeItem();
    if (!active) {
      toast("先选择一条待核对记录");
      return false;
    }
    var jobId = String(active.jobId || "").trim();
    if (!jobId) {
      toast("这条记录缺少任务编号，无法核对；请到作品库查看结果");
      return false;
    }
    var reconcile = typeof U().reconcileJob === "function" ? U().reconcileJob : null;
    if (!reconcile) {
      toast("核对接口尚未就绪，请刷新页面后重试");
      return false;
    }
    try {
      var reply = await reconcile(jobId);
      renderAll();
      return reply;
    } catch (error) {
      toast(error && error.message ? error.message : "核对任务失败");
      return false;
    }
  }

  function openReference() {
    openPanel("reference");
  }

  function handleAction(action, value) {
    if (action === "generate") {
      S().c2Parent = "";
      runGenerate();
      return;
    }
    if (action === "cancel-generate") {
      cancelGeneration();
      return;
    }
    if (action === "saveFlow") {
      if (typeof U().saveFlow !== "function") {
        toast("工作流保存接口尚未就绪");
        return;
      }
      try {
        var saved = U().saveFlow();
        if (saved && typeof saved.catch === "function") {
          saved.catch(function (error) {
            toast(error && error.message ? error.message : "另存工作流失败");
          });
        }
      } catch (error) {
        toast(error && error.message ? error.message : "另存工作流失败");
      }
      return;
    }
    if (action === "open-iterate") {
      openIterate();
      return;
    }
    if (action === "toggle-local-edit") {
      var local = localEditState();
      local.open = !local.open;
      local.blockers = [];
      if (!local.open) {
        localMaskUploadGeneration += 1;
        local.uploading = false;
      }
      renderStage();
      return;
    }
    if (action === "set-local-mode") {
      if (!["online", "manual"].includes(value)) return;
      var modeChoice = localEditState();
      modeChoice.mode = value;
      modeChoice.blockers = [];
      renderStage();
      return;
    }
    if (action === "grant-online-consent") {
      var consent = rememberOnlineConsent();
      consent.mode = "online";
      consent.blockers = [];
      toast("已记住线上识别同意");
      renderStage();
      return;
    }
    if (action === "revoke-online-consent") {
      var revoked = revokeOnlineConsent();
      revoked.blockers = [];
      toast("已撤销线上识别授权，再次使用需重新同意");
      renderStage();
      return;
    }
    if (action === "set-local-family") {
      var nextFamily = String(value || "").trim().toLowerCase();
      // 「自动」= 清空系列，不传 family；其余必须是四个受支持系列之一。
      if (nextFamily === "auto" || nextFamily === "自动") nextFamily = LOCAL_EDIT_FAMILY_AUTO;
      else if (!LOCAL_EDIT_FAMILIES.includes(nextFamily)) return;
      var localFamily = localEditState();
      localFamily.family = nextFamily;
      localFamily.blockers = [];
      renderStage();
      return;
    }
    if (action === "set-local-polarity") {
      if (!["white_edit", "black_edit"].includes(value)) return;
      var polarity = localEditState();
      polarity.polarity = value;
      polarity.blockers = [];
      renderStage();
      return;
    }
    if (action === "choose-local-mask") {
      var fileInput = document.getElementById("localMaskFile");
      if (fileInput) {
        fileInput.value = "";
        fileInput.click();
      }
      return;
    }
    if (action === "use-reference-mask") {
      useReferenceMask();
      return;
    }
    if (action === "clear-local-mask") {
      localMaskUploadGeneration += 1;
      var clearMask = localEditState();
      clearMask.mask = null;
      clearMask.uploading = false;
      clearMask.blockers = [];
      renderStage();
      return;
    }
    if (action === "gallery" || action === "resources" || action === "lab"
      || action === "settings" || action === "pending" || action === "reference") {
      openPanel(action);
      return;
    }
    if (action === "open-resources") {
      // 与控制台空状态里的同名按钮保持同一个落点：设置的「模型目录」面板。
      openPanel("settings", { focus: "model-dirs" });
      return;
    }
    if (action === "zoom") {
      zoomCurrent();
      return;
    }
    if (action === "upscale") {
      openUpscale();
      return;
    }
    if (action === "open-reference") {
      closeMoreMenu();
      openReference();
      return;
    }
    if (action === "history-versions") {
      closeMoreMenu();
      revealHistory();
      return;
    }
    if (action === "retry") {
      return retrySelected();
    }
    // 失败卡片上的重试：没有图片可复刻，改用同一份需求重新提交。
    if (action === "retry-failed") {
      return retryFailed();
    }
    if (action === "reconcile-job") {
      return reconcileActive();
    }
    if (action === "reuse-config") {
      closeMoreMenu();
      adoptParams();
      return;
    }
    if (action === "toggle-more") {
      toggleMoreMenu();
      return;
    }
    if (action === "compare-latest") {
      toggleCompare();
      return;
    }
    if (action === "toggle-fav") {
      toggleFav();
      return;
    }
    if (action === "set-pending") {
      closeMoreMenu();
      setPending();
      return;
    }
    if (action === "keep-item") {
      closeMoreMenu();
      keepCurrent();
      return;
    }
    if (action === "trash-item") {
      closeMoreMenu();
      trashCurrent();
      return;
    }
    if (action === "toggle-alternatives") {
      toggleAlternatives();
      return;
    }
    if (action === "restore-original") {
      restoreOriginal();
      return;
    }
    if (action === "apply-effective") {
      applyEffective();
      return;
    }
    if (action === "iterate") {
      return submitIteration();
    }
    if (action === "focus-prompt") {
      focusPrompt();
    }
  }

  function handleRailButton(direction) {
    var rail = document.getElementById("thumbRail");
    if (!rail) return;
    var delta = Math.max(160, Math.round(rail.clientWidth * 0.72));
    try {
      rail.scrollBy({ left: direction === "left" ? -delta : delta, behavior: "smooth" });
    } catch (error) {
      rail.scrollLeft += direction === "left" ? -delta : delta;
    }
    window.setTimeout(updateRailButtons, 180);
  }

  function handleClick(event) {
    var root = document.getElementById("studio-c");
    if (!root || !root.contains(event.target)) return;
    if (event.target.closest("#c2Page")) return;
    if (event.target.closest("#serviceTools")) return;
    if (event.target.closest("#thread")) return;
    var target = event.target.closest
      ? event.target.closest("button, [data-nav], [data-thumb-id], [data-alt-id], [data-view], [data-action], [data-rail]")
      : null;
    if (!target || !root.contains(target) || target.disabled) return;

    if (target.dataset.rail) {
      event.preventDefault();
      handleRailButton(target.dataset.rail);
      return;
    }
    if (target.dataset.view) {
      event.preventDefault();
      setCompareView(target.dataset.view);
      return;
    }
    if (target.dataset.thumbId) {
      event.preventDefault();
      pickItem(target.dataset.thumbId);
      return;
    }
    if (target.dataset.altId) {
      event.preventDefault();
      adoptAlternative(target.dataset.altId);
      return;
    }

    var headerNav = target.closest("header [data-action]");
    if (headerNav) {
      var navAction = headerNav.dataset.action;
      if (["create", "gallery", "resources", "lab", "settings"].includes(navAction)) {
        event.preventDefault();
        event.stopPropagation();
        openPanel(navAction);
        return;
      }
    }
    if (target.dataset.nav) {
      event.preventDefault();
      event.stopPropagation();
      openPanel(target.dataset.nav);
      return;
    }
    if (target.dataset.action) {
      event.preventDefault();
      return handleAction(target.dataset.action, target.dataset.value);
    }
  }

  function handleInput(event) {
    var target = event.target;
    if (!target || target.closest("#thread")) return;
    if (target.id === "iterationInput") {
      state.iterationDraft = target.value;
      updateIterationSubmit();
      return;
    }
    if (target.id === "compareRange") {
      state.compare = "split";
      applySplitToDom(target.value);
    }
  }

  function handleChange(event) {
    var target = event.target;
    if (!target || target.closest("#thread")) return;
    if (target.id === "keepSeed") {
      state.keepSeed = Boolean(target.checked);
      return;
    }
    if (target.id === "keepComposition") {
      state.keepComposition = Boolean(target.checked);
      return;
    }
    if (target.id === "compareRange") {
      state.compare = "split";
      applySplitToDom(target.value);
      return;
    }
    if (target.id === "localMaskFile") {
      var file = target.files && target.files[0];
      target.value = "";
      return handleLocalMaskFile(file);
    }
  }

  function handleKeydown(event) {
    var root = document.getElementById("studio-c");
    var target = event.target;
    if (!root || !target || !root.contains(target)) return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && state.moreOpen) {
      event.preventDefault();
      closeMoreMenu();
      var toggle = document.querySelector('[data-action="toggle-more"]');
      if (toggle) toggle.focus({ preventScroll: true });
      return;
    }
    var rail = target.closest && target.closest("#thumbRail");
    if (rail && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      var list = state.showAlternatives ? alternativeItems() : visibleItems();
      if (!list.length) return;
      var currentId = target.dataset.thumbId || target.dataset.altId || (state.showAlternatives ? "" : String(S().active || ""));
      var currentIndex = list.findIndex(function (item) {
        return String(item.id) === String(currentId);
      });
      if (currentIndex < 0) currentIndex = state.showAlternatives ? 0 : Math.max(0, activeIndex(list));
      var nextIndex = currentIndex;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = Math.min(list.length - 1, currentIndex + 1);
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIndex = Math.max(0, currentIndex - 1);
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = list.length - 1;
      var item = list[nextIndex];
      if (!item) return;
      if (state.showAlternatives) {
        var altButton = Array.from(rail.querySelectorAll("[data-alt-id]")).find(function (node) {
          return node.dataset.altId === String(item.id);
        });
        if (altButton) {
          altButton.focus({ preventScroll: true });
          centerThumb(rail, altButton, "smooth");
        }
      } else {
        state.pendingThumbFocus = String(item.id);
        pickItem(item.id);
      }
      return;
    }
    var inIteration = target.id === "iterationInput";
    if (inIteration && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submitIteration();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      if (inIteration) submitIteration();
      else runGenerate();
    }
  }

  function handleWheel(event) {
    var target = event.target && event.target.closest ? event.target.closest("#thumbRail") : null;
    if (!target) return;
    var max = target.scrollWidth - target.clientWidth;
    if (max <= 1) return;
    var delta = Math.abs(event.deltaY) > Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
    if (!delta) return;
    if ((delta < 0 && target.scrollLeft <= 0) || (delta > 0 && target.scrollLeft >= max)) return;
    event.preventDefault();
    target.scrollLeft += delta;
    updateRailButtons();
  }

  function handleToggle(event) {
    var target = event.target;
    if (!target || !target.matches || !target.matches("details[data-c2-log]")) return;
    state.promptDetailsOpen = Boolean(target.open);
  }

  function handleStudioChange() {
    renderAll();
  }

  function handleResize() {
    updateRailButtons();
  }

  function setActive(key) {
    var mapped = key;
    if (["pending", "reference"].includes(key)) mapped = "gallery";
    else if (key === "flows") mapped = "resources";
    else if (key === "house") mapped = "gallery";
    else if (key === "taste") mapped = "settings";
    var nav = Array.from(document.querySelectorAll("header .c-nav-item[data-action]"));
    nav.forEach(function (button) {
      var active = button.dataset.action === mapped;
      button.classList.toggle("is-active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  }

  function refreshHeader() {
    renderHeader();
    updateDock();
    createIcons();
  }

  function init() {
    var root = document.getElementById("studio-c");
    if (!root) return false;
    if (window.C2Controls && typeof window.C2Controls.init === "function") {
      window.C2Controls.init();
    }
    if (!state.bound) {
      root.addEventListener("click", handleClick);
      root.addEventListener("input", handleInput);
      root.addEventListener("change", handleChange);
      root.addEventListener("keydown", handleKeydown);
      root.addEventListener("wheel", handleWheel, { passive: false });
      root.addEventListener("toggle", handleToggle, true);
      root.addEventListener("scroll", function (event) {
        if (event.target && event.target.id === "thumbRail") updateRailButtons();
      }, true);
      window.addEventListener("studio:change", handleStudioChange);
      window.addEventListener("c2:progress", onProgress);
      window.addEventListener("resize", handleResize, { passive: true });
      state.bound = true;
    }
    renderAll();
    return true;
  }

  window.C2Revision = {
    open: async function(item,mode){
      if(state.generating)return false;
      var id=item.imageId||item.image_id||item.id;
      var selected=findItem(id);
      if(!selected||!selected.renderRecord){
        toast("这张作品尚无完整任务记录，可使用参考图创作");
        return false;
      }
      await window.B.open('create');
      pickItem(id);
      renderAll();
      if(mode==="replay") return retrySelected();
      var input=document.getElementById("iterationInput");
      if(input)input.focus();
      return true;
    }
  };
  window.C2Shell = {
    init: init,
    renderAll: renderAll,
    refresh: renderAll,
    refreshHeader: refreshHeader,
    setActive: setActive,
    getState: function () {
      return {
        generating: state.generating,
        compare: state.compare,
        showAlternatives: state.showAlternatives,
        moreOpen: state.moreOpen,
        localEdit: clone(localEditState())
      };
    },
    // 仅供测试读取内部真实实现（渲染、失败/待核对状态机、重试），不用替身。
    __test: {
      versionNumber: versionNumber,
      hasRealImage: hasRealImage,
      isUncertainItem: isUncertainItem,
      finishedCount: finishedCount,
      thumbImage: thumbImage,
      renderViewerBody: function () { return renderViewerBody.apply(null, arguments); },
      renderThumbRail: function () { return renderThumbRail.apply(null, arguments); },
      renderIteration: function () { return renderIteration.apply(null, arguments); },
      renderToolbar: function (active, version, pending, previous) {
        return renderToolbar(active, version, pending, previous);
      },
      renderViewerFoot: function (active, previous) { return renderViewerFoot(active, previous); },
      retryFailed: retryFailed,
      reconcileActive: reconcileActive,
      activeItem: activeItem,
      visibleItems: visibleItems,
      localEditState: localEditState,
      handleAction: handleAction,
      renderLocalEdit: function (active) { return renderLocalEdit(active); },
      setLocalEdit: function (patch) {
        var local = localEditState();
        Object.keys(patch || {}).forEach(function (key) { local[key] = patch[key]; });
        return local;
      },
      setState: function (patch) {
        Object.keys(patch || {}).forEach(function (key) { state[key] = patch[key]; });
        return state;
      },
      markup: {
        families: function () { return LOCAL_EDIT_FAMILIES.slice(); }
      }
    }
  };
})();
