(function () {
  "use strict";

  var panel = document.querySelector(".c-copilot-panel");
  var toggle = document.getElementById("settingsToggle");
  if (!panel || !toggle) return;

  var media = typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 900px)")
    : null;
  var userExpanded = false;

  function sync() {
    var compact = Boolean(media && media.matches);
    var collapsed = compact && !userExpanded;
    var label = collapsed ? "展开设置" : "收起设置";
    panel.classList.toggle("is-settings-collapsed", collapsed);
    toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
    toggle.setAttribute("aria-label", label);
    var copy = toggle.querySelector(".c2-settings-label");
    if (copy) copy.textContent = label;
  }

  toggle.addEventListener("click", function () {
    userExpanded = panel.classList.contains("is-settings-collapsed");
    sync();
  });

  if (media) {
    var onMediaChange = function () {
      userExpanded = false;
      sync();
    };
    if (typeof media.addEventListener === "function") media.addEventListener("change", onMediaChange);
    else if (typeof media.addListener === "function") media.addListener(onMediaChange);
  }

  window.C2Compact = { sync: sync };
  sync();
})();
