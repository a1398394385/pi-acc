/**
 * Pi ACC 扩展入口：注册工具、生命周期钩子、强制轮拦截、原生溢出兜底与 `/acc` 命令。
 */

import { isContextOverflow } from '@earendil-works/pi-ai'
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
} from '@earendil-works/pi-coding-agent'
import { loadAccConfig, resolveConfig, type AccConfig, type ResolvedConfig } from './config.ts'
import { foldBranch } from './fold.ts'
import { anchorOf, createPricing } from './measure.ts'
import { ACC_CONTEXT_BUDGET_PROMPT } from './prompt.ts'
import {
  ACC_FALLBACK_COOLDOWN_STEPS,
  ACC_MAX_FORCED_FAILURES,
  cancelForcedBelowActivation,
  decideNotices,
  reconcileSubmittedCommit,
  resetRuntime,
  runtimeOf,
  takeSnapshot,
  type AccRuntime,
  type AccSnapshot,
} from './runtime.ts'
import { analyzeSessionAcc, formatDetailReport, formatStatsReport } from './stats.ts'
import { createAccTools, effectiveContextWindow, effectiveRoute } from './tools.ts'
import { ACC_HINT_CUSTOM_TYPE } from './types.ts'

const STATUS_KEY = 'pi-acc'
const PROMPT_MARKER = 'Context budget (ACC):'

function updateFooter(ctx: ExtensionContext, text: string | undefined): void {
  ctx.ui.setStatus(STATUS_KEY, text)
}

function formatFooter(runtime: AccRuntime, snapshot: AccSnapshot | null, contextWindow: number | undefined): string {
  if (runtime.fallback) return 'ACC fallback'
  if (runtime.forced) return 'ACC forced'
  if (snapshot === null) return 'ACC'
  const percent = contextWindow !== undefined && contextWindow > 0
    ? ` ${Math.round((snapshot.total / contextWindow) * 100)}%`
    : ''
  const tier = snapshot.plan.tier === 'none' ? '' : ` ${snapshot.plan.tier}`
  return `ACC${tier}${percent}`
}

function clearVolatileState(runtime: AccRuntime): void {
  runtime.manifest = null
  runtime.anchor = null
  runtime.completedSteps = 0
  runtime.initialized = false
  runtime.lastReadingU = 0
  runtime.lastBudget = null
  runtime.lastProvider = undefined
  runtime.lastModel = undefined
  runtime.recentU = []
  runtime.pendingPostCompressRefresh = null
  runtime.inL2Cycle = false
  runtime.l2FirstAwakened = false
  runtime.lastCorrectionStep = null
  runtime.lastNoticeStep = null
  runtime.lastSuccessStep = null
  runtime.opportunityBaselineA = null
  runtime.lastHighRiskStep = null
  runtime.lastStatusQueryStep = null
  runtime.ultimatumShown = false
  runtime.forced = false
  runtime.failures = 0
  runtime.pendingCommit = null
  runtime.compressedThisStep = false
  runtime.lastStatusTokens = null
  runtime.hintCount = 0
}

function reportBroken(ctx: ExtensionContext, runtime: AccRuntime): void {
  updateFooter(ctx, 'ACC degraded')
  if (runtime.reported) return
  runtime.reported = true
  ctx.ui.notify(
    '检测到不完整的 ACC 压缩写入组，当前会话已停用 ACC。',
    'warning',
  )
}

function isOverflowAssistantError(message: Parameters<typeof isContextOverflow>[0], contextWindow: number | undefined): boolean {
  return isContextOverflow(message, contextWindow)
}

function refreshFooterFromSession(
  ctx: ExtensionContext,
  config: ResolvedConfig,
  runtime: AccRuntime,
  active: boolean,
): void {
  if (!active) {
    updateFooter(ctx, 'ACC off')
    return
  }
  const branchEntries = ctx.sessionManager.getBranch()
  const fold = foldBranch(branchEntries)
  if (fold.broken) {
    reportBroken(ctx, runtime)
    return
  }
  if (runtime.fallback || runtime.forced) {
    updateFooter(ctx, formatFooter(runtime, null, ctx.model?.contextWindow))
    return
  }
  const projectedEntries = ctx.sessionManager.buildSessionProjection().entries
  const route = effectiveRoute(ctx, projectedEntries.flatMap(entry => entry.messages))
  const contextWindow = effectiveContextWindow(ctx, route)
  const snapshot = takeSnapshot(
    branchEntries,
    projectedEntries,
    fold,
    config,
    runtime.anchor,
    route,
    contextWindow,
    runtime.forced,
  )
  updateFooter(ctx, formatFooter(runtime, snapshot, contextWindow))
}

const ACC_SUBCOMMANDS = [
  { value: 'status', label: 'status', description: '查看当前会话的 ACC 状态与水位' },
  { value: 'stats', label: 'stats', description: '查看当前分支的压缩统计汇总' },
  { value: 'detail', label: 'detail', description: '查看逐次压缩运行详情（别名 log）' },
  { value: 'on', label: 'on', description: '在当前会话临时启用 ACC' },
  { value: 'off', label: 'off', description: '在当前会话临时停用 ACC' },
] as const

/** 构造 Pi ACC 扩展工厂，支持在测试或代码嵌入时传入配置覆盖。 */
export function createAccExtension(overrides?: AccConfig): (pi: ExtensionAPI) => void {
  return (pi: ExtensionAPI) => {
    let config: ResolvedConfig = resolveConfig(overrides)
    let configLoaded = false

    const isActive = (ctx: ExtensionContext): boolean => {
      if (!configLoaded) return false
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      if (runtime.enabledOverride !== null) return runtime.enabledOverride
      return config.enabled
    }

    const [statusTool, compressTool] = createAccTools({
      getConfig: () => config,
      isActive,
    })
    pi.registerTool(statusTool)
    pi.registerTool(compressTool)

    pi.on('session_start', (_event, ctx) => {
      configLoaded = false
      config = loadAccConfig(ctx.cwd, ctx.isProjectTrusted(), overrides)
      configLoaded = true
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      refreshFooterFromSession(ctx, config, runtime, isActive(ctx))
    })

    pi.on('session_tree', (_event, ctx) => {
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      clearVolatileState(runtime)
      runtime.pendingNativeReset = false
      runtime.fallback = false
      runtime.fallbackSteps = 0
      runtime.overflowed = false
      runtime.pendingFallbackCompact = false
      runtime.allowInternalCompact = false
      runtime.submittedCommit = null
      runtime.reported = false
      refreshFooterFromSession(ctx, config, runtime, isActive(ctx))
    })

    pi.on('session_compact', (_event, ctx) => {
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      runtime.fallback = false
      runtime.fallbackSteps = 0
      runtime.failures = 0
      runtime.overflowed = false
      runtime.pendingFallbackCompact = false
      runtime.allowInternalCompact = false
      runtime.submittedCommit = null
      clearVolatileState(runtime)
      runtime.pendingNativeReset = true
      refreshFooterFromSession(ctx, config, runtime, isActive(ctx))
    })

    pi.on('session_shutdown', (_event, ctx) => {
      resetRuntime(ctx.sessionManager.getSessionId())
    })

    pi.on('before_agent_start', (event, ctx) => {
      if (!isActive(ctx)) return undefined
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      const branchEntries = ctx.sessionManager.getBranch()
      const fold = foldBranch(branchEntries)
      reconcileSubmittedCommit(runtime, fold, branchEntries)
      if (fold.broken) return undefined
      if (event.systemPrompt.includes(PROMPT_MARKER)) return undefined
      return {
        systemPrompt: `${event.systemPrompt}\n\n${ACC_CONTEXT_BUDGET_PROMPT}`,
      }
    })

    pi.on('tool_call', (event, ctx) => {
      if (!isActive(ctx)) return undefined
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      const branchEntries = ctx.sessionManager.getBranch()
      const fold = foldBranch(branchEntries)
      reconcileSubmittedCommit(runtime, fold, branchEntries)
      if (fold.broken) return undefined
      if (!runtime.forced) return undefined
      if (event.toolName === 'compress_context') return undefined
      return {
        block: true,
        reason: 'Level-3 forced round: only compress_context is allowed on this turn. Call compress_context now using the manifest from the message above.',
      }
    })

    pi.on('agent_before_settle', (_event, ctx) => {
      if (!isActive(ctx)) return undefined
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      const branchEntries = ctx.sessionManager.getBranch()
      const fold = foldBranch(branchEntries)
      reconcileSubmittedCommit(runtime, fold, branchEntries)
      if (fold.broken) reportBroken(ctx, runtime)
      if (runtime.pendingFallbackCompact) updateFooter(ctx, 'ACC fallback')
      return undefined
    })

    pi.on('agent_settled', (event, ctx) => {
      if (!isActive(ctx)) return undefined
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      const branchEntries = ctx.sessionManager.getBranch()
      const fold = foldBranch(branchEntries)
      reconcileSubmittedCommit(runtime, fold, branchEntries)
      if (fold.broken) {
        reportBroken(ctx, runtime)
        return
      }
      if (!runtime.pendingFallbackCompact) return
      runtime.pendingFallbackCompact = false
      if (event.aborted) return
      runtime.allowInternalCompact = true
      ctx.compact({
        onError(err) {
          runtime.allowInternalCompact = false
          ctx.ui.notify(`ACC 原生兜底压缩失败：${err.message}`, 'warning')
        },
      })
    })

    pi.on('session_before_compact', (event, ctx) => {
      if (!isActive(ctx)) return undefined
      const runtime = runtimeOf(ctx.sessionManager.getSessionId())
      const fold = foldBranch(ctx.sessionManager.getBranch())
      if (fold.broken) return undefined
      if (runtime.allowInternalCompact) {
        runtime.allowInternalCompact = false
        return undefined
      }
      if (event.reason === 'overflow' || runtime.fallback) {
        runtime.fallback = true
        runtime.forced = false
        runtime.ultimatumShown = false
        runtime.pendingCommit = null
        runtime.submittedCommit = null
        runtime.pendingFallbackCompact = false
        if (event.reason === 'overflow') runtime.overflowed = true
        updateFooter(ctx, 'ACC fallback')
        return undefined
      }
      if (event.reason === 'manual' && config.interceptManual) {
        ctx.ui.notify(
          'ACC 已接管上下文压缩。请让模型调用 context_status / compress_context，或先执行 /acc off 再使用 /compact。',
          'info',
        )
        return { cancel: true }
      }
      if (event.reason === 'threshold') {
        return { cancel: true }
      }
      return undefined
    })

    pi.on('turn_end', (event, ctx) => {
      if (!isActive(ctx)) return undefined
      const sessionId = ctx.sessionManager.getSessionId()
      const runtime = runtimeOf(sessionId)
      const entries: SessionBoundaryDraft[] = [...event.entries]
      const branchEntries = ctx.sessionManager.getBranch()
      const fold = foldBranch(branchEntries)
      const reconcileResult = reconcileSubmittedCommit(runtime, fold, branchEntries)
      let committed = false
      let committedTokensAfter: number | null = null

      if (runtime.pendingCommit !== null) {
        const pending = runtime.pendingCommit
        runtime.pendingCommit = null
        runtime.submittedCommit = pending
        committedTokensAfter = pending.plan.record.tokensAfter
        // 返回独立深拷贝，防止后序扩展原地改写 event.entries 污染待核对草稿。
        entries.push(...structuredClone(pending.plan.drafts))
        committed = true
      }

      if (event.outcome === 'error') {
        if (
          event.message.role === 'assistant'
          && isOverflowAssistantError(event.message, ctx.model?.contextWindow)
        ) {
          runtime.fallback = true
          runtime.forced = false
          runtime.ultimatumShown = false
          runtime.overflowed = true
          runtime.pendingFallbackCompact = false
          runtime.pendingCommit = null
          runtime.submittedCommit = null
          updateFooter(ctx, 'ACC fallback')
        }
        return entries.length > 0 ? { entries } : undefined
      }

      if (event.outcome !== 'completed') {
        return entries.length > 0 ? { entries } : undefined
      }

      if (fold.broken) {
        reportBroken(ctx, runtime)
        return entries.length > 0 ? { entries } : undefined
      }

      if (committed) {
        // 本轮刚提议压缩 drafts，不基于提交前的旧投影在同一 turn 再次注入压力提示。
        const window = ctx.model?.contextWindow
        const percent = committedTokensAfter !== null && window !== undefined && window > 0
          ? ` ${Math.round((committedTokensAfter / window) * 100)}%`
          : ''
        updateFooter(ctx, `ACC${percent}`)
        return { entries }
      }

      const projectedEntries = event.context.contextEntries.length > 0
        ? event.context.contextEntries
        : ctx.sessionManager.buildSessionProjection().entries
      const projectedMessages = projectedEntries.flatMap(entry => entry.messages)

      if (event.message.role === 'assistant') {
        runtime.completedSteps += 1
        const nextAnchor = anchorOf(
          event.message,
          event.messageEntryId,
          projectedEntries,
          createPricing(event.message.model),
        )
        if (nextAnchor !== null) runtime.anchor = nextAnchor
      }

      if (runtime.fallback) {
        if (!runtime.overflowed) {
          runtime.fallbackSteps += 1
          if (runtime.fallbackSteps >= ACC_FALLBACK_COOLDOWN_STEPS) {
            runtime.fallback = false
            runtime.fallbackSteps = 0
          }
        }
        if (runtime.fallback) {
          updateFooter(ctx, 'ACC fallback')
          return entries.length > 0 ? { entries } : undefined
        }
      }

      const route = effectiveRoute(ctx, projectedMessages)
      const contextWindow = effectiveContextWindow(ctx, route)
      const snapshotForced = runtime.forced
      let snapshot = takeSnapshot(
        branchEntries,
        projectedEntries,
        fold,
        config,
        runtime.anchor,
        route,
        contextWindow,
        snapshotForced,
      )
      cancelForcedBelowActivation(snapshot, runtime)

      if (runtime.compressedThisStep) {
        runtime.compressedThisStep = false
        runtime.failures = 0
        runtime.forced = false
        runtime.ultimatumShown = false
      } else if (runtime.pendingFallbackCompact) {
        updateFooter(ctx, 'ACC fallback')
        return entries.length > 0 ? { entries } : undefined
      } else if (runtime.forced) {
        if (reconcileResult !== 'committed') {
          runtime.failures += 1
        }
        if (runtime.failures >= ACC_MAX_FORCED_FAILURES) {
          runtime.forced = false
          runtime.fallback = true
          runtime.ultimatumShown = false
          runtime.pendingFallbackCompact = true
          updateFooter(ctx, 'ACC fallback')
          return entries.length > 0 ? { entries } : undefined
        }
      } else if (runtime.ultimatumShown) {
        runtime.forced = true
      }

      if (runtime.forced !== snapshotForced) {
        snapshot = takeSnapshot(
          branchEntries,
          projectedEntries,
          fold,
          config,
          runtime.anchor,
          route,
          contextWindow,
          runtime.forced,
        )
      }

      const texts = decideNotices(snapshot, runtime)
      for (const text of texts) {
        entries.push({
          type: 'custom_message',
          customType: ACC_HINT_CUSTOM_TYPE,
          content: [{ type: 'text', text }],
          display: false,
        })
      }
      const addedAccHints = texts.length

      updateFooter(ctx, formatFooter(runtime, snapshot, ctx.model?.contextWindow))
      if (entries.length === 0) return undefined
      // 纯文本回复时宿主传入的 canContinue 为 false，追加 custom_message 后宿主会重算为 true。
      const shouldContinue = runtime.forced
        && runtime.failures < ACC_MAX_FORCED_FAILURES
        && !runtime.pendingFallbackCompact
        && addedAccHints > 0
      return shouldContinue ? { entries, continue: true } : { entries }
    })

    pi.registerCommand('acc', {
      description: '查看或控制 ACC 主动上下文压缩状态（status|stats|detail|on|off）',
      getArgumentCompletions(argumentPrefix) {
        const trimmed = argumentPrefix.trimStart()
        if (/\s/.test(trimmed)) return null
        const prefix = trimmed.toLowerCase()
        const items = ACC_SUBCOMMANDS.filter(item => item.value.startsWith(prefix))
        return items.length > 0 ? items.map(item => ({ ...item })) : null
      },
      async handler(args, ctx) {
        const sub = args.trim().toLowerCase() || 'status'
        const runtime = runtimeOf(ctx.sessionManager.getSessionId())
        const branchEntries = ctx.sessionManager.getBranch()
        const fold = foldBranch(branchEntries)

        if (sub === 'on') {
          if (!configLoaded) {
            ctx.ui.notify('ACC 配置加载失败，无法启用：请先修正配置文件后重启或执行 /reload。', 'warning')
            return
          }
          runtime.enabledOverride = true
          refreshFooterFromSession(ctx, config, runtime, true)
          ctx.ui.notify('ACC 已在当前会话启用。', 'info')
          return
        }

        if (sub === 'off') {
          runtime.enabledOverride = false
          clearVolatileState(runtime)
          updateFooter(ctx, 'ACC off')
          ctx.ui.notify('ACC 已在当前会话停用。', 'info')
          return
        }

        if (sub === 'stats' || sub === 'detail' || sub === 'log') {
          const analysis = analyzeSessionAcc(
            branchEntries,
            (provider, model) => {
              const matched = ctx.modelRegistry?.find?.(provider, model)
              if (matched && matched.contextWindow > 0) return matched.contextWindow
              if (ctx.model && ctx.model.provider === provider && ctx.model.id === model && ctx.model.contextWindow > 0) {
                return ctx.model.contextWindow
              }
              return undefined
            },
            undefined,
            (provider, model) => {
              const matched = ctx.modelRegistry?.find?.(provider, model)
                ?? (ctx.model && ctx.model.provider === provider && ctx.model.id === model ? ctx.model : undefined)
              if (!matched) return undefined
              const { input, output, cacheRead, cacheWrite } = matched.cost
              if (input <= 0 && output <= 0 && cacheRead <= 0 && cacheWrite <= 0) return undefined
              return {
                inputPerMillion: input,
                outputPerMillion: output,
                cacheReadPerMillion: cacheRead,
                cacheWritePerMillion: cacheWrite,
              }
            },
          )
          const report = sub === 'stats'
            ? formatStatsReport(analysis.summary)
            : formatDetailReport(analysis.rows, analysis.summary)
          ctx.ui.notify(report, 'info')
          return
        }

        if (sub !== 'status') {
          ctx.ui.notify('用法：/acc [status|stats|detail|on|off]', 'warning')
          return
        }

        const active = isActive(ctx)
        const lines: string[] = [
          `ACC 状态：${active ? '已启用' : '已停用'}${runtime.enabledOverride !== null ? '（会话覆盖）' : ''}`,
        ]
        if (fold.broken) {
          lines.push('运行模式：degraded（检测到不完整写入组）')
          ctx.ui.notify(lines.join('\n'), 'warning')
          return
        }
        if (runtime.fallback) lines.push('运行模式：fallback（等待原生压缩恢复）')
        else if (runtime.forced) lines.push(`运行模式：forced（失败计数 ${runtime.failures}/${ACC_MAX_FORCED_FAILURES}）`)
        else if (runtime.ultimatumShown) lines.push('运行模式：L3 最后通牒已送达')
        else lines.push('运行模式：normal')

        if (active) {
          const projectedEntries = ctx.sessionManager.buildSessionProjection().entries
          const route = effectiveRoute(ctx, projectedEntries.flatMap(entry => entry.messages))
          const contextWindow = effectiveContextWindow(ctx, route)
          const snapshot = takeSnapshot(
            branchEntries,
            projectedEntries,
            fold,
            config,
            runtime.anchor,
            route,
            contextWindow,
            runtime.forced,
          )
          const ratio = contextWindow !== undefined && contextWindow > 0
            ? ` / ${contextWindow} (${Math.round((snapshot.total / contextWindow) * 100)}%)`
            : ''
          lines.push(`档位：${snapshot.plan.tier}（方式 ${snapshot.plan.method}）`)
          lines.push(`估算总量：${snapshot.total}${ratio} tokens`)
          lines.push(`压缩区：${snapshot.view.zoneTokens} tokens，活跃块：${snapshot.view.blocks.length}，候选块：${snapshot.view.candidates.length}`)
        }
        lines.push(`历史压缩次数：${fold.records.length}`)
        ctx.ui.notify(lines.join('\n'), 'info')
      },
    })
  }
}

export default createAccExtension()
