# NovelAI 绘图后端对照

开发基线为本机已安装的 LittleWhiteBox 2.6.3 扩展源码。GitHub 与项目公布的 GitCode 镜像在当前环境均无法解析域名，当前上游源码和提交尚待核对。GitHub 发布记录已确认更新版本有队列后台、V5 Full Medium 和 Vibe Transfer。不能把本地版缺口当成上游缺口。

| 官方能力 | HTTP 契约或官方限制 | 2.6.3 实现与差距 |
| --- | --- | --- |
| 文生图与模型 | Image API `POST /ai/generate-image`，`input`、`model`、`action`、`parameters` | `novel-draw.js` 的请求构造器与设置 iframe 只有 V3/Furry V3、V4 Full、V4.5 Full/Curated；新增 V5 系列需要核对参数兼容与模型 ID |
| 基础和高级参数 | `steps`、`scale`、`sampler`、`seed`、`width`、`height`、`n_samples`、`noise_schedule`、`sm`、`sm_dyn`、`dynamic_thresholding`、`cfg_rescale`、`skip_cfg_above_sigma` | 原构造器硬编码单张并混发若干旧标志；批量必须与解包和保存一起交付 |
| 质量和负面 | Swagger 声明 `qualityToggle` 和 `ucPreset`；网页也有按模型追加标签的行为 | 固定正负面已有。需验证标签开关是否实际生效，并保留剧情动态正面与逐角色负面 |
| 人物提示词 | `v4_prompt` / `v4_negative_prompt` 内有有序 `char_captions` 与 `centers`；官方 V4 系列 6 槽与 5×5 网格、V5 22 槽与自由定位 | 原有场景规划、角色卡标签以及独立正负结构可复用；缺限制、显式定位选择和槽位编排界面 |
| Vibe Transfer | `/ai/encode-vibe`，`reference_image_multiple`、`reference_information_extracted_multiple`、`reference_strength_multiple`；与 Precise Reference 互斥 | 本地版无；新版发布说明已有模型和提取量区分的编码缓存，应从上游复用 |
| Precise / Character Reference | `director_reference_*` 并行数组；官方 V4.5 和 V5 均支持，V5 有 Outfit，具体类型和转码须逐项核实 | 本地未接入。先用正式请求验证类型、尺寸、兼容性与返回 |
| Image2Image、Inpaint、Enhance | `img2img` / `infill` 路径使用图像、强度、噪声或掩膜；Swagger 声明嵌套 `img2img` 与 `upscaled_enhance` | 本地生成器只走 `generate`，需要以真实请求核实模型和尺寸限制 |
| Upscale 与 Director Tools | 独立 `/ai/upscale` 与 `/ai/augment-image`；输出契约取自 Swagger | 本地版无。应与已有图库的图片操作衔接 |
| 密钥与恢复 | 图像主机 Bearer 和只读订阅查询；成功响应可以是 ZIP | 原连接测试发生成 POST。原 ZIP 路径只取一图。需把生成和保存分开恢复，区分超时等结果未知的错误，避免自动重复扣点 |

实施顺序：先保留原场景规划与图库入口，提取可测试请求构造并改为只读连接测试。随后接入可编辑人物槽与请求预览，再合并参考图和高级操作。批量与同批缓存、版本归属、保存恢复一起验收。部署前将变更移植到核实过的上游提交，在隔离 SillyTavern 环境验证真实出图、保存、异常恢复及旧预设兼容。

来源：[NovelAI Image Swagger](https://image.novelai.net/docs/doc.json) · [NovelAI 绘图文档](https://docs.novelai.net/en/image/) · [人物提示词](https://docs.novelai.net/en/image/multiplecharacters/) · [精准参考](https://docs.novelai.net/en/image/precisereference/) · [LittleWhiteBox 发布记录](https://github.com/RT15548/LittleWhiteBox/releases)

## 2026-12-03 上游整合

上方保留 Work 在 2.6.3 上的原始记录。复核时已从官方 Git 获取标签 `v3.3.0`（`af0c9054820084a7f449e0b53860f60031c4b45d`）和 `main`（`6057e885119870cb7a7704ed10c3316d68635552`）。后者领先一笔后勤 API 预设改动，包含共享设置和构建产物更新。整合选正式版。旧分支 `feat/novelai-drawing-backend` 保留 `e13129f → 45a3aa7 → cb8f4d5`。新分支延续原对照文档，按 3.3.0 的架构移植仍适用的行为。

| 官方功能 | 官方参数或协议 | 3.3.0 源码和本次整合 | 仍缺或待核对 | 测试状态 |
| --- | --- | --- | --- | --- |
| V3、Furry V3、V4、V4.5 | `POST /ai/generate-image` JSON，常见响应为 ZIP | `compiler.js` 构建旧模型请求，`novel-image-response.js` 限制读取和解包体积，浏览器路径已加解包预检 | 逐模型 sampler、噪声曲线与取值白名单，真实响应覆盖 | 请求编译、图片解码用例 |
| V5 Full、Curated、Full Medium | `POST /ai/generate-image-stream`，`params_version: 4` 与 `stream: "msgpack"` | `novel-v5-request.js`、`novel-v5-stream.js` 及服务器对应路径。Medium 固定 Steps 与 Sampler，保留 CFG，去掉可编辑负面和 Rescale | Medium 字段省略需用真实端点验证 | 请求结构、流式解析、Medium 回归用例 |
| 基础采样 | `steps`、`scale`、`width`、`height`、`seed`、`sampler`、`noise_schedule` | `compiler.js` 和 V5 构造器，继承现有参数预设与尺寸覆盖；预览锁定 Seed | 模型与尺寸的完整组合验收 | 请求及自动尺寸用例 |
| 高级采样和预设 | V3 的 `sm`、`sm_dyn`、`dynamic_thresholding`；`cfg_rescale`、`skip_cfg_above_sigma`、`qualityToggle`、`ucPreset` | 旧模型按版本分支。V4.5 Variety+ 映射 `skip_cfg_above_sigma`；V5 走 `qualityPresetId`、`ucPresetId` 与实际提示词扩展 | 旧模型高级字段兼容矩阵，V3 的 SMEA DYN 已要求启用 SMEA | 部分请求单测 |
| 全局和逐人物提示词 | `input`、`negative_prompt`、`v4_prompt.caption`、`v4_negative_prompt.caption` | 原有固定前缀、场景规划、角色卡与独立正负面槽继续用上游路径；V3 平铺旧词 | 全局动态负面独立入口和快速测试多人物编辑 | 角色表单、编译、V5 字段隔离用例 |
| 人物顺序和位置 | `char_captions[].centers`，V4/V4.5 5×5、最多 6；V5 连续坐标、最多 22 | 上游规划器保留 10 槽，V5 请求上限 22，V4/V4.5 请求上限 6；正负面复用各自槽位坐标 | 11–22 槽规划器承载能力、实际布局效果 | V5 有序正负提示、共享中心、非法坐标、V5 22/23、V4.5 6/7 槽边界及网格用例 |
| Vibe Transfer | `POST /ai/encode-vibe`，`model`、`image`、`information_extracted`；生成引用缓存及强度 | `vibe.js`、`vibe-encoding.js`、`compiler.js` 支持按模型与提取量复用已编码参考。当前 V5 分支不注入 Vibe | 比对所有模型可用范围，真实编码与应用 | Vibe 缓存和选择用例 |
| Character / Precise Reference | `director_reference_images_cached`、描述、强度和提取量数组；V5 multipart 图片附件 | `character-reference-contract.cjs` 及后端引用文件路径。上游按场景角色找一份角色参考，和 Vibe 互斥 | Style、Character & Style、Outfit、多参考及可调强度/Fidelity | 角色引用挑选、文件生命周期、multipart 合约用例 |
| Image2Image / Inpaint | `action: "img2img"` / `"infill"`；`image`、`mask`，Image2Image 结构含 `strength`、`noise`、`extra_noise_seed`、`color_correct` | NAI 生成主路径只送 `generate` | 导入参考原图、掩膜、模型动作兼容和真实流式结果 | 未实现 |
| Enhance | Swagger 包含 `upscaled_enhance` | 无对应 NAI 工作流 | 核对模型及实际请求和尺寸规则 | 未实现 |
| Upscale | `POST /ai/upscale`，Swagger `image.UpscaleRequest` 声明 `image`、`model`、`declared_blur_sigma`，响应 ZIP | 无对应 NAI 工作流 | 图库原图输入、解包、费用与保存 | 未实现 |
| Director Tools | `POST /ai/augment-image`，`req_type`、`image`、`width`、`height`、`prompt`、`defry` | 无对应 NAI 工作流 | 按类型核对必填字段及输出数量 | 未实现 |
| 批量、图库和恢复 | `n_samples`，下载与保存属于客户端职责 | `n_samples: 1`；已有串行请求队列、服务器派发和恢复、画廊缓存，以及快速测试失败后本地保留图片并重试写入 | 单个请求多样本的全量解包/保存、未写入快速测试结果跨宿主刷新恢复 | 模拟图库保存、队列、取消、续接；无真实扣费验收 |
| 订阅与密钥 | `GET /user/subscription`，`Authorization: Bearer …` | 设置页现在查询官方图像 API，不提交生成。自定义服务会收到说明。上游仍把 API Key 保存在本地酒馆设置与 API 预设中 | 已配置密钥的真实查询、按账户和预设迁移 | 路由与自定义域隔离用例；官方 localhost CORS 预检返回 200 |
| Request Inspector | JSON 与发出同一请求，凭据不展示 | 快速测试复用编译器，锁定种子，变更后挡住旧预览的提交；Vibe 缓存标识及内容脱敏 | 场景规划、角色和引用文件的完整预览入口 | iframe handler 回归 |

### 文件对照

- 2.6.3 的核心是 `novel-draw.js` 和内嵌设置脚本的 `novel-draw.html`。3.3.0 把设置独立到 `novel-draw-page.js`，把请求编译、V5、Vibe 和角色参考分到独立模块。因此保留 Work 原分支和测试，通过当前编译器吸收功能。
- 旧版 ZIP 与单图函数被 `novel-image-response.js`、`novel-v5-stream.js` 和服务器 provider 的返回适配取代。旧版保存重试由 `quick-test-session.js` 与 `shared/image-job-recovery-*.js` 覆盖两种交付路径。
- 预设迁移由 `novel-prompt-migration.js`、`novel-api-config.js`、`shared/api-presets.js` 和 `shared/draw-settings.js` 负责。现有存储有本地设置备份携带明文 token 的风险。后续优先验证 SillyTavern 的秘密存储能否覆盖多个 NAI 预设，确认写入与回读后再清理每条旧明文。迁移失败应保留原配置，导出只带预设标识。

### 隔离验收

使用官方 SillyTavern 1.18.0 与独立用户目录、后端插件和受控订阅。先查询订阅，确认没有绘图请求。用无敏感内容的固定场景各跑一次 V4.5 ZIP 与 V5 multipart/MessagePack，核对人物左右位置、逐角色正负面、随机种子和实际请求。对 V5 Full Medium 验证 14 步、Euler Ancestral 与省略负面字段。参考图项分别核对 Vibe 与角色参考，记录 Anlas 变化。手动让图库写入失败后单独重试保存，核对成功后图片与生成请求计数。在浏览器和队列两条路径测试取消与恢复，记录每一步的请求次数与结果。

官方补充来源：[Effort Toggle](https://docs.novelai.net/en/image/effort/) · [官方 Vibe Transfer](https://docs.novelai.net/en/image/vibetransfer/) · [3.3.0 与 main 的差异](https://github.com/RT15548/LittleWhiteBox/compare/v3.3.0...main)

### 验收记录

- 在独立导出的官方 SillyTavern 1.18.0（`51ad27fb86d39a3daca3adaa970375c9670c12df`）目录运行相对导入检查，1455 个文件通过。独立浏览器构建成功。
- 完整发布构建通过隔离宿主的类型检查后停在服务器运行时签名，缺维护者签名密钥。当前 Git 分支交付源码，跟踪中的正式发布包仍为上游构建。
- 使用本机已配置令牌通过改造后的只读路由查询真实 NovelAI，HTTP 200，订阅未激活。该账号没有发出图请求，图片生成、收费、酒馆图库保存的真实闭环仍待验证。
