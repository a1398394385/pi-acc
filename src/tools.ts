/**
 * ACC 面向模型的两个工具：`context_status` 获取当轮清单，`compress_context` 校验并暂存两阶段压缩计划。
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import {
  defineTool,
  type AgentToolResult,
  type ExtensionContext,
  type ExtensionToolContext,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ResolvedConfig } from './config.ts'
import { AccCompactionError } from './error.ts'
import { foldBranch } from './fold.ts'
import { currentRoute, type ModelRoute } from './measure.ts'
import { compressContext, runtimeOf, statusText, takeSnapshot, type AccRuntime, type AccSnapshot } from './runtime.ts'
import type { AccFoldState } from './types.ts'

const STATUS_DESCRIPTION
  = `Check the ACC context dashboard and fetch the current compression manifest (context management).

Returns the prompt tier (L1/L2/L3), the compression method allowed this round (normal/strong), active-zone and projected token totals, the standing instruction, and the current round's manifest, largest first (blocks cut by the manifest budget are exempt this round and re-listed next round).

Each manifest line is bN | tokens | age | intent:
- bN: block short id; pass it to compress_context in keep.
- tokens: estimated token count of the block.
- age: number of real user turns since the block; 0t is the current turn. Tool steps and injected hints do not count.
- intent: truncated one-line preview of the block (tool call intent for tool blocks).

Every call returns the latest snapshot and refreshes the round: the manifest it returns is THE compression scope — compress_context keep ids must come from the most recent context_status return, and a successful compress consumes it. Call any time; a good habit is to check after finishing a stage of work and compress what has settled.`

const COMPRESS_DESCRIPTION
  = `Compress old conversation blocks into a summary (context management).

Call this tool alone (never in parallel with other tool calls in the same assistant step).

Use the latest valid, unconsumed manifest — either from context_status or supplied directly with a final notice (L3) / forced round. Pass:
- keep: the bN short ids from that manifest that must stay in the context verbatim (recent/important ones).
- summary: a working-state summary of every listed block NOT kept, structured in three parts:
  1. established findings: conclusions, root causes, exact file paths/values/decisions that later work depends on;
  2. workspace state: files changed so far, tests run and their results, environment facts;
  3. remaining actions: what is still to be done, starting with your concrete next step.
  Unresolved issues recorded in the summary must be consistent with the remaining actions — never state an open problem and then propose to finish (summary self-consistency).

One successful compress consumes the manifest and stages the write plan to be committed at turn_end — call context_status again on a later turn for the next round. Compressed blocks leave the context and are represented by a persistent summary; details folded into a summary are gone from the context, so record what later work depends on (paths, values, decisions) in the summary text itself. The protected tail and blocks outside the manifest are never compressed — do not list them in keep.`

const STATUS_PARAMETERS = Type.Object({})

const COMPRESS_PARAMETERS = Type.Object({
  keep: Type.Array(
    Type.String({ description: 'bN short id from the current context_status manifest.' }),
    { description: 'bN short ids from the current context_status manifest to keep verbatim.' },
  ),
  summary: Type.String({
    description: 'Summary covering every compressed block (not the kept ones).',
  }),
})

/** 工具工厂依赖。 */
export interface AccToolDeps {
  getConfig(): ResolvedConfig
  isActive(ctx: ExtensionContext): boolean
}

interface ToolScope {
  fold: AccFoldState
  runtime: AccRuntime
  snapshot: AccSnapshot
}

/** 优先使用宿主当前激活的物理模型路由；虚拟模型（pi-virtual）或未选择模型时回退到最近 assistant 的真实物理路由。 */
export function effectiveRoute(
  ctx: Pick<ExtensionContext, 'model'>,
  projectedMessages: readonly AgentMessage[],
): ModelRoute {
  if (ctx.model && ctx.model.api !== 'pi-virtual') {
    return { provider: ctx.model.provider, model: ctx.model.id }
  }
  return currentRoute(projectedMessages)
}

/** 解析当前判定使用的上下文窗口；虚拟模型优先取路由到的物理模型窗口。 */
export function effectiveContextWindow(
  ctx: Pick<ExtensionContext, 'model' | 'modelRegistry'>,
  route: ModelRoute,
): number | undefined {
  if (ctx.model && ctx.model.api === 'pi-virtual' && route !== undefined) {
    const physical = ctx.modelRegistry?.find?.(route.provider, route.model)
    if (physical && physical.contextWindow > 0) return physical.contextWindow
  }
  return ctx.model && ctx.model.contextWindow > 0 ? ctx.model.contextWindow : undefined
}

function scopeOf(ctx: ExtensionToolContext, deps: AccToolDeps): ToolScope {
  if (!deps.isActive(ctx)) {
    throw new AccCompactionError('ACC is disabled for this session.', 'ACC_DEGRADED')
  }
  const branchEntries = ctx.sessionManager.getBranch()
  const projectedEntries = ctx.sessionManager.buildSessionProjection().entries
  const fold = foldBranch(branchEntries)
  const runtime = runtimeOf(ctx.sessionManager.getSessionId())
  const route = effectiveRoute(ctx, projectedEntries.flatMap(entry => entry.messages))
  const contextWindow = effectiveContextWindow(ctx, route)
  const snapshot = takeSnapshot(
    branchEntries,
    projectedEntries,
    fold,
    deps.getConfig(),
    runtime.anchor,
    route,
    contextWindow,
    runtime.forced,
  )
  return { fold, runtime, snapshot }
}

function belowActivationLine(snapshot: AccSnapshot, tool: 'context_status' | 'compress_context'): AccCompactionError {
  return new AccCompactionError(
    `Context total is ${snapshot.total} tokens, at or below the L1 activation line ${snapshot.params.l1}; the context is too small to compress — ${tool} returns once the total grows past L1.`,
    'ACC_CONTEXT_TOO_SMALL',
  )
}

function textResult(text: string): AgentToolResult<unknown> {
  return {
    content: [{ type: 'text', text }],
    details: undefined,
  }
}

/**
 * 判定 `compress_context` 是否与同一步的其他工具并发调用。
 * @param toolCallId - 当前调用的 `toolCallId`。
 * @param messages - 当前投影消息列表。
 * @returns 触发并发守卫时的拒绝原因；允许单独执行时返回 `undefined`。
 */
export function concurrentCompressReason(toolCallId: string, messages: readonly AgentMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message === undefined || message.role !== 'assistant') continue
    if (!message.content.some(block => block.type === 'toolCall' && block.id === toolCallId)) continue
    const toolCallCount = message.content.filter(block => block.type === 'toolCall').length
    if (toolCallCount > 1) {
      return 'compress_context must be called alone (not alongside other tool calls in the same assistant step). Retry calling only compress_context.'
    }
    return undefined
  }
  return undefined
}

/** 构造 `context_status` 与 `compress_context` 工具定义。 */
export function createAccTools(deps: AccToolDeps): [ToolDefinition, ToolDefinition] {
  const status = defineTool({
    name: 'context_status',
    label: 'Context Status',
    description: STATUS_DESCRIPTION,
    parameters: STATUS_PARAMETERS,
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const { runtime, snapshot } = scopeOf(ctx, deps)
      if (snapshot.plan.tier === 'none' && !runtime.forced) {
        throw belowActivationLine(snapshot, 'context_status')
      }
      return textResult(statusText(snapshot, runtime, runtime.forced))
    },
  })

  const compress = defineTool({
    name: 'compress_context',
    label: 'Compress Context',
    description: COMPRESS_DESCRIPTION,
    parameters: COMPRESS_PARAMETERS,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const projectedMessages = ctx.sessionManager.buildSessionProjection().entries.flatMap(entry => entry.messages)
      const concurrent = concurrentCompressReason(toolCallId, projectedMessages)
      if (concurrent !== undefined) {
        throw new AccCompactionError(concurrent, 'ACC_CONCURRENT_COMPRESS')
      }
      const { fold, runtime, snapshot } = scopeOf(ctx, deps)
      if (snapshot.plan.tier === 'none' && !runtime.forced) {
        throw belowActivationLine(snapshot, 'compress_context')
      }
      return textResult(compressContext(fold, snapshot, runtime, params.keep, params.summary, runtime.forced))
    },
  })

  return [status, compress]
}
