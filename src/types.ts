/**
 * ACC 共享类型定义：块引用、压缩声明、折叠状态、写入计划与会话统计。
 * 本模块仅含类型与常量，不依赖 Node 或宿主运行时。
 */

import type { SessionBoundaryDraft } from '@earendil-works/pi-coding-agent'

/** 声明事件在 Pi `custom` entry 中的 `customType`。 */
export const ACC_COMPRESS_CUSTOM_TYPE = 'acc/compress'

/** 降级追加摘要消息的 `customType`。 */
export const ACC_SUMMARY_CUSTOM_TYPE = 'acc-summary'

/** 追加式压缩压力提示消息的 `customType`。 */
export const ACC_HINT_CUSTOM_TYPE = 'acc-hint'

/** ACC 自己的工具名：调用与结果不进压缩清单，只在下一次成功压缩时随调用方清走。 */
export const ACC_TOOL_NAMES: ReadonlySet<string> = new Set(['context_status', 'compress_context'])

/** 逻辑块在会话 entry 中所占的部分。 */
export type AccBlockPart = 'user' | 'thinking' | 'text' | 'tool'

/** 一个逻辑块的持久引用。 */
export interface AccBlockRef {
  /** 块所在 session entry 的 id。 */
  entryId: string
  /** 块在 entry 中的位置；`tool` 指向 toolResult entry。 */
  part: AccBlockPart
}

/** 一条 assistant entry 的块级改写（保留工具调用，删除 thinking 和/或 text）。 */
export interface AccRewrite {
  /** 被改写的 assistant entry id。 */
  entryId: string
  /** 是否删除全部 thinking 块。 */
  dropThinking: boolean
  /** 是否删除全部 text 块。 */
  dropText: boolean
}

/** 一次落盘的压缩声明记录，保存在 `custom` entry (`customType: "acc/compress"`) 的 `data` 中。 */
export interface AccCompressRecord {
  /** 本次压缩决策时的 turn 与锚点 entry id；旧日志缺省，显式 `anchorEntryId: null` 表示无法关联历史请求。 */
  decision?: {
    turn: number | null
    anchorEntryId: string | null
  }
  /** 原位承载摘要的 entry id；降级追加到尾部时为 `null`。 */
  hostEntryId: string | null
  /** 被 `context_edit: null` 整条移除的 entry id 列表。 */
  voidedIds: string[]
  /** 被替换为残桩结果的 toolResult entry id 列表。 */
  stubbedIds: string[]
  /** 保留 toolCall、删除 thinking/text 的 assistant entry 改写列表。 */
  rewrites: AccRewrite[]
  /** 本次压缩折叠的块标识列表（`${entryId}` / `${entryId}#r` / `${entryId}#t`）。 */
  compressedBlockIds: string[]
  /** 模型声明原样保留的清单块所在 entry id（去重）。 */
  keepEntryIds: string[]
  /** `normal` 原位折叠；`strong` 同时重置冻结区与全部旧摘要。 */
  method: 'normal' | 'strong'
  /** 是否由宿主强制轮触发。 */
  forced: boolean
  /** 因无合适 `user`/`custom_message` 宿主而降级为尾部追加 `custom_message(acc-summary)`。 */
  degradedAppend: boolean
  /** 摘要代数；每次压缩递增。 */
  depth: number
  /** 压缩前请求总量估算 token。 */
  tokensBefore: number
  /** 压缩后请求总量估算 token。 */
  tokensAfter: number
  /** 本次摘要文本的估算 token。 */
  summaryTokens: number
  /** 压缩时刻尾部保护区占用的估算 token；旧记录缺省。 */
  protectedTokens?: number
  /** 喂给本次压缩的 `context_status` 返回估算 token；未知时省略。 */
  statusTokens?: number
  /** 距上次压缩期间注入的提示条数。 */
  hints?: number
  /** 强压缩被替换或移除的旧摘要 entry id 列表。 */
  supersedes: string[]
  /** 紧随声明 entry 之后应到达的写入组成员数（`context_edit` 与可选 `custom_message(acc-summary)` 总数）。 */
  writeCount: number
  /** 写入时间戳（毫秒）。 */
  timestamp: number
}

/** 会话 branch 中节点的角色分类。 */
export type AccNodeRole =
  | 'system'
  | 'user'
  | 'assistant'
  | 'toolResult'
  | 'custom'
  | 'bashExecution'
  | 'branchSummary'
  | 'compaction'

/** 折叠重建出的单个模型可见节点事实。 */
export interface AccNode {
  /** 对应的 session entry id。 */
  entryId: string
  /** 节点所在真实用户 turn 编号（从 1 起算，压缩前/无用户输入为 0）。 */
  turn: number
  /** 节点首个短号位（从 1 起连续分配，永不回收）。 */
  base: number
  /** 节点占用的短号位数（0 / 1 / 2）。 */
  count: number
  /** 节点角色。 */
  role: AccNodeRole
  /** 是否为被压工具对留下的残桩结果（不进清单）。 */
  stub: boolean
  /** 是否为 ACC 摘要节点（原位宿主或降级追加 `acc-summary`）。 */
  summary: boolean
  /** 是否为 ACC 提示消息（`acc-hint`）。 */
  hint: boolean
  /** 是否为真实用户输入（`message.role === 'user'` 且未被替换成摘要）。 */
  genuineUser: boolean
  /** 是否为不可编辑节点（如原生 `compaction`、`system`、`bashExecution`、`branchSummary`）。 */
  immutable: boolean
}

/** 从 Pi branch 折叠重建的完整状态。 */
export interface AccFoldState {
  /** 下一个可分配的短号。 */
  next: number
  /** 当前模型可见的节点列表（按投影顺序，已剔除 `context_edit: null` 与原生 compaction 之前被裁剪的节点）。 */
  nodes: AccNode[]
  /** 当前真实用户 turn 编号。 */
  turn: number
  /** 当前最新摘要深度。 */
  depth: number
  /** 尚未收齐的写入组成员数；> 0 且未收尾说明日志截断。 */
  expect: number
  /** 是否存在不完整的压缩写入组；为 `true` 后当前会话停用 ACC。 */
  broken: boolean
  /** ACC 自身工具调用的 toolCallId 集合（不进清单，成功压缩时随调用方清走）。 */
  accCallIds: Set<string>
  /** 已记录的 `acc/compress` 声明记录（按时间顺序）。 */
  records: AccCompressRecord[]
}

/** 一个逻辑可压缩块。 */
export interface AccBlock {
  /** 块持久引用。 */
  ref: AccBlockRef
  /** 面向模型的短号（渲染为 `bN`）。 */
  number: number
  /** 块的估算 token 数。 */
  tokens: number
  /** 块距今的真实用户 turn 数；当前 turn 为 0。 */
  age: number
  /** 清单用的一行意图预览。 */
  intent: string
}

/** tool 对块：结果 entry 自身，加上它在 assistant 消息里的 toolCall id。 */
export interface AccToolBlock extends AccBlock {
  ref: AccBlockRef & { part: 'tool' }
  /** 工具调用 id。 */
  callId: string
}

/** 一次压缩准备提交给 `turn_end` 的完整计划。 */
export interface AccWritePlan {
  /** `acc/compress` 声明记录数据。 */
  record: AccCompressRecord
  /** 顺序提交到 `turn_end` 的 drafts（首条为 `custom` 声明，随后为 `context_edit` 与可选 `custom_message`）。 */
  drafts: SessionBoundaryDraft[]
  /** 被压缩的逻辑块（按投影顺序）。 */
  compressed: AccBlock[]
  /** 被压缩块的 token 之和。 */
  compressedTokens: number
  /** 强压缩中被替换的旧摘要 token 之和。 */
  supersededTokens: number
}

/** 当前会话的缓存命中率汇总（保留原始分子与分母）。 */
export interface AccCacheSummary {
  overall: number | null
  steady: number | null
  first: number | null
  averageInput: number | null
  prompt: number
  read: number
  steadyPrompt: number
  steadyRead: number
  firstPrompt: number
  firstRead: number
  firstInput: number
  firstCount: number
}

/** 当前会话的 ACC 压缩统计汇总。 */
export interface AccStatsSummary {
  totalCompressions: number
  strongCompressions: number
  forcedCompressions: number
  degradedAppends: number
  totalSavedTokens: number
  /** 普通请求的原生线输入量减去实际线输入量（允许为负）。 */
  totalAvoidedTokens: number
  /** 原生线与实际线的总用量差（含两侧压缩调用与原生摘要）。 */
  totalNetSavedTokens: number
  /** 仿真过程中反事实曲线触顶并发生底座自动压缩的次数。 */
  counterfactualCompactions: number
  totalCompressedBlocks: number
  totalSummaryTokens: number
  averageSummaryTokens: number
  totalProtectedTokens: number
  averageProtectedTokens: number
  /** 反事实基线估算净节省金额（USD）；任一相关请求无法计价或无数据时为 `null`。 */
  totalNetSavedCost: number | null
  /** 归因到 ACC 的额外调用支出金额（USD，状态查询与压缩尝试）；无可用单价时为 `null`。 */
  totalAccExtraCost: number | null
  /** 稳态与压缩首轮缓存命中率对照。 */
  cache: AccCacheSummary
  latestDepth: number
}

/** `/acc detail` 展示的单次压缩运行详情行（仅展示本周期释放量与调用费用，不做跨周期收益分摊）。 */
export interface AccDetailRow {
  /** 会话内压缩序号（从 1 起算）。 */
  index: number
  depth: number
  timestamp: number
  method: 'normal' | 'strong'
  forced: boolean
  degradedAppend: boolean
  compressedBlocks: number
  keepEntries: number
  tokensBefore: number
  tokensAfter: number
  /** 估算即时压降：`tokensBefore - tokensAfter`。 */
  directSavedTokens: number
  /** 紧邻压缩后首个有效请求实测的 prompt 下降量；无后续请求或未下降时为 `null`。 */
  promptDropTokens: number | null
  summaryTokens: number
  protectedTokens?: number
  statusTokens?: number
  hints?: number
  /** 本周期 `context_status` / `compress_context` 请求的已缓存输入 token。 */
  extraCacheRead: number
  /** 本周期上述请求的缓存写 token。 */
  extraCacheWrite: number
  /** 本周期上述请求的未缓存输入 token。 */
  extraInput: number
  /** 本周期上述请求的输出 token。 */
  extraOutput: number
  /** 本周期状态查询与压缩调用的整轮费用（USD），不含后续普通请求；任一请求无单价或无调用时为 `null`。 */
  callCost: number | null
}
