/**
 * `acc/compress` 声明记录的双时间线仿真、缓存命中率统计、详情明细抽取与中文报表格式化。
 */

import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { parseCompressRecord } from './fold.ts'
import {
  costOfTokens,
  simulateSession,
  type BaselineCompactionPolicy,
  type BaselineDrop,
  type BaselineNativeCompaction,
  type BaselineTokenRates,
  type BaselineUsageSample,
} from './stats-baseline.ts'
import {
  ACC_COMPRESS_CUSTOM_TYPE,
  type AccCacheSummary,
  type AccCompressRecord,
  type AccDetailRow,
  type AccStatsSummary,
} from './types.ts'

const STATUS_TOOL = 'context_status'
const COMPRESS_TOOL = 'compress_context'

/** 会话级 ACC 分析结果：汇总指标与按时间递增的单次压缩详情行。 */
export interface AccSessionAnalysis {
  readonly summary: AccStatsSummary
  readonly rows: readonly AccDetailRow[]
}

/** 按 `(provider, model)` 解析模型上下文窗口的回调。 */
export type ContextWindowResolver = (provider: string, model: string) => number | undefined

/** 按 `(provider, model)` 解析模型美元单价（与 Pi `Model.cost` 单位一致）的回调。 */
export type ModelCostResolver = (provider: string, model: string) => BaselineTokenRates | undefined

interface UsageCall {
  readonly name: string
}

interface UsageSample extends BaselineUsageSample {
  readonly entryId: string
  readonly valid: boolean
  readonly calls: readonly UsageCall[]
}

interface RawCompressOccurrence {
  readonly seq: number
  readonly record: AccCompressRecord
}

function emptyCacheSummary(): AccCacheSummary {
  return {
    overall: null,
    steady: null,
    first: null,
    averageInput: null,
    prompt: 0,
    read: 0,
    steadyPrompt: 0,
    steadyRead: 0,
    firstPrompt: 0,
    firstRead: 0,
    firstInput: 0,
    firstCount: 0,
  }
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function formatSigned(value: number): string {
  const rounded = Math.round(value)
  return rounded >= 0 ? `+${rounded.toLocaleString('en-US')}` : rounded.toLocaleString('en-US')
}

function formatPercent(value: number | null): string {
  return value === null ? '–' : `${Math.round(value * 100)}%`
}

function formatUsd(value: number, signed = false): string {
  const abs = Math.abs(value)
  const digits = abs === 0 ? 2 : abs < 0.01 ? 4 : abs < 1 ? 3 : 2
  const text = `$${abs.toFixed(digits)}`
  if (value < 0) return `-${text}`
  return signed ? `+${text}` : text
}

function deriveTokenRates(
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  },
  observed: BaselineTokenRates | undefined,
  fallback: BaselineTokenRates | undefined,
): BaselineTokenRates | undefined {
  const infer = (cost: number, tokens: number, prev: number): number => {
    if (tokens > 0 && Number.isFinite(cost) && cost > 0) return (cost / tokens) * 1_000_000
    return prev
  }
  const inputPerMillion = infer(usage.cost.input, usage.input, observed?.inputPerMillion ?? fallback?.inputPerMillion ?? 0)
  const outputPerMillion = infer(usage.cost.output, usage.output, observed?.outputPerMillion ?? fallback?.outputPerMillion ?? 0)
  const cacheReadPerMillion = infer(usage.cost.cacheRead, usage.cacheRead, observed?.cacheReadPerMillion ?? fallback?.cacheReadPerMillion ?? inputPerMillion)
  const cacheWritePerMillion = infer(usage.cost.cacheWrite, usage.cacheWrite, observed?.cacheWritePerMillion ?? fallback?.cacheWritePerMillion ?? 0)
  if (inputPerMillion <= 0 && outputPerMillion <= 0 && cacheReadPerMillion <= 0 && cacheWritePerMillion <= 0) {
    return undefined
  }
  return { inputPerMillion, outputPerMillion, cacheReadPerMillion, cacheWritePerMillion }
}

function formatTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '-'
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function extractCalls(content: readonly unknown[]): UsageCall[] {
  const calls: UsageCall[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; name?: unknown }
    if (record.type === 'toolCall' && typeof record.name === 'string') {
      calls.push({ name: record.name })
    }
  }
  return calls
}

function callsAcc(calls: readonly UsageCall[]): boolean {
  return calls.some(call => call.name === STATUS_TOOL || call.name === COMPRESS_TOOL)
}

function lastCalling(usage: readonly UsageSample[], beforeSeq: number, toolName: string): UsageSample | undefined {
  for (let index = usage.length - 1; index >= 0; index -= 1) {
    const sample = usage[index]!
    if (sample.seq >= beforeSeq) continue
    if (!sample.valid) continue
    if (sample.calls.some(call => call.name === toolName)) return sample
  }
  return undefined
}

function sameRoute(a: UsageSample, b: UsageSample): boolean {
  return a.contextWindow === b.contextWindow && a.rates?.inputPerMillion === b.rates?.inputPerMillion
}

function computeCacheSummary(
  usage: readonly UsageSample[],
  recordSeqs: readonly number[],
  nativeSeqs: readonly number[],
): AccCacheSummary {
  let prompt = 0
  let read = 0
  let steadyPrompt = 0
  let steadyRead = 0
  let firstPrompt = 0
  let firstRead = 0
  let firstInput = 0
  let firstCount = 0
  let previous: UsageSample | undefined
  let acc = 0
  let native = 0

  for (const sample of usage) {
    if (!sample.valid || sample.promptTokens <= 0) continue
    prompt += sample.promptTokens
    read += sample.cacheRead

    // 连续改写共享同一次首轮请求，不能重复计算未缓存输入。
    const afterAcc = acc < recordSeqs.length && recordSeqs[acc]! < sample.seq
    const afterNative = native < nativeSeqs.length && nativeSeqs[native]! < sample.seq
    while (acc < recordSeqs.length && recordSeqs[acc]! < sample.seq) acc += 1
    while (native < nativeSeqs.length && nativeSeqs[native]! < sample.seq) native += 1

    if (afterAcc) {
      firstPrompt += sample.promptTokens
      firstRead += sample.cacheRead
      firstInput += sample.input
      firstCount += 1
    } else if (!afterNative && previous !== undefined && sameRoute(previous, sample)) {
      steadyPrompt += sample.promptTokens
      steadyRead += sample.cacheRead
    }
    previous = sample
  }

  return {
    overall: prompt > 0 ? read / prompt : null,
    steady: steadyPrompt > 0 ? steadyRead / steadyPrompt : null,
    first: firstPrompt > 0 ? firstRead / firstPrompt : null,
    averageInput: firstCount > 0 ? firstInput / firstCount : null,
    prompt,
    read,
    steadyPrompt,
    steadyRead,
    firstPrompt,
    firstRead,
    firstInput,
    firstCount,
  }
}

/**
 * 仅按压缩记录列表做基础聚合（无分支请求轨迹时退回直接压降之和）。
 * @param records - 压缩记录列表。
 * @returns 汇总统计。
 */
export function summarizeRecords(records: readonly AccCompressRecord[]): AccStatsSummary {
  let strongCompressions = 0
  let forcedCompressions = 0
  let degradedAppends = 0
  let totalSavedTokens = 0
  let totalCompressedBlocks = 0
  let totalSummaryTokens = 0
  let totalProtectedTokens = 0
  let protectedCount = 0
  let latestDepth = 0

  for (const record of records) {
    if (record.method === 'strong') strongCompressions += 1
    if (record.forced) forcedCompressions += 1
    if (record.degradedAppend) degradedAppends += 1
    totalSavedTokens += record.tokensBefore - record.tokensAfter
    totalCompressedBlocks += record.compressedBlockIds.length
    totalSummaryTokens += record.summaryTokens
    if (record.protectedTokens !== undefined) {
      totalProtectedTokens += record.protectedTokens
      protectedCount += 1
    }
    if (record.depth > latestDepth) latestDepth = record.depth
  }

  return {
    totalCompressions: records.length,
    strongCompressions,
    forcedCompressions,
    degradedAppends,
    totalSavedTokens,
    totalAvoidedTokens: 0,
    totalNetSavedTokens: totalSavedTokens,
    counterfactualCompactions: 0,
    totalCompressedBlocks,
    totalSummaryTokens,
    averageSummaryTokens: records.length === 0 ? 0 : Math.round(totalSummaryTokens / records.length),
    totalProtectedTokens,
    averageProtectedTokens: protectedCount === 0 ? 0 : Math.round(totalProtectedTokens / protectedCount),
    totalNetSavedCost: null,
    totalAccExtraCost: null,
    cache: emptyCacheSummary(),
    latestDepth,
  }
}

/**
 * 结合当前分支的有效请求轨迹与 `acc/compress` 记录，运行双时间线逐请求仿真、缓存命中率汇总并产出明细行。
 * 仅对旧日志（`decision === undefined`）回溯历史压缩请求锚点；显式 `anchorEntryId: null` 不得误借历史请求。
 * @param branchEntries - 当前会话分支条目。
 * @param resolveContextWindow - 按 `(provider, model)` 解析模型上下文窗口。
 * @param policy - 可选底座自动压缩策略覆盖。
 * @param resolveModelCost - 可选模型单价解析回调（单位 USD / 1M tokens）。
 * @returns 汇总与详情明细行。
 */
export function analyzeSessionAcc(
  branchEntries: readonly SessionEntry[],
  resolveContextWindow?: ContextWindowResolver,
  policy: BaselineCompactionPolicy = {},
  resolveModelCost?: ModelCostResolver,
): AccSessionAnalysis {
  const usage: UsageSample[] = []
  const rawRecords: RawCompressOccurrence[] = []
  const compactions: BaselineNativeCompaction[] = []
  const ratesByRoute = new Map<string, BaselineTokenRates>()
  let lastRates: BaselineTokenRates | undefined

  for (let seq = 0; seq < branchEntries.length; seq += 1) {
    const entry = branchEntries[seq]!
    if (entry.type === 'compaction') {
      const u = entry.usage
      compactions.push({
        seq,
        ...(u === undefined
          ? {}
          : {
              usage: {
                input: u.input,
                output: u.output,
                cacheRead: u.cacheRead,
                cacheWrite: u.cacheWrite,
              },
            }),
        ...(lastRates === undefined ? {} : { rates: lastRates }),
      })
      continue
    }
    if (entry.type === 'custom' && entry.customType === ACC_COMPRESS_CUSTOM_TYPE) {
      const parsed = parseCompressRecord(entry.data)
      if (parsed === null) continue
      rawRecords.push({ seq, record: parsed })
      continue
    }
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const msg = entry.message
      if (msg.api === 'pi-virtual') continue
      const valid = msg.stopReason !== 'error' && msg.stopReason !== 'aborted'
      const routeKey = `${msg.provider}\u0000${msg.model}`
      const rates = deriveTokenRates(
        msg.usage,
        ratesByRoute.get(routeKey),
        resolveModelCost?.(msg.provider, msg.model),
      )
      if (rates !== undefined) {
        ratesByRoute.set(routeKey, rates)
        lastRates = rates
      }
      const calls = extractCalls(msg.content)
      const promptTokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite
      if (!Number.isFinite(promptTokens) || promptTokens < 0) continue
      usage.push({
        entryId: entry.id,
        seq,
        valid,
        calls,
        accCall: valid && callsAcc(calls),
        input: msg.usage.input,
        output: msg.usage.output,
        cacheRead: msg.usage.cacheRead,
        cacheWrite: msg.usage.cacheWrite,
        promptTokens,
        contextWindow: resolveContextWindow?.(msg.provider, msg.model),
        ...(rates === undefined ? {} : { rates }),
      })
    }
  }

  const recordSeqs = rawRecords.map(item => item.seq)
  const nativeSeqs = compactions.map(item => item.seq)
  const cache = computeCacheSummary(usage, recordSeqs, nativeSeqs)
  const baseSummary = { ...summarizeRecords(rawRecords.map(item => item.record)), cache }
  if (rawRecords.length === 0) {
    return { summary: baseSummary, rows: [] }
  }

  const drops: BaselineDrop[] = []
  const rows: AccDetailRow[] = []
  const validUsage = usage.filter(sample => sample.valid)

  for (let index = 0; index < rawRecords.length; index += 1) {
    const { seq, record } = rawRecords[index]!
    const prevSeq = index === 0 ? -1 : rawRecords[index - 1]!.seq
    const directSavedTokens = record.tokensBefore - record.tokensAfter

    const statusAnchor = lastCalling(usage, seq, STATUS_TOOL)
    // 只有旧日志（decision === undefined）允许回溯；显式 null 锚点不得借用之前的失败请求。
    const decision = record.decision
    const compressAnchor = decision === undefined
      ? lastCalling(usage, seq, COMPRESS_TOOL)
      : decision.anchorEntryId === null
        ? undefined
        : usage.find(sample => sample.entryId === decision.anchorEntryId && sample.seq < seq && sample.valid)

    const before = compressAnchor ?? statusAnchor
    const after = validUsage.find(sample => sample.seq > seq && sample.promptTokens > 0)
    const promptDropTokens = before !== undefined && after !== undefined && before.promptTokens > 0
      ? Math.max(0, before.promptTokens - after.promptTokens)
      : null

    const dropBasis = promptDropTokens !== null && promptDropTokens > 0
      ? promptDropTokens
      : Math.max(0, directSavedTokens)
    drops.push({ seq, tokens: dropBasis })

    // 汇总本周期内的 status 与 compress 尝试（含未落盘尝试）。
    let extraInput = 0
    let extraOutput = 0
    let extraCacheRead = 0
    let extraCacheWrite = 0
    let callCost: number | null = 0
    let sawCall = false
    for (const sample of usage) {
      if (!sample.accCall || sample.seq <= prevSeq || sample.seq >= seq) continue
      sawCall = true
      extraInput += sample.input
      extraOutput += sample.output
      extraCacheRead += sample.cacheRead
      extraCacheWrite += sample.cacheWrite
      if (sample.rates === undefined) callCost = null
      else if (callCost !== null) callCost += costOfTokens(sample, sample.rates)
    }

    const row: AccDetailRow = {
      index: index + 1,
      depth: record.depth,
      timestamp: record.timestamp,
      method: record.method,
      forced: record.forced,
      degradedAppend: record.degradedAppend,
      compressedBlocks: record.compressedBlockIds.length,
      keepEntries: record.keepEntryIds.length,
      tokensBefore: record.tokensBefore,
      tokensAfter: record.tokensAfter,
      directSavedTokens,
      promptDropTokens,
      summaryTokens: record.summaryTokens,
      extraCacheRead,
      extraCacheWrite,
      extraInput,
      extraOutput,
      callCost: sawCall ? callCost : null,
    }
    if (record.protectedTokens !== undefined) row.protectedTokens = record.protectedTokens
    if (record.statusTokens !== undefined) row.statusTokens = record.statusTokens
    if (record.hints !== undefined) row.hints = record.hints
    rows.push(row)
  }

  const simulation = simulateSession(validUsage, drops, compactions, policy)

  return {
    summary: {
      ...baseSummary,
      totalAvoidedTokens: simulation.promptDelta,
      totalNetSavedTokens: simulation.netSavedTokens,
      counterfactualCompactions: simulation.counterfactualCompactions,
      totalNetSavedCost: simulation.netSavedCost,
      totalAccExtraCost: simulation.extraCost,
    },
    rows,
  }
}

/**
 * 把 ACC 统计汇总格式化为简洁中文文本报告。
 * @param summary - 会话统计汇总。
 * @returns 可直接通知展示的文本。
 */
export function formatStatsReport(summary: AccStatsSummary): string {
  if (summary.totalCompressions === 0) {
    return 'ACC 统计：暂无压缩记录。'
  }
  const lines = [
    `ACC 统计（当前深度 ${summary.latestDepth}）`,
    `压缩次数：${summary.totalCompressions}（强力 ${summary.strongCompressions}，强制 ${summary.forcedCompressions}，降级追加 ${summary.degradedAppends}）`,
    `基线净节省 token：${formatSigned(summary.totalNetSavedTokens)}（输入差额 ${formatSigned(summary.totalAvoidedTokens)}，仿真底座触发 ${summary.counterfactualCompactions} 次；单次压降累计 ${formatNumber(summary.totalSavedTokens)}）`,
  ]
  if (summary.totalNetSavedCost !== null) {
    lines.push(
      `估算净节省成本：${formatUsd(summary.totalNetSavedCost, true)}（ACC 调用支出 ${summary.totalAccExtraCost === null ? '–' : formatUsd(summary.totalAccExtraCost)}）`,
    )
  }
  if (summary.cache.overall !== null) {
    const avgInput = summary.cache.averageInput === null ? '–' : formatNumber(summary.cache.averageInput)
    lines.push(
      `缓存命中率：整体 ${formatPercent(summary.cache.overall)} | 稳态 ${formatPercent(summary.cache.steady)} | 压缩首轮 ${formatPercent(summary.cache.first)}（首轮平均未缓存输入 ${avgInput}）`,
    )
  }
  lines.push(
    `折叠块总数：${summary.totalCompressedBlocks}`,
    `摘要 token：总计 ${formatNumber(summary.totalSummaryTokens)}，平均 ${formatNumber(summary.averageSummaryTokens)}`,
  )
  if (summary.totalProtectedTokens > 0) {
    lines.push(`保护区 token：平均 ${formatNumber(summary.averageProtectedTokens)}`)
  }
  return lines.join('\n')
}

/**
 * 把单会话 ACC 压缩运行详情格式化为紧凑可读的中文明细视图（供 `/acc detail` 使用）。
 * 仅展示每次压缩释放量与本周期调用费用，不做跨周期收益分摊。
 * @param rows - 逐次压缩明细行。
 * @param summary - 对应汇总指标。
 * @returns 可直接通知展示的多行文本。
 */
export function formatDetailReport(rows: readonly AccDetailRow[], summary: AccStatsSummary): string {
  if (rows.length === 0) {
    return 'ACC 运行详情：当前会话暂无压缩记录。'
  }
  const costHead = summary.totalNetSavedCost === null
    ? ''
    : `，净省成本 ${formatUsd(summary.totalNetSavedCost, true)}`
  const lines: string[] = [
    `ACC 运行详情（共 ${summary.totalCompressions} 次，基线净省 ${formatSigned(summary.totalNetSavedTokens)} token${costHead}，仿真底座触发 ${summary.counterfactualCompactions} 次）`,
  ]
  if (summary.cache.overall !== null) {
    const avgInput = summary.cache.averageInput === null ? '–' : formatNumber(summary.cache.averageInput)
    lines.push(
      `缓存命中率：整体 ${formatPercent(summary.cache.overall)} | 稳态 ${formatPercent(summary.cache.steady)} | 压缩首轮 ${formatPercent(summary.cache.first)}（首轮平均未缓存输入 ${avgInput}）`,
    )
  }
  for (const row of rows) {
    const flags = [
      row.method,
      ...(row.forced ? ['forced'] : []),
      ...(row.degradedAppend ? ['append'] : []),
    ].join('/')
    lines.push(
      `#${row.index} [${formatTime(row.timestamp)}] d=${row.depth} ${flags}  ${formatNumber(row.tokensBefore)} → ${formatNumber(row.tokensAfter)} (${formatSigned(-row.directSavedTokens)})`,
    )
    const callTokens = row.extraInput + row.extraOutput + row.extraCacheRead + row.extraCacheWrite
    const parts = [
      `块=${row.compressedBlocks}`,
      `留=${row.keepEntries}`,
      `摘要=${formatNumber(row.summaryTokens)}`,
      ...(row.protectedTokens === undefined ? [] : [`保护=${formatNumber(row.protectedTokens)}`]),
      ...(row.promptDropTokens === null ? [] : [`实测降=${formatNumber(row.promptDropTokens)}`]),
      ...(row.hints === undefined ? [] : [`提示=${row.hints}`]),
      ...(callTokens === 0 ? [] : [`调用=${formatNumber(callTokens)}`]),
      ...(row.callCost === null ? [] : [`费用=${formatUsd(row.callCost)}`]),
    ]
    lines.push(`   ${parts.join(' | ')}`)
  }
  return lines.join('\n')
}
