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
  resolveBaselineSpec,
  simulateSession,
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

function makePricedAssistant(
  id: string,
  input: number,
  cacheRead: number,
  output: number,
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

describe('simulateSession', () => {
  it('keeps negative offset after counterfactual native compaction reset', () => {
    const result = simulateSession(
      [
        { accCall: false, seq: 1, input: 150_000, output: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 150_000, contextWindow: 200_000 },
        { accCall: false, seq: 3, input: 110_000, output: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 110_000, contextWindow: 200_000 },
        { accCall: false, seq: 4, input: 140_000, output: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 140_000, contextWindow: 200_000 },
      ],
      [{ seq: 2, tokens: 60_000 }],
      [],
    )
    // 第 2 轮：原生 110K + 60K = 170K (< 183616)，差额 +60K
    // 第 3 轮：原生 140K + 60K = 200K (>= 183616)，触发重置回落到 23K 并加 4K 摘要输出，差额 23K - 140K = -117K
    expect(result.counterfactualCompactions).toBe(1)
    expect(result.promptDelta).toBe(60_000 + (23_000 - 140_000))
    expect(result.netSavedTokens).toBe(60_000 + 200_000 + BASELINE_SUMMARY_OUTPUT_TOKENS + (23_000 - 140_000))
    expect(result.netSavedCost).toBeNull()
  })

  it('subtracts ACC call overhead across the full cycle', () => {
    const rates = { inputPerMillion: 1, outputPerMillion: 4, cacheReadPerMillion: 0.1, cacheWritePerMillion: 0 }
    const result = simulateSession(
      [
        { accCall: true, seq: 1, input: 10_000, output: 500, cacheRead: 110_000, cacheWrite: 0, promptTokens: 120_000, contextWindow: 200_000, rates },
        { accCall: false, seq: 3, input: 20_000, output: 100, cacheRead: 40_000, cacheWrite: 0, promptTokens: 60_000, contextWindow: 200_000, rates },
      ],
      [{ seq: 2, tokens: 60_000 }],
      [],
    )
    expect(result.extraInput).toBe(10_000)
    expect(result.extraOutput).toBe(500)
    expect(result.extraCacheRead).toBe(110_000)
    expect(result.promptDelta).toBe(60_000)
    expect(result.netSavedTokens).toBe(60_000 - (120_000 + 500))
    expect(result.extraCost).toBeCloseTo((10_000 * 1 + 110_000 * 0.1 + 500 * 4) / 1_000_000, 10)
    expect(result.netSavedCost).not.toBeNull()
  })
})

describe('decision anchor, cache summary, and detail/stats analysis', () => {
  it('round-trips optional protectedTokens and decision through parseCompressRecord', () => {
    const withDecision = makeCompressRecord({
      protectedTokens: 9_876,
      decision: { turn: 3, anchorEntryId: 'a2' },
    })
    const parsed = parseCompressRecord(withDecision)
    expect(parsed?.protectedTokens).toBe(9_876)
    expect(parsed?.decision).toEqual({ turn: 3, anchorEntryId: 'a2' })

    const explicitNull = parseCompressRecord(makeCompressRecord({ decision: { turn: 1, anchorEntryId: null } }))
    expect(explicitNull?.decision).toEqual({ turn: 1, anchorEntryId: null })

    const legacy = makeCompressRecord()
    delete legacy.protectedTokens
    delete legacy.decision
    expect(parseCompressRecord(legacy)?.protectedTokens).toBeUndefined()
    expect(parseCompressRecord(legacy)?.decision).toBeUndefined()
  })

  it('does not borrow an older compress_context request when decision.anchorEntryId is null', () => {
    const branch: SessionEntry[] = [
      makeAssistantEntry('a1', 120_000, 300, 'compress_context'),
      makeCompressEntry('c1', makeCompressRecord({
        decision: { turn: 2, anchorEntryId: null },
        tokensBefore: 90_000,
        tokensAfter: 60_000,
      })),
      makeAssistantEntry('a2', 60_000, 100),
    ]
    const analysis = analyzeSessionAcc(branch, () => 200_000)
    expect(analysis.rows[0]?.promptDropTokens).toBeNull()
  })

  it('computes cache hit rates (overall / steady / first) and formats stats and detail reports', () => {
    const branch: SessionEntry[] = [
      makePricedAssistant('a1', 10_000, 110_000, 500, 'compress_context'),
      makeCompressEntry('c1', makeCompressRecord({
        decision: { turn: 2, anchorEntryId: 'a1' },
        depth: 1,
        tokensBefore: 120_000,
        tokensAfter: 60_000,
      })),
      makePricedAssistant('a2', 20_000, 40_000, 100),
      makePricedAssistant('a3', 5_000, 75_000, 100),
      makePricedAssistant('a4', 5_000, 95_000, 100),
    ]
    const analysis = analyzeSessionAcc(branch, () => 200_000)
    const row = analysis.rows[0]!
    expect(row.promptDropTokens).toBe(60_000)
    expect(row.extraInput).toBe(10_000)
    expect(row.extraOutput).toBe(500)
    expect(row.extraCacheRead).toBe(110_000)
    expect(row.callCost).not.toBeNull()
    expect(analysis.summary.totalNetSavedCost).not.toBeNull()

    // 总体：read = 110+40+75+95 = 320K, prompt = 120+60+80+100 = 360K
    expect(analysis.summary.cache.prompt).toBe(360_000)
    expect(analysis.summary.cache.read).toBe(320_000)
    // 压缩首轮：仅 a2 (input 20K, read 40K, prompt 60K)
    expect(analysis.summary.cache.firstCount).toBe(1)
    expect(analysis.summary.cache.firstInput).toBe(20_000)
    expect(analysis.summary.cache.first).toBeCloseTo(40_000 / 60_000, 6)
    // 稳态：a3 + a4 (read 170K, prompt 180K)
    expect(analysis.summary.cache.steadyPrompt).toBe(180_000)
    expect(analysis.summary.cache.steady).toBeCloseTo(170_000 / 180_000, 6)

    const detail = formatDetailReport(analysis.rows, analysis.summary)
    expect(detail).toContain('ACC 运行详情（共 1 次')
    expect(detail).toContain('保护=12,000')
    expect(detail).toContain('实测降=60,000')
    expect(detail).toContain('费用=$')
    expect(detail).toContain('缓存命中率：整体')

    const stats = formatStatsReport(analysis.summary)
    expect(stats).toContain('基线净节省 token：')
    expect(stats).toContain('估算净节省成本：')
    expect(stats).toContain('缓存命中率：整体')
    expect(stats).toContain('保护区 token：平均 12,000')

    expect(formatDetailReport([], summarizeRecords([]))).toContain('暂无压缩记录')
  })

  it('returns null netSavedCost when any participating request lacks pricing', () => {
    const branch: SessionEntry[] = [
      makePricedAssistant('a1', 10_000, 110_000, 500, 'compress_context'),
      makeCompressEntry('c1', makeCompressRecord({ decision: { turn: 2, anchorEntryId: 'a1' } })),
      makeAssistantEntry('a2', 60_000, 100),
    ]
    const analysis = analyzeSessionAcc(branch, () => 200_000)
    expect(analysis.summary.totalNetSavedCost).toBeNull()
  })
})

describe('four-layer context awareness notices', () => {
  it('sends first check in L2, throttles repeats, escalates on high risk, and refreshes neutral reading on 5% delta', () => {
    const sid = 'four-layer-notice-test'
    resetRuntime(sid)
    const runtime = runtimeOf(sid)
    const params: AccRuntimeParams = {
      ...ACC_DEFAULT_PARAMS,
      l1: 100_000,
      l2: 200_000,
      l3: 400_000,
      thinkingMode: 'independent',
    }
    const makeSnap = (total: number, tier: 'none' | 'L1' | 'L2' | 'L3', compressible = true): AccSnapshot => ({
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
      usageTokens: total,
      opportunityTokens: total,
      compressible,
      hasPriorHistory: false,
      plan: { tier, method: tier === 'L3' ? 'strong' : 'normal', pendingStrong: false },
      manifest: { text: '', numbers: [], exempt: 0 },
      projected: total,
      pricing: createPricing(),
      provider: 'anthropic',
      model: 'claude-sonnet-4',
    })

    // 首次进入 L2 且可压缩：发首次 [compression check]
    const first = decideNotices(makeSnap(300_000, 'L2'), runtime)
    expect(first).toHaveLength(1)
    expect(first[0]).toContain('[compression check]')
    expect(runtime.inL2Cycle).toBe(true)
    expect(runtime.l2FirstAwakened).toBe(true)

    // 同一步小幅波动：静默
    runtime.completedSteps += 1
    expect(decideNotices(makeSnap(305_000, 'L2'), runtime)).toEqual([])

    // 增量达到 5%（20K）：发中性读数 [context: ...]
    runtime.completedSteps += 1
    const reading = decideNotices(makeSnap(325_000, 'L2'), runtime)
    expect(reading).toEqual(['[context: 325K/400K]'])

    // 余量 ≤5%（385K / 400K）：发高风险 [context pressure]
    runtime.completedSteps += 1
    const pressure = decideNotices(makeSnap(385_000, 'L2'), runtime)
    expect(pressure).toHaveLength(1)
    expect(pressure[0]).toContain('[context pressure]')

    // 冷却期内再次达到余量 ≤5%：不再刷高风险预警
    runtime.completedSteps += 1
    expect(decideNotices(makeSnap(386_000, 'L2'), runtime)).toEqual([])

    // 回落到 L1 退出 L2 周期
    runtime.completedSteps += 1
    decideNotices(makeSnap(150_000, 'L1'), runtime)
    expect(runtime.inL2Cycle).toBe(false)
    expect(runtime.l2FirstAwakened).toBe(false)
    resetRuntime(sid)
  })
})
