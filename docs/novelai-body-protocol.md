# NovelAI 正文绘图协议

## 分段漫画：`[nai-comic]` 与 `<image>`

每页一个块（兼容 `[nai-comic]...[/nai-comic]` 与漫画台原版 `<image>...</image>`，亦兼容 v8.3 JSON 与竖线分段及 `<comic_plan>` 角色母表变量），指令单独占行，换行、引号和对白不用 JSON 转义。多格合成同一张图；漫画块默认自动屏蔽 V5 内置 `no text` 与 `screentone/multiple views` 等冲突预设。

```text
[nai-comic]
@position manual
@page
manga, 見開きページ
Text: 雨停了。
@negative
blur
@panel P1
street, close-up
@non_character
bell
Text: 叮！
@character C1
red scarf
Text: “等等，别走！”

回来、回来！
@negative
hat
@center 0.25, 0.5
@panel P2
window
@character C2
blue coat
Text: 我在这里。
@center 0.75，0.5
[/nai-comic]
```

- `@page` 必填。`@panel` 和 `@non_character` 的视觉词按顺序合并，行首 `Text:` 后的文字按空行合到全局末尾。跨页关键词写在视觉词中才生效。
- `@character` 可省略，V5 最多 22 槽。编号只作分镜提示，不改变顺序。角色对白留在本槽；`@negative` 跟随当前角色，页面负面词写在第一位角色之前。用 `@id cat_01` 引用已有档案。
- 默认自动定位。可对单槽写 `@center x,y`（0～1）；如声明 `@position manual` 时个别角色漏写 `@center`，会自动兜底 `{x:0.5, y:0.5}`，全员未写坐标时自动降级为自动定位。
- 正文最多 24000 字符，各段及合并后的每个提示词字段最多 8000 字符。复杂参数、参考图和图片操作继续使用 `[nai-json]`，两种块可混排。

## JSON 模式

结构化文生图使用单行 JSON，前后放置 `[nai-json]` 和 `[/nai-json]`。原有 `[img: tags]`、`[image: tags]` 和 `[图片: tags]` 走普通提示词入口。

```text
[nai-json]{"positive":"garden, two cats","negative":"rain","characters":[{"positive":"orange cat","negative":"hat","center":{"x":0.2,"y":0.5}},{"positive":"gray cat","center":{"x":0.8,"y":0.5}}]}[/nai-json]
```

| 字段 | 类型与默认值 |
| --- | --- |
| `positive`、`negative` | 字符串，默认空。全局或至少一个人物需提供非空正面词。 |
| `characters` | 按顺序排列的对象数组，默认空。语法上限 22 槽，模型能力以编译器为准。 |
| `characters[].positive`、`characters[].negative` | 字符串，默认空。 |
| `characters[].characterId` | 可省略的档案 ID。1 到 80 个字母、数字、下划线或连字符，仅解析当前聊天档案。 |
| `characters[].center` | 可省略的对象；若提供，必须含数值 `x` 和 `y`，范围 [0, 1]。 |

可选字段的 null 按省略处理，数值字段接受合规的十进制数字字符串。整行缩进的完整指令可解析，围栏代码内的指令仍被屏蔽。单个提示词最多 8000 字符，JSON 内容最多 24000 字符。代码示例、转义标记、过滤区块及 HTML 属性不会执行。未知字段报错。结构化指令使用后端选中的模型和预设，固定全局正负面在正文提示词之前合并。V4/V4.5 使用模型网格与槽位限制；V5 所有槽都省略坐标时关闭坐标控制，任一槽提供坐标时开启，其余槽使用 (0.5, 0.5)；V3 依旧使用既有的合并提示词路径。

档案可通过 `characterId` 读取。采用当前聊天、消息和 Swipe 的历史视图，合并固定外貌和持续状态，不继承临时表情或动作。档案缺失时，优先使用本次人物正面词或全局正面词。两者都没有有效内容时才报错。同一 ID 的新 AI 名称可补充为别名，原名保留。档案的有效物种也会进入人物正面词。档案继承词与当前无权重词重复时只保留一份。

## 官方能力与正文入口

| 能力 | NovelAI 网页 | 官方接口 | 当前正文入口 |
| --- | --- | --- | --- |
| 文生图、全局正负面、独立人物槽与位置 | 支持，按模型区分 | 生成请求的 `input`、`negative_prompt`、`v4_prompt`、`v4_negative_prompt` | 已接入 |
| 人物档案 | LittleWhiteBox 本地能力 | 组装为已有提示词字段 | 当前聊天已有档案可按 ID 引用 |
| Precise Reference（Character、Style、Character & Style、Outfit） | 支持范围随模型变化，Outfit 限 V5 | Swagger 声明参考图与权重相关字段；模式的实际组合与传输需单独验证 | 已接入受控资源 ID；官方端到端待验 |
| Vibe Transfer | 按模型支持 | `/ai/encode-vibe` 与现有参考参数 | 可继承用户当前预设的 Vibe，正文不能挑选资源 |
| Image2Image、Inpainting、Enhance | 支持，按模型与动作区分 | 生成 API 使用动作和图片参数；Swagger 声明 `img2img`、`mask`、`upscaled_enhance` | 已接入受控资源 ID；官方端到端待验 |
| Upscale、Director Tools | 支持 | `/ai/upscale`、`/ai/augment-image` | 已接入受控资源 ID；官方端到端待验 |
| 多样本 | 支持，可能产生 Anlas 费用 | `n_samples` | 正文暂未开放；公开生成接口已有直连双样本 |
| Seed、Sampler、Steps、CFG、Noise Schedule | 支持范围随模型变化 | 现有生成请求字段 | 使用当前用户预设，明确放行的数值字段可覆盖 |

依据：[NovelAI 图像 Swagger](https://image.novelai.net/docs/doc.json) · [人物槽位](https://docs.novelai.net/en/image/multiplecharacters/) · [Precise Reference](https://docs.novelai.net/en/image/precisereference/)

V5 的漫画对白使用全局正面提示词的行首 Text: 段。前面有视觉描述时，用 JSON 的 \n 转义换行。句中 text: 仍是视觉描述。视觉 Tag 会归一化，台词里的全角标点保留。

## 高级调用

启用 NovelAI 的自动生图时，新收到的 AI 回复中的结构化指令会自动提交。关闭自动生图时，指令显示为待生成槽，点击后提交。历史消息和 NovelAI 旧式 img 标签仍可手动生成。已有位置内原图/参考图必须是当前账号、当前聊天、具有归属记录且本地仍有数据的图库项目。正文只接受受控 ID。

| 字段 | 约束 |
| --- | --- |
| operation | 默认 generate；也可为 img2img、infill、enhance、upscale、augment-image |
| imageId / maskId | 编辑要求 imageId，仅 infill 要求 maskId，长度 1–120，字母、数字、下划线或连字符 |
| strength / noise | img2img、infill、enhance 可用。分别为 0.01–0.99、0–0.99。img2img/infill 默认 0.7/0，enhance 默认 0.2/0。 |
| declaredBlurSigma | enhance、upscale 可用。0、0.30、0.35、0.40、0.45、0.50，默认 0。 |
| reqType / defry | augment-image 需要 reqType，支持 lineart、sketch、colorize、emotion、declutter、bg-removal；defry 可省略，0–5 整数，默认 0。 |
| references | 最多 4 项，每项由 imageId、type、strength、fidelity 组成。PNG。type 默认 character，可选 style、character&style、outfit；Outfit 限 V5。当前请求契约的强度和 Fidelity 范围为 0–1。 |
| vibe | preset 使用当前预设已编码 Vibe；off 不使用预设 Vibe。显式 Precise Reference 与 preset 互斥。 |
| params | 仅允许当前绘图预设明确放行的 seed、steps、scale、cfg_rescale、width、height。全锁为默认；模型、采样器、噪声计划保持预设设置。seed 为 0–4294967295，steps 为整数 1–50，scale 为 0–20，cfg_rescale 为 0–1。尺寸必须组成受支持的预设组合。Medium 锁定 Steps/Rescale，V3 无 Rescale。 |
| characters[].profile | 显式声明当前档案，需 characterId 和 name。可选 species、aliases、appearance、outfit、form、injuries。声明作为低权限 AI 事件，按当前消息和 Swipe 记录；同内容重复点击复用历史。 |

```text
[nai-json]{"operation":"img2img","imageId":"owned-image","positive":"garden","strength":0.5}[/nai-json]
[nai-json]{"operation":"infill","imageId":"owned-image","maskId":"owned-mask","positive":"open window"}[/nai-json]
[nai-json]{"operation":"enhance","imageId":"owned-image","positive":"garden"}[/nai-json]
[nai-json]{"operation":"upscale","imageId":"owned-image"}[/nai-json]
[nai-json]{"operation":"augment-image","imageId":"owned-image","reqType":"lineart"}[/nai-json]
[nai-json]{"positive":"garden","references":[{"imageId":"owned-reference","type":"outfit"}]}[/nai-json]
[nai-json]{"positive":"garden","vibe":"preset","params":{"seed":42}}[/nai-json]
[nai-json]{"characters":[{"characterId":"cat_a","profile":{"name":"A","species":"cat","appearance":"gray fur","outfit":"green scarf"}}]}[/nai-json]
```

独立 Upscale 和 Director Tools 需要浏览器直连或启用后端任务。老版逐张后端代发暂不支持这两个独立端点。旧图片若只有远程 URL 或缺归属，正文资源引用会拒绝。正文多样本、图像素材注册界面、档案管理 UI 和宿主编辑/删除驱动的档案历史重建仍待实现。高级组合尚需在实际宿主和真实官方接口验证。
