/**
 * ACC 会话运行态：按 sessionId 保存易失清单、锚点、强制轮与两阶段待提交计划，
 * 并实现 `context_status` 与 `compress_context` 的核心执行逻辑。
 */

import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from '@earendil-works/pi-coding-agent'
import { blockId, buildView, renderManifest, type AccManifest, type AccView } from './blocks.ts'
import { paramsFor, type AccRuntimeParams, type ResolvedConfig } from './config.ts'
import { AccCompactionError } from './error.ts'
import {
  renderContextReading,
  renderEphemeral,
  renderFirstCheckNotice,
  renderPeriodicCheckNotice,
  renderPressureNotice,
  renderStatus,
  renderStatusHeader,
  type AccStatusFields,
} from './hint.ts'
import { createPricing, totalTokens, type AccAnchor, type AccPricing, type ModelRoute } from './measure.ts'
import {
  computeRoundPlan,
  computeSummaryBudget,
  computeTier,
  zoneLimitTokens,
  type AccRoundPlan,
} from './plan.ts'
import type { AccBlock, AccFoldState, AccWritePlan } from './types.ts'
import { planWrites } from './writes.ts'

/** 连续多少个强制轮失败后放弃强制、切入 native fallback。 */
export const ACC_MAX_FORCED_FAILURES = 3

/** 未发生真实溢出时，原生后备连续未触发压缩多少步后自动退出冷却、恢复 ACC 判定。 */
export const ACC_FALLBACK_COOLDOWN_STEPS = 3

const READING_DELTA_DENOMINATOR = 20
const OPPORTUNITY_DELTA_DENOMINATOR = 10
const OPPORTUNITY_MIN_STEPS = 3
const HIGH_RISK_HEADROOM_DENOMINATOR = 20
const HIGH_RISK_COOLDOWN_STEPS = 3
const REENTRY_DEBOUNCE_STEPS = 3
const RECENT_SUCCESS_SKIP_MAX_STEPS = 2
const L2_INTERVAL_EARLY = 8
const L2_INTERVAL_MID = 5
const L2_INTERVAL_LATE = 3
const TREND_SAMPLE_WINDOW = 4

/** 当轮清单：`context_status` 或 L3/强制轮最近一次下发的候选块。 */
export interface AccManifestState {
  blocks: readonly AccBlock[]
  consumed: boolean
}

/** `compress_context` 校验通过后暂存的两阶段提交计划，于 `turn_end` 统一返回 drafts。 */
export interface AccPendingCommit {
  plan: AccWritePlan
  countedAsSuccess: boolean
  manifest: AccManifestState
}

/** 单个会话的易失运行态。 */
export interface AccRuntime {
  manifest: AccManifestState | null
  anchor: AccAnchor | null
  /** 会话内已实际完成的 assistant 工作步数。 */
  completedSteps: number
  /** 是否已完成首次基线初始化。 */
  initialized: boolean
  /** 最近一次实际送达给模型的读数 U；新会话初始为 0。 */
  lastReadingU: number
  /** 最近一次判定使用的有效 L3 预算 B。 */
  lastBudget: number | null
  /** 最近一次判定使用的模型 provider。 */
  lastProvider: string | undefined
  /** 最近一次判定使用的模型标识。 */
  lastModel: string | undefined
  /** 最近 4 个连续、同口径的 U 样本。 */
  recentU: number[]
  /** 压缩已落盘但尚未在下一次判定刷新的标记。 */
  pendingPostCompressRefresh: 'success' | 'minor' | null
  /** 原生压缩刚完成、等待下一次判定重置基线的标记。 */
  pendingNativeReset: boolean
  /** 当前是否处于一个 L2 周期内。 */
  inL2Cycle: boolean
  /** 当前 L2 周期是否已完成首次唤醒（含近期成功跳过）。 */
  l2FirstAwakened: boolean
  /** 最近一次常规纠偏或达标压缩对应的已完成步数。 */
  lastCorrectionStep: number | null
  /** 最近一次发过纠偏或预警提醒对应的已完成步数。 */
  lastNoticeStep: number | null
  /** 最近一次达标压缩对应的已完成步数。 */
  lastSuccessStep: number | null
  /** 最近一次纠偏或基线重置时的可处理机会量 A。 */
  opportunityBaselineA: number | null
  /** 最近一次高风险预警对应的已完成步数。 */
  lastHighRiskStep: number | null
  /** 最近一次 `context_status` 主动查询对应的已完成步数。 */
  lastStatusQueryStep: number | null
  ultimatumShown: boolean
  forced: boolean
  failures: number
  fallback: boolean
  /** 非溢出进入原生后备后累计经过的未压缩步数。 */
  fallbackSteps: number
  overflowed: boolean
  lastStatusTokens: number | null
  hintCount: number
  compressedThisStep: boolean
  pendingCommit: AccPendingCommit | null
  /** 已提交给 `turn_end` 草稿队列、等待宿主落盘确认的提交计划。 */
  submittedCommit: AccPendingCommit | null
  /** 放行 ACC 自身发起的原生兜底 `ctx.compact()`。 */
  allowInternalCompact: boolean
  /** 强制轮达到失败上限后，等待 `agent_settled` 触发原生兜底 `ctx.compact()`。 */
  pendingFallbackCompact: boolean
  reported: boolean
  /** `/acc on|off` 的会话级开关覆盖；`null` 表示跟随配置。 */
  enabledOverride: boolean | null
}

/** 一次判定使用的完整快照。 */
export interface AccSnapshot {
  view: AccView
  params: AccRuntimeParams
  total: number
  /** 本次判定估计占用 U。 */
  usageTokens: number
  /** 当轮实际可处理机会量 A（已列候选块 + strong 时旧摘要区）。 */
  opportunityTokens: number
  /** 当前是否满足普通纠偏的可压缩条件且摘要预算允许非空摘要。 */
  compressible: boolean
  /** 会话表面是否已有历史 assistant 或摘要（用于重载/恢复首次刷新识别）。 */
  hasPriorHistory: boolean
  plan: AccRoundPlan
  manifest: AccManifest
  projected: number
  pricing: AccPricing
  provider: string | undefined
  model: string | undefined
}

const runtimes = new Map<string, AccRuntime>()

function createRuntime(): AccRuntime {
  return {
    manifest: null,
    anchor: null,
    completedSteps: 0,
    initialized: false,
    lastReadingU: 0,
    lastBudget: null,
    lastProvider: undefined,
    lastModel: undefined,
    recentU: [],
    pendingPostCompressRefresh: null,
    pendingNativeReset: false,
    inL2Cycle: false,
    l2FirstAwakened: false,
    lastCorrectionStep: null,
    lastNoticeStep: null,
    lastSuccessStep: null,
    opportunityBaselineA: null,
    lastHighRiskStep: null,
    lastStatusQueryStep: null,
    ultimatumShown: false,
    forced: false,
    failures: 0,
    fallback: false,
    fallbackSteps: 0,
    overflowed: false,
    lastStatusTokens: null,
    hintCount: 0,
    compressedThisStep: false,
    pendingCommit: null,
    submittedCommit: null,
    allowInternalCompact: false,
    pendingFallbackCompact: false,
    reported: false,
    enabledOverride: null,
  }
}

/** 取得会话运行态，不存在时按初始状态创建。 */
export function runtimeOf(sessionId: string): AccRuntime {
  let runtime = runtimes.get(sessionId)
  if (runtime === undefined) {
    runtime = createRuntime()
    runtimes.set(sessionId, runtime)
  }
  return runtime
}

/** 释放指定会话的易失运行态（如 `session_shutdown`）。 */
export function resetRuntime(sessionId: string): void {
  runtimes.delete(sessionId)
}

/**
 * 基于当前 branch 与投影结果生成一次判定快照。
 * 若折叠状态已损坏则抛出 `ACC_DEGRADED`。
 */
export function takeSnapshot(
  branchEntries: readonly SessionEntry[],
  projectedEntries: readonly ProjectedSessionEntry[],
  fold: AccFoldState,
  config: ResolvedConfig,
  anchor: AccAnchor | null,
  route: ModelRoute,
  contextWindow: number | undefined,
  forced = false,
): AccSnapshot {
  if (fold.broken) {
    throw new AccCompactionError(
      'ACC is disabled for this session because an incomplete compression write group was detected.',
      'ACC_DEGRADED',
    )
  }
  const params = paramsFor(config, contextWindow)
  const activePricing = createPricing(route?.model)
  const view = buildView(fold, projectedEntries, activePricing, params)
  const messages = projectedEntries.flatMap(entry => entry.messages)
  const branchEntryIds = new Set(branchEntries.map(entry => entry.id))
  const total = totalTokens(messages, anchor, route, branchEntryIds, activePricing)
  const candidateTokens = view.candidates.reduce((sum, block) => sum + block.tokens, 0)
  const plan = computeRoundPlan(total, params, {
    tokens: view.zoneTokens,
    limitTokens: zoneLimitTokens(contextWindow, params),
  })
  const projected = Math.max(0, total - candidateTokens + computeSummaryBudget(candidateTokens, 0, params))
  const headerFields: AccStatusFields = {
    tier: plan.tier,
    method: plan.method,
    pendingStrong: plan.pendingStrong,
    zoneTokens: view.zoneTokens,
    activeTokens: view.blocks.reduce((sum, block) => sum + block.tokens, 0),
    projectedTokens: projected,
    activeBlocks: view.blocks.length,
    // 先以上界估算头部豁免计数宽度，实际豁免数在清单渲染后由 statusFields 提供。
    exemptBlocks: view.candidates.length,
    manifestText: '',
  }
  const headerTokens = activePricing.text(renderStatusHeader(headerFields, params, forced))
  const manifest = renderManifest(
    view.candidates,
    activePricing,
    Math.max(0, params.manifestRenderBudget - headerTokens),
  )
  const listedSet = new Set(manifest.numbers)
  const listedBlocks = view.candidates.filter(block => listedSet.has(block.number))
  const listedTokens = listedBlocks.reduce((sum, block) => sum + block.tokens, 0)
  const mergedZoneTokens = plan.method === 'strong' ? view.zoneTokens : 0
  const opportunityTokens = listedTokens + mergedZoneTokens
  const hasActionableSource = listedBlocks.length > 0 || (plan.method === 'strong' && view.zoneTokens > 0)
  const compressible = hasActionableSource && computeSummaryBudget(listedTokens, mergedZoneTokens, params) > 0
  const hasPriorHistory = view.entries.some(entry => entry.message.role === 'assistant' || entry.summary)
  return {
    view,
    params,
    total,
    usageTokens: total,
    opportunityTokens,
    compressible,
    hasPriorHistory,
    plan,
    manifest,
    projected,
    pricing: activePricing,
    provider: route?.provider,
    model: route?.model,
  }
}

/** 把快照里实际列出的候选块固定为本轮清单。 */
export function freshManifest(snapshot: AccSnapshot): AccManifestState {
  const listed = new Set(snapshot.manifest.numbers)
  return {
    blocks: snapshot.view.candidates.filter(block => listed.has(block.number)),
    consumed: false,
  }
}

/** 构造提示与状态面板共用的状态字段。 */
export function statusFields(snapshot: AccSnapshot): AccStatusFields {
  const { view } = snapshot
  return {
    tier: snapshot.plan.tier,
    method: snapshot.plan.method,
    pendingStrong: snapshot.plan.pendingStrong,
    zoneTokens: view.zoneTokens,
    activeTokens: view.blocks.reduce((sum, block) => sum + block.tokens, 0),
    projectedTokens: snapshot.projected,
    activeBlocks: view.blocks.length,
    exemptBlocks: snapshot.manifest.exempt,
    manifestText: snapshot.manifest.text,
  }
}

/** 生成 `context_status` 返回文本并更新当轮清单。 */
export function statusText(snapshot: AccSnapshot, runtime: AccRuntime, forced: boolean): string {
  runtime.manifest = freshManifest(snapshot)
  runtime.lastStatusQueryStep = runtime.completedSteps
  const text = renderStatus(statusFields(snapshot), snapshot.params, forced)
  runtime.lastStatusTokens = snapshot.pricing.text(text)
  return text
}

/**
 * 根据最新分支折叠结果与草稿内容确认此前提交到 `turn_end` 的压缩草稿是否已真实落盘。
 */
function contentMatches(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true
  if (typeof actual === 'string' && Array.isArray(expected)) {
    return expected.length === 1
      && typeof expected[0] === 'object' && expected[0] !== null
      && (expected[0] as { type?: unknown; text?: unknown }).type === 'text'
      && (expected[0] as { type?: unknown; text?: unknown }).text === actual
  }
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false
  for (let i = 0; i < actual.length; i += 1) {
    const a = actual[i]
    const b = expected[i]
    if (a === b) continue
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    if (aKeys.length !== bKeys.length) return false
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false
      const av = (a as Record<string, unknown>)[key]
      const bv = (b as Record<string, unknown>)[key]
      if (!contentMatches(av, bv)) return false
    }
  }
  return true
}

function recordMatchesDrafts(
  branchEntries: readonly SessionEntry[],
  expectedDrafts: readonly SessionBoundaryDraft[],
  expectedRecord: AccWritePlan['record'],
): boolean {
  let declIndex = -1
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i]!
    if (entry.type !== 'custom' || entry.customType !== 'acc/compress') continue
    const data = entry.data
    if (typeof data !== 'object' || data === null) continue
    const candidate = data as Record<string, unknown>
    if (
      candidate.timestamp === expectedRecord.timestamp
      && candidate.depth === expectedRecord.depth
      && candidate.writeCount === expectedRecord.writeCount
      && candidate.hostEntryId === expectedRecord.hostEntryId
      && candidate.degradedAppend === expectedRecord.degradedAppend
      && Array.isArray(candidate.voidedIds)
      && candidate.voidedIds.length === expectedRecord.voidedIds.length
    ) {
      declIndex = i
      break
    }
  }
  if (declIndex < 0) return false
  const memberDrafts = expectedDrafts.slice(1)
  if (declIndex + memberDrafts.length >= branchEntries.length) return false
  const touchedTargets = new Set<string>()
  for (let offset = 0; offset < memberDrafts.length; offset += 1) {
    const draft = memberDrafts[offset]!
    const entry = branchEntries[declIndex + 1 + offset]!
    if (draft.type === 'context_edit') {
      if (entry.type !== 'context_edit' || entry.targetId !== draft.targetId) return false
      touchedTargets.add(draft.targetId)
      if (draft.replacement === null) {
        if (entry.replacement !== null) return false
      } else {
        if (entry.replacement === null) return false
        if (!contentMatches(entry.replacement.content, draft.replacement.content)) return false
      }
    } else if (draft.type === 'custom_message') {
      if (entry.type !== 'custom_message' || entry.customType !== draft.customType) return false
      touchedTargets.add(entry.id)
      if (!contentMatches(entry.content, draft.content)) return false
    } else {
      return false
    }
  }
  // 后序扩展若再次编辑了同一目标，视为本组草稿未按预期完整生效。
  for (let i = declIndex + 1 + memberDrafts.length; i < branchEntries.length; i += 1) {
    const entry = branchEntries[i]!
    if (entry.type === 'context_edit' && touchedTargets.has(entry.targetId)) return false
  }
  return true
}

/**
 * 在宿主提交完成后核对 `submittedCommit` 是否真实写入当前分支。
 * 确认成功时才清理提示计数与重置强制轮/失败计数；未落盘或被篡改时恢复当轮清单以便重试。
 */
export function reconcileSubmittedCommit(
  runtime: AccRuntime,
  fold: AccFoldState,
  branchEntries?: readonly SessionEntry[],
): 'none' | 'committed' | 'rejected' {
  const pending = runtime.submittedCommit
  if (pending === null) return 'none'
  const expected = pending.plan.record
  const recordPresent = !fold.broken && fold.records.some(record =>
    record.timestamp === expected.timestamp
    && record.depth === expected.depth
    && record.writeCount === expected.writeCount
    && record.hostEntryId === expected.hostEntryId
    && record.degradedAppend === expected.degradedAppend
    && record.voidedIds.length === expected.voidedIds.length,
  )
  const matched = recordPresent && (
    branchEntries === undefined
      ? true
      : recordMatchesDrafts(branchEntries, pending.plan.drafts, expected)
  )
  runtime.submittedCommit = null
  if (matched) {
    runtime.hintCount = 0
    runtime.lastStatusTokens = null
    runtime.lastStatusQueryStep = null
    if (pending.countedAsSuccess) {
      runtime.pendingPostCompressRefresh = 'success'
      runtime.compressedThisStep = true
      runtime.failures = 0
      runtime.forced = false
      runtime.ultimatumShown = false
      runtime.fallback = false
      runtime.fallbackSteps = 0
      runtime.overflowed = false
      runtime.pendingFallbackCompact = false
    } else {
      runtime.pendingPostCompressRefresh = 'minor'
      if (runtime.forced) {
        runtime.failures += 1
        if (runtime.failures >= ACC_MAX_FORCED_FAILURES) {
          runtime.forced = false
          runtime.fallback = true
          runtime.fallbackSteps = 0
          runtime.ultimatumShown = false
          runtime.pendingFallbackCompact = true
        }
      }
    }
    return 'committed'
  }
  if (runtime.manifest === pending.manifest) {
    pending.manifest.consumed = false
  }
  return 'rejected'
}

const SHORT_ID = /^b?(\d+)$/

/**
 * `compress_context` 执行体：执行六步校验并暂存两阶段提交计划。
 * 任一校验失败均不消费清单、不修改待提交状态。
 */
export function compressContext(
  fold: AccFoldState,
  snapshot: AccSnapshot,
  runtime: AccRuntime,
  keep: readonly string[],
  summary: string,
  forced: boolean,
): string {
  const { params, view } = snapshot
  if (runtime.pendingCommit !== null) {
    throw new AccCompactionError(
      'A compression commit is already pending for this turn; wait until turn_end flushes it before calling compress_context again.',
      'ACC_COMMIT_PENDING',
    )
  }
  const manifest = runtime.manifest
  if (manifest === null) {
    throw new AccCompactionError(
      'No compression manifest for this round — call context_status to get one.',
      'ACC_NO_MANIFEST',
    )
  }
  if (manifest.consumed) {
    throw new AccCompactionError(
      'This round\'s manifest is already consumed; call context_status for the next round\'s manifest.',
      'ACC_MANIFEST_CONSUMED',
    )
  }

  const candidateById = new Map(view.candidates.map(block => [blockId(block.ref.entryId, block.ref.part), block]))
  const staleBlocks = manifest.blocks.filter(
    block => !candidateById.has(blockId(block.ref.entryId, block.ref.part)),
  )
  if (staleBlocks.length > 0) {
    const protectedNumbers = new Set(view.protectedBlocks.map(block => block.number))
    const reasons = staleBlocks.map(block =>
      protectedNumbers.has(block.number)
        ? `b${block.number} (protected tail)`
        : `b${block.number} (no longer a candidate)`,
    )
    throw new AccCompactionError(
      forced
        ? `Stale compression manifest: ${reasons.join(', ')} can no longer be compressed. Retry on the next step with the refreshed manifest.`
        : `Stale compression manifest: ${reasons.join(', ')} can no longer be compressed. Call context_status to refresh the manifest, then retry compress_context.`,
      'ACC_MANIFEST_STALE',
    )
  }
  const activeManifestBlocks = manifest.blocks.map(
    block => candidateById.get(blockId(block.ref.entryId, block.ref.part))!,
  )

  const candidateByNumber = new Map(view.candidates.map(block => [block.number, block]))
  const protectedNumbers = new Set(view.protectedBlocks.map(block => block.number))
  const kept: AccBlock[] = []
  const invalid: string[] = []
  for (const id of keep) {
    const matched = SHORT_ID.exec(id.trim())
    const number = matched === null ? undefined : Number(matched[1])
    const block = number === undefined ? undefined : candidateByNumber.get(number)
    if (block === undefined) invalid.push(id)
    else if (!kept.includes(block)) kept.push(block)
  }
  if (invalid.length > 0) {
    const reasons = invalid.map(id => {
      const matched = SHORT_ID.exec(id.trim())
      const number = matched === null ? undefined : Number(matched[1])
      if (number !== undefined && protectedNumbers.has(number)) return `b${number} (protected tail)`
      return `${id} (nonexistent)`
    })
    const valid = view.candidates.map(block => `b${block.number}`)
    throw new AccCompactionError(
      `keep contains invalid block ids: ${reasons.join(', ')}. Valid candidates: ${valid.length > 0 ? valid.join(', ') : '(none)'}.`,
      'ACC_INVALID_KEEP',
    )
  }

  const keptTokens = kept.reduce((sum, block) => sum + block.tokens, 0)
  if (keptTokens > params.target) {
    const over = keptTokens - params.target
    throw new AccCompactionError(
      `keep (${keptTokens} tokens) > target ${params.target}; reduce keep by ${over} more tokens.`,
      'ACC_OVER_TARGET',
    )
  }

  const body = summary.trim()
  if (body === '') {
    throw new AccCompactionError('summary must not be empty.', 'ACC_EMPTY_SUMMARY')
  }

  const keptNumbers = new Set(kept.map(block => block.number))
  const compressed = activeManifestBlocks.filter(block => !keptNumbers.has(block.number))
  const compressedTokens = compressed.reduce((sum, block) => sum + block.tokens, 0)
  const method = forced ? 'strong' : snapshot.plan.method
  const replaceableZoneTokens = method === 'strong'
    ? view.entries.reduce((sum, entry, index) => {
        if (index > view.zoneEdge || !entry.summary || entry.node.immutable || view.protectedIndices.has(index)) {
          return sum
        }
        return sum + entry.tokens
      }, 0)
    : 0
  // 强压缩预算仅计入真实可替换的旧摘要，避免受保护的大摘要虚增新摘要预算。
  const merged = replaceableZoneTokens
  const budget = computeSummaryBudget(compressedTokens, merged, params)
  const summaryTokens = snapshot.pricing.text(body)
  if (summaryTokens > budget) {
    throw new AccCompactionError(
      compressed.length === 0 && method !== 'strong'
        ? `keep covers the entire manifest — nothing would be compressed, so the summary budget is 0 (${summaryTokens} > ${budget}); unkeep some candidate blocks.`
        : `summary is ${summaryTokens} tokens, over the budget ${budget} = min((compressed ${compressedTokens} + merged old summaries ${merged}) / ${params.summaryDivisor}, ${params.summaryBudgetMax}); shorten it.`,
      'ACC_SUMMARY_OVER_BUDGET',
    )
  }

  if (compressed.length === 0 && replaceableZoneTokens === 0) {
    throw new AccCompactionError(
      'Nothing to compress: the manifest minus keep intersects no replaceable active block or summary.',
      'ACC_NOTHING_TO_COMPRESS',
    )
  }

  const plan = planWrites(
    view,
    fold,
    activeManifestBlocks,
    new Set(compressed.map(block => blockId(block.ref.entryId, block.ref.part))),
    method,
    forced,
    body,
    snapshot.total,
    snapshot.pricing,
    params.thinkingMode,
    {
      decision: {
        turn: fold.turn,
        anchorEntryId: runtime.anchor?.entryId ?? null,
      },
      hints: runtime.hintCount,
      ...(runtime.lastStatusTokens === null ? {} : { statusTokens: runtime.lastStatusTokens }),
    },
  )

  const actualSaved = Math.max(0, plan.record.tokensBefore - plan.record.tokensAfter)
  const projectedAfter = plan.record.tokensAfter
  const afterTier = computeTier(projectedAfter, params)
  const manifestTokens = activeManifestBlocks.reduce((sum, block) => sum + block.tokens, 0)
  // 净回收量为正且达到阈值（或回落到激活线以下）才计成功，防止越压越膨胀仍误判成功。
  const countedAsSuccess = actualSaved > 0 && (
    actualSaved >= Math.min(params.minCompress, manifestTokens)
    || afterTier === 'none'
  )

  // 提示计数与强制轮/失败计数重置均延后到宿主落盘确认（reconcileSubmittedCommit）时生效。
  runtime.pendingCommit = { plan, countedAsSuccess, manifest }
  manifest.consumed = true

  return JSON.stringify({
    ok: true,
    pendingCommit: true,
    method,
    forced,
    compressed: { blocks: plan.compressed.length, tokens: plan.compressedTokens },
    kept: { blocks: kept.length, tokens: keptTokens },
    projectedTokensAfter: projectedAfter,
    tier: afterTier,
    countedAsSuccess,
    ...(!countedAsSuccess && snapshot.plan.tier === 'L2'
      ? { warning: `compressed net savings ${actualSaved} tokens is under minCompress ${params.minCompress}; allowed with warning at L2 tier.` }
      : {}),
  })
}

/** 上下文回落到激活线以下时，撤销尚未执行的强制轮并清零失败计数。 */
export function cancelForcedBelowActivation(snapshot: AccSnapshot, runtime: AccRuntime): void {
  if (snapshot.plan.tier !== 'none') return
  runtime.forced = false
  runtime.failures = 0
  runtime.ultimatumShown = false
}

/** 单步提醒规划：只读计算要注入的文本，通过幂等 `commit()` 提交运行态。 */
export interface AccNoticePlan {
  readonly texts: string[]
  readonly commit: () => void
}

/** 只读规划本步提醒与目标状态，不修改 `runtime`；调用 `commit()` 后一次性提交。 */
export function planNotices(snapshot: AccSnapshot, runtime: AccRuntime): AccNoticePlan {
  const { params, total } = snapshot
  const belowActivation = snapshot.plan.tier === 'none'
  let forced = belowActivation ? false : runtime.forced
  let failures = belowActivation ? 0 : runtime.failures
  let ultimatumShown = belowActivation ? false : runtime.ultimatumShown

  let initialized = runtime.initialized
  let lastBudget = runtime.lastBudget
  let lastProvider = runtime.lastProvider
  let lastModel = runtime.lastModel
  let lastReadingU = runtime.lastReadingU
  let pendingPostCompressRefresh = runtime.pendingPostCompressRefresh
  let pendingNativeReset = runtime.pendingNativeReset
  let inL2Cycle = runtime.inL2Cycle
  let l2FirstAwakened = runtime.l2FirstAwakened
  let lastCorrectionStep = runtime.lastCorrectionStep
  let lastNoticeStep = runtime.lastNoticeStep
  let lastSuccessStep = runtime.lastSuccessStep
  let opportunityBaselineA = runtime.opportunityBaselineA
  let lastHighRiskStep = runtime.lastHighRiskStep
  let nextManifest: AccManifestState | undefined

  const B = params.l3
  const U = snapshot.usageTokens
  const R = Math.max(0, B - U)
  const A = snapshot.opportunityTokens
  const tier = snapshot.plan.tier
  const stepNow = runtime.completedSteps
  const validBudget = Number.isFinite(B) && B > 0
  const reading = validBudget ? { usedTokens: U, budgetTokens: B } : undefined
  const fields = statusFields(snapshot)

  let mustRefreshReading = false
  let postCompressJustHappened = false
  let resetSamples = false

  if (!initialized) {
    initialized = true
    lastBudget = B
    lastProvider = snapshot.provider
    lastModel = snapshot.model
    lastReadingU = 0
    resetSamples = true
    if (snapshot.hasPriorHistory) mustRefreshReading = true
  } else if (pendingNativeReset) {
    pendingNativeReset = false
    lastBudget = B
    lastProvider = snapshot.provider
    lastModel = snapshot.model
    opportunityBaselineA = A
    lastHighRiskStep = null
    lastCorrectionStep = null
    lastNoticeStep = null
    lastSuccessStep = null
    inL2Cycle = false
    l2FirstAwakened = false
    resetSamples = true
    mustRefreshReading = true
  } else if (lastBudget !== B || lastProvider !== snapshot.provider || lastModel !== snapshot.model) {
    lastBudget = B
    lastProvider = snapshot.provider
    lastModel = snapshot.model
    opportunityBaselineA = A
    lastHighRiskStep = null
    lastCorrectionStep = null
    lastNoticeStep = null
    lastSuccessStep = null
    inL2Cycle = false
    l2FirstAwakened = false
    resetSamples = true
    mustRefreshReading = true
  }

  if (pendingPostCompressRefresh === 'success') {
    pendingPostCompressRefresh = null
    postCompressJustHappened = true
    mustRefreshReading = true
    resetSamples = true
    lastSuccessStep = stepNow
    lastCorrectionStep = stepNow
    opportunityBaselineA = A
    lastHighRiskStep = null
    if (tier === 'L2') {
      inL2Cycle = true
      l2FirstAwakened = true
    } else {
      inL2Cycle = false
      l2FirstAwakened = false
    }
  } else if (pendingPostCompressRefresh === 'minor') {
    pendingPostCompressRefresh = null
    postCompressJustHappened = true
    mustRefreshReading = true
    resetSamples = true
    opportunityBaselineA = A
  }

  const nextRecentU = !validBudget
    ? []
    : resetSamples
      ? [U]
      : [...runtime.recentU.slice(-(TREND_SAMPLE_WINDOW - 1)), U]

  if (tier === 'none' || tier === 'L1') {
    ultimatumShown = false
    inL2Cycle = false
    l2FirstAwakened = false
  } else if (tier === 'L2' && !forced) {
    ultimatumShown = false
    if (!inL2Cycle) {
      inL2Cycle = true
      l2FirstAwakened = false
    }
  }

  let texts: string[] = []
  let handled = false

  if (forced) {
    nextManifest = freshManifest(snapshot)
    texts = [renderEphemeral(fields, params, true, reading), renderStatus(fields, params, true)]
    if (validBudget) lastReadingU = U
    handled = true
  } else if (total > B) {
    if (!ultimatumShown) {
      ultimatumShown = true
      nextManifest = freshManifest(snapshot)
      texts = [renderEphemeral(fields, params, false, reading), renderStatus(fields, params, false)]
      if (validBudget) lastReadingU = U
    }
    handled = true
  } else if (postCompressJustHappened) {
    if (validBudget) {
      texts = [renderContextReading(U, B)]
      lastReadingU = U
    }
    handled = true
  } else if (validBudget && snapshot.compressible) {
    const absHighRisk = HIGH_RISK_HEADROOM_DENOMINATOR * R <= B
    let trendHighRisk = false
    if (nextRecentU.length >= TREND_SAMPLE_WINDOW) {
      const [u0, u1, u2, u3] = nextRecentU.slice(-TREND_SAMPLE_WINDOW) as [number, number, number, number]
      const g = Math.max(0, u1 - u0) + Math.max(0, u2 - u1) + Math.max(0, u3 - u2)
      trendHighRisk = g > 0 && R <= g
    }
    const highRiskTriggered = (tier === 'L2' && (absHighRisk || trendHighRisk)) || (tier === 'L1' && U > B)
    if (highRiskTriggered) {
      const inRiskCooldown = lastHighRiskStep !== null
        && (stepNow - lastHighRiskStep) < HIGH_RISK_COOLDOWN_STEPS
      if (!inRiskCooldown) {
        texts = [renderPressureNotice(U, B)]
        lastReadingU = U
        lastCorrectionStep = stepNow
        lastNoticeStep = stepNow
        opportunityBaselineA = A
        lastHighRiskStep = stepNow
        if (tier === 'L2') l2FirstAwakened = true
      } else if (mustRefreshReading || READING_DELTA_DENOMINATOR * Math.abs(U - lastReadingU) >= B) {
        texts = [renderContextReading(U, B)]
        lastReadingU = U
      }
      handled = true
    }
  }

  if (!handled && validBudget && tier === 'L2' && snapshot.compressible) {
    const statusQueryBuffered = runtime.manifest !== null
      && !runtime.manifest.consumed
      && runtime.lastStatusQueryStep === stepNow
    if (!statusQueryBuffered) {
      if (!l2FirstAwakened) {
        if (lastSuccessStep !== null && (stepNow - lastSuccessStep) <= RECENT_SUCCESS_SKIP_MAX_STEPS) {
          l2FirstAwakened = true
          lastCorrectionStep = lastSuccessStep
        } else if (lastNoticeStep !== null && (stepNow - lastNoticeStep) < REENTRY_DEBOUNCE_STEPS) {
          // 刚发过纠偏且未满 3 步：延后本次重入首次检查，保留资格。
        } else {
          texts = [renderFirstCheckNotice(U, B)]
          lastReadingU = U
          l2FirstAwakened = true
          lastCorrectionStep = stepNow
          lastNoticeStep = stepNow
          opportunityBaselineA = A
        }
      } else {
        const elapsed = lastCorrectionStep === null
          ? Number.POSITIVE_INFINITY
          : stepNow - lastCorrectionStep
        const d = B - params.l2
        const x = Math.max(0, U - params.l2)
        const interval = d > 0
          ? (3 * x < d ? L2_INTERVAL_EARLY : 3 * x < 2 * d ? L2_INTERVAL_MID : L2_INTERVAL_LATE)
          : Number.POSITIVE_INFINITY
        const periodicDue = elapsed >= interval
        const opportunityDue = opportunityBaselineA !== null
          && elapsed >= OPPORTUNITY_MIN_STEPS
          && OPPORTUNITY_DELTA_DENOMINATOR * (A - opportunityBaselineA) >= B
        if (periodicDue || opportunityDue) {
          texts = [renderPeriodicCheckNotice(U, B)]
          lastReadingU = U
          lastCorrectionStep = stepNow
          lastNoticeStep = stepNow
          opportunityBaselineA = A
        }
      }
    }
  }

  if (!handled && texts.length === 0 && validBudget) {
    if (mustRefreshReading || READING_DELTA_DENOMINATOR * Math.abs(U - lastReadingU) >= B) {
      texts = [renderContextReading(U, B)]
      lastReadingU = U
    }
  }

  let committed = false
  const commit = (): void => {
    if (committed) return
    committed = true
    runtime.forced = forced
    runtime.failures = failures
    runtime.ultimatumShown = ultimatumShown
    runtime.initialized = initialized
    runtime.lastBudget = lastBudget
    runtime.lastProvider = lastProvider
    runtime.lastModel = lastModel
    runtime.lastReadingU = lastReadingU
    runtime.pendingPostCompressRefresh = pendingPostCompressRefresh
    runtime.pendingNativeReset = pendingNativeReset
    runtime.inL2Cycle = inL2Cycle
    runtime.l2FirstAwakened = l2FirstAwakened
    runtime.lastCorrectionStep = lastCorrectionStep
    runtime.lastNoticeStep = lastNoticeStep
    runtime.lastSuccessStep = lastSuccessStep
    runtime.opportunityBaselineA = opportunityBaselineA
    runtime.lastHighRiskStep = lastHighRiskStep
    runtime.recentU = nextRecentU
    if (nextManifest !== undefined) runtime.manifest = nextManifest
    runtime.hintCount += texts.length
  }

  return { texts, commit }
}

/** 决定本轮需要追加的提示消息，并立即提交提醒状态。 */
export function decideNotices(snapshot: AccSnapshot, runtime: AccRuntime): string[] {
  const plan = planNotices(snapshot, runtime)
  plan.commit()
  return plan.texts
}
