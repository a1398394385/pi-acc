import type { SessionEntry } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { parseCompressRecord } from '../src/fold.ts'
import { createPricing } from '../src/measure.ts'
import type { AccRuntimeParams } from '../src/config.ts'
import { ACC_DEFAULT_PARAMS } from '../src/plan.ts'
import { decideNotices, runtimeOf, resetRuntime, type AccSnapshot } from '../src/runtime.ts'
import { analyzeSessionAcc, formatDetailReport, formatStatsReport, summarizeRecords } from '../src/stats.ts'
import {
  BASELINE_SUMMARY_OUTPUT_TOKENS,
  FALLBACK_BASELINE_RETAIN_TARGET_TOKENS,
  FALLBACK_BASELINE_THRESHOLD_TOKENS,
  attributeBaselineSavings,
  resolveBaselineSpec,
} from '../src/stats-baseline.ts'
import { ACC_COMPRESS_CUSTOM_TYPE, type AccCompressRecord } from '../src/types.ts'

function makeCompressRecord(overrides: Partial<AccCompressRecord> = {}): AccCompressRecord {
  return {
    hostEntryId: 'u1',
    voidedIds: [],
    stubbedIds: [],
    rewrites: [],
    compressedBlockIds: ['u1', 't1'],
    keepEntryIds: [],
    method: 'normal',
    forced: false,
    degradedAppend: false,
    depth: 1,
    tokensBefore: 120_000,
    tokensAfter: 60_000,
    summaryTokens: 1_200,
    protectedTokens: 12_000,
    statusTokens: 500,
    hints: 2,
    supersedes: [],
    writeCount: 1,
    timestamp: Date.UTC(2026, 11, 22, 5, 30, 0),
    ...overrides,
  }
}

function makeAssistantEntry(
  id: string,
  promptTokens: number,
  outputTokens = 100,
  toolName?: string,
): SessionEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-12-22T05:30:00.000Z',
    message: {
      role: 'assistant',
      api: 'openai-completions',
      provider: 'openai',
      model: 'gpt-4o',
      stopReason: toolName ? 'toolUse' : 'stop',
      timestamp: 1,
      content: toolName
        ? [{ type: 'toolCall', id: `call-${id}`, name: toolName, arguments: {} }]
        : [{ type: 'text', text: 'ok' }],
      usage: {
        input: promptTokens,
        output: outputTokens,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: promptTokens + outputTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  } as SessionEntry
}

function makeCompressEntry(id: string, record: AccCompressRecord): SessionEntry {
  return {
    type: 'custom',
    id,
    parentId: null,
    timestamp: '2026-12-22T05:30:00.000Z',
    customType: ACC_COMPRESS_CUSTOM_TYPE,
    data: record,
  } as SessionEntry
}

describe('resolveBaselineSpec', () => {
  it('falls back to 850K / 175K when contextWindow is unknown', () => {
    expect(resolveBaselineSpec(undefined)).toEqual({
      thresholdTokens: FALLBACK_BASELINE_THRESHOLD_TOKENS,
      retainTailTokens: 160_000,
      retainTargetTokens: FALLBACK_BASELINE_RETAIN_TARGET_TOKENS,
    })
  })

  it('aligns threshold and target with Pi default reserveTokens and keepRecentTokens', () => {
    const spec = resolveBaselineSpec(200_000)
    expect(spec.thresholdTokens).toBe(200_000 - 16_384)
    expect(spec.retainTargetTokens).toBe(20_000 + Math.round(200_000 * 0.015))
  })
})

describe('attributeBaselineSavings', () => {
  it('triggers counterfactual reset at window ceiling and conserves total savings', () => {
    const result = attributeBaselineSavings(
      [
        { seq: 1, promptTokens: 150_000, contextWindow: 200_000 },
        { seq: 3, promptTokens: 110_000, contextWindow: 200_000 },
        { seq: 4, promptTokens: 140_000, contextWindow: 200_000 },
      ],
      [{ index: 0, seq: 2, tokenDropBasis: 60_000 }],
      [],
    )
    // 第 2 轮反事实 110K + 60K = 170K (< 183616)，差额 +60K
    // 第 3 轮反事实 170K + 30K = 200K (>= 183616)，触顶回落到 23K 并计入 4K 摘要输出，差额 23K - 140K + 4K = -113K
    expect(result.counterfactualCompactions).toBe(1)
    expect(result.avoidedPromptTokensByRecord[0]).toBe(60_000 + (23_000 - 140_000) + BASELINE_SUMMARY_OUTPUT_TOKENS)
  })
})

describe('protectedTokens parsing and detail/stats analysis', () => {
  it('round-trips optional protectedTokens through parseCompressRecord', () => {
    const withProtected = makeCompressRecord({ protectedTokens: 9_876 })
    expect(parseCompressRecord(withProtected)?.protectedTokens).toBe(9_876)

    const legacy = makeCompressRecord()
    delete legacy.protectedTokens
    expect(parseCompressRecord(legacy)?.protectedTokens).toBeUndefined()
  })

  it('analyzes branch entries, computes per-row net savings equal to summary, and formats detail report', () => {
    const branch: SessionEntry[] = [
      makeAssistantEntry('a1', 120_000, 350, 'context_status'),
      makeAssistantEntry('a2', 122_000, 450, 'compress_context'),
      makeCompressEntry('c1', makeCompressRecord({ depth: 1, tokensBefore: 122_000, tokensAfter: 62_000, statusTokens: 500 })),
      makeAssistantEntry('a3', 62_000, 120),
      makeAssistantEntry('a4', 90_000, 150),
    ]
    const analysis = analyzeSessionAcc(branch, () => 200_000)
    expect(analysis.rows).toHaveLength(1)
    const row = analysis.rows[0]!
    expect(row.extraOutputTokens).toBe(800)
    expect(row.promptDropTokens).toBe(60_000)
    expect(row.protectedTokens).toBe(12_000)
    expect(row.netSavedTokens).toBe(row.avoidedPromptTokens - 800 - 500)
    expect(analysis.summary.totalNetSavedTokens).toBe(analysis.rows.reduce((sum, item) => sum + item.netSavedTokens, 0))
    expect(analysis.summary.averageProtectedTokens).toBe(12_000)

    const detail = formatDetailReport(analysis.rows, analysis.summary)
    expect(detail).toContain('ACC 运行详情（共 1 次')
    expect(detail).toContain('保护=12,000')
    expect(detail).toContain('实测降=60,000')
    expect(detail).toContain('开销=1,300')

    const stats = formatStatsReport(analysis.summary)
    expect(stats).toContain('基线净节省 token：')
    expect(stats).toContain('保护区 token：平均 12,000')

    expect(formatDetailReport([], summarizeRecords([]))).toContain('暂无压缩记录')
  })

  it('derives USD rates from real usage.cost and reports net cost savings', () => {
    const pricedAssistant = (
      id: string,
      input: number,
      cacheRead: number,
      output: number,
      toolName?: string,
    ): SessionEntry => ({
      type: 'message',
      id,
      parentId: null,
      timestamp: '2026-12-22T05:30:00.000Z',
      message: {
        role: 'assistant',
        api: 'openai-completions',
        provider: 'magpie',
        model: 'group/deepseek-flash',
        stopReason: toolName ? 'toolUse' : 'stop',
        timestamp: 1,
        content: toolName
          ? [{ type: 'toolCall', id: `call-${id}`, name: toolName, arguments: {} }]
          : [{ type: 'text', text: 'ok' }],
        usage: {
          input,
          output,
          cacheRead,
          cacheWrite: 0,
          totalTokens: input + cacheRead + output,
          // input $1/M, cacheRead $0.1/M, output $4/M
          cost: {
            input: (input * 1) / 1_000_000,
            output: (output * 4) / 1_000_000,
            cacheRead: (cacheRead * 0.1) / 1_000_000,
            cacheWrite: 0,
            total: (input * 1 + cacheRead * 0.1 + output * 4) / 1_000_000,
          },
        },
      },
    } as SessionEntry)

    const branch: SessionEntry[] = [
      pricedAssistant('a1', 10_000, 110_000, 500, 'compress_context'),
      makeCompressEntry('c1', makeCompressRecord({ depth: 1, tokensBefore: 120_000, tokensAfter: 60_000 })),
      pricedAssistant('a2', 20_000, 40_000, 100),
      pricedAssistant('a3', 5_000, 75_000, 100),
      pricedAssistant('a4', 5_000, 95_000, 100),
    ]
    const analysis = analyzeSessionAcc(branch, () => 200_000)
    const row = analysis.rows[0]!
    expect(row.savedCost).not.toBeNull()
    expect(row.extraCost).not.toBeNull()
    expect(row.netSavedCost).toBeCloseTo((row.savedCost ?? 0) - (row.extraCost ?? 0), 10)
    expect(analysis.summary.totalNetSavedCost).toBeCloseTo(row.netSavedCost ?? 0, 10)

    const detail = formatDetailReport(analysis.rows, analysis.summary)
    expect(detail).toContain('净省成本 ')
    expect(detail).toContain('净省=')
    expect(detail).toContain('支出$')

    const stats = formatStatsReport(analysis.summary)
    expect(stats).toContain('估算净节省成本：')
  })
})

describe('milestoneTier retention within same tier', () => {
  it('retains consumed milestone credit inside L2 and resets only when tier changes', () => {
    const sid = 'milestone-tier-test'
    resetRuntime(sid)
    const runtime = runtimeOf(sid)
    const params: AccRuntimeParams = {
      ...ACC_DEFAULT_PARAMS,
      l1: 100_000,
      l2: 200_000,
      l3: 400_000,
      milestoneSteps: 10,
      thinkingMode: 'independent',
    }
    const makeSnap = (total: number, tier: 'none' | 'L1' | 'L2' | 'L3'): AccSnapshot => ({
      view: {
        entries: [],
        blocks: [],
        candidates: [],
        protectedBlocks: [],
        protectedIndices: new Set(),
        zoneEdge: -1,
        zoneTokens: 0,
        lastSummary: undefined,
      },
      params,
      total,
      plan: { tier, method: tier === 'L3' ? 'strong' : 'normal', pendingStrong: false },
      manifest: { text: '', numbers: [], exempt: 0 },
      projected: total,
      pricing: createPricing(),
    })

    // 升到 L2 的 milestone 5
    expect(decideNotices(makeSnap(300_000, 'L2'), runtime)).toHaveLength(1)
    expect(runtime.milestone).toBe(5)
    expect(runtime.milestoneTier).toBe('L2')

    // 同档位内压缩回落到 240K（milestone 2 < 5）：不重置、不重复提醒
    expect(decideNotices(makeSnap(240_000, 'L2'), runtime)).toEqual([])
    expect(runtime.milestone).toBe(5)

    // 跨回 L1 后清零
    expect(decideNotices(makeSnap(150_000, 'L1'), runtime)).toEqual([])
    expect(runtime.milestone).toBe(0)
    expect(runtime.milestoneTier).toBe('L1')

    // 再次升回 L2 240K 时重新按 milestone 2 提醒
    expect(decideNotices(makeSnap(240_000, 'L2'), runtime)).toHaveLength(1)
    expect(runtime.milestone).toBe(2)
    resetRuntime(sid)
  })
})
