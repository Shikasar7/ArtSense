// Shared by the current-image composer and the DSH planning adapter.
(function (root) {
  "use strict";
  function isLocal(value) {
    if (typeof value !== "string") return false;
    var text = value.trim().slice(0, 1000).toLowerCase();
    if (!text) return false;
    if (/局部(?:修改|编辑|重绘)|仅修改选区|\b(?:inpaint|masked edit)\b/.test(text)) return true;
    var first = text.split(/[，。！；,;!]/, 1)[0].replace(/^(请帮我|帮我|请|麻烦|please\s+)+/, "");
    if (/^(?:只|仅)?(?:把|将|改|修改|调整|改变|更换|换|让)*(?:这张图|整张|整体|全图|整个画面|图片|图像|画面|光线|光照|光影|构图|尺寸|分辨率|画幅|比例|风格|画风|色调|色温|颜色|对比度|亮度|饱和度|角度|镜头|种子|步数|提示词)/.test(first)) return false;
    if (/^(?:make|change|replace|remove) (?:the )?(?:image|picture|photo|scene|style|lighting|composition|color grading|aspect ratio|whole|entire)\b/.test(first)) return false;
    return /^(?:只|仅)?(?:把|将|让).{1,36}(?:换|改|变|移|去|删除|擦除|涂|染|调|加|放大|缩小)/.test(first)
      || /^(?:只|仅)(?:改|修改|调整|重画|编辑|更换).+/.test(first)
      || /^(?:移除|去掉|删除|擦掉|抹去|替换|清除|换掉|重绘).+/.test(first)
      || /^.{1,18}(?:改成|改为|换成|换为|变成|涂成|染成)/.test(first)
      || /^(?:only )?(?:remove|replace|recolor|change|paint|make|erase) (?:the |this )?.+/.test(first);
  }
  root.StudioAutoIntent = Object.freeze({isLocal:isLocal});
})(globalThis);
