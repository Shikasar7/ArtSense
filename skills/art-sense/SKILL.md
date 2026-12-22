---
name: art-sense
description: 使用本地「知画 · ArtSense」（ComfyUI 智能共创画台与作品库）进行省心托管生图：AI 自动选底模与 LoRA 搭配、复用历史审美经验、提交生图与查进度、记录采纳/淘汰反馈自我进化、按项目浏览作品库、高清超分以及零成本多模态局部改图。当用户说“用知画画图”、“ArtSense”、“生图”、“看看作品库”、“打开画台”、“超分”、“局部改图”或查询本地底模/LoRA 时使用。
---

# 知画 · ArtSense（Antigravity 本地智能画台）

本技能通过 `art-sense` MCP 服务器连接本机 **知画 · ArtSense** 引擎（监听 `127.0.0.1:18944`），自动复用你的历史作品库、审美偏好、底模与 LoRA 经验；服务未启动时会自动后台拉起。

## 标准工作流

1. **省心规划（先规划，不直接启动 GPU）**
   - 调用 `studio_plan`，传入自然语言 `prompt`、清晰的中文 `project` 项目名（便于作品库按项目聚合并沉淀跨轮次经验）及可选 `count` / `ratio` / `workflow` / `modelSelection`。
   - 系统会自动检索同项目历史采纳与淘汰反例、自动匹配最佳底模与 LoRA 搭配，返回 `planId`（有效 30 分钟）。
2. **提交生图与查询进度**
   - 仅在用户明确要求生图时调用 `studio_generate`（`action: "submit"`，`planId`），不重复提交。
   - 查询任务进度使用 `studio_generate`（`action: "status"`）。
3. **浏览作品库与打开画台**
   - 查询项目列表：调用 `studio_gallery`（默认按项目聚合，优先以手动封面或成品拼图作封面，自动隐藏 AI 质检裁切图）。
   - 重新扫描作品库：调用 `studio_gallery_scan`。
   - 打开完整可视化画台（支持按项目浏览、改名/合并项目、指定封面、画遮罩与管理模型）：调用 `studio_open_workbench`。
4. **反馈积累、超分与零成本多模态局部改图**
   - 用户表达喜欢/采用/淘汰时，调用 `studio_review` 沉淀经验，让「知画」越用越懂用户。
   - 查本地底模与 LoRA：调用 `studio_models`。
   - 高清放大：调用 `studio_upscale`（`action: "start"`）。
   - **局部改图（零额外视觉 API 费用）**：由反重力主模型直接看原图定位归一化多边形轮廓（0~1000 坐标系），调用 `studio_local_edit` 本地渲染羽化遮罩并生成 2.5.2 局部改图方案 `planId`，确认后提交执行。
