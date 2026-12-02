# NovelAI 第二阶段进度

整合基线为官方 `v3.3.0`（`af0c9054`），从第一阶段验收提交 `56929a0f` 拉出 `feat/novelai-v3.3.0-advanced`。本轮验证均为合成响应或本地测试。

| 功能 | 官方接口 | 本分支 |
| --- | --- | --- |
| 多样本 | `parameters.n_samples` 为整数，旧模型 ZIP，V5 流按 `samp_ix` 区分 | 公开生成接口的浏览器直连支持 1 或 2 张。ZIP 按条目读取，保留各图 MIME，合计解压上限 128 MiB。V5 按样本序号收齐，拒绝缺失、重复或越界样本。现有图库收集器独立收录各图。 |
| 多样本恢复 | 图库保存与生成分开处理 | 本地图库写入失败时，既有公开接口返回成功生成的 Blob 和逐图图库状态。V5 流提前结束或 ZIP 解包中断时，已经验证并读取的样本走既有部分结果收集。后台多样本投递和跨刷新恢复未接入。 |
| Precise Reference | 官方有 Character、Style、Character & Style、Outfit。Outfit 和 Prefer same outfit 限 V5，Fidelity 限 V4.5 | 仍沿用上游的单角色参考。完整模式、多引用和可调强度未接入。 |
| Image2Image / Infill | Swagger 有生成动作和 `img2img` 参数类型，图片与掩膜还有传输、尺寸和模型约束 | 未接入。 |
| Enhance | Swagger 有 `upscaled_enhance` | 未接入。 |
| Upscale | `POST /ai/upscale`，`image`、`model`、`declared_blur_sigma`，ZIP | 未接入。 |
| Director Tools | `POST /ai/augment-image`，`image`、`req_type`、尺寸、`prompt`、`defry`，ZIP | 未接入。具体工具各自的约束需要逐个落实。 |
| 场景 Request Inspector | 应展示实际编译结果并脱敏 | 仅保留第一阶段快速测试 Inspector。 |

脱敏请求片段，省略现有编译器生成的其余字段。

```json
{
  "model": "nai-diffusion-5-full",
  "action": "generate",
  "input": "two cats in a garden",
  "parameters": {
    "n_samples": 2,
    "stream": "msgpack",
    "seed": 12345
  }
}
```

新行为通过现有公开生成入口的 `params.n_samples` 选择。上限 2 是本分支的产品限制。官方说明一次多图将消耗 Anlas。后台模式要求显式切换到浏览器直连后再提交多样本请求。实际模型与尺寸组合允许的上游样本数依然待真实验证。

密钥审查沿用第一阶段发现。现有设置和 API 预设有原始 `apiKey` 字段，导出或备份路径须视为敏感。迁移前要先验证宿主秘密存储是否能按预设隔离，写入及回读成功后再逐条清理旧值。当前没有迁移、打印、读取或上传真实密钥。

来源：[NovelAI Image Swagger](https://image.novelai.net/docs/doc.json) · [Precise Reference](https://docs.novelai.net/en/image/precisereference/) · [NovelAI 绘图文档](https://docs.novelai.net/en/image/)
