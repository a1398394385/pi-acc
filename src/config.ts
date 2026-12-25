/**
 * ACC 配置定义、JSON 文件加载、边界校验与窗口参数合成。
 * 零外部依赖；非法配置直接抛出带路径与字段名的 Error。
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  ACC_DEFAULT_PARAMS,
  ACC_DEFAULT_PERCENT_PARAMS,
  ACC_DEFAULT_REFERENCE_WINDOW_CAP,
  ACC_MANIFEST_RENDER_BUDGET_MIN,
  effectiveReferenceWindow,
  tokenBudget,
  type AccParams,
  type TokenUnit,
} from './plan.ts'

/** ACC 扩展配置；所有字段均可省略，由 `resolveConfig` 填入默认值。 */
export interface AccConfig {
  /**
   * `independent` 单独折叠 thinking 块；`with-tools` 将 thinking 保留到同条 assistant
   * 消息的工具对一并折叠，兼容拒绝孤立 thinking 块的服务商。
   */
  thinkingMode?: 'independent' | 'with-tools'
  l1?: number
  l1Unit?: TokenUnit
  l2?: number
  l2Unit?: TokenUnit
  l3?: number
  l3Unit?: TokenUnit
  target?: number
  targetUnit?: TokenUnit
  minCompress?: number
  minCompressUnit?: TokenUnit
  summaryBudgetMax?: number
  summaryBudgetMaxUnit?: TokenUnit
  /** 每轮 `context_status` 清单的渲染 token 预算；低于 1024 会被钳到 1024。 */
  manifestRenderBudget?: number
  summaryDivisor?: number
  tailTurns?: number
  tailTokens?: number
  tailTokensUnit?: TokenUnit
  tailUserMessages?: number
  /** 计算百分比档位时的参考窗口上限（千 token）；0 表示不限，默认 0。 */
  referenceWindowCap?: number
  zoneLimitRatio?: number
  zoneLimitUnit?: TokenUnit
  /** 是否拦截手动压缩命令走 ACC；默认 `true`。 */
  interceptManual?: boolean
  /** 是否启用 ACC 扩展；默认 `true`。 */
  enabled?: boolean
}

/** 校验并补齐默认值后的不可变配置；token 类字段按各自单位保存，换算延后到窗口可知时。 */
export interface ResolvedConfig {
  readonly thinkingMode: 'independent' | 'with-tools'
  readonly lines: Readonly<Pick<AccParams, 'l1' | 'l2' | 'l3'>>
  readonly l1Unit: TokenUnit
  readonly l2Unit: TokenUnit
  readonly l3Unit: TokenUnit
  readonly target: number
  readonly targetUnit: TokenUnit
  readonly minCompress: number
  readonly minCompressUnit: TokenUnit
  readonly summaryBudgetMax: number
  readonly summaryBudgetMaxUnit: TokenUnit
  readonly manifestRenderBudget: number
  readonly summaryDivisor: number
  readonly tailTurns: number
  readonly tailTokens: number
  readonly tailTokensUnit: TokenUnit
  readonly tailUserMessages: number
  readonly referenceWindowCap: number
  readonly zoneLimitRatio: number
  readonly zoneLimitUnit: TokenUnit
  readonly interceptManual: boolean
  readonly enabled: boolean
}

/** 档位判定使用的完整参数：档位参数加上 thinking 块的压缩方式。 */
export type AccRuntimeParams = AccParams & Pick<ResolvedConfig, 'thinkingMode'>

const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  'thinkingMode',
  'l1',
  'l1Unit',
  'l2',
  'l2Unit',
  'l3',
  'l3Unit',
  'target',
  'targetUnit',
  'minCompress',
  'minCompressUnit',
  'summaryBudgetMax',
  'summaryBudgetMaxUnit',
  'manifestRenderBudget',
  'summaryDivisor',
  'tailTurns',
  'tailTokens',
  'tailTokensUnit',
  'tailUserMessages',
  'referenceWindowCap',
  'zoneLimitRatio',
  'zoneLimitUnit',
  'interceptManual',
  'enabled',
])

const UNIT_KEYS: ReadonlySet<string> = new Set([
  'l1Unit',
  'l2Unit',
  'l3Unit',
  'targetUnit',
  'minCompressUnit',
  'summaryBudgetMaxUnit',
  'tailTokensUnit',
  'zoneLimitUnit',
])

const NON_NEGATIVE_INT_KEYS: ReadonlySet<string> = new Set([
  'l1',
  'l2',
  'l3',
  'target',
  'minCompress',
  'manifestRenderBudget',
  'tailTurns',
  'tailTokens',
  'tailUserMessages',
  'referenceWindowCap',
])

const POSITIVE_INT_KEYS: ReadonlySet<string> = new Set(['summaryBudgetMax', 'summaryDivisor'])

const BOOLEAN_KEYS: ReadonlySet<string> = new Set(['interceptManual', 'enabled'])

const MAX_CONFIG_INT = 1_000_000_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateConfigObject(raw: unknown, source: string): AccConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid ACC config in ${source}: expected a JSON object`)
  }
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Invalid ACC config in ${source}: unknown field "${key}"`)
    }
    if (value === undefined) continue
    if (key === 'thinkingMode') {
      if (value !== 'independent' && value !== 'with-tools') {
        throw new Error(`Invalid ACC config in ${source}: "thinkingMode" must be "independent" or "with-tools"`)
      }
    } else if (UNIT_KEYS.has(key)) {
      if (value !== 'fixed' && value !== 'percent') {
        throw new Error(`Invalid ACC config in ${source}: "${key}" must be "fixed" or "percent"`)
      }
    } else if (NON_NEGATIVE_INT_KEYS.has(key)) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_CONFIG_INT) {
        throw new Error(
          `Invalid ACC config in ${source}: "${key}" must be a safe non-negative integer <= ${MAX_CONFIG_INT}`,
        )
      }
    } else if (POSITIVE_INT_KEYS.has(key)) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_CONFIG_INT) {
        throw new Error(
          `Invalid ACC config in ${source}: "${key}" must be a safe positive integer <= ${MAX_CONFIG_INT}`,
        )
      }
    } else if (key === 'zoneLimitRatio') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_CONFIG_INT) {
        throw new Error(
          `Invalid ACC config in ${source}: "zoneLimitRatio" must be a finite number in [0, ${MAX_CONFIG_INT}]`,
        )
      }
    } else if (BOOLEAN_KEYS.has(key)) {
      if (typeof value !== 'boolean') {
        throw new Error(`Invalid ACC config in ${source}: "${key}" must be a boolean`)
      }
    }
    result[key] = value
  }
  return result as AccConfig
}

function readConfigFile(filePath: string): AccConfig | undefined {
  let content: string
  try {
    content = readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      return undefined
    }
    throw new Error(`Failed to read ACC config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch (err) {
    throw new Error(`Failed to parse ACC config file ${filePath}: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    })
  }
  return validateConfigObject(parsed, filePath)
}

function mergeDefined(base: AccConfig, patch: AccConfig | undefined): AccConfig {
  if (!patch) return base
  const merged: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) merged[key] = value
  }
  return merged as AccConfig
}

/**
 * 合并默认值；档位顺序留给 `paramsFor` 按窗口夹紧，允许乱序输入。
 */
export function resolveConfig(config: AccConfig = {}): ResolvedConfig {
  const defaults = ACC_DEFAULT_PERCENT_PARAMS
  const lines = {
    l1: config.l1 ?? defaults.l1,
    l2: config.l2 ?? defaults.l2,
    l3: config.l3 ?? defaults.l3,
  }
  return Object.freeze({
    thinkingMode: config.thinkingMode ?? 'independent',
    lines: Object.freeze(lines),
    l1Unit: config.l1Unit ?? 'percent',
    l2Unit: config.l2Unit ?? 'percent',
    l3Unit: config.l3Unit ?? 'percent',
    target: config.target ?? defaults.target,
    targetUnit: config.targetUnit ?? 'percent',
    minCompress: config.minCompress ?? defaults.minCompress,
    minCompressUnit: config.minCompressUnit ?? 'percent',
    summaryBudgetMax: config.summaryBudgetMax ?? defaults.summaryBudgetMax,
    summaryBudgetMaxUnit: config.summaryBudgetMaxUnit ?? 'percent',
    manifestRenderBudget: Math.max(
      ACC_MANIFEST_RENDER_BUDGET_MIN,
      config.manifestRenderBudget ?? defaults.manifestRenderBudget,
    ),
    summaryDivisor: config.summaryDivisor ?? ACC_DEFAULT_PARAMS.summaryDivisor,
    tailTurns: config.tailTurns ?? ACC_DEFAULT_PARAMS.tailTurns,
    tailTokens: config.tailTokens ?? defaults.tailTokens,
    tailTokensUnit: config.tailTokensUnit ?? 'percent',
    tailUserMessages: config.tailUserMessages ?? ACC_DEFAULT_PARAMS.tailUserMessages,
    referenceWindowCap: config.referenceWindowCap ?? ACC_DEFAULT_REFERENCE_WINDOW_CAP,
    zoneLimitRatio: config.zoneLimitRatio ?? defaults.zoneLimitRatio,
    zoneLimitUnit: config.zoneLimitUnit ?? defaults.zoneLimitUnit,
    interceptManual: config.interceptManual ?? true,
    enabled: config.enabled ?? true,
  })
}

function assertFiniteBudget(name: string, value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid ACC config: "${name}" resolved to a non-finite token budget`)
  }
  return value
}

/**
 * 把已解析配置与当前模型的上下文窗口合成为档位判定参数。
 */
export function paramsFor(config: ResolvedConfig, contextWindow: number | undefined): AccRuntimeParams {
  const usable = contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
  const refWindow = effectiveReferenceWindow(contextWindow, config.referenceWindowCap)
  const rawL3 = assertFiniteBudget(
    'l3',
    tokenBudget(config.lines.l3, config.l3Unit, refWindow, ACC_DEFAULT_PARAMS.l3),
  )
  const rawL2 = assertFiniteBudget(
    'l2',
    tokenBudget(config.lines.l2, config.l2Unit, refWindow, ACC_DEFAULT_PARAMS.l2),
  )
  const rawL1 = assertFiniteBudget(
    'l1',
    tokenBudget(config.lines.l1, config.l1Unit, refWindow, ACC_DEFAULT_PARAMS.l1),
  )
  // l3 的 80% 安全护栏必须看模型真实窗口，避免参考窗口封顶掩盖小窗或大窗的真实容量上限。
  const l3 = Math.min(rawL3, usable ? Math.floor(contextWindow * 0.8) : Number.POSITIVE_INFINITY)
  const l2 = Math.min(rawL2, l3)
  const l1 = Math.min(rawL1, l2)
  return {
    ...config,
    l1,
    l2,
    l3,
    target: assertFiniteBudget(
      'target',
      tokenBudget(config.target, config.targetUnit, refWindow, ACC_DEFAULT_PARAMS.target),
    ),
    minCompress: assertFiniteBudget(
      'minCompress',
      tokenBudget(config.minCompress, config.minCompressUnit, refWindow, ACC_DEFAULT_PARAMS.minCompress),
    ),
    summaryBudgetMax: assertFiniteBudget(
      'summaryBudgetMax',
      tokenBudget(
        config.summaryBudgetMax,
        config.summaryBudgetMaxUnit,
        refWindow,
        ACC_DEFAULT_PARAMS.summaryBudgetMax,
      ),
    ),
    tailTokens: assertFiniteBudget(
      'tailTokens',
      tokenBudget(config.tailTokens, config.tailTokensUnit, refWindow, ACC_DEFAULT_PARAMS.tailTokens),
    ),
  }
}

/**
 * 按 defaults -> `~/.pi/agent/pi-acc.json` -> （仅 `projectTrusted` 为 true）`<cwd>/.pi/pi-acc.json`
 * -> `overrides` 顺序加载并校验 ACC 配置。文件不存在（ENOENT）时跳过，其他错误直接抛出。
 */
export function loadAccConfig(cwd: string, projectTrusted: boolean, overrides?: AccConfig): ResolvedConfig {
  const globalPath = join(homedir(), '.pi', 'agent', 'pi-acc.json')
  let merged = mergeDefined({}, readConfigFile(globalPath))
  if (projectTrusted) {
    const projectPath = join(cwd, '.pi', 'pi-acc.json')
    merged = mergeDefined(merged, readConfigFile(projectPath))
  }
  if (overrides !== undefined) {
    merged = mergeDefined(merged, validateConfigObject(overrides, 'overrides'))
  }
  return resolveConfig(merged)
}
