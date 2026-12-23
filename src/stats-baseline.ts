/**
 * 反事实底座自动压缩双时间线仿真（对齐 Pi 默认压缩参数）。
 * 在同一会话内逐次比较实际请求与关闭 ACC 后的原生请求，保留原生重置后的负差额。
 */

/** 与 Pi `DEFAULT_COMPACTION_SETTINGS.reserveTokens` 对齐的默认预留裕度。 */
export const DEFAULT_PI_RESERVE_TOKENS = 16_384

/** 与 Pi `DEFAULT_COMPACTION_SETTINGS.keepRecentTokens` 对齐的默认保留尾长度。 */
export const DEFAULT_PI_KEEP_RECENT_TOKENS = 20_000

/** 底座压缩一次生成的摘要占窗口估计比例，超过上限时截断。 */
export const DEFAULT_BASELINE_SUMMARY_RATIO = 0.015

/** 底座摘要体积上限（1M 模型约 15K tokens）。 */
export const DEFAULT_BASELINE_SUMMARY_CAP_TOKENS = 15_000

/** 未知模型上下文窗口时的默认触发阈值。 */
export const FALLBACK_BASELINE_THRESHOLD_TOKENS = 850_000

/** 未知模型上下文窗口时的默认重置目标总水位（保留尾 + 摘要）。 */
export const FALLBACK_BASELINE_RETAIN_TARGET_TOKENS = 175_000

/** 底座自动压缩触发一次时估算消耗的摘要输出 tokens。 */
export const BASELINE_SUMMARY_OUTPUT_TOKENS = 4_000

/** 可选的 Pi 底座自动压缩策略参数。 */
export interface BaselineCompactionPolicy {
  readonly reserveTokens?: number
  readonly keepRecentTokens?: number
}

/** 每百万 token 的美元单价（与 Pi `Model.cost` 单位一致）。 */
export interface BaselineTokenRates {
  readonly inputPerMillion: number
  readonly outputPerMillion: number
  readonly cacheReadPerMillion: number
  readonly cacheWritePerMillion: number
}

/** 解析后的单次请求反事实底座规格。 */
export interface BaselineSpec {
  readonly thresholdTokens: number
  readonly retainTailTokens: number
  readonly retainTargetTokens: number
}

/** 双时间线仿真所需的单条有效请求样本。 */
export interface BaselineUsageSample {
  readonly accCall: boolean
  readonly seq: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly promptTokens: number
  readonly contextWindow: number | undefined
  readonly rates?: BaselineTokenRates
}

/** 双时间线仿真所需的原生 `compaction` 条目。 */
export interface BaselineNativeCompaction {
  readonly seq: number
  readonly usage?: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
  }
  readonly rates?: BaselineTokenRates
}

/** 双时间线仿真中的一次 ACC 压缩压降事件。 */
export interface BaselineDrop {
  readonly seq: number
  readonly tokens: number
}

/** 单会话双时间线逐请求仿真汇总结果。 */
export interface BaselineSimulationResult {
  /** 普通请求的原生输入量减去实际输入量（允许为负）。 */
  readonly promptDelta: number
  /** 原生线与实际线的总用量差（含两侧压缩调用与原生摘要）。 */
  readonly netSavedTokens: number
  /** 净节省金额（USD）；任一相关请求无法计价或没有参与样本时为 `null`。 */
  readonly netSavedCost: number | null
  /** 仿真过程中原生线触顶并发生自动压缩的次数。 */
  readonly counterfactualCompactions: number
  readonly extraInput: number
  readonly extraOutput: number
  readonly extraCacheRead: number
  readonly extraCacheWrite: number
  /** ACC 调用的累计支出（USD）；任一调用无法计价时为 `null`。 */
  readonly extraCost: number | null
}

/**
 * 按给定每百万 token 美元单价计算一次调用的总费用。
 * @param usage - token 用量桶。
 * @param rates - 每百万 token 美元单价。
 * @returns 美元费用。
 */
export function costOfTokens(
  usage: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
  },
  rates: BaselineTokenRates,
): number {
  return (
    usage.input * rates.inputPerMillion
    + usage.output * rates.outputPerMillion
    + usage.cacheRead * rates.cacheReadPerMillion
    + usage.cacheWrite * rates.cacheWritePerMillion
  ) / 1_000_000
}

/**
 * 根据模型上下文窗口与 Pi 默认压缩策略计算反事实触发阈值和重置水位。
 * @param contextWindow - 上下文窗口大小；未知时走 850K / 175K 兜底。
 * @param policy - 可选策略覆盖。
 * @returns 触发阈值、保留尾长度与重置目标总水位。
 */
export function resolveBaselineSpec(
  contextWindow: number | undefined,
  policy: BaselineCompactionPolicy = {},
): BaselineSpec {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return {
      thresholdTokens: FALLBACK_BASELINE_THRESHOLD_TOKENS,
      retainTailTokens: 160_000,
      retainTargetTokens: FALLBACK_BASELINE_RETAIN_TARGET_TOKENS,
    }
  }
  const reserveTokens = policy.reserveTokens ?? DEFAULT_PI_RESERVE_TOKENS
  const keepRecentTokens = policy.keepRecentTokens ?? DEFAULT_PI_KEEP_RECENT_TOKENS
  const retainTailTokens = Math.max(1, Math.min(contextWindow - 1, keepRecentTokens))
  const summaryEstimate = Math.min(
    BASELINE_SUMMARY_OUTPUT_TOKENS * 4,
    DEFAULT_BASELINE_SUMMARY_CAP_TOKENS,
    Math.round(contextWindow * DEFAULT_BASELINE_SUMMARY_RATIO),
  )
  const retainTargetTokens = Math.min(contextWindow - 1, retainTailTokens + summaryEstimate)
  const thresholdTokens = Math.max(retainTargetTokens + 1, Math.floor(contextWindow - reserveTokens))
  return { thresholdTokens, retainTailTokens, retainTargetTokens }
}

/**
 * 在单一会话内逐请求比较实际请求与「关闭 ACC、仅依赖 Pi 原生自动压缩」的请求曲线。
 * 保留原生重置后的负差额，避免跨压缩周期重复计入收益；任一相关请求无法计价时将整段 `netSavedCost` 置为 `null`。
 * @param samples - 按 `seq` 递增的有效请求样本。
 * @param drops - 按 `seq` 递增的 ACC 压降事件。
 * @param compactions - 按 `seq` 递增的原生 `compaction` 事件。
 * @param policy - 可选底座自动压缩策略覆盖。
 * @returns 单会话双时间线对比汇总。
 */
export function simulateSession(
  samples: readonly BaselineUsageSample[],
  drops: readonly BaselineDrop[],
  compactions: readonly BaselineNativeCompaction[],
  policy: BaselineCompactionPolicy = {},
): BaselineSimulationResult {
  let promptDelta = 0
  let netSavedTokens = 0
  let netSavedCost: number | null = 0
  let counterfactualCompactions = 0
  let extraInput = 0
  let extraOutput = 0
  let extraCacheRead = 0
  let extraCacheWrite = 0
  let extraCost: number | null = 0
  let touched = false

  // 两线之间的输入差允许为负；底座重置时覆盖旧差额，后续 ACC 只改变当前位置。
  let offset = 0
  let previous = 0
  let index = 0
  let native = 0
  let rebuild = false

  const chargeSummary = (event: BaselineNativeCompaction): void => {
    touched = true
    if (event.usage === undefined) {
      netSavedCost = null
      return
    }
    const prompt = event.usage.input + event.usage.cacheRead + event.usage.cacheWrite
    netSavedTokens -= prompt + event.usage.output
    if (event.rates === undefined) {
      netSavedCost = null
    } else if (netSavedCost !== null) {
      netSavedCost -= costOfTokens(event.usage, event.rates)
    }
  }

  for (const sample of samples) {
    while (index < drops.length && drops[index]!.seq < sample.seq) {
      const drop = drops[index++]!.tokens
      offset += drop
      // 同一请求间隔内若还有原生重置，仅补回剩余降幅。
      previous -= drop
      rebuild = true
    }
    while (native < compactions.length && compactions[native]!.seq < sample.seq) {
      const event = compactions[native++]!
      if (index === 0 || event.seq < drops[0]!.seq) continue
      chargeSummary(event)
      // 实际线重置时，无 ACC 线仍从原来的水位继续增长。
      offset += Math.max(0, previous - sample.promptTokens)
      previous = 0
      rebuild = true
    }
    if (sample.promptTokens > 0) previous = sample.promptTokens
    if (!sample.accCall && (index === 0 || sample.promptTokens === 0)) continue

    touched = true
    if (sample.rates === undefined) {
      netSavedCost = null
    } else if (netSavedCost !== null) {
      netSavedCost -= costOfTokens(sample, sample.rates)
    }

    if (sample.accCall) {
      extraInput += sample.input
      extraOutput += sample.output
      extraCacheRead += sample.cacheRead
      extraCacheWrite += sample.cacheWrite
      netSavedTokens -= sample.promptTokens + sample.output
      if (sample.rates === undefined) {
        extraCost = null
      } else if (extraCost !== null) {
        extraCost += costOfTokens(sample, sample.rates)
      }
      continue
    }

    const spec = resolveBaselineSpec(sample.contextWindow, policy)
    let prompt = Math.max(0, sample.promptTokens + offset)
    const reset = prompt >= spec.thresholdTokens
    if (reset) {
      counterfactualCompactions += 1
      netSavedTokens += prompt + BASELINE_SUMMARY_OUTPUT_TOKENS
      if (sample.rates === undefined) {
        netSavedCost = null
      } else if (netSavedCost !== null) {
        netSavedCost += costOfTokens(
          { input: 0, output: BASELINE_SUMMARY_OUTPUT_TOKENS, cacheRead: prompt, cacheWrite: 0 },
          sample.rates,
        )
      }
      prompt = spec.retainTargetTokens
    }

    offset = prompt - sample.promptTokens
    promptDelta += offset
    netSavedTokens += offset
    if (sample.rates === undefined) {
      netSavedCost = null
    } else if (netSavedCost !== null) {
      // 实际用量已包含重建费用；原生线仅在自身重置后重建尾部。
      const input = reset
        ? (sample.rates.cacheWritePerMillion > 0 ? 0 : spec.retainTailTokens)
        : rebuild ? 0 : Math.min(prompt, sample.input)
      const cacheWrite = reset
        ? spec.retainTailTokens - input
        : rebuild ? 0 : Math.min(prompt - input, sample.cacheWrite)
      netSavedCost += costOfTokens(
        { input, output: sample.output, cacheRead: prompt - input - cacheWrite, cacheWrite },
        sample.rates,
      )
    }
    rebuild = false
  }

  if (drops.length > 0) {
    for (const event of compactions.slice(native)) {
      if (event.seq > drops[0]!.seq) chargeSummary(event)
    }
  }

  return {
    promptDelta,
    netSavedTokens,
    netSavedCost: touched ? netSavedCost : null,
    counterfactualCompactions,
    extraInput,
    extraOutput,
    extraCacheRead,
    extraCacheWrite,
    extraCost: extraInput + extraOutput + extraCacheRead + extraCacheWrite > 0 ? extraCost : null,
  }
}
