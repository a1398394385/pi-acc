import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadAccConfig, paramsFor, resolveConfig } from '../src/config.ts'
import {
  FORCED_COMPRESSION_INSTRUCTION,
  PENDING_STRONG_NOTE,
  STRONG_ZONE_INSTRUCTION,
  TIER_INSTRUCTIONS,
  formatContextTokens,
  renderContextReading,
  renderEphemeral,
  renderFirstCheckNotice,
  renderPeriodicCheckNotice,
  renderPressureNotice,
  renderStatus,
  renderStatusHeader,
  type AccStatusFields,
} from '../src/hint.ts'
import {
  ACC_DEFAULT_PARAMS,
  ACC_DEFAULT_PERCENT_PARAMS,
  ACC_DEFAULT_REFERENCE_WINDOW_CAP,
  ACC_MANIFEST_RENDER_BUDGET_MIN,
  computeRoundPlan,
  computeSummaryBudget,
  computeTier,
  effectiveReferenceWindow,
  tokenBudget,
  zoneLimitTokens,
} from '../src/plan.ts'
import { formatStatsReport, summarizeRecords } from '../src/stats.ts'
import type { AccCompressRecord } from '../src/types.ts'

const p = paramsFor(resolveConfig({}), undefined)

function fields(rest: Partial<AccStatusFields> = {}): AccStatusFields {
  return {
    tier: 'L1',
    method: 'normal',
    pendingStrong: false,
    zoneTokens: 100,
    activeTokens: 900,
    projectedTokens: 300,
    activeBlocks: 4,
    exemptBlocks: 0,
    manifestText: 'b1 | 50 | 2t | intent',
    ...rest,
  }
}

function record(rest: Partial<AccCompressRecord> = {}): AccCompressRecord {
  return {
    hostEntryId: 'e1',
    voidedIds: [],
    stubbedIds: [],
    rewrites: [],
    compressedBlockIds: ['e1', 'e2'],
    keepEntryIds: [],
    method: 'normal',
    forced: false,
    degradedAppend: false,
    depth: 1,
    tokensBefore: 10_000,
    tokensAfter: 3_000,
    summaryTokens: 800,
    supersedes: [],
    writeCount: 2,
    timestamp: 1_700_000_000_000,
    ...rest,
  }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-acc-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('computeTier', () => {
  it('keeps every boundary strictly greater', () => {
    expect(computeTier(0, p)).toBe('none')
    expect(computeTier(p.l1, p)).toBe('none')
    expect(computeTier(p.l1 + 1, p)).toBe('L1')
    expect(computeTier(p.l2, p)).toBe('L1')
    expect(computeTier(p.l2 + 1, p)).toBe('L2')
    expect(computeTier(p.l3, p)).toBe('L2')
    expect(computeTier(p.l3 + 1, p)).toBe('L3')
  })
})

describe('effectiveReferenceWindow', () => {
  it('caps only windows larger than a positive cap and passes through otherwise', () => {
    expect(effectiveReferenceWindow(undefined, 200)).toBeUndefined()
    expect(effectiveReferenceWindow(0, 200)).toBeUndefined()
    expect(effectiveReferenceWindow(1_000_000, 0)).toBe(1_000_000)
    expect(effectiveReferenceWindow(128_000, 200)).toBe(128_000)
    expect(effectiveReferenceWindow(1_000_000, 200)).toBe(200_000)
  })
})

describe('computeRoundPlan', () => {
  it('maps the seven decision rows', () => {
    const over = { tokens: 50_000, limitTokens: 20_000 }
    const under = { tokens: 20_000, limitTokens: 50_000 }
    expect(computeRoundPlan(p.l1, p)).toEqual({ tier: 'none', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l1 + 1, p)).toEqual({ tier: 'L1', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l1 + 1, p, under)).toEqual({ tier: 'L1', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l1 + 1, p, over)).toEqual({ tier: 'L1', method: 'strong', pendingStrong: true })
    expect(computeRoundPlan(p.l2 + 1, p, over)).toEqual({ tier: 'L2', method: 'strong', pendingStrong: true })
    expect(computeRoundPlan(p.l2 + 1, p, under)).toEqual({ tier: 'L2', method: 'normal', pendingStrong: false })
    expect(computeRoundPlan(p.l3 + 1, p)).toEqual({ tier: 'L3', method: 'strong', pendingStrong: false })
  })

  it('never flags a pending strong without a positive zone limit', () => {
    expect(computeRoundPlan(p.l3 + 1, p, { tokens: 900_000, limitTokens: 0 }).pendingStrong).toBe(false)
    expect(computeRoundPlan(p.l1 + 1, p, { tokens: 900_000, limitTokens: 0 }).method).toBe('normal')
    expect(computeRoundPlan(p.l1 + 1, p, { tokens: 20_000, limitTokens: 20_000 }).pendingStrong).toBe(false)
  })
})

describe('computeSummaryBudget', () => {
  it('divides the folded base and caps it', () => {
    expect(computeSummaryBudget(6_000, 0, p)).toBe(2_000)
    expect(computeSummaryBudget(6_002, 0, p)).toBe(2_000)
    expect(computeSummaryBudget(0, 0, p)).toBe(0)
    expect(computeSummaryBudget(30_000, 0, p)).toBe(8_000)
  })

  it('counts merged old summaries as part of a strong reset base', () => {
    expect(computeSummaryBudget(0, 12_000, p)).toBe(4_000)
    expect(computeSummaryBudget(6_000, 6_000, p)).toBe(4_000)
  })
})

describe('zoneLimitTokens', () => {
  it('derives the zone limit from the window and respects fixed units', () => {
    expect(zoneLimitTokens(100_001, p)).toBe(35_000)
    expect(zoneLimitTokens(undefined, p)).toBe(0)
    expect(zoneLimitTokens(Number.NaN, p)).toBe(0)
    expect(zoneLimitTokens(100_001, { ...p, zoneLimitUnit: 'fixed', zoneLimitRatio: 35 })).toBe(35_000)
    expect(zoneLimitTokens(undefined, { ...p, zoneLimitUnit: 'fixed', zoneLimitRatio: 35 })).toBe(35_000)
  })
})

describe('tokenBudget', () => {
  it('reads fixed values as thousands of tokens and converts percentages against the window', () => {
    expect(tokenBudget(10, 'fixed', 1_000, 100)).toBe(10_000)
    expect(tokenBudget(10, 'fixed', undefined, 100)).toBe(10_000)
    expect(tokenBudget(10, 'percent', 1_000, 100)).toBe(100)
    expect(tokenBudget(15, 'percent', 128_000, 150)).toBe(19_200)
  })

  it('falls back to the fixed default when the window is unusable', () => {
    for (const window of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(tokenBudget(10, 'percent', window, 100)).toBe(100_000)
    }
  })
})

describe('resolveConfig and paramsFor', () => {
  it('resolves built-in defaults and enables manual interception by default', () => {
    const resolved = resolveConfig()
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(resolved).toMatchObject({
      thinkingMode: 'independent',
      lines: { l1: 25, l2: 50, l3: 80 },
      target: ACC_DEFAULT_PERCENT_PARAMS.target,
      minCompress: ACC_DEFAULT_PERCENT_PARAMS.minCompress,
      summaryBudgetMax: ACC_DEFAULT_PERCENT_PARAMS.summaryBudgetMax,
      manifestRenderBudget: 12_000,
      summaryDivisor: ACC_DEFAULT_PARAMS.summaryDivisor,
      tailTurns: ACC_DEFAULT_PARAMS.tailTurns,
      tailTokens: ACC_DEFAULT_PERCENT_PARAMS.tailTokens,
      tailUserMessages: ACC_DEFAULT_PARAMS.tailUserMessages,
      referenceWindowCap: ACC_DEFAULT_REFERENCE_WINDOW_CAP,
      zoneLimitRatio: ACC_DEFAULT_PERCENT_PARAMS.zoneLimitRatio,
      zoneLimitUnit: 'percent',
      interceptManual: true,
      enabled: true,
    })
  })

  it('clamps manifestRenderBudget to its hard floor', () => {
    expect(resolveConfig({ manifestRenderBudget: 0 }).manifestRenderBudget).toBe(ACC_MANIFEST_RENDER_BUDGET_MIN)
    expect(resolveConfig({ manifestRenderBudget: 2_000 }).manifestRenderBudget).toBe(2_000)
  })

  it('caps L3 at 80% of the live window and keeps lower lines ordered', () => {
    expect(paramsFor(resolveConfig({ l1: 70, l2: 85, l3: 90 }), 1_000)).toMatchObject({
      l1: 700,
      l2: 800,
      l3: 800,
    })
    expect(paramsFor(resolveConfig({ l1: 300, l2: 200, l3: 100 }), 1_000)).toMatchObject({
      l1: 800,
      l2: 800,
      l3: 800,
    })
    expect(paramsFor(resolveConfig({}), undefined)).toMatchObject({
      l1: 200_000,
      l2: 400_000,
      l3: 600_000,
    })
    expect(paramsFor(resolveConfig({ referenceWindowCap: 200 }), 1_000_000)).toMatchObject({
      l1: 50_000,
      l2: 100_000,
      l3: 160_000,
    })
  })
})

describe('loadAccConfig', () => {
  it('merges defaults, global config, trusted project config, and overrides in order', () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    vi.stubEnv('HOME', home)

    const globalDir = join(home, '.pi', 'agent')
    mkdirSync(globalDir, { recursive: true })
    writeFileSync(
      join(globalDir, 'pi-acc.json'),
      JSON.stringify({ l1: 30, l2: 55, interceptManual: false, tailTurns: 6 }),
      'utf8',
    )

    const projectDir = join(cwd, '.pi')
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(
      join(projectDir, 'pi-acc.json'),
      JSON.stringify({ l2: 60, thinkingMode: 'with-tools', enabled: false }),
      'utf8',
    )

    const untrusted = loadAccConfig(cwd, false)
    expect(untrusted).toMatchObject({
      lines: { l1: 30, l2: 55, l3: 80 },
      thinkingMode: 'independent',
      interceptManual: false,
      tailTurns: 6,
      enabled: true,
    })

    const trusted = loadAccConfig(cwd, true, { l1: undefined, tailTurns: 2 })
    expect(trusted).toMatchObject({
      lines: { l1: 30, l2: 60, l3: 80 },
      thinkingMode: 'with-tools',
      interceptManual: false,
      tailTurns: 2,
      enabled: false,
    })
  })

  it('skips missing config files cleanly', () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    vi.stubEnv('HOME', home)

    expect(loadAccConfig(cwd, true)).toEqual(resolveConfig())
  })

  it('throws readable errors with file path on invalid JSON, unknown keys, or out-of-range values', () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    vi.stubEnv('HOME', home)

    const projectDir = join(cwd, '.pi')
    mkdirSync(projectDir, { recursive: true })
    const projectPath = join(projectDir, 'pi-acc.json')

    writeFileSync(projectPath, '{not json', 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(projectPath)
    expect(() => loadAccConfig(cwd, false)).not.toThrow()

    writeFileSync(projectPath, JSON.stringify({ unknownField: 1 }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/unknown field "unknownField"/)

    writeFileSync(projectPath, JSON.stringify({ summaryDivisor: 0 }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/summaryDivisor/)

    writeFileSync(projectPath, JSON.stringify({ l1Unit: 'tokens' }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/l1Unit/)

    writeFileSync(projectPath, JSON.stringify({ enabled: 'yes' }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/enabled/)

    writeFileSync(projectPath, JSON.stringify({ target: 1e308 }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/target/)

    writeFileSync(projectPath, JSON.stringify({ target: 1e308, targetUnit: 'fixed' }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/target/)

    writeFileSync(projectPath, JSON.stringify({ zoneLimitRatio: 1e308 }), 'utf8')
    expect(() => loadAccConfig(cwd, true)).toThrow(/zoneLimitRatio/)

    expect(() => paramsFor(resolveConfig({ target: 1e308 }), 100_000)).toThrow(/target/)
  })
})

describe('hint rendering', () => {
  const ROW = '[compress-hint] tier=L1 compress=normal zone=100 tokens active=900 tokens projected=300 tokens activeBlocks=4 exemptBlocks=0'
  const STATUS_ROW = '[context-status] tier=L1 compress=normal zone=100 tokens active=900 tokens projected=300 tokens activeBlocks=4 exemptBlocks=0'
  const BUDGET_LINE = 'Summary budget: at most min((compressed + merged old summaries) / 3, 8000) tokens (hard cap 8000 tokens).'
  const POINTER = "Compression manifest: call the context_status tool to list this round's candidate blocks (short ids)."
  const SUPPLIED_POINTER = 'Compression manifest: use the manifest supplied in the next message directly — do not call context_status again.'

  it('formats neutral context readings and L2/pressure notices', () => {
    expect(formatContextTokens(0)).toBe('0')
    expect(formatContextTokens(999)).toBe('999')
    expect(formatContextTokens(1_500)).toBe('2K')
    expect(renderContextReading(120_400, 160_000)).toBe('[context: 120K/160K]')
    expect(renderFirstCheckNotice(120_000, 160_000)).toContain('[compression check]')
    expect(renderPeriodicCheckNotice(120_000, 160_000)).toContain('[compression check]')
    expect(renderPressureNotice(155_000, 160_000)).toContain('[context pressure]')
  })

  it('renders ephemeral hints for normal, none, strong, pending-strong, L3, and forced rounds', () => {
    expect(renderEphemeral(fields(), p)).toBe([ROW, TIER_INSTRUCTIONS.L1(p), BUDGET_LINE, POINTER].join('\n'))
    expect(renderEphemeral(fields({ tier: 'none' }), p)).toBe([
      '[compress-hint] tier=none compress=normal zone=100 tokens active=900 tokens projected=300 tokens activeBlocks=4 exemptBlocks=0',
      POINTER,
    ].join('\n'))
    expect(renderEphemeral(fields({ method: 'strong' }), p)).toContain(STRONG_ZONE_INSTRUCTION)
    expect(renderEphemeral(fields({ pendingStrong: true }), p)).toContain(PENDING_STRONG_NOTE)
    expect(renderEphemeral(fields({ tier: 'L3', method: 'strong' }), p, false, { usedTokens: 165_000, budgetTokens: 160_000 })).toBe([
      '[context: 165K/160K]',
      '[compress-hint] tier=L3 compress=strong zone=100 tokens active=900 tokens projected=300 tokens activeBlocks=4 exemptBlocks=0',
      TIER_INSTRUCTIONS.L3(p),
      STRONG_ZONE_INSTRUCTION,
      BUDGET_LINE,
      SUPPLIED_POINTER,
    ].join('\n'))
    expect(renderEphemeral(fields(), p, true)).toBe([
      '[compress-hint] tier=L1 compress=strong zone=100 tokens active=900 tokens projected=300 tokens activeBlocks=4 exemptBlocks=0',
      FORCED_COMPRESSION_INSTRUCTION,
      STRONG_ZONE_INSTRUCTION,
      BUDGET_LINE,
      SUPPLIED_POINTER,
    ].join('\n'))
  })

  it('renders status header and dashboard with manifest preamble', () => {
    expect(renderStatusHeader(fields(), p)).toBe([
      STATUS_ROW,
      TIER_INSTRUCTIONS.L1(p),
      BUDGET_LINE,
      'Current compression manifest (largest first; bN | tokens | age in user turns, 0t=current | preview). compress_context folds exactly the UNKEPT blocks of this list — keep ids must come from it, and one successful compress consumes it; call context_status again for the next round:',
    ].join('\n'))
    expect(renderStatus(fields(), p, true)).toBe([
      '[context-status] tier=L1 compress=strong zone=100 tokens active=900 tokens projected=300 tokens activeBlocks=4 exemptBlocks=0',
      FORCED_COMPRESSION_INSTRUCTION,
      STRONG_ZONE_INSTRUCTION,
      BUDGET_LINE,
      'Current compression manifest (largest first; bN | tokens | age in user turns, 0t=current | preview). compress_context folds exactly the UNKEPT blocks of this list — keep ids must come from it, and one successful compress consumes it. Compress from this list now:',
      'b1 | 50 | 2t | intent',
    ].join('\n'))
  })
})

describe('summarizeRecords and formatStatsReport', () => {
  it('handles empty record lists', () => {
    const empty = summarizeRecords([])
    expect(empty).toMatchObject({
      totalCompressions: 0,
      strongCompressions: 0,
      forcedCompressions: 0,
      degradedAppends: 0,
      totalSavedTokens: 0,
      totalNetSavedTokens: 0,
      totalAvoidedTokens: 0,
      counterfactualCompactions: 0,
      totalCompressedBlocks: 0,
      totalSummaryTokens: 0,
      averageSummaryTokens: 0,
      totalProtectedTokens: 0,
      averageProtectedTokens: 0,
      totalNetSavedCost: null,
      totalAccExtraCost: null,
      latestDepth: 0,
    })
    expect(formatStatsReport(empty)).toBe('ACC 统计：暂无压缩记录。')
  })

  it('aggregates counts, net token savings, averages, and latest depth', () => {
    const summary = summarizeRecords([
      record({ depth: 1, tokensBefore: 10_000, tokensAfter: 4_000, summaryTokens: 700, compressedBlockIds: ['a', 'b'] }),
      record({
        depth: 2,
        method: 'strong',
        forced: true,
        degradedAppend: true,
        tokensBefore: 12_000,
        tokensAfter: 5_000,
        summaryTokens: 1_000,
        compressedBlockIds: ['c', 'd', 'e'],
      }),
    ])
    expect(summary).toMatchObject({
      totalCompressions: 2,
      strongCompressions: 1,
      forcedCompressions: 1,
      degradedAppends: 1,
      totalSavedTokens: 13_000,
      totalNetSavedTokens: 13_000,
      totalAvoidedTokens: 0,
      counterfactualCompactions: 0,
      totalCompressedBlocks: 5,
      totalSummaryTokens: 1_700,
      averageSummaryTokens: 850,
      totalProtectedTokens: 0,
      averageProtectedTokens: 0,
      totalNetSavedCost: null,
      totalAccExtraCost: null,
      latestDepth: 2,
    })
    const report = formatStatsReport(summary)
    expect(report).toContain('当前深度 2')
    expect(report).toContain('压缩次数：2（强力 1，强制 1，降级追加 1）')
    expect(report).toContain('基线净节省 token：+13,000')
  })
})
