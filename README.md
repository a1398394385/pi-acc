# pi-acc

面向 [Pi](https://github.com/earendil-works/pi) 的 **Active Context Compression (ACC)** 扩展：让模型自己在语义边界决定何时压缩、逐字保留哪些关键块、把哪些已收敛的历史折叠为前缀稳定的结构化摘要。

## 工作原理

1. **前缀稳定摘要**：`compress_context` 将旧历史折叠为原位摘要（无合适宿主时降级为尾部 `custom_message(acc-summary)`），摘要之前的内容保持不变，最大化 KV 缓存命中。
2. **块级自由筛选**：`context_status` 输出当前候选块清单（`bN | tokens | age | preview`），模型通过 `keep` 保留仍需原文的非连续块，其余折叠进三段式摘要（已确认结论 / 工作区状态 / 剩余动作）。
3. **尾部保护区**：最近若干轮对话、近期 token 下限与最近真实用户输入自动豁免，不进入压缩清单。
4. **分级压力曲线与兜底**：
   - `L1`（默认 25%）：工具开放，模型可在已闭环边界自愿压缩。
   - `L2`（默认 50%）：按里程碑追加 `acc-hint` 压力提示。
   - `L3`（默认 80%）：发送最后通牒并附带当轮清单；下一轮未完成则进入强制轮（`tool_call` 拦截除 `compress_context` 外的工具）。
   - 强制轮连续失败 3 次或触发真实上下文溢出时，自动切入 `fallback` 并交由 Pi 原生压缩恢复。
5. **两阶段提交**：`compress_context` 在工具执行时完成全部校验并暂存写入计划（`pendingCommit`），返回 `{ pendingCommit: true }`；在 `turn_end` 统一返回 `entries` drafts（先写 `acc/compress` 声明，再写 `context_edit` 与可选 `custom_message`），保证同 turn 重复提交被 `ACC_COMMIT_PENDING` 拒绝，且崩溃/日志截断可由 `foldBranch` 识别为 `broken` 并安全停用。

## 安装

作为本地 Pi 包安装：

```sh
pi install /Volumes/MacApps/Github/pi-acc
```

或临时加载扩展调试：

```sh
pi -e /Volumes/MacApps/Github/pi-acc
```

## 配置

配置加载顺序：`defaults` → `~/.pi/agent/pi-acc.json` → `<cwd>/.pi/pi-acc.json`（仅在项目受信任时加载）→ `createAccExtension(overrides)`。

示例（`~/.pi/agent/pi-acc.json`）：

```json
{
  "enabled": true,
  "thinkingMode": "independent",
  "l1": 25,
  "l1Unit": "percent",
  "l2": 50,
  "l2Unit": "percent",
  "l3": 80,
  "l3Unit": "percent",
  "target": 10,
  "targetUnit": "percent",
  "minCompress": 15,
  "minCompressUnit": "percent",
  "summaryBudgetMax": 1,
  "summaryBudgetMaxUnit": "percent",
  "manifestRenderBudget": 12000,
  "summaryDivisor": 3,
  "tailTurns": 4,
  "tailTokens": 1,
  "tailTokensUnit": "percent",
  "tailUserMessages": 20,
  "milestoneSteps": 10,
  "zoneLimitRatio": 35,
  "zoneLimitUnit": "percent",
  "interceptManual": true
}
```

- `interceptManual`：是否拦截手动压缩并引导走 ACC，默认 `true`；设为 `false` 时放行原生 `/compact`。
- `thinkingMode`：`independent` 单独折叠 thinking 块；`with-tools` 保留 thinking 直到同条 assistant 消息的工具对一并折叠。
- `manifestRenderBudget`：每轮清单渲染 token 预算，下限 `1024`。
- token 类字段默认单位为 `percent`（窗口未知时退回 `fixed` 千 token 默认值）；`fixed` 单位均以千 token 计。

## `/acc` 命令

- `/acc` 或 `/acc status`：查看当前会话的 ACC 状态（启用状态、运行模式、档位、压缩区与总量、窗口占比）。
- `/acc stats`：汇总当前分支的 `acc/compress` 记录（压缩次数、强力/强制/降级次数、反事实锯齿波基线净节省 token、折叠块数、摘要与保护区 token）。
- `/acc detail`（别名 `/acc log`）：查看本次会话逐次压缩运行详情（时间、深度、方式、前后估算与实测降幅、块/留/摘要/保护区/提示/开销与基线净节省）。
- `/acc on`：在当前会话临时启用 ACC。
- `/acc off`：在当前会话临时停用 ACC 并清理易失强制状态。

## 开发与校验

```sh
npm run typecheck
npm test
```

## 与 DSH 原版 ACC 的关键差异

| 维度 | DSH 原版 (`dsh-active-compression`) | `pi-acc` |
| --- | --- | --- |
| 历史改写与落盘 | `Session.append()` 批量写入替换节点 | 基于 Pi `context_edit` 与 `turn_end` 的两阶段提交（`pendingCommit` → `drafts`） |
| 强制轮提示与续跑 | `pre-step` 同步注入消息并阻断非压缩工具 | `turn_end` 追加 `acc-hint`（`continue` 仅在强制轮且 `failures < 3` 时启用）+ `tool_call` 拦截 |
| 溢出兜底 | `compaction-basic` `compactIfNeeded` | 放行 `session_before_compact` 的 `overflow` 原因，或在强制轮连续失败 3 次时调用 `ctx.compact()` |
| 图片重编码 / Web 面板 | 内置图片压缩与设置页/统计面板 | 不包含图片重编码与 Web 面板，通过 JSON 配置与 `/acc` 命令管理 |

## License

MIT
