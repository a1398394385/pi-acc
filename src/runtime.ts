/**
 * ACC 会话运行态：按 sessionId 保存易失清单、锚点、强制轮与两阶段待提交计划，
 * 并实现 `context_status` 与 `compress_context` 的核心执行逻辑。
 */

import type { ProjectedSessionEntry, SessionBoundaryDraft, SessionEntry } from '@earendil-works/pi-coding-agent'
import { blockId, buildView, renderManifest, type AccManifest, type AccView } from './blocks.ts'
import { paramsFor, type AccRuntimeParams, type ResolvedConfig } from './config.ts'
import { AccCompactionError } from './error.ts'
import { renderEphemeral, renderMilestone, renderStatus, renderStatusHeader, type AccStatusFields } from './hint.ts'
import { createPricing, totalTokens, type AccAnchor, type AccPricing, type ModelRoute } from './measure.ts'
import {
  computeRoundPlan,
  computeSummaryBudget,
  computeTier,
  milestoneFor,
  zoneLimitTokens,
  type AccRoundPlan,
  type AccTier,
} from './plan.ts'
import type { AccBlock, AccFoldState, AccWritePlan } from './types.ts'
import { planWrites } from './writes.ts'

/** 连续多少个强制轮失败后放弃强制、切入 native fallback。 */
export const ACC_MAX_FORCED_FAILURES = 3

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
  /** 当前档位内已消耗到的最高里程碑序号；同档位内压缩不重置，仅跨档位切换才清零。 */
  milestone: number
  /** 上次判定里程碑所在的档位；与当前档位不同时清零里程碑计数。 */
  milestoneTier: AccTier
  ultimatumShown: boolean
  forced: boolean
  failures: number
  fallback: boolean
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
  plan: AccRoundPlan
  manifest: AccManifest
  projected: number
  pricing: AccPricing
}

const runtimes = new Map<string, AccRuntime>()

function createRuntime(): AccRuntime {
  return {
    manifest: null,
    anchor: null,
    milestone: 0,
    milestoneTier: 'none',
    ultimatumShown: false,
    forced: false,
    failures: 0,
    fallback: false,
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
  return { view, params, total, plan, manifest, projected, pricing: activePricing }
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
    if (pending.countedAsSuccess) {
      runtime.compressedThisStep = true
      runtime.failures = 0
      runtime.forced = false
      runtime.ultimatumShown = false
      runtime.fallback = false
      runtime.overflowed = false
      runtime.pendingFallbackCompact = false
    } else if (runtime.forced) {
      runtime.failures += 1
      if (runtime.failures >= ACC_MAX_FORCED_FAILURES) {
        runtime.forced = false
        runtime.fallback = true
        runtime.ultimatumShown = false
        runtime.pendingFallbackCompact = true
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
    const ids = staleBlocks.map(block => `b${block.number}`).join(', ')
    throw new AccCompactionError(
      `The manifest is stale because block(s) ${ids} are no longer compressible candidates (moved into the protected tail or invalidated). Call context_status to fetch a fresh manifest.`,
      'ACC_INVALID_KEEP',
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

/** 决定本轮需要追加的提示消息，并推进里程碑游标与通牒标记。 */
export function decideNotices(snapshot: AccSnapshot, runtime: AccRuntime): string[] {
  const { params, total } = snapshot
  cancelForcedBelowActivation(snapshot, runtime)
  const tier = snapshot.plan.tier
  if (runtime.milestoneTier !== tier) {
    runtime.milestoneTier = tier
    runtime.milestone = 0
  }
  const fields = statusFields(snapshot)
  let texts: string[] = []
  if (runtime.forced) {
    runtime.manifest = freshManifest(snapshot)
    // 强制轮拦截 context_status，因此随提示一并附上当轮清单。
    texts = [renderEphemeral(fields, params, true), renderStatus(fields, params, true)]
  } else if (total > params.l3) {
    if (!runtime.ultimatumShown) {
      runtime.ultimatumShown = true
      runtime.manifest = freshManifest(snapshot)
      texts = [renderEphemeral(fields, params), renderStatus(fields, params)]
    }
    runtime.milestone = params.milestoneSteps
  } else if (total > params.l2) {
    runtime.ultimatumShown = false
    const milestone = milestoneFor(total, params)
    if (milestone > runtime.milestone) {
      runtime.milestone = milestone
      texts = [renderMilestone(fields, params, milestone)]
    }
  } else {
    runtime.ultimatumShown = false
    runtime.milestone = 0
  }
  runtime.hintCount += texts.length
  return texts
}
