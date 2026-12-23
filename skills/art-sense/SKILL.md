---
name: art-sense
description: 使用本地「知画 · ArtSense」（ComfyUI 智能共创画台与作品库）进行省心托管生图：AI 自动选底模与 LoRA 搭配、复用历史审美经验、提交生图与排队等待、直看成图质检、记录采纳/淘汰反馈自我进化、按项目浏览作品库、高清超分以及零成本多模态局部改图。当用户说“用知画画图”、“ArtSense”、“生图”、“看看作品库”、“打开画台”、“超分”、“局部改图”或查询/扫描本地底模与 LoRA 时使用。
---

# 知画 · ArtSense（本地智能画台 MCP 技能）

本技能通过 `art-sense` MCP 服务器连接本机 **知画 · ArtSense** 引擎（监听 `127.0.0.1:18944`），自动复用历史作品库、审美偏好、底模与 LoRA 经验；服务未启动时会自动后台拉起。

## 标准工作流

1. **省心规划（先规划，不直接启动 GPU）**
   - 调用 `studio_plan`，传入自然语言 `prompt`、清晰的中文 `project` 项目名（便于按项目聚合并沉淀跨轮次经验）及可选 `count` / `ratio` / `workflow` / `modelSelection`。
   - 系统会自动检索同项目历史采纳与淘汰反例、自动匹配最佳底模与 LoRA 搭配，返回 `planId`（有效 30 分钟）。
2. **提交生图与查询进度**
   - 仅在用户明确要求生图时调用 `studio_generate`（`action: "submit"`，`planId`），不重复提交。
   - 推荐传入 `waitSeconds`（例如 `90`~`120`）自动等待成图并顺带处理排队（`waitIfBusy`），避免频繁手写轮询或撞上「当前任务尚未结束」。
   - 查询任务进度使用 `studio_generate`（`action: "status"`，传入 `job` 可精准返回单任务摘要）。
3. **直看成图质检与反馈沉淀**
   - 生图完成后，可直接调用 `studio_image`（传入 `imageId`）内联查看成图，无需用终端命令下载图片。
   - 用户表达喜欢/采用/淘汰时，调用 `studio_review` 沉淀经验（自动兼容 Studio `image_id` 与 64 位作品库 SHA-256）。
4. **作品库、模型库、超分与零成本局部改图**
   - 查项目列表：调用 `studio_gallery`（默认按项目聚合）；查单个项目下的全部图：直接传入 `project: "<项目名>"`。
   - 重新扫描作品库：调用 `studio_gallery_scan`。
   - 查/扫本地底模与 LoRA：调用 `studio_models`（`action: "list"` 查询，`action: "scan"` 扫描新放入的模型）。
   - 高清放大：调用 `studio_upscale`（`action: "start"`，支持 `waitSeconds` 等待完成）。
   - 打开完整可视化画台：调用 `studio_open_workbench`。
   - **局部改图（零额外视觉 API 费用）**：先用 `studio_image` 直接看原图，定位归一化多边形轮廓（0~1000 坐标系），再调用 `studio_local_edit` 本地渲染羽化遮罩并生成局部改图方案 `planId`，确认后提交执行。

## 实战避坑守则

- **显式指定底模/LoRA 时必须先查 ID**：不要猜测 `baseId` 或 `loras[].id`。先调 `studio_models` 获取真实条目，再严格按 `{ baseId: "<kind为base的id>", loras: [{ id: "<kind为lora的id>", strength: 0.8 }] }` 传入 `studio_plan.modelSelection`（无 LoRA 时 `loras` 传 `[]`）。
- **批量出图严禁并发 submit**：ComfyUI 为单卡串行执行。批量生成多组图时，按顺序提交并配合 `waitSeconds`（或 `waitIfBusy: true`），确认上一任务结束后再发下一组。
- **看图优先走 `studio_image`**：不要退回终端拉取 `127.0.0.1:18944` 图片；直接用 `studio_image` 获取尺寸与图片本体。
- **局部改图取点规范**：外轮廓 `polygon` 顺时针给出 12~32 个点贴合目标边缘（略微外扩 10~20 单位留出羽化空间），需要保护的内部区域放在 `holes` 中。
