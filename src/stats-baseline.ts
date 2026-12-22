/**
 * 反事实底座自动压缩仿真与周期比例归因（对齐 Pi 默认压缩参数）。
 *
 * 在不开启 ACC 时，会话上下文会在抵达 Pi 原生自动压缩阈值
 * （`contextWindow - reserveTokens`，默认 `reserveTokens = 16_384`；未知窗口兜底 `850K`）
 * 时触发一次自动压缩，回落至约 `keepRecentTokens + summaryEstimate`
 * （默认 `keepRecentTokens = 20_000`；未知窗口兜底 `175K`），并产生一次摘要输出费。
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

/** 反事实轨迹仿真所需的单条有效请求样本。 */
export interface BaselineUsageSample {
  readonly seq: number
  readonly promptTokens: number
  readonly contextWindow: number | undefined
  readonly rates?: BaselineTokenRates
}

/** 反事实归因所需的单条 ACC 压缩决策摘要。 */
export interface BaselineAccRecord {
  readonly index: number
  readonly seq: number
  /** 用于反事实积压追踪与分摊权重的压降基数（优先 `promptDropTokens`，否则 `directSavedTokens`）。 */
  readonly tokenDropBasis: number
  /** 是否存在可用单价用于金额归因。 */
  readonly costEligible?: boolean
}

/** 整条会话的反事实基线归因结果。 */
export interface BaselineAttributionResult {
  /** 归因到各条压缩记录的避免 prompt 读入 token（未扣除 ACC 自身开销；可含基线重置后的负差）。 */
  readonly avoidedPromptTokensByRecord: readonly number[]
  /** 归因到各条压缩记录的反事实毛节省金额（USD，含免除的底座压缩费）；不可计价时为 `null`。 */
  readonly savedCostByRecord: readonly (number | null)[]
  /** 仿真过程中反事实曲线触顶并发生底座自动压缩的次数。 */
  readonly counterfactualCompactions: number
}

interface ActiveWeightEntry {
  readonly record: BaselineAccRecord
  weight: number
}

/**
 * 根据模型上下文窗口与 Pi 默认压缩策略计算反事实触发阈值和重置水位。
 * @param contextWindow - 上下文窗口大小；未知时走 850K / 175K 兜底。
 * @param policy - 可选策略覆盖。
 * @returns 触发阈值与重置目标总水位。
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
 * 在单一会话内仿真「关闭 ACC、仅依赖 Pi 原生自动压缩」的反事实上下文曲线，
 * 并把避免的读入 token 与免除的底座摘要输出按周期权重分摊回各条 ACC 压缩记录。
 * @param validUsage - 按 `seq` 递增的有效请求样本。
 * @param records - 按 `seq` 递增的 ACC 压缩记录摘要。
 * @param realBaseSeqs - 真实分支中已发生的原生 `compaction` entry 序号。
 * @param policy - 可选策略覆盖。
 * @returns 各条压缩记录归因后的避免读入 token 与反事实底座触发次数。
 */
export function attributeBaselineSavings(
  validUsage: readonly BaselineUsageSample[],
  records: readonly BaselineAccRecord[],
  realBaseSeqs: readonly number[],
  policy: BaselineCompactionPolicy = {},
): BaselineAttributionResult {
  const count = records.length
  const avoidedPromptTokensByRecord = new Array<number>(count).fill(0)
  const savedCostAccum = new Array<number>(count).fill(0)

  if (count === 0 || validUsage.length === 0) {
    return {
      avoidedPromptTokensByRecord,
      savedCostByRecord: records.map(() => null),
      counterfactualCompactions: 0,
    }
  }

  const active: ActiveWeightEntry[] = []
  let nextAccIdx = 0
  let nextRealBaseIdx = 0
  let prevSample: BaselineUsageSample | undefined
  let cfPrompt = 0
  let counterfactualCompactions = 0

  for (const sample of validUsage) {
    let accDroppedBetween = 0
    while (nextAccIdx < count) {
      const candidate = records[nextAccIdx]
      if (candidate === undefined || candidate.seq >= sample.seq) break
      nextAccIdx += 1
      active.push({ record: candidate, weight: Math.max(0, candidate.tokenDropBasis) })
      accDroppedBetween += Math.max(0, candidate.tokenDropBasis)
    }

    let hasRealBaseBetween = false
    while (nextRealBaseIdx < realBaseSeqs.length) {
      const baseSeq = realBaseSeqs[nextRealBaseIdx]
      if (baseSeq === undefined || baseSeq >= sample.seq) break
      nextRealBaseIdx += 1
      hasRealBaseBetween = true
    }

    if (prevSample === undefined) {
      cfPrompt = sample.promptTokens + accDroppedBetween
    } else {
      const rawDelta = sample.promptTokens - prevSample.promptTokens
      if (accDroppedBetween > 0) {
        cfPrompt = Math.max(0, cfPrompt + rawDelta + accDroppedBetween)
      } else if (hasRealBaseBetween) {
        // 真实会话触发原生压缩时：若反事实尚未分叉则保持同步；已分叉时走独立底座周期。
        cfPrompt = Math.abs(cfPrompt - prevSample.promptTokens) < 1
          ? sample.promptTokens
          : Math.max(0, cfPrompt + Math.max(0, rawDelta))
      } else {
        cfPrompt = Math.max(0, cfPrompt + rawDelta)
      }
    }
    prevSample = sample

    if (active.length === 0) continue

    const spec = resolveBaselineSpec(sample.contextWindow, policy)
    let baseExtraTokensOnTurn = 0
    let baseCostOnTurn = 0

    // 仅在反事实确实高于现实且达到底座触发阈值时才模拟重置，防止无分叉会话出现伪触发。
    if (cfPrompt >= spec.thresholdTokens && cfPrompt > sample.promptTokens) {
      counterfactualCompactions += 1
      const preResetPrompt = cfPrompt
      if (sample.rates !== undefined) {
        const rebuildRate = sample.rates.cacheWritePerMillion > 0
          ? Math.max(0, sample.rates.cacheWritePerMillion - sample.rates.cacheReadPerMillion)
          : Math.max(0, sample.rates.inputPerMillion - sample.rates.cacheReadPerMillion)
        baseCostOnTurn = (
          preResetPrompt * sample.rates.cacheReadPerMillion
          + BASELINE_SUMMARY_OUTPUT_TOKENS * sample.rates.outputPerMillion
          + spec.retainTailTokens * rebuildRate
        ) / 1_000_000
      }
      baseExtraTokensOnTurn = BASELINE_SUMMARY_OUTPUT_TOKENS
      cfPrompt = spec.retainTargetTokens

      const decay = preResetPrompt > 0 ? Math.min(1, spec.retainTargetTokens / preResetPrompt) : 0
      for (const entry of active) {
        entry.weight *= decay
      }
    }

    let totalWeight = 0
    for (const entry of active) totalWeight += entry.weight
    if (totalWeight <= 0) continue

    const deltaTokens = cfPrompt - sample.promptTokens
    const turnTokenPool = deltaTokens + baseExtraTokensOnTurn
    const turnCostPool = sample.rates === undefined
      ? 0
      : (deltaTokens * sample.rates.cacheReadPerMillion) / 1_000_000 + baseCostOnTurn
    for (const entry of active) {
      const share = entry.weight / totalWeight
      if (share === 0) continue
      const idx = entry.record.index
      avoidedPromptTokensByRecord[idx] = (avoidedPromptTokensByRecord[idx] ?? 0) + share * turnTokenPool
      if (entry.record.costEligible) {
        savedCostAccum[idx] = (savedCostAccum[idx] ?? 0) + share * turnCostPool
      }
    }
  }

  const savedCostByRecord = records.map((rec, idx) => (
    rec.costEligible ? (savedCostAccum[idx] ?? 0) : null
  ))

  return { avoidedPromptTokensByRecord, savedCostByRecord, counterfactualCompactions }
}
