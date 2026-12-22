(function (global) {
  "use strict";

  var doc = global.document;
  var MIN_SCALE = 1;
  var MAX_SCALE = 8;
  var WHEEL_SENSITIVITY = 0.0015;
  var CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  var IMAGE_ROUTES = {
    image: true,
    "gallery-image": true,
    "upscale-image": true,
    reference: true
  };
  var containerControllers = typeof WeakMap === "function" ? new WeakMap() : null;
  var liveControllers = [];
  var activeMenu = null;
  var viewerObserver = null;
  var booted = false;

  function helper() {
    return global.B && typeof global.B === "object" ? global.B : {};
  }

  function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function numeric(value, fallback) {
    var number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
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
    return text || "图片操作未完成";
  }

  function toast(message) {
    var notice = cleanNotice(message);
    if (!notice) return;
    var bridge = helper();
    if (typeof bridge.toast === "function") {
      try {
        bridge.toast(notice);
        return;
      } catch (error) {
        /* Fall through to the live region. */
      }
    }
    var live = doc && typeof doc.getElementById === "function"
      ? doc.getElementById("liveRegion")
      : null;
    if (live) live.textContent = notice;
  }

  function safeId(value) {
    if (typeof value !== "string" && typeof value !== "number") return "";
    var text = String(value).trim();
    if (!text || text.length > 512 || CONTROL.test(text)) return "";
    return text;
  }

  function fallbackTrustedSource(value) {
    var raw = value.trim();
    if (raw.indexOf("./") === 0) raw = raw.slice(2);
    if (!raw || raw.length > 2048 || CONTROL.test(raw) || raw.charAt(0) === "/" || raw.indexOf("\\") >= 0) return "";
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return "";
    if (raw.indexOf("#") >= 0) return "";
    var queryAt = raw.indexOf("?");
    if (queryAt < 0) return "";
    var route = raw.slice(0, queryAt);
    if (!IMAGE_ROUTES[route]) return "";
    var query = raw.slice(queryAt + 1);
    var parts = query.split("&");
    if (parts.length !== 1 || parts[0].slice(0, 3) !== "id=") return "";
    var id = parts[0].slice(3);
    try {
      id = decodeURIComponent(id);
    } catch (error) {
      return "";
    }
    if (!id || id.length > 512 || CONTROL.test(id)) return "";
    return route + "?id=" + encodeURIComponent(id);
  }

  function trustedSource(value) {
    if (typeof value !== "string") return "";
    var raw = value.trim();
    if (!raw || raw.length > 2048 || CONTROL.test(raw)) return "";
    var bridge = helper();
    if (typeof bridge.image === "function") {
      try {
        var checked = bridge.image(raw);
        return typeof checked === "string" ? checked : "";
      } catch (error) {
        return "";
      }
    }
    return fallbackTrustedSource(raw);
  }

  function currentSource(img, options) {
    if (img) {
      var attr = typeof img.getAttribute === "function" ? img.getAttribute("src") : "";
      if (attr) return trustedSource(attr);
      if (img.currentSrc) return trustedSource(img.currentSrc);
      if (typeof img.src === "string" && img.src) return trustedSource(img.src);
    }
    return trustedSource(options && options.src);
  }

  function currentId(record) {
    var id = record && record.options ? record.options.id : "";
    if ((id === undefined || id === null || id === "") && record && record.img && record.img.dataset) {
      id = record.img.dataset.id;
    }
    return safeId(id);
  }

  function makeNode(tag, className, text) {
    var element = doc.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = String(text);
    return element;
  }

  function addClass(element, name) {
    if (!element) return;
    if (element.classList && typeof element.classList.add === "function") element.classList.add(name);
  }

  function removeClass(element, name) {
    if (!element) return;
    if (element.classList && typeof element.classList.remove === "function") element.classList.remove(name);
  }

  function toggleClass(element, name, enabled) {
    if (!element) return;
    if (element.classList && typeof element.classList.toggle === "function") {
      element.classList.toggle(name, Boolean(enabled));
    }
  }

  function containsNode(parent, child) {
    if (!parent || !child) return false;
    if (parent === child) return true;
    if (typeof parent.contains === "function") {
      try {
        return parent.contains(child);
      } catch (error) {
        return false;
      }
    }
    var cursor = child;
    while (cursor) {
      if (cursor === parent) return true;
      cursor = cursor.parentNode || null;
    }
    return false;
  }

  function rectOf(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") return null;
    try {
      var rect = element.getBoundingClientRect();
      if (!rect) return null;
      var width = numeric(rect.width, 0);
      var height = numeric(rect.height, 0);
      var left = numeric(rect.left, 0);
      var top = numeric(rect.top, 0);
      if (width <= 0 || height <= 0) return null;
      return {
        left: left,
        top: top,
        width: width,
        height: height,
        cx: left + width / 2,
        cy: top + height / 2,
        right: left + width,
        bottom: top + height
      };
    } catch (error) {
      return null;
    }
  }

  function closeMenu() {
    if (!activeMenu) return;
    var menu = activeMenu;
    activeMenu = null;
    if (menu.cleanup) menu.cleanup();
    if (menu.element && menu.element.parentNode) menu.element.parentNode.removeChild(menu.element);
    if (menu.button) {
      menu.button.setAttribute("aria-expanded", "false");
      removeClass(menu.button, "is-open");
    }
  }

  function menuHost(container) {
    var cursor = container;
    while (cursor) {
      var tag = cursor.tagName ? String(cursor.tagName).toLowerCase() : "";
      if (tag === "dialog" && (cursor.open || (typeof cursor.hasAttribute === "function" && cursor.hasAttribute("open")))) {
        return cursor;
      }
      cursor = cursor.parentNode || null;
    }
    return doc && doc.body ? doc.body : container;
  }

  function positionMenu(menu, x, y) {
    var viewportWidth = numeric(global.innerWidth, 1024);
    var viewportHeight = numeric(global.innerHeight, 768);
    var width = numeric(menu.offsetWidth, 196);
    var height = numeric(menu.offsetHeight, 96);
    menu.style.left = Math.round(clamp(x, 8, Math.max(8, viewportWidth - width - 8))) + "px";
    menu.style.top = Math.round(clamp(y, 8, Math.max(8, viewportHeight - height - 8))) + "px";
  }

  function openMenu(controller, point, record) {
    closeMenu();
    if (!controller || controller.closed || !doc || !doc.body) return null;
    var targetRecord = record || controller.activeTarget();
    controller.setLastTarget(targetRecord);
    var menu = makeNode("div", "c2v-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "当前版本图片操作");
    menu.dataset.c2vMenu = "true";

    var safeSrc = targetRecord ? currentSource(targetRecord.img, targetRecord.options) : "";
    var actions = [
      { action: "copy", label: "复制图片" },
      { action: "reveal", label: "定位当前版本文件" }
    ];
    actions.forEach(function (entry) {
      var button = makeNode("button", "c2v-menu-item", entry.label);
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.dataset.c2vAction = entry.action;
      button.disabled = !safeSrc;
      menu.append(button);
    });

    function onMenuClick(event) {
      var button = event && event.target && event.target.closest
        ? event.target.closest("[data-c2v-action]")
        : null;
      if (!button) {
        if (event && event.target && event.target.dataset) {
          button = event.target;
        }
      }
      if (!button || !button.dataset) return;
      var action = button.dataset.c2vAction;
      if (!action) return;
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      var selected = targetRecord;
      closeMenu();
      if (action === "copy") controller.copy(selected);
      else if (action === "reveal") controller.reveal(selected);
    }

    menu.addEventListener("click", onMenuClick);

    function onOutside(event) {
      var target = event && event.target;
      if (containsNode(menu, target)) return;
      if (controller.moreButton && containsNode(controller.moreButton, target)) return;
      closeMenu();
    }

    function onKeydown(event) {
      if (!event || event.key !== "Escape") return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      closeMenu();
      if (controller.moreButton && typeof controller.moreButton.focus === "function") {
        try {
          controller.moreButton.focus({ preventScroll: true });
        } catch (error) {
          /* Focus is best-effort. */
        }
      }
    }

    menuHost(controller.container).append(menu);
    if (typeof doc.addEventListener === "function") {
      doc.addEventListener("pointerdown", onOutside, true);
      doc.addEventListener("mousedown", onOutside, true);
      doc.addEventListener("keydown", onKeydown, true);
    }
    var cleanup = function () {
      if (typeof doc.removeEventListener === "function") {
        doc.removeEventListener("pointerdown", onOutside, true);
        doc.removeEventListener("mousedown", onOutside, true);
        doc.removeEventListener("keydown", onKeydown, true);
      }
    };
    activeMenu = { element: menu, button: controller.moreButton, cleanup: cleanup };
    controller.moreButton.setAttribute("aria-expanded", "true");
    addClass(controller.moreButton, "is-open");
    positionMenu(menu, point.x, point.y);
    var first = menu.querySelector ? menu.querySelector("button:not(:disabled)") : null;
    if (first && typeof first.focus === "function") {
      try {
        first.focus({ preventScroll: true });
      } catch (error) {
        /* Focus is best-effort. */
      }
    }
    return menu;
  }

  function canvasToBlob(canvas, img) {
    return new Promise(function (resolve, reject) {
      if (typeof canvas.toBlob === "function") {
        canvas.toBlob(function (blob) {
          if (blob) resolve(blob);
          else reject(Error("当前图片无法转为可复制的 PNG"));
        }, "image/png");
        return;
      }
      if (typeof canvas.toDataURL === "function") {
        var dataUrl = canvas.toDataURL("image/png");
        var parts = String(dataUrl || "").split(",");
        if (parts.length !== 2) {
          reject(Error("当前图片无法转为可复制的 PNG"));
          return;
        }
        var binary = typeof global.atob === "function"
          ? global.atob(parts[1])
          : (typeof atob === "function" ? atob(parts[1]) : "");
        if (!binary) {
          reject(Error("当前图片无法转为可复制的 PNG"));
          return;
        }
        var bytes = new Uint8Array(binary.length);
        for (var index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }
        var BlobType = global.Blob || (typeof Blob === "function" ? Blob : null);
        if (!BlobType) {
          reject(Error("当前浏览器不支持复制图片"));
          return;
        }
        resolve(new BlobType([bytes], { type: "image/png" }));
        return;
      }
      reject(Error("当前浏览器不支持复制图片"));
    });
  }

  function drawToPng(img) {
    return new Promise(function (resolve, reject) {
      if (!doc || typeof doc.createElement !== "function") {
        reject(Error("当前浏览器不支持复制图片"));
        return;
      }
      var rect = rectOf(img);
      var width = numeric(img && img.naturalWidth, 0)
        || numeric(img && img.videoWidth, 0)
        || numeric(img && img.width, 0)
        || numeric(img && img.clientWidth, 0)
        || (rect ? Math.round(rect.width) : 0);
      var height = numeric(img && img.naturalHeight, 0)
        || numeric(img && img.videoHeight, 0)
        || numeric(img && img.height, 0)
        || numeric(img && img.clientHeight, 0)
        || (rect ? Math.round(rect.height) : 0);
      if (!width || !height) {
        reject(Error("图片尚未加载完成"));
        return;
      }
      try {
        var canvas = doc.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        var context = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
        if (!context || typeof context.drawImage !== "function") {
          reject(Error("当前浏览器不支持复制图片"));
          return;
        }
        context.drawImage(img, 0, 0, width, height);
        canvasToBlob(canvas, img).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    });
  }

  function fetchPng(src) {
    if (typeof global.fetch !== "function") {
      return Promise.reject(Error("当前浏览器不支持复制图片"));
    }
    return Promise.resolve(global.fetch(src, {
      credentials: "same-origin",
      cache: "no-store"
    })).then(function (response) {
      if (!response || response.ok === false) throw Error("读取图片失败");
      return response.blob();
    }).then(function (blob) {
      if (blob && /^image\/png(?:;|$)/i.test(String(blob.type || ""))) return blob;
      throw Error("当前图片无法转为可复制的 PNG");
    });
  }

  function pngForImage(img, src) {
    return drawToPng(img).catch(function () {
      return fetchPng(src);
    });
  }

  function writeClipboard(blob) {
    var navigatorObject = global.navigator || {};
    var clipboard = navigatorObject.clipboard || null;
    var ClipboardItemType = global.ClipboardItem || null;
    if (!clipboard || typeof clipboard.write !== "function" || typeof ClipboardItemType !== "function") {
      return Promise.reject(Error("当前浏览器不支持复制图片"));
    }
    return Promise.resolve(clipboard.write([
      new ClipboardItemType({ "image/png": blob })
    ]));
  }

  function createController(container) {
    var targets = new Map();
    var ownerDoc = container.ownerDocument || doc;
    var state = {
      scale: 1,
      x: 0,
      y: 0,
      base: null,
      dragging: false,
      inputKind: "",
      pointerId: null,
      startClientX: 0,
      startClientY: 0,
      startX: 0,
      startY: 0,
      lastTarget: null
    };
    var closed = false;
    var moreButton = makeNode("button", "c2v-more", "⋯");
    moreButton.type = "button";
    moreButton.setAttribute("aria-label", "更多图片操作");
    moreButton.setAttribute("aria-haspopup", "menu");
    moreButton.setAttribute("aria-expanded", "false");
    moreButton.title = "复制图片或定位当前版本";
    moreButton.dataset.c2vMore = "true";
    container.append(moreButton);
    addClass(container, "c2v-host");

    var controller = {
      container: container,
      moreButton: moreButton,
      closed: false,
      mount: mountTarget,
      retain: retainTargets,
      destroy: destroy,
      reset: resetFit,
      copy: copyRecord,
      reveal: revealRecord,
      openMenu: openForRecord,
      getState: function () {
        var active = state.lastTarget;
        return {
          scale: state.scale,
          x: state.x,
          y: state.y,
          zoomed: state.scale > 1.0001,
          dragging: state.dragging,
          id: active ? currentId(active) : "",
          src: active ? currentSource(active.img, active.options) : ""
        };
      },
      activeTarget: activeTarget,
      setLastTarget: function (record) {
        if (record && targets.has(record.img)) state.lastTarget = record;
      }
    };

    function findRecord(node) {
      if (!node) return null;
      if (targets.has(node)) return targets.get(node);
      if (node.closest && typeof node.closest === "function") {
        var image = node.closest("img");
        if (image && targets.has(image)) return targets.get(image);
      }
      return null;
    }

    function activeTarget() {
      if (state.lastTarget && targets.has(state.lastTarget.img)) return state.lastTarget;
      var first = null;
      targets.forEach(function (record) {
        if (!first) first = record;
      });
      state.lastTarget = first;
      return first;
    }

    function canInteractFrom(node) {
      if (node === container || node === moreButton) return true;
      if (findRecord(node)) return true;
      return Boolean(node && node.closest && node.closest(".c-compare-stage"));
    }

    function measureBase() {
      var record = activeTarget();
      var imageRect = record ? rectOf(record.img) : null;
      if (imageRect) return imageRect;
      var containerRect = rectOf(container);
      if (containerRect) return containerRect;
      return { left: 0, top: 0, width: 1, height: 1, cx: 0, cy: 0, right: 1, bottom: 1 };
    }

    function clampPan(x, y, scale) {
      var base = state.base || measureBase();
      var box = rectOf(container);
      if (!box) return { x: x, y: y };
      var scaledWidth = base.width * scale;
      var scaledHeight = base.height * scale;
      var marginX = Math.min(80, box.width / 3);
      var marginY = Math.min(80, box.height / 3);
      var limitX = Math.max(0, (scaledWidth + box.width) / 2 - marginX);
      var limitY = Math.max(0, (scaledHeight + box.height) / 2 - marginY);
      return {
        x: clamp(x, -limitX, limitX),
        y: clamp(y, -limitY, limitY)
      };
    }

    function applyTransform() {
      var zoomed = state.scale > 1.0001;
      targets.forEach(function (record) {
        var image = record.img;
        if (!image || !image.style) return;
        if (zoomed) {
          image.style.transformOrigin = "50% 50%";
          image.style.transform = "translate3d(" + Number(state.x.toFixed(4)) + "px, "
            + Number(state.y.toFixed(4)) + "px, 0) scale(" + Number(state.scale.toFixed(4)) + ")";
          image.style.willChange = "transform";
        } else {
          image.style.transform = record.originalTransform || "";
          image.style.transformOrigin = record.originalTransformOrigin || "";
          image.style.willChange = record.originalWillChange || "";
        }
        toggleClass(image, "is-c2v-zoomed", zoomed);
      });
      toggleClass(container, "is-c2v-zoomed", zoomed);
      toggleClass(container, "is-c2v-dragging", state.dragging);
    }

    function resetFit() {
      if (closed) return controller;
      state.scale = MIN_SCALE;
      state.x = 0;
      state.y = 0;
      state.base = null;
      state.dragging = false;
      state.inputKind = "";
      state.pointerId = null;
      applyTransform();
      return controller;
    }

    function zoomAt(clientX, clientY, delta) {
      var wasFit = state.scale <= 1.0001 && state.x === 0 && state.y === 0;
      if (wasFit || !state.base) state.base = measureBase();
      var previousScale = state.scale;
      var nextScale = clamp(previousScale * Math.exp(-delta * WHEEL_SENSITIVITY), MIN_SCALE, MAX_SCALE);
      if (nextScale <= 1.0001) {
        resetFit();
        return;
      }
      var pointX = numeric(clientX, state.base.cx);
      var pointY = numeric(clientY, state.base.cy);
      var deltaX = pointX - state.base.cx;
      var deltaY = pointY - state.base.cy;
      var ratio = nextScale / previousScale;
      var nextX = deltaX - (deltaX - state.x) * ratio;
      var nextY = deltaY - (deltaY - state.y) * ratio;
      var limited = clampPan(nextX, nextY, nextScale);
      state.scale = nextScale;
      state.x = limited.x;
      state.y = limited.y;
      applyTransform();
    }

    function onWheel(event) {
      if (closed || !event || !canInteractFrom(event.target)) return;
      var deltaX = numeric(event.deltaX, 0);
      var deltaY = numeric(event.deltaY, 0);
      var delta = Math.abs(deltaY) >= Math.abs(deltaX) ? deltaY : deltaX;
      if (!delta) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      var mode = numeric(event.deltaMode, 0);
      if (mode === 1) delta *= 16;
      else if (mode === 2) delta *= 400;
      delta = clamp(delta, -240, 240);
      var box = rectOf(container);
      var fallbackX = box ? box.cx : 0;
      var fallbackY = box ? box.cy : 0;
      zoomAt(numeric(event.clientX, fallbackX), numeric(event.clientY, fallbackY), delta);
    }

    function beginDrag(kind, event) {
      if (closed || !event || !canInteractFrom(event.target)) return;
      if (event.target === moreButton) return;
      if (event.target && event.target.closest && event.target.closest("button, input, select, textarea, a")) return;
      if (event.button !== undefined && numeric(event.button, 0) !== 0) return;
      if (state.scale <= 1.0001) return;
      var record = findRecord(event.target) || activeTarget();
      if (!record) return;
      state.lastTarget = record;
      state.dragging = true;
      state.inputKind = kind;
      state.pointerId = event.pointerId !== undefined ? event.pointerId : null;
      state.startClientX = numeric(event.clientX, 0);
      state.startClientY = numeric(event.clientY, 0);
      state.startX = state.x;
      state.startY = state.y;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (kind === "pointer" && state.pointerId !== null && typeof container.setPointerCapture === "function") {
        try {
          container.setPointerCapture(state.pointerId);
        } catch (error) {
          /* Pointer capture is best-effort. */
        }
      }
      applyTransform();
    }

    function moveDrag(kind, event) {
      if (closed || !state.dragging || state.inputKind !== kind || !event) return;
      if (kind === "pointer" && state.pointerId !== null
        && event.pointerId !== undefined && event.pointerId !== state.pointerId) return;
      var dx = numeric(event.clientX, state.startClientX) - state.startClientX;
      var dy = numeric(event.clientY, state.startClientY) - state.startClientY;
      var limited = clampPan(state.startX + dx, state.startY + dy, state.scale);
      state.x = limited.x;
      state.y = limited.y;
      if (typeof event.preventDefault === "function") event.preventDefault();
      applyTransform();
    }

    function endDrag(kind, event) {
      if (!state.dragging || state.inputKind !== kind) return;
      if (kind === "pointer" && state.pointerId !== null && event
        && event.pointerId !== undefined && event.pointerId !== state.pointerId) return;
      if (kind === "pointer" && state.pointerId !== null && typeof container.releasePointerCapture === "function") {
        try {
          container.releasePointerCapture(state.pointerId);
        } catch (error) {
          /* Pointer capture is best-effort. */
        }
      }
      state.dragging = false;
      state.inputKind = "";
      state.pointerId = null;
      applyTransform();
    }

    function onPointerDown(event) {
      beginDrag("pointer", event);
    }

    function onPointerMove(event) {
      moveDrag("pointer", event);
    }

    function onPointerUp(event) {
      endDrag("pointer", event);
    }

    function onMouseDown(event) {
      beginDrag("mouse", event);
    }

    function onMouseMove(event) {
      moveDrag("mouse", event);
    }

    function onMouseUp(event) {
      endDrag("mouse", event);
    }

    function onDoubleClick(event) {
      if (closed || !event || !canInteractFrom(event.target)) return;
      if (event.target === moreButton) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      resetFit();
    }

    function contextPoint(event) {
      var width = numeric(global.innerWidth, 1024);
      var height = numeric(global.innerHeight, 768);
      var box = rectOf(container);
      return {
        x: numeric(event && event.clientX, box ? box.cx : width / 2),
        y: numeric(event && event.clientY, box ? box.cy : height / 2)
      };
    }

    function onContextMenu(event) {
      if (closed || !event || !canInteractFrom(event.target)) return;
      if (typeof event.preventDefault === "function") event.preventDefault();
      if (typeof event.stopPropagation === "function") event.stopPropagation();
      var record = findRecord(event.target) || activeTarget();
      openMenu(controller, contextPoint(event), record);
    }

    function openForRecord(record) {
      if (closed) return null;
      var box = rectOf(moreButton);
      var viewportWidth = numeric(global.innerWidth, 1024);
      var viewportHeight = numeric(global.innerHeight, 768);
      var x = box ? box.right - 196 : viewportWidth - 210;
      var y = box ? box.top - 8 : viewportHeight - 112;
      return openMenu(controller, { x: x, y: y }, record || activeTarget());
    }

    function onMoreClick(event) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      if (activeMenu && activeMenu.button === moreButton) {
        closeMenu();
        return;
      }
      openForRecord(activeTarget());
    }

    function onMoreContext(event) {
      if (event && typeof event.preventDefault === "function") event.preventDefault();
      if (event && typeof event.stopPropagation === "function") event.stopPropagation();
      openMenu(controller, contextPoint(event), activeTarget());
    }

    function copyRecord(input) {
      var record = input && input.img ? input : activeTarget();
      if (!record) {
        toast("当前没有可复制的图片");
        return Promise.resolve(false);
      }
      var src = currentSource(record.img, record.options);
      if (!src) {
        toast("当前图片地址未通过安全校验");
        return Promise.resolve(false);
      }
      return pngForImage(record.img, src).then(function (blob) {
        return writeClipboard(blob);
      }).then(function () {
        toast("已复制图片");
        return true;
      }, function (error) {
        toast("复制失败：" + errorMessage(error));
        return false;
      });
    }

    function revealRecord(input) {
      var record = input && input.img ? input : activeTarget();
      if (!record) {
        toast("当前没有可定位的图片");
        return Promise.resolve(false);
      }
      var src = currentSource(record.img, record.options);
      if (!src) {
        toast("当前图片地址未通过安全校验");
        return Promise.resolve(false);
      }
      if (typeof global.C2Reveal !== "function") {
        toast("定位功能尚未就绪");
        return Promise.resolve(false);
      }
      var payload = {
        id: currentId(record),
        src: src
      };
      try {
        var result = global.C2Reveal(payload);
        if (result && typeof result.then === "function") {
          return Promise.resolve(result).then(function (value) {
            if (value === false) toast("未能定位当前版本文件");
            return value;
          }, function (error) {
            toast("定位失败：" + errorMessage(error));
            return false;
          });
        }
        if (result === false) toast("未能定位当前版本文件");
        return Promise.resolve(result === undefined ? true : result);
      } catch (error) {
        toast("定位失败：" + errorMessage(error));
        return Promise.resolve(false);
      }
    }

    function onResize() {
      if (!closed) resetFit();
    }

    function mountTarget(img, options) {
      if (closed || !img || typeof img.addEventListener !== "function") return controller;
      var nextOptions = isRecord(options) ? options : {};
      var existing = targets.get(img);
      if (existing) {
        var previousSrc = existing.lastSrc;
        existing.options = nextOptions;
        existing.lastSrc = currentSource(img, nextOptions);
        if (previousSrc && previousSrc !== existing.lastSrc) resetFit();
        state.lastTarget = existing;
        return controller;
      }
      var record = {
        img: img,
        options: nextOptions,
        originalTransform: img.style ? img.style.transform : "",
        originalTransformOrigin: img.style ? img.style.transformOrigin : "",
        originalWillChange: img.style ? img.style.willChange : "",
        lastSrc: currentSource(img, nextOptions),
        onLoad: null
      };
      record.onLoad = function () {
        if (closed) return;
        var nextSrc = currentSource(record.img, record.options);
        if (record.lastSrc && record.lastSrc !== nextSrc) resetFit();
        record.lastSrc = nextSrc;
      };
      targets.set(img, record);
      state.lastTarget = record;
      addClass(img, "c2v-image");
      img.addEventListener("load", record.onLoad);
      if (state.scale > 1.0001) applyTransform();
      return controller;
    }

    function removeTarget(img) {
      var record = targets.get(img);
      if (!record) return;
      targets.delete(img);
      removeClass(img, "c2v-image");
      removeClass(img, "is-c2v-zoomed");
      if (record.img && typeof record.img.removeEventListener === "function") {
        record.img.removeEventListener("load", record.onLoad);
      }
      if (img && img.style) {
        img.style.transform = record.originalTransform || "";
        img.style.transformOrigin = record.originalTransformOrigin || "";
        img.style.willChange = record.originalWillChange || "";
      }
      if (state.lastTarget === record) state.lastTarget = null;
      if (!targets.size) destroy();
    }

    function retainTargets(images) {
      if (closed) return;
      var keep = new Set(images || []);
      Array.from(targets.keys()).forEach(function (img) {
        if (!keep.has(img)) removeTarget(img);
      });
    }

    function destroy() {
      if (closed) return;
      closed = true;
      controller.closed = true;
      if (activeMenu && activeMenu.button === moreButton) closeMenu();
      Array.from(targets.keys()).forEach(function (img) {
        var record = targets.get(img);
        if (record) {
          removeClass(img, "c2v-image");
          removeClass(img, "is-c2v-zoomed");
          if (typeof img.removeEventListener === "function") img.removeEventListener("load", record.onLoad);
          if (img.style) {
            img.style.transform = record.originalTransform || "";
            img.style.transformOrigin = record.originalTransformOrigin || "";
            img.style.willChange = record.originalWillChange || "";
          }
        }
      });
      targets.clear();
      state.lastTarget = null;
      removeClass(container, "c2v-host");
      removeClass(container, "is-c2v-zoomed");
      removeClass(container, "is-c2v-dragging");
      if (moreButton && moreButton.parentNode) moreButton.parentNode.removeChild(moreButton);
      container.removeEventListener("wheel", onWheel, true);
      container.removeEventListener("contextmenu", onContextMenu);
      container.removeEventListener("dblclick", onDoubleClick);
      container.removeEventListener("pointerdown", onPointerDown);
      container.removeEventListener("mousedown", onMouseDown);
      moreButton.removeEventListener("click", onMoreClick);
      moreButton.removeEventListener("contextmenu", onMoreContext);
      if (ownerDoc && typeof ownerDoc.removeEventListener === "function") {
        ownerDoc.removeEventListener("pointermove", onPointerMove);
        ownerDoc.removeEventListener("pointerup", onPointerUp);
        ownerDoc.removeEventListener("pointercancel", onPointerUp);
        ownerDoc.removeEventListener("mousemove", onMouseMove);
        ownerDoc.removeEventListener("mouseup", onMouseUp);
      }
      if (typeof global.removeEventListener === "function") global.removeEventListener("resize", onResize);
      if (containerControllers) containerControllers.delete(container);
      var at = liveControllers.indexOf(controller);
      if (at >= 0) liveControllers.splice(at, 1);
    }

    moreButton.addEventListener("click", onMoreClick);
    moreButton.addEventListener("contextmenu", onMoreContext);
    container.addEventListener("wheel", onWheel, { passive: false, capture: true });
    container.addEventListener("contextmenu", onContextMenu);
    container.addEventListener("dblclick", onDoubleClick);
    container.addEventListener("pointerdown", onPointerDown);
    if (!global.PointerEvent) container.addEventListener("mousedown", onMouseDown);
    if (ownerDoc && typeof ownerDoc.addEventListener === "function") {
      ownerDoc.addEventListener("pointermove", onPointerMove);
      ownerDoc.addEventListener("pointerup", onPointerUp);
      ownerDoc.addEventListener("pointercancel", onPointerUp);
      if (!global.PointerEvent) {
        ownerDoc.addEventListener("mousemove", onMouseMove);
        ownerDoc.addEventListener("mouseup", onMouseUp);
      }
    }
    if (typeof global.addEventListener === "function") {
      global.addEventListener("resize", onResize, { passive: true });
    }
    controller.closed = false;
    return controller;
  }

  function mount(img, container, options) {
    if (!doc || !img || !container || typeof container.addEventListener !== "function") return null;
    var controller = containerControllers ? containerControllers.get(container) : null;
    if (controller && controller.closed) controller = null;
    if (!controller) {
      controller = createController(container);
      if (containerControllers) containerControllers.set(container, controller);
      liveControllers.push(controller);
    }
    controller.mount(img, options);
    return controller;
  }

  function creationOptions(img) {
    var id = "";
    if (img && img.dataset && img.dataset.id) id = img.dataset.id;
    if (!id && img && typeof img.getAttribute === "function") {
      id = img.getAttribute("data-id") || "";
    }
    var src = currentSource(img, null);
    var studio = global.S && typeof global.S === "object" ? global.S : null;
    if (studio) {
      if (!id && studio.active !== undefined && studio.active !== null && studio.active !== "") {
        id = studio.active;
      }
      if (!id && src && Array.isArray(studio.items)) {
        for (var index = 0; index < studio.items.length; index += 1) {
          var item = studio.items[index];
          if (!item || typeof item !== "object") continue;
          var itemSrc = trustedSource(item.src);
          if (itemSrc && itemSrc === src && item.id !== undefined && item.id !== null) {
            id = item.id;
            break;
          }
        }
      }
    }
    return {
      id: safeId(id),
      src: src
    };
  }

  function viewerBodyImages(body) {
    if (!body || typeof body.querySelectorAll !== "function") return [];
    try {
      return Array.prototype.slice.call(body.querySelectorAll("img"));
    } catch (error) {
      return [];
    }
  }

  function refreshViewerBody(body) {
    if (!body) return;
    var images = viewerBodyImages(body);
    var controller = containerControllers ? containerControllers.get(body) : null;
    if (controller && !controller.closed) controller.retain(images);
    controller = containerControllers ? containerControllers.get(body) : null;
    images.forEach(function (img) {
      mount(img, body, creationOptions(img));
    });
  }

  function observeViewerBody() {
    if (!doc || typeof doc.getElementById !== "function") return;
    var body = doc.getElementById("viewerBody");
    if (viewerObserver && typeof viewerObserver.disconnect === "function") viewerObserver.disconnect();
    viewerObserver = null;
    if (!body) return;
    refreshViewerBody(body);
    if (typeof global.MutationObserver !== "function") return;
    viewerObserver = new global.MutationObserver(function () {
      refreshViewerBody(body);
    });
    viewerObserver.observe(body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "data-id"]
    });
  }

  function boot() {
    if (booted) return;
    booted = true;
    observeViewerBody();
  }

  function refresh() {
    observeViewerBody();
  }

  function destroyAll() {
    closeMenu();
    if (viewerObserver && typeof viewerObserver.disconnect === "function") viewerObserver.disconnect();
    viewerObserver = null;
    liveControllers.slice().forEach(function (controller) {
      controller.destroy();
    });
  }

  global.C2Viewer = {
    mount: mount,
    refresh: refresh,
    destroyAll: destroyAll
  };

  if (doc) {
    if (doc.readyState === "loading" && typeof doc.addEventListener === "function") {
      doc.addEventListener("DOMContentLoaded", boot, { once: true });
    } else {
      boot();
    }
  }
})(window);
