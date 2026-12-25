/**
 * ACC 纯规划层：参数集、档位阶梯、参考窗口与二维决策表。
 * 纯叶函数，不持有会话状态；运行时、工具与测试共用这一处决策来源。
 */

/** 档位与预算参数（token 数，除注明以千 token 计的默认值外）。 */
export interface AccParams {
  /** 激活线：总上下文严格大于它时两个工具可用。 */
  l1: number
  /** 加压线：超过后进入 L2 按步周期纠偏与高风险预警带。 */
  l2: number
  /** 截断线：超过后发送最后通牒并按强力语义压缩。 */
  l3: number
  /** 模型可主动保留的块（keep）上限。 */
  target: number
  /** 一次成功压缩至少折叠的 token 数。 */
  minCompress: number
  /** 摘要预算的硬上限。 */
  summaryBudgetMax: number
  /** 每轮 `context_status` 清单的渲染 token 预算；超出预算的较小块本轮豁免。 */
  manifestRenderBudget: number
  /** 摘要预算基数的除数。 */
  summaryDivisor: number
  /** 尾部保护区至少保留的最近 turn 数。 */
  tailTurns: number
  /** 尾部保护区至少保留的最近 token 数。 */
  tailTokens: number
  /** 尾部保护区额外保留的最近真实用户输入条数。 */
  tailUserMessages: number
  /** 压缩区上限的原始值，单位见 `zoneLimitUnit`；超过即进入待强力状态。 */
  zoneLimitRatio: number
  /** 压缩区上限的单位。 */
  zoneLimitUnit: TokenUnit
  /** 计算百分比档位时的参考窗口上限（千 token）；0 表示不限，仅对更大窗口生效。 */
  referenceWindowCap: number
}

/** 一个 token 类字段的单位：`fixed` 为千 token，`percent` 为窗口百分比。 */
export type TokenUnit = 'fixed' | 'percent'

/** 百分比档位换算所用的默认参考窗口上限（千 token）；0 表示不限。 */
export const ACC_DEFAULT_REFERENCE_WINDOW_CAP = 0

/** 清单渲染预算的默认值，按 token 绝对值计。 */
export const ACC_MANIFEST_RENDER_BUDGET = 12_000

/** 清单渲染预算的硬下限：最坏头部约 438 token，剩下的仍要列得出一二十行清单。 */
export const ACC_MANIFEST_RENDER_BUDGET_MIN = 1_024

/** 参数默认值；除按绝对 token 计的 manifestRenderBudget 外，其余 token 预算以千 token 计（l1: 200 即 200K token）。 */
export const ACC_DEFAULT_PARAMS: AccParams = Object.freeze({
  l1: 200,
  l2: 400,
  l3: 600,
  target: 100,
  minCompress: 150,
  summaryBudgetMax: 8,
  manifestRenderBudget: ACC_MANIFEST_RENDER_BUDGET,
  summaryDivisor: 3,
  tailTurns: 4,
  tailTokens: 10,
  tailUserMessages: 20,
  zoneLimitRatio: 35,
  zoneLimitUnit: 'fixed',
  referenceWindowCap: ACC_DEFAULT_REFERENCE_WINDOW_CAP,
})

/**
 * 内置原始配置值：token 类字段默认按窗口百分比计（manifestRenderBudget 按绝对 token 计）。
 * 取值以 1M 窗口反推，使 1M 窗口上的行为与固定值默认值一致。
 */
export const ACC_DEFAULT_PERCENT_PARAMS: AccParams = Object.freeze({
  l1: 25,
  l2: 50,
  l3: 80,
  target: 10,
  minCompress: 15,
  summaryBudgetMax: 1,
  manifestRenderBudget: ACC_MANIFEST_RENDER_BUDGET,
  summaryDivisor: 3,
  tailTurns: 4,
  tailTokens: 1,
  tailUserMessages: 20,
  zoneLimitRatio: 35,
  zoneLimitUnit: 'percent',
  referenceWindowCap: ACC_DEFAULT_REFERENCE_WINDOW_CAP,
})

/** 总上下文所处的档位；`none` 表示未过激活线。 */
export type AccTier = 'none' | 'L1' | 'L2' | 'L3'

/** 本轮的档位与允许的压缩方式。 */
export interface AccRoundPlan {
  /** 总上下文档位。 */
  tier: AccTier
  /** 本次 `compress_context` 的执行方式。 */
  method: 'normal' | 'strong'
  /** 压缩区是否超过其限额线（待强力）。 */
  pendingStrong: boolean
}

/** 总上下文的档位，边界一律严格大于。 */
export function computeTier(totalTokens: number, p: AccParams): AccTier {
  if (totalTokens > p.l3) return 'L3'
  if (totalTokens > p.l2) return 'L2'
  if (totalTokens > p.l1) return 'L1'
  return 'none'
}

/**
 * 二维决策表：总上下文超过 L3，或待强力且总上下文超过 L1 时，本次压缩为强力。
 * `zone` 省略或限额为 0 时不判定待强力。
 */
export function computeRoundPlan(
  totalTokens: number,
  p: AccParams,
  zone?: { tokens: number; limitTokens: number },
): AccRoundPlan {
  const pendingStrong = zone !== undefined && zone.limitTokens > 0 && zone.tokens > zone.limitTokens
  const strong = totalTokens > p.l3 || (pendingStrong && totalTokens > p.l1)
  return { tier: computeTier(totalTokens, p), method: strong ? 'strong' : 'normal', pendingStrong }
}

/** 摘要预算：被压量与参与重置的旧摘要量之和除以除数，再受硬上限约束。 */
export function computeSummaryBudget(
  compressedTokens: number,
  mergedOldSummaryTokens: number,
  p: AccParams,
): number {
  return Math.min(
    Math.floor((compressedTokens + mergedOldSummaryTokens) / p.summaryDivisor),
    p.summaryBudgetMax,
  )
}

/** 压缩区限额线；窗口未知或不合法时为 0，表示不设限。 */
export function zoneLimitTokens(contextWindow: number | undefined, p: AccParams): number {
  if (p.zoneLimitUnit === 'fixed') return p.zoneLimitRatio * 1000
  const refWindow = effectiveReferenceWindow(contextWindow, p.referenceWindowCap)
  return refWindow === undefined ? 0 : Math.floor(refWindow * (p.zoneLimitRatio / 100))
}

/**
 * 计算百分比档位换算所用的参考窗口。
 * 仅对大于上限的模型生效，避免高上限把小窗口模型抬高；上限为 0 或非正数时不封顶。
 */
export function effectiveReferenceWindow(
  contextWindow: number | undefined,
  capKt: number,
): number | undefined {
  if (!usableWindow(contextWindow)) return undefined
  if (!Number.isFinite(capKt) || capKt <= 0) return contextWindow
  return Math.min(contextWindow, Math.round(capKt * 1000))
}

function usableWindow(contextWindow: number | undefined): contextWindow is number {
  return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
}

/**
 * 把一项 token 类配置换算成 token 数。
 * `fixed` 按千 token 换算；`percent` 按窗口百分比换算，窗口不可用时退回 `fallbackKt * 1000`。
 */
export function tokenBudget(
  value: number,
  unit: TokenUnit,
  contextWindow: number | undefined,
  fallbackKt: number,
): number {
  if (unit === 'fixed') return value * 1000
  if (!usableWindow(contextWindow)) return fallbackKt * 1000
  return Math.round((value / 100) * contextWindow)
}
