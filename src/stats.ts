/**
 * `acc/compress` 声明记录的锯齿波基线聚合、详情明细抽取与中文报表格式化。
 */

import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { parseCompressRecord } from './fold.ts'
import {
  attributeBaselineSavings,
  type BaselineAccRecord,
  type BaselineCompactionPolicy,
  type BaselineUsageSample,
} from './stats-baseline.ts'
import {
  ACC_COMPRESS_CUSTOM_TYPE,
  ACC_TOOL_NAMES,
  type AccCompressRecord,
  type AccDetailRow,
  type AccStatsSummary,
} from './types.ts'

/** 会话级 ACC 分析结果：汇总指标与按时间递增的单次压缩详情行。 */
export interface AccSessionAnalysis {
  readonly summary: AccStatsSummary
  readonly rows: readonly AccDetailRow[]
}

/** 按 `(provider, model)` 解析上下文窗口的回调。 */
export type ContextWindowResolver = (provider: string, model: string) => number | undefined

interface RawCompressOccurrence {
  seq: number
  record: AccCompressRecord
  extraOutputTokens: number
  promptDropTokens: number | null
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString('en-US')
}

function formatSigned(value: number): string {
  const rounded = Math.round(value)
  return rounded >= 0 ? `+${rounded.toLocaleString('en-US')}` : rounded.toLocaleString('en-US')
}

function formatTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '-'
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function callsAccTool(content: readonly unknown[]): boolean {
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; name?: unknown }
    if (record.type === 'toolCall' && typeof record.name === 'string' && ACC_TOOL_NAMES.has(record.name)) {
      return true
    }
  }
  return false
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
    totalNetSavedTokens: totalSavedTokens,
    counterfactualCompactions: 0,
    totalCompressedBlocks,
    totalSummaryTokens,
    averageSummaryTokens: records.length === 0 ? 0 : Math.round(totalSummaryTokens / records.length),
    totalProtectedTokens,
    averageProtectedTokens: protectedCount === 0 ? 0 : Math.round(totalProtectedTokens / protectedCount),
    latestDepth,
  }
}

/**
 * 结合当前分支的有效请求轨迹与 `acc/compress` 记录，运行 Pi 底座自动压缩锯齿波基线仿真并产出逐条运行详情。
 * @param branchEntries - 当前会话分支条目。
 * @param resolveContextWindow - 按 `(provider, model)` 解析模型上下文窗口。
 * @param policy - 可选底座自动压缩策略覆盖。
 * @returns 汇总与详情明细行（明细净节省之和严格等于汇总 `totalNetSavedTokens`）。
 */
export function analyzeSessionAcc(
  branchEntries: readonly SessionEntry[],
  resolveContextWindow?: ContextWindowResolver,
  policy: BaselineCompactionPolicy = {},
): AccSessionAnalysis {
  const validUsage: BaselineUsageSample[] = []
  const rawRecords: RawCompressOccurrence[] = []
  const realBaseSeqs: number[] = []
  let pendingAccOutput = 0
  let prevPromptTokens: number | null = null
  let pendingDropRecord: RawCompressOccurrence | null = null

  for (let seq = 0; seq < branchEntries.length; seq += 1) {
    const entry = branchEntries[seq]!
    if (entry.type === 'compaction') {
      realBaseSeqs.push(seq)
      continue
    }
    if (entry.type === 'custom' && entry.customType === ACC_COMPRESS_CUSTOM_TYPE) {
      const parsed = parseCompressRecord(entry.data)
      if (parsed === null) continue
      const occurrence: RawCompressOccurrence = {
        seq,
        record: parsed,
        extraOutputTokens: pendingAccOutput,
        promptDropTokens: null,
      }
      pendingAccOutput = 0
      rawRecords.push(occurrence)
      pendingDropRecord = occurrence
      continue
    }
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      const msg = entry.message
      if (msg.api === 'pi-virtual' || msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        continue
      }
      if (callsAccTool(msg.content) && Number.isFinite(msg.usage.output) && msg.usage.output > 0) {
        pendingAccOutput += msg.usage.output
      }
      const promptTokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite
      if (!Number.isFinite(promptTokens) || promptTokens <= 0) continue

      if (pendingDropRecord !== null && prevPromptTokens !== null) {
        const drop = prevPromptTokens - promptTokens
        pendingDropRecord.promptDropTokens = drop > 0 ? drop : 0
        pendingDropRecord = null
      }
      prevPromptTokens = promptTokens
      validUsage.push({
        seq,
        promptTokens,
        contextWindow: resolveContextWindow?.(msg.provider, msg.model),
      })
    }
  }

  const baseSummary = summarizeRecords(rawRecords.map(item => item.record))
  if (rawRecords.length === 0) {
    return { summary: baseSummary, rows: [] }
  }

  const baselineRecords: BaselineAccRecord[] = rawRecords.map((item, index) => {
    const directSaved = Math.max(0, item.record.tokensBefore - item.record.tokensAfter)
    const tokenDropBasis = item.promptDropTokens !== null && item.promptDropTokens > 0
      ? item.promptDropTokens
      : directSaved
    return { index, seq: item.seq, tokenDropBasis }
  })

  const attribution = attributeBaselineSavings(validUsage, baselineRecords, realBaseSeqs, policy)

  let totalNetSavedTokens = 0
  const rows: AccDetailRow[] = rawRecords.map((item, index) => {
    const { record } = item
    const directSavedTokens = record.tokensBefore - record.tokensAfter
    const avoidedPromptTokens = Math.round(attribution.avoidedPromptTokensByRecord[index] ?? 0)
    const statusOverhead = record.statusTokens ?? 0
    const netSavedTokens = avoidedPromptTokens - item.extraOutputTokens - statusOverhead
    totalNetSavedTokens += netSavedTokens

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
      promptDropTokens: item.promptDropTokens,
      summaryTokens: record.summaryTokens,
      extraOutputTokens: item.extraOutputTokens,
      avoidedPromptTokens,
      netSavedTokens,
    }
    if (record.protectedTokens !== undefined) row.protectedTokens = record.protectedTokens
    if (record.statusTokens !== undefined) row.statusTokens = record.statusTokens
    if (record.hints !== undefined) row.hints = record.hints
    return row
  })

  return {
    summary: {
      ...baseSummary,
      totalNetSavedTokens,
      counterfactualCompactions: attribution.counterfactualCompactions,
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
    `基线净节省 token：${formatSigned(summary.totalNetSavedTokens)}（仿真底座触发 ${summary.counterfactualCompactions} 次；单次压降累计 ${formatNumber(summary.totalSavedTokens)}）`,
    `折叠块总数：${summary.totalCompressedBlocks}`,
    `摘要 token：总计 ${formatNumber(summary.totalSummaryTokens)}，平均 ${formatNumber(summary.averageSummaryTokens)}`,
  ]
  if (summary.totalProtectedTokens > 0) {
    lines.push(`保护区 token：平均 ${formatNumber(summary.averageProtectedTokens)}`)
  }
  return lines.join('\n')
}

/**
 * 把单会话 ACC 压缩运行详情格式化为紧凑可读的中文明细视图（供 `/acc detail` 使用）。
 * @param rows - 逐次压缩明细行。
 * @param summary - 对应汇总指标。
 * @returns 可直接通知展示的多行文本。
 */
export function formatDetailReport(rows: readonly AccDetailRow[], summary: AccStatsSummary): string {
  if (rows.length === 0) {
    return 'ACC 运行详情：当前会话暂无压缩记录。'
  }
  const lines: string[] = [
    `ACC 运行详情（共 ${summary.totalCompressions} 次，基线净省 ${formatSigned(summary.totalNetSavedTokens)} token，仿真底座触发 ${summary.counterfactualCompactions} 次）`,
  ]
  for (const row of rows) {
    const flags = [
      row.method,
      ...(row.forced ? ['forced'] : []),
      ...(row.degradedAppend ? ['append'] : []),
    ].join('/')
    lines.push(
      `#${row.index} [${formatTime(row.timestamp)}] d=${row.depth} ${flags}  ${formatNumber(row.tokensBefore)} → ${formatNumber(row.tokensAfter)} (${formatSigned(-row.directSavedTokens)})`,
    )
    const parts = [
      `块=${row.compressedBlocks}`,
      `留=${row.keepEntries}`,
      `摘要=${formatNumber(row.summaryTokens)}`,
      ...(row.protectedTokens === undefined ? [] : [`保护=${formatNumber(row.protectedTokens)}`]),
      ...(row.promptDropTokens === null ? [] : [`实测降=${formatNumber(row.promptDropTokens)}`]),
      ...(row.hints === undefined ? [] : [`提示=${row.hints}`]),
      ...(row.extraOutputTokens === 0 && (row.statusTokens ?? 0) === 0
        ? []
        : [`开销=${formatNumber(row.extraOutputTokens + (row.statusTokens ?? 0))}`]),
      `基线净省=${formatSigned(row.netSavedTokens)}`,
    ]
    lines.push(`   ${parts.join(' | ')}`)
  }
  return lines.join('\n')
}
