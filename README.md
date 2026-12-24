# 知画 · ArtSense

> **省心托管 · AI 自动挑搭配 · 越用越懂你的本地 ComfyUI 共创画台与作品库**

**知画（ArtSense）** 是一款专为本地 ComfyUI 打造的开源、**跨平台多 Agent 通用** AI 生图工作台与标准 **MCP 服务**（零外部 npm 依赖，纯 Node.js 原生运行）。

它**不绑定某一个特定客户端**——你可以将它作为：
- **独立网页画台**直接运行（零 Agent 依赖）；
- **DSH Desktop** 生态工作台协同使用（与本机 `local-data` 互通）；
- **Antigravity 插件**一键安装（11 个开箱即用工具）；
- **Codex / Claude Code / Cursor / Cline / 任何支持标准 MCP（stdio）的 Agent** 的本地生图后端。

你只需要用自然语言说出画面想法，其余的**底模选择、LoRA 权重搭配、工作流编排、安全护栏、局部精修、高清超分、作品归档与审美经验沉淀**全部交给「知画」自动完成。

---

## 核心特色

1. **真正省心的自动托管**
   - 一句话描述需求，自动匹配最合适的本地底模、同架构 LoRA、步数、CFG 与采样器，避免跨架构报错或权重过曝。
   - 先只读规划（`studio_plan`，不占显存），确认后再提交 ComfyUI 异步出图，支持多图批次与中断任务核对。
2. **会积累经验、越用越懂你的进化机制**
   - 你的每一次「采纳 / 保留 / 淘汰」都会被记录为项目级与全局级审美反馈：喜欢的组合自动复用，淘汰过的失败搭配自动避坑。
   - **内置社区预置经验包（`presets/`）**：开箱自带 **92 张公开模型/LoRA 知识卡**（触发词与安全权重区间）、**99 条模型结构画像**、**11 条 SHA-256 架构指纹**以及 **8 套标准通用工作流**。即使刚安装没有历史数据，也能直接享受老手级冷启动体验；随着你的使用，个人偏好会自然覆盖默认种子。
3. **零成本多模态局部改图 & 原生边缘柔化融合**
   - 支持精准的局部编辑与 ComfyUI 原生节点内羽化融合，修改不越界、无需额外安装复杂分割插件。
   - 在支持看图的任意多模态 Agent 中，可直接由主模型看图定位轮廓点集，调用 `studio_local_edit` 本地渲染羽化遮罩并提交修改，**无需额外支付第三方视觉 API 费用**。
4. **整洁好逛的项目制作品库**
   - **按项目自动聚合**，优先选用你的**手动指定封面**或**成品拼图/总览对比图**作为项目封面，多图创作一目了然。
   - **自动过滤 AI 质检裁切图与临时检查图**，支持**隐藏已淘汰**、**项目重命名/合并**、**主题作品 / ComfyUI 输出 / 开发测试** 分类筛选，且保留完整参数溯源与一键复刻/续改。
5. **清晰不绕弯的界面（v1.2.0）**
   - 创作页首屏只保留「需求 + 画幅 + 生成」与「AI 强化 / 参考图」等直接入口，模型、风格、采样与决策依据统一收进「**高级**」，需要时再展开。
   - 失败任务直接出现在画布上，写明「**生成失败 + 原因 + 处理办法**」并可一键重试，**不占用 v1/v2/v3 版本号**。
   - 空状态会直接告诉你下一步：未扫到模型时给出「去资源库扫描」入口，并显示内置预置工作流数量；「检查服务」失败会弹窗说明原因与处理方式，而不是藏在悬停提示里。
   - 模型卡片展示**真实识别到的架构名**；红色的「归档移除」收进卡片「更多」，避免误触。

---

## 页面功能介绍

启动后在浏览器访问 `http://127.0.0.1:18944/plugins/dsh-studio/index.html`（沿用历史兼容路由）即可进入五大核心页面。API 与 MCP 一律直连 `http://127.0.0.1:18944`（不要用 `localhost`：Node 的 fetch 在部分系统对 localhost 解析不一致）；用 localhost 打开页面时服务会以 **307** 跳到 127.0.0.1，POST 的方法与请求体不会丢失。

| 页面模块 | 核心能力说明 |
| :--- | :--- |
| **1. 创作（Create）** | 一句话输入需求即可规划并生图；支持参考图、局部遮罩画板、一键复刻参数、多轮续改记录，以及实时进度预览。 |
| **2. 作品库（Gallery）** | 默认「按项目」封面视图（也支持一键切回「散图」）；自动用成品拼图当封面、支持手动设为项目封面、项目重命名/合并、隐藏已淘汰、按项目名/提示词/底模秒搜、大图缩放对比与一键 2×/4× 超分。 |
| **3. 资源库（Resources）** | 统一扫描并管理本机 ComfyUI 的底模（Checkpoint / UNet）、LoRA 与工作流模板；自动识别模型架构并关联触发词与安全权重区间。 |
| **4. AI 实验室（Lab）** | 受控的本地对照实验与模型发现工作台，用于安全测试新 LoRA 权重阶梯与提示词对比，所有实验图自动归入「实验」分区，不污染日常作品库。 |
| **5. 设置（Settings）** | 可视化配置独立 OpenAI 兼容 API（内置 **DeepSeek / Gemini / OpenRouter / 本地 Ollama** 一键模板，支持 5 个 AI 角色独立测试）、超分自动触发策略与文件整理清理规则。 |

---

## 通用 MCP 工具一览（11 个）

所有支持 MCP（stdio）的 Agent（Antigravity、DSH、Codex、Claude Code、Cursor 等）接入后均可调用以下工具：

| 工具名 | 用途 |
| :--- | :--- |
| `studio_plan` | 只读规划生图方案（自动检索项目经验、选底模与 LoRA，支持严格 Schema 显式锁定） |
| `studio_generate` | 提交生图、查进度或核对中断任务（支持 `waitSeconds` 自动等待与 `waitIfBusy` 排队防撞锁） |
| `studio_image` | 直看作品原图（自动识别作品库 SHA-256 / Studio ID / 超分图，直接返回尺寸与内联图块） |
| `studio_local_edit` | 零成本多模态局部改图（`studio_image` 看图出轮廓 → 本地渲染羽化遮罩 → 生成改图方案） |
| `studio_upscale` | 本地高清超分放大（SeedVR2 7B 与通用 `upscale_models`，如 4x-UltraSharp / RealESRGAN；支持 `info / list / start / status / cancel` 与 `waitSeconds`） |
| `studio_gallery` | 按项目聚合、关键词检索或按 `project` 精准拉取单个项目的全部作品 |
| `studio_gallery_scan` | 触发作品库重新扫描（自动过滤质检裁切图） |
| `studio_review` | 记录或撤回采纳 / 保留 / 淘汰反馈（自动兼容 Studio ID 与 64 位作品库 SHA-256） |
| `studio_models` | 查询本地底模与 LoRA，`action: "scan"` 重新扫描新放入的模型（先入库可用、后台计算文件校验值），`action: "scan-state"` 查询扫描进度 |
| `studio_health` | 检查本机画台与 ComfyUI 健康状态（未启动时自动后台拉起） |
| `studio_open_workbench` | 一键启动服务并在浏览器打开完整可视化画台 |

---

## 快速开始

### 环境要求
- **Node.js 22.5+**（使用原生 `node:sqlite`，**零 `npm install` 依赖**）
- **ComfyUI**（默认连接 `http://127.0.0.1:8188`，可通过环境变量 `COMFYUI_URL` 自定义）

### 方式一：独立网页运行（不依赖任何 Agent）

```bash
git clone https://github.com/wcwjdxt/ArtSense.git
cd ArtSense
node app/local.js --open
```

首次启动会自动将 `presets/` 中的社区预置工作流与模型知识卡导入数据目录（默认 `app/local-data/`，可用 `ARTSENSE_DATA_DIR` 指定），并自动在浏览器打开画台。

**预置文件升级策略**：数据目录里的 `presets-manifest.json` 会记录每个预置文件导入时的 sha256。之后升级只替换「当前内容仍与上次记录一致」的文件；用户改过的预置原样保留，并在启动日志里列出。首次从没有标记文件的旧数据目录升级时，会先把旧预置备份到 `preset-backup/<时间戳>/` 再替换，避免继续使用 `workflowHash` 已失效的旧模板。参考图索引固定在数据目录的 `references/` 下，与素材上传、局部改图读写同一处。

### 方式二：接入 Antigravity 插件（一键安装）

```bash
git clone https://github.com/wcwjdxt/ArtSense.git
cd ArtSense
node install-antigravity.mjs
```

安装完成后重启或刷新 Antigravity，在插件管理页启用 **知画 · ArtSense**，即可直接对 AI 说：
- 「打开知画画台」
- 「用知画帮我画一组雨夜赛博街拍，2:3 比例，先规划方案」
- 「看看我的作品库有哪些项目」
- 「把刚才那张图 2 倍超分放大」

### 方式三：接入 DSH Desktop

- **共用数据与服务**：只要 DSH Desktop 或本画台任意一方正在监听 `127.0.0.1:18944`，另一方及 MCP Server 都会自动检测并直接复用，共用同一份数据目录（默认 `app/local-data/`）、作品库与模型目录。
- **独立使用**：未打开 DSH Desktop 时，在画台 **设置 → AI 角色与服务** 配置任意兼容 OpenAI 的 API（DeepSeek / Gemini / OpenRouter / 本地 Ollama）即可完整运行全部 5 个 AI 角色。

### 方式四：接入其他 MCP Agent（Codex / Claude Code / Cursor / Cline 等）

在任意支持标准 MCP（stdio）的客户端配置文件中添加以下服务即可（将路径替换为你的实际克隆目录）：

```json
{
  "mcpServers": {
    "art-sense": {
      "command": "node",
      "args": ["/path/to/ArtSense/server/mcp-server.mjs"],
      "env": {
        "STUDIO_ADDR": "127.0.0.1:18944",
        "COMFYUI_URL": "http://127.0.0.1:8188"
      }
    }
  }
}
```

### 首次使用配置建议
1. 打开画台 → **设置** → 配置你的独立 OpenAI 兼容 API（点击 **DeepSeek / Gemini / OpenRouter / 本地 Ollama** 一键模板，填入 API Key 保存并测试）。
2. 在 **资源库** / **作品库** 中添加你本机的 ComfyUI 模型目录与输出目录，点击扫描即可自动识别架构并关联社区知识卡。
3. （可选）通过环境变量自定义 ComfyUI 路径与地址：
   - `COMFYUI_URL`：ComfyUI 接口地址（默认 `http://127.0.0.1:8188`）
   - `COMFYUI_ROOT`：本机 ComfyUI 根目录（如需画台自动拉起 ComfyUI）
   - `COMFYUI_START_CMD`：自定义 ComfyUI 启动命令（没有秋叶整合包时可用；支持带引号的路径。`.bat`/`.cmd` 会自动用 `cmd.exe /d /s /c` 包装；未写 `--port` 时会自动补上 `COMFYUI_URL` 的端口）
   - `ARTSENSE_DATA_DIR`：统一数据目录，让独立画台与 MCP 共用同一份作品、模型档案与反馈
   - `ARTSENSE_ATLAS_DIR` / `ARTSENSE_PROMPT_BANK_DIR`：可选的本地素材库（图鉴索引 / 提示词库），未配置时静默关闭

---

## 隐私与安全说明
- **100% 本地优先**：你的提示词、作品图、模型列表和数据库全部保存在本地数据目录（默认 `app/local-data/`，可用 `ARTSENSE_DATA_DIR` 指定），不会上传到任何第三方服务器。
- **云端接口仅在自选时联网**：配置云端 AI 接口后，提示词与参考图会发送给你自行选择的模型服务商，用于扩写、视觉识别等能力；不配置时全部能力都在本机完成。
- **密钥本地隔离**：独立 API 密钥保存在本地受限文件 `local-data/studio-openai-api.json` 中，前端界面不回传明文，且已被 `.gitignore` 严格排除。

---

## 已知限制（v1.2.0）

- **通用放大模型真机实测**：`upscale_models` 路线（4× / 2× / 1.5× 精确缩放与执行前模型复核）已通过完整单元测试与代码核验；因当前发布实测机 ComfyUI 未安装通用放大模型（`UpscaleModelLoader.options` 为空），真机冒烟仅完整验证了 SeedVR2 超分路线。
- **主创作页提交前自动 `/plan`**：主创作页在点击生成前暂未自动请求后端 `/plan` 预演，实验室与创作页提交前显示的步数/加速仍以本机策略预估（带参考标识）为准，实际执行参数以服务端规划为准。

---

## 开源协议

本项目主体基于 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 开源：你可以自由使用、修改和分发本项目，但任何基于本项目的修改或衍生分发版本也必须以 GPL-3.0 开源。

其中 `app/engine/` 内置的 ComfyUI 基础引擎组件保留其原有 [MIT License](app/engine/LICENSE)（Copyright (c) 2026 YuChenLiao）。

欢迎提交 Issue 与 PR，一起完善更多公开模型架构指纹与通用工作流！
