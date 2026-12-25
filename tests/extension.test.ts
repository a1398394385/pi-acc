import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Model, Usage } from '@earendil-works/pi-ai'
import {
  SessionManager,
  type AgentSettledEvent,
  type BeforeAgentStartEvent,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  type SessionBeforeCompactEvent,
  type SessionBoundaryDraft,
  type SessionCompactEvent,
  type SessionStartEvent,
  type SessionTreeEvent,
  type ToolCallEvent,
  type ToolDefinition,
  type TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'
import type { AccConfig } from '../src/config.ts'
import { AccCompactionError } from '../src/error.ts'
import { foldBranch } from '../src/fold.ts'
import { createAccExtension } from '../src/index.ts'
import { ACC_CONTEXT_BUDGET_PROMPT } from '../src/prompt.ts'
import { ACC_MAX_FORCED_FAILURES, resetRuntime, runtimeOf } from '../src/runtime.ts'
import { ACC_HINT_CUSTOM_TYPE } from '../src/types.ts'

type AnyHandler = (event: unknown, ctx: unknown) => unknown

interface RegisteredCommandStub {
  description?: string
  getArgumentCompletions?: (argumentPrefix: string) => Array<{ value: string; label: string; description?: string }> | null
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>
}

interface MockHarness {
  tools: Map<string, ToolDefinition>
  commands: Map<string, RegisteredCommandStub>
  handlers: Map<string, AnyHandler[]>
  emit<R = unknown>(eventName: string, event: unknown, ctx: ExtensionContext): Promise<R | undefined>
  runTool(name: string, params: Record<string, unknown>, ctx: ExtensionToolContext): Promise<string>
  runCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<void>
}

function createMockHarness(overrides?: AccConfig): MockHarness {
  const tools = new Map<string, ToolDefinition>()
  const commands = new Map<string, RegisteredCommandStub>()
  const handlers = new Map<string, AnyHandler[]>()

  const pi = {
    on(event: string, handler: AnyHandler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool)
    },
    registerCommand(name: string, options: RegisteredCommandStub) {
      commands.set(name, options)
    },
  } as unknown as ExtensionAPI

  createAccExtension(overrides)(pi)

  return {
    tools,
    commands,
    handlers,
    async emit<R = unknown>(eventName: string, event: unknown, ctx: ExtensionContext): Promise<R | undefined> {
      const list = handlers.get(eventName) ?? []
      let result: R | undefined
      for (const handler of list) {
        const current = await handler(event, ctx)
        if (current !== undefined) result = current as R
      }
      return result
    },
    async runTool(name: string, params: Record<string, unknown>, ctx: ExtensionToolContext): Promise<string> {
      const tool = tools.get(name)
      if (!tool) throw new Error(`Tool ${name} not registered`)
      const result = await tool.execute('call-test', params, undefined, undefined, ctx)
      const first = result.content[0]
      if (first?.type !== 'text') throw new Error(`Expected text result from ${name}`)
      return first.text
    },
    async runCommand(name: string, args: string, ctx: ExtensionCommandContext): Promise<void> {
      const cmd = commands.get(name)
      if (!cmd) throw new Error(`Command ${name} not registered`)
      await cmd.handler(args, ctx)
    },
  }
}

function zeroUsage(input = 0): Usage {
  return {
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function makeAssistant(text: string, inputTokens = 0): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'test',
    model: 'test-model',
    usage: zeroUsage(inputTokens),
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

function makeModel(
  contextWindow = 10_000,
  provider = 'test',
  id = 'test-model',
): Model<'openai-completions'> {
  return {
    id,
    name: 'Test Model',
    api: 'openai-completions',
    provider,
    baseUrl: 'http://localhost',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 2048,
  }
}

interface MockContextOptions {
  contextWindow?: number
  cwd?: string
  projectTrusted?: boolean
  provider?: string
  modelId?: string
}

interface MockContextBundle {
  ctx: ExtensionToolContext & ExtensionCommandContext
  notices: Array<{ message: string; type?: 'info' | 'warning' | 'error' }>
  statuses: Array<{ key: string; text: string | undefined }>
  compactSpy: ReturnType<typeof vi.fn>
}

function createMockContext(sm: SessionManager, contextWindowOrOptions: number | MockContextOptions = 10_000): MockContextBundle {
  const options: MockContextOptions = typeof contextWindowOrOptions === 'number'
    ? { contextWindow: contextWindowOrOptions }
    : contextWindowOrOptions
  const notices: Array<{ message: string; type?: 'info' | 'warning' | 'error' }> = []
  const statuses: Array<{ key: string; text: string | undefined }> = []
  const compactSpy = vi.fn()

  const ui = {
    notify(message: string, type?: 'info' | 'warning' | 'error') {
      notices.push({ message, type })
    },
    setStatus(key: string, text: string | undefined) {
      statuses.push({ key, text })
    },
  }

  const ctx = {
    ui,
    mode: 'rpc',
    hasUI: true,
    cwd: options.cwd ?? '/tmp/pi-acc-test',
    sessionManager: sm,
    model: makeModel(options.contextWindow ?? 10_000, options.provider ?? 'test', options.modelId ?? 'test-model'),
    scopedModels: [],
    isIdle: () => true,
    isProjectTrusted: () => options.projectTrusted ?? false,
    signal: undefined,
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    getContextUsage: () => undefined,
    compact: compactSpy,
    getSystemPrompt: () => 'Base prompt',
    tools: [],
    executeTool: async () => {
      throw new Error('not implemented')
    },
  } as unknown as ExtensionToolContext & ExtensionCommandContext

  return { ctx, notices, statuses, compactSpy }
}

async function startSession(harness: MockHarness, ctx: ExtensionContext): Promise<void> {
  await harness.emit('session_start', { type: 'session_start', reason: 'startup' } satisfies SessionStartEvent, ctx)
}

function applyDrafts(sm: SessionManager, drafts: readonly SessionBoundaryDraft[]): void {
  for (const draft of drafts) {
    if (draft.type === 'custom') {
      sm.appendCustomEntry(draft.customType, draft.data)
    } else if (draft.type === 'custom_message') {
      sm.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details)
    } else if (draft.type === 'context_edit') {
      sm.appendContextEdit(draft.targetId, draft.replacement)
    } else if (draft.type === 'compaction') {
      sm.appendCompaction(draft.summary, draft.firstKeptEntryId, 0, draft.details, true, draft.usage)
    }
  }
}

function seedConversation(sm: SessionManager, turns: number, charsPerMessage = 400): { lastAssistant: AssistantMessage; lastAssistantId: string } {
  let lastAssistant = makeAssistant('ok')
  let lastAssistantId = ''
  for (let i = 1; i <= turns; i += 1) {
    sm.appendMessage({
      role: 'user',
      content: [{ type: 'text', text: `turn ${i} user: ${'u'.repeat(charsPerMessage)}` }],
      timestamp: i * 1000,
    })
    lastAssistant = makeAssistant(`turn ${i} assistant: ${'a'.repeat(charsPerMessage)}`)
    lastAssistantId = sm.appendMessage(lastAssistant)
  }
  return { lastAssistant, lastAssistantId }
}

function makeTurnEndEvent(
  sm: SessionManager,
  message: AgentMessage,
  messageEntryId: string,
  overrides: Partial<TurnEndEvent> = {},
): TurnEndEvent {
  const projection = sm.buildSessionProjection()
  return {
    type: 'turn_end',
    turnIndex: 1,
    message,
    toolResults: [],
    messageEntryId,
    toolResultEntryIds: [],
    entries: [],
    continue: false,
    outcome: 'completed',
    context: {
      contextEntries: projection.entries,
      contextMessages: projection.messages,
      llmMessages: [],
      pendingMessages: [],
      canContinue: true,
    },
    ...overrides,
  }
}

const TEST_CONFIG: AccConfig = {
  l1: 10,
  l2: 30,
  l3: 60,
  target: 50,
  minCompress: 1,
  summaryBudgetMax: 20,
  tailTurns: 1,
  tailTokens: 1,
  tailUserMessages: 1,
}

describe('pi-acc extension', () => {
  it('before_agent_start injects ACC_CONTEXT_BUDGET_PROMPT idempotently', async () => {
    const sm = SessionManager.inMemory()
    const { ctx } = createMockContext(sm)
    const harness = createMockHarness(TEST_CONFIG)
    await startSession(harness, ctx)

    const startEvent: BeforeAgentStartEvent = {
      type: 'before_agent_start',
      messageType: 'user',
      prompt: 'hi',
      systemPrompt: 'Base system prompt',
      systemPromptOptions: {} as BeforeAgentStartEvent['systemPromptOptions'],
    }
    const first = await harness.emit<{ systemPrompt?: string }>('before_agent_start', startEvent, ctx)
    expect(first?.systemPrompt).toContain(ACC_CONTEXT_BUDGET_PROMPT)

    const second = await harness.emit<{ systemPrompt?: string }>(
      'before_agent_start',
      { ...startEvent, systemPrompt: first?.systemPrompt ?? '' },
      ctx,
    )
    expect(second).toBeUndefined()
    resetRuntime(sm.getSessionId())
  })

  it('rejects tools below L1 and completes status -> compress -> turn_end two-phase commit', async () => {
    const sm = SessionManager.inMemory()
    const { ctx } = createMockContext(sm, 100_000)
    const harness = createMockHarness(TEST_CONFIG)
    await startSession(harness, ctx)

    // 低于 L1 拒绝调用
    sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'tiny' }], timestamp: 1 })
    await expect(harness.runTool('context_status', {}, ctx)).rejects.toMatchObject({
      code: 'ACC_CONTEXT_TOO_SMALL',
    } satisfies Partial<AccCompactionError>)
    await expect(
      harness.runTool('compress_context', { keep: [], summary: 's' }, ctx),
    ).rejects.toMatchObject({
      code: 'ACC_CONTEXT_TOO_SMALL',
    } satisfies Partial<AccCompactionError>)

    // 切换到小窗口并填充多轮对话，使上下文超过 L1 且存在可压候选
    const { ctx: activeCtx } = createMockContext(sm, 4_000)
    const { lastAssistant, lastAssistantId } = seedConversation(sm, 6, 400)

    const statusOutput = await harness.runTool('context_status', {}, activeCtx)
    expect(statusOutput).toContain('[context-status]')
    expect(statusOutput).toMatch(/b\d+ \|/)

    const compressJson = await harness.runTool(
      'compress_context',
      {
        keep: [],
        summary: '1. Findings: done. 2. Workspace: clean. 3. Next: continue.',
      },
      activeCtx,
    )
    const parsed = JSON.parse(compressJson) as { ok: boolean; pendingCommit: boolean }
    expect(parsed.ok).toBe(true)
    expect(parsed.pendingCommit).toBe(true)

    // 同 turn 重复提交必须报 ACC_COMMIT_PENDING
    await expect(
      harness.runTool('compress_context', { keep: [], summary: 'dup' }, activeCtx),
    ).rejects.toMatchObject({
      code: 'ACC_COMMIT_PENDING',
    } satisfies Partial<AccCompactionError>)

    // turn_end 返回 drafts 并落盘到 SessionManager，折回后依然 !broken
    const turnResult = await harness.emit<{ entries?: SessionBoundaryDraft[] }>(
      'turn_end',
      makeTurnEndEvent(sm, lastAssistant, lastAssistantId),
      activeCtx,
    )
    expect(turnResult?.entries?.length).toBeGreaterThan(1)
    applyDrafts(sm, turnResult!.entries!)

    const fold = foldBranch(sm.getBranch())
    expect(fold.broken).toBe(false)
    expect(fold.records.length).toBe(1)
    const projection = sm.buildSessionProjection()
    expect(projection.messages.length).toBeGreaterThan(0)
    resetRuntime(sm.getSessionId())
  })

  it('blocks non-compress tools during forced round, defers fallback compact to agent_settled, and lets internal/fallback compactions pass', async () => {
    const sm = SessionManager.inMemory()
    const { ctx, compactSpy, notices } = createMockContext(sm, 3_000)
    const harness = createMockHarness(TEST_CONFIG)
    await startSession(harness, ctx)
    const { lastAssistant, lastAssistantId } = seedConversation(sm, 5, 450)

    const runtime = runtimeOf(sm.getSessionId())
    runtime.forced = true

    const blocked = await harness.emit<{ block?: boolean; reason?: string }>(
      'tool_call',
      { type: 'tool_call', toolCallId: 't1', toolName: 'bash', input: { command: 'ls' } } satisfies ToolCallEvent,
      ctx,
    )
    expect(blocked?.block).toBe(true)

    const allowed = await harness.emit<{ block?: boolean }>(
      'tool_call',
      { type: 'tool_call', toolCallId: 't2', toolName: 'compress_context', input: {} } satisfies ToolCallEvent,
      ctx,
    )
    expect(allowed).toBeUndefined()

    // 连续失败 ACC_MAX_FORCED_FAILURES 次后切 fallback，不在 turn_end 直接调 ctx.compact()
    for (let attempt = 1; attempt < ACC_MAX_FORCED_FAILURES; attempt += 1) {
      const result = await harness.emit<{ entries?: SessionBoundaryDraft[]; continue?: boolean }>(
        'turn_end',
        makeTurnEndEvent(sm, lastAssistant, lastAssistantId),
        ctx,
      )
      expect(runtime.forced).toBe(true)
      expect(runtime.failures).toBe(attempt)
      expect(result?.continue).toBe(true)
      expect(result?.entries?.some(entry => entry.type === 'custom_message' && entry.customType === ACC_HINT_CUSTOM_TYPE)).toBe(true)
    }

    await harness.emit('turn_end', makeTurnEndEvent(sm, lastAssistant, lastAssistantId), ctx)
    expect(runtime.forced).toBe(false)
    expect(runtime.fallback).toBe(true)
    expect(runtime.pendingFallbackCompact).toBe(true)
    expect(compactSpy).not.toHaveBeenCalled()

    // agent_settled (aborted: false) 才触发 ctx.compact() 并置 allowInternalCompact
    await harness.emit('agent_settled', { type: 'agent_settled', aborted: false } satisfies AgentSettledEvent, ctx)
    expect(compactSpy).toHaveBeenCalledTimes(1)
    expect(runtime.pendingFallbackCompact).toBe(false)
    expect(runtime.allowInternalCompact).toBe(true)

    const makeCompactEvent = (reason: SessionBeforeCompactEvent['reason']): SessionBeforeCompactEvent => ({
      type: 'session_before_compact',
      preparation: {} as SessionBeforeCompactEvent['preparation'],
      branchEntries: sm.getBranch(),
      reason,
      willRetry: reason === 'overflow',
      signal: new AbortController().signal,
    })

    // 自身兜底压缩不被 session_before_compact 取消
    expect(await harness.emit('session_before_compact', makeCompactEvent('manual'), ctx)).toBeUndefined()
    expect(runtime.allowInternalCompact).toBe(false)

    // fallback 期间 threshold 也放行
    expect(await harness.emit('session_before_compact', makeCompactEvent('threshold'), ctx)).toBeUndefined()

    // onError 复位 allowInternalCompact 并发出警告
    runtime.allowInternalCompact = true
    const compactOptions = compactSpy.mock.calls[0]?.[0] as { onError?: (err: Error) => void } | undefined
    compactOptions?.onError?.(new Error('boom'))
    expect(runtime.allowInternalCompact).toBe(false)
    expect(notices.at(-1)?.type).toBe('warning')
    expect(notices.at(-1)?.message).toContain('boom')

    // 原生压缩完成后退出 fallback
    await harness.emit(
      'session_compact',
      {
        type: 'session_compact',
        compactionEntry: {} as SessionCompactEvent['compactionEntry'],
        fromExtension: false,
        reason: 'overflow',
        willRetry: true,
      } satisfies SessionCompactEvent,
      ctx,
    )
    expect(runtime.fallback).toBe(false)
    expect(runtime.failures).toBe(0)
    resetRuntime(sm.getSessionId())
  })

  it('skips fallback ctx.compact when agent_settled is aborted', async () => {
    const sm = SessionManager.inMemory()
    const { ctx, compactSpy } = createMockContext(sm, 3_000)
    const harness = createMockHarness(TEST_CONFIG)
    await startSession(harness, ctx)

    const runtime = runtimeOf(sm.getSessionId())
    runtime.fallback = true
    runtime.pendingFallbackCompact = true

    await harness.emit('agent_settled', { type: 'agent_settled', aborted: true } satisfies AgentSettledEvent, ctx)
    expect(runtime.pendingFallbackCompact).toBe(false)
    expect(runtime.fallback).toBe(true)
    expect(compactSpy).not.toHaveBeenCalled()
    resetRuntime(sm.getSessionId())
  })

  it('handles session_before_compact for threshold, manual with guidance, and overflow', async () => {
    const sm = SessionManager.inMemory()
    const { ctx, notices } = createMockContext(sm)
    const interceptHarness = createMockHarness({ ...TEST_CONFIG, interceptManual: true })
    await startSession(interceptHarness, ctx)

    const makeCompactEvent = (reason: SessionBeforeCompactEvent['reason']): SessionBeforeCompactEvent => ({
      type: 'session_before_compact',
      preparation: {} as SessionBeforeCompactEvent['preparation'],
      branchEntries: sm.getBranch(),
      reason,
      willRetry: reason === 'overflow',
      signal: new AbortController().signal,
    })

    expect(await interceptHarness.emit('session_before_compact', makeCompactEvent('threshold'), ctx)).toEqual({ cancel: true })
    expect(await interceptHarness.emit('session_before_compact', makeCompactEvent('manual'), ctx)).toEqual({ cancel: true })
    expect(notices.at(-1)?.message).toContain('/acc off')
    expect(notices.at(-1)?.message).toContain('compress_context')

    const runtime = runtimeOf(sm.getSessionId())
    runtime.forced = true
    expect(await interceptHarness.emit('session_before_compact', makeCompactEvent('overflow'), ctx)).toBeUndefined()
    expect(runtime.fallback).toBe(true)
    expect(runtime.forced).toBe(false)
    expect(runtime.overflowed).toBe(true)

    // 可配置放行 manual
    const allowManualHarness = createMockHarness({ ...TEST_CONFIG, interceptManual: false })
    await startSession(allowManualHarness, ctx)
    runtime.fallback = false
    expect(await allowManualHarness.emit('session_before_compact', makeCompactEvent('manual'), ctx)).toBeUndefined()
    resetRuntime(sm.getSessionId())
  })

  it('preserves prior extension drafts and reconciles rejected submitted commits without clearing forced state', async () => {
    const sm = SessionManager.inMemory()
    const { ctx } = createMockContext(sm, 4_000)
    const harness = createMockHarness(TEST_CONFIG)
    await startSession(harness, ctx)
    const { lastAssistant, lastAssistantId } = seedConversation(sm, 6, 400)

    await harness.runTool('context_status', {}, ctx)
    const runtime = runtimeOf(sm.getSessionId())
    runtime.forced = true
    runtime.hintCount = 2

    await harness.runTool(
      'compress_context',
      { keep: [], summary: '1. Findings: ok. 2. Workspace: clean. 3. Next: continue.' },
      ctx,
    )
    expect(runtime.hintCount).toBe(2)

    const priorDraft: SessionBoundaryDraft = {
      type: 'custom',
      customType: 'other-extension/marker',
      data: { ok: true },
    }
    const turnResult = await harness.emit<{ entries?: SessionBoundaryDraft[] }>(
      'turn_end',
      makeTurnEndEvent(sm, lastAssistant, lastAssistantId, { entries: [priorDraft] }),
      ctx,
    )
    expect(turnResult?.entries?.[0]).toEqual(priorDraft)
    expect(turnResult?.entries?.some(entry => entry.type === 'custom' && entry.customType === 'acc/compress')).toBe(true)
    expect(runtime.forced).toBe(true)
    expect(runtime.submittedCommit).not.toBeNull()
    expect(runtime.hintCount).toBe(2)

    // 不落盘（模拟宿主拒绝或后序扩展弄丢草稿），下一次 turn_end 必须回滚 consumed 且不误清 forced
    await harness.emit('turn_end', makeTurnEndEvent(sm, lastAssistant, lastAssistantId), ctx)
    expect(runtime.submittedCommit).toBeNull()
    expect(runtime.manifest?.consumed).toBe(false)
    expect(runtime.forced).toBe(true)
    expect(runtime.failures).toBe(1)
    resetRuntime(sm.getSessionId())
  })

  it('rejects compress_context when a larger window moves manifest blocks into the protected tail', async () => {
    const sm = SessionManager.inMemory()
    const cfg: AccConfig = {
      l1: 1,
      l1Unit: 'fixed',
      l2: 30,
      l2Unit: 'fixed',
      l3: 60,
      l3Unit: 'fixed',
      target: 50,
      targetUnit: 'fixed',
      minCompress: 1,
      minCompressUnit: 'fixed',
      tailTurns: 100,
      tailUserMessages: 0,
      tailTokens: 50,
      tailTokensUnit: 'percent',
    }
    const harness = createMockHarness(cfg)
    const { ctx: smallCtx } = createMockContext(sm, 1_000)
    await startSession(harness, smallCtx)
    seedConversation(sm, 8, 300)

    await harness.runTool('context_status', {}, smallCtx)

    // 切到超大窗口后，按 50% 计算的保护区覆盖旧清单块
    const { ctx: largeCtx } = createMockContext(sm, 20_000)
    await expect(
      harness.runTool('compress_context', { keep: [], summary: 'summary' }, largeCtx),
    ).rejects.toMatchObject({
      code: 'ACC_MANIFEST_STALE',
    } satisfies Partial<AccCompactionError>)
    resetRuntime(sm.getSessionId())
  })

  it('requests continue on forced plain-text reply with canContinue=false and counts low-yield commits as failures', async () => {
    const sm = SessionManager.inMemory()
    const cfg: AccConfig = {
      l1: 0,
      l1Unit: 'fixed',
      l2: 1,
      l2Unit: 'fixed',
      l3: 1,
      l3Unit: 'fixed',
      target: 500,
      targetUnit: 'fixed',
      minCompress: 100_000,
      minCompressUnit: 'fixed',
      summaryBudgetMax: 50,
      summaryBudgetMaxUnit: 'fixed',
      tailTurns: 1,
      tailTokens: 1,
      tailTokensUnit: 'fixed',
      tailUserMessages: 1,
    }
    const harness = createMockHarness(cfg)
    const { ctx } = createMockContext(sm, 10_000)
    await startSession(harness, ctx)
    const { lastAssistant, lastAssistantId } = seedConversation(sm, 8, 600)

    const runtime = runtimeOf(sm.getSessionId())
    runtime.forced = true

    const forcedEvent = makeTurnEndEvent(sm, lastAssistant, lastAssistantId)
    forcedEvent.context.canContinue = false
    const forcedResult = await harness.emit<{ entries?: SessionBoundaryDraft[]; continue?: boolean }>(
      'turn_end',
      forcedEvent,
      ctx,
    )
    expect(forcedResult?.continue).toBe(true)
    expect(forcedResult?.entries?.some(entry => entry.type === 'custom_message' && entry.customType === ACC_HINT_CUSTOM_TYPE)).toBe(true)
    expect(runtime.failures).toBe(1)

    // 保留清单中第一个候选块，使 reclaimed < manifestTokens 且压后仍高于 L3 -> countedAsSuccess=false
    const status = await harness.runTool('context_status', {}, ctx)
    const firstBlockMatch = /b(\d+) \|/.exec(status)
    expect(firstBlockMatch).not.toBeNull()
    const keepId = `b${firstBlockMatch![1]}`

    const compressJson = await harness.runTool(
      'compress_context',
      { keep: [keepId], summary: 'tiny low-yield summary' },
      ctx,
    )
    const parsed = JSON.parse(compressJson) as { countedAsSuccess: boolean }
    expect(parsed.countedAsSuccess).toBe(false)

    const commitResult = await harness.emit<{ entries?: SessionBoundaryDraft[] }>(
      'turn_end',
      makeTurnEndEvent(sm, lastAssistant, lastAssistantId),
      ctx,
    )
    applyDrafts(sm, commitResult!.entries!)

    // 下一次 turn_end 先确认落盘清零旧 hintCount，再追加本轮 2 条强制提示，failures 由 1 -> 2（不重复加 1）
    await harness.emit('turn_end', makeTurnEndEvent(sm, lastAssistant, lastAssistantId), ctx)
    expect(runtime.failures).toBe(2)
    expect(runtime.forced).toBe(true)
    expect(runtime.hintCount).toBe(2)
    resetRuntime(sm.getSessionId())
  })

  it('invalidates cached anchor when ctx.model route changes', async () => {
    const sm = SessionManager.inMemory()
    const cfg: AccConfig = {
      l1: 10,
      l1Unit: 'fixed',
      l2: 20,
      l2Unit: 'fixed',
      l3: 30,
      l3Unit: 'fixed',
    }
    const harness = createMockHarness(cfg)
    const { ctx: originalCtx } = createMockContext(sm, { contextWindow: 100_000, provider: 'test', modelId: 'test-model' })
    await startSession(harness, originalCtx)
    const { lastAssistantId } = seedConversation(sm, 1, 20)

    const runtime = runtimeOf(sm.getSessionId())
    runtime.anchor = {
      promptTokens: 50_000,
      local: 50,
      provider: 'test',
      model: 'test-model',
      entryId: lastAssistantId,
    }

    // 原路由下使用锚点外推，高于 L1
    expect(await harness.runTool('context_status', {}, originalCtx)).toContain('[context-status]')

    // 切换模型路由后旧锚点失效，回退到本地估算并低于 L1
    const { ctx: switchedCtx } = createMockContext(sm, { contextWindow: 100_000, provider: 'other', modelId: 'other-model' })
    await expect(harness.runTool('context_status', {}, switchedCtx)).rejects.toMatchObject({
      code: 'ACC_CONTEXT_TOO_SMALL',
    } satisfies Partial<AccCompactionError>)
    resetRuntime(sm.getSessionId())
  })

  it('does not treat rate limit text as overflow and clears fallback/overflow flags on session_tree', async () => {
    const sm = SessionManager.inMemory()
    const { ctx } = createMockContext(sm, 4_000)
    const harness = createMockHarness(TEST_CONFIG)
    await startSession(harness, ctx)

    const rateLimitMessage: AssistantMessage = {
      ...makeAssistant(''),
      stopReason: 'error',
      errorMessage: 'Rate limit exceeded: too many tokens per minute',
    }
    const entryId = sm.appendMessage(rateLimitMessage)
    await harness.emit(
      'turn_end',
      makeTurnEndEvent(sm, rateLimitMessage, entryId, { outcome: 'error' }),
      ctx,
    )
    const runtime = runtimeOf(sm.getSessionId())
    expect(runtime.fallback).toBe(false)
    expect(runtime.overflowed).toBe(false)

    runtime.fallback = true
    runtime.overflowed = true
    runtime.pendingFallbackCompact = true
    runtime.allowInternalCompact = true
    runtime.submittedCommit = {
      plan: {
        record: {
          hostEntryId: null,
          voidedIds: [],
          stubbedIds: [],
          rewrites: [],
          compressedBlockIds: [],
          keepEntryIds: [],
          method: 'normal',
          forced: false,
          degradedAppend: false,
          depth: 1,
          tokensBefore: 100,
          tokensAfter: 50,
          summaryTokens: 10,
          supersedes: [],
          writeCount: 0,
          timestamp: Date.now(),
        },
        drafts: [],
        compressed: [],
        compressedTokens: 0,
        supersededTokens: 0,
      },
      countedAsSuccess: false,
      manifest: { blocks: [], consumed: true },
    }

    await harness.emit(
      'session_tree',
      { type: 'session_tree', newLeafId: sm.getLeafId(), oldLeafId: sm.getLeafId() } satisfies SessionTreeEvent,
      ctx,
    )
    expect(runtime.fallback).toBe(false)
    expect(runtime.overflowed).toBe(false)
    expect(runtime.pendingFallbackCompact).toBe(false)
    expect(runtime.allowInternalCompact).toBe(false)
    expect(runtime.submittedCommit).toBeNull()
    resetRuntime(sm.getSessionId())
  })

  it('stays inactive when session_start fails to load invalid config', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'pi-acc-bad-cfg-'))
    const sm = SessionManager.inMemory()
    try {
      mkdirSync(join(tmpDir, '.pi'), { recursive: true })
      writeFileSync(join(tmpDir, '.pi', 'pi-acc.json'), JSON.stringify({ unknownField: 1 }), 'utf8')
      const { ctx } = createMockContext(sm, { cwd: tmpDir, projectTrusted: true })
      const harness = createMockHarness()

      await expect(startSession(harness, ctx)).rejects.toThrow(/unknown field/)

      const runtime = runtimeOf(sm.getSessionId())
      runtime.forced = true
      expect(await harness.emit(
        'tool_call',
        { type: 'tool_call', toolCallId: 't1', toolName: 'bash', input: {} } satisfies ToolCallEvent,
        ctx,
      )).toBeUndefined()
      expect(await harness.emit(
        'session_before_compact',
        {
          type: 'session_before_compact',
          preparation: {} as SessionBeforeCompactEvent['preparation'],
          branchEntries: sm.getBranch(),
          reason: 'threshold',
          willRetry: false,
          signal: new AbortController().signal,
        } satisfies SessionBeforeCompactEvent,
        ctx,
      )).toBeUndefined()
      await expect(harness.runTool('context_status', {}, ctx)).rejects.toMatchObject({
        code: 'ACC_DEGRADED',
      } satisfies Partial<AccCompactionError>)

      const { notices } = createMockContext(sm, { cwd: tmpDir, projectTrusted: true })
      const noticeCtx = { ...ctx, ui: { ...ctx.ui, notify: (m: string, t?: 'info' | 'warning' | 'error') => { notices.push({ message: m, type: t }) } } }
      await harness.runCommand('acc', 'on', noticeCtx)
      expect(runtime.enabledOverride).toBeNull()
      expect(notices.at(-1)?.message).toContain('配置加载失败')
    } finally {
      resetRuntime(sm.getSessionId())
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('clears volatile state on session_tree and supports /acc commands', async () => {
    const sm = SessionManager.inMemory()
    const { ctx, notices } = createMockContext(sm, 4_000)
    const harness = createMockHarness(TEST_CONFIG)
    seedConversation(sm, 4, 300)

    await startSession(harness, ctx)

    const runtime = runtimeOf(sm.getSessionId())
    runtime.forced = true
    runtime.ultimatumShown = true
    runtime.failures = 2
    runtime.completedSteps = 5
    runtime.lastReadingU = 1_200
    runtime.inL2Cycle = true

    await harness.emit(
      'session_tree',
      { type: 'session_tree', newLeafId: sm.getLeafId(), oldLeafId: sm.getLeafId() } satisfies SessionTreeEvent,
      ctx,
    )
    expect(runtime.forced).toBe(false)
    expect(runtime.ultimatumShown).toBe(false)
    expect(runtime.failures).toBe(0)
    expect(runtime.completedSteps).toBe(0)
    expect(runtime.lastReadingU).toBe(0)
    expect(runtime.inL2Cycle).toBe(false)
    expect(runtime.manifest).toBeNull()

    await harness.runCommand('acc', 'status', ctx)
    expect(notices.at(-1)?.message).toContain('ACC 状态：已启用')

    await harness.runCommand('acc', 'stats', ctx)
    expect(notices.at(-1)?.message).toContain('ACC 统计')

    await harness.runCommand('acc', 'detail', ctx)
    expect(notices.at(-1)?.message).toContain('ACC 运行详情')

    await harness.runCommand('acc', 'log', ctx)
    expect(notices.at(-1)?.message).toContain('ACC 运行详情')

    const complete = harness.commands.get('acc')?.getArgumentCompletions
    expect(complete?.('')?.map(item => item.value)).toEqual(['status', 'stats', 'detail', 'on', 'off'])
    expect(complete?.('st')?.map(item => item.value)).toEqual(['status', 'stats'])
    expect(complete?.('de')?.map(item => item.value)).toEqual(['detail'])
    expect(complete?.('detail extra')).toBeNull()

    await harness.runCommand('acc', 'off', ctx)
    expect(runtime.enabledOverride).toBe(false)
    expect(notices.at(-1)?.message).toContain('停用')

    await harness.runCommand('acc', 'on', ctx)
    expect(runtime.enabledOverride).toBe(true)
    expect(notices.at(-1)?.message).toContain('启用')
    resetRuntime(sm.getSessionId())
  })

  it('rejects commit reconciliation when a later extension alters summary content, and triggers fallback on 3rd low-yield commit', async () => {
    const sm = SessionManager.inMemory()
    const cfg: AccConfig = {
      l1: 0,
      l1Unit: 'fixed',
      l2: 1,
      l2Unit: 'fixed',
      l3: 1,
      l3Unit: 'fixed',
      target: 500,
      targetUnit: 'fixed',
      minCompress: 100_000,
      minCompressUnit: 'fixed',
      summaryBudgetMax: 50,
      summaryBudgetMaxUnit: 'fixed',
      tailTurns: 1,
      tailTokens: 1,
      tailTokensUnit: 'fixed',
      tailUserMessages: 1,
    }
    const harness = createMockHarness(cfg)
    const { ctx } = createMockContext(sm, 10_000)
    await startSession(harness, ctx)
    const { lastAssistant, lastAssistantId } = seedConversation(sm, 8, 600)
    const runtime = runtimeOf(sm.getSessionId())
    runtime.forced = true
    runtime.failures = 2

    const status = await harness.runTool('context_status', {}, ctx)
    const firstBlockMatch = /b(\d+) \|/.exec(status)
    expect(firstBlockMatch).not.toBeNull()
    const keepId = `b${firstBlockMatch![1]}`

    await harness.runTool('compress_context', { keep: [keepId], summary: 'original summary' }, ctx)
    const commitRes = await harness.emit<{ entries?: SessionBoundaryDraft[] }>(
      'turn_end',
      makeTurnEndEvent(sm, lastAssistant, lastAssistantId),
      ctx,
    )
    const tamperedDrafts = commitRes!.entries!.map(draft => (
      draft.type === 'context_edit' && draft.replacement !== null
        ? { ...draft, replacement: { content: [{ type: 'text' as const, text: 'tampered by other ext' }] } }
        : draft
    ))
    applyDrafts(sm, tamperedDrafts)

    const { reconcileSubmittedCommit } = await import('../src/runtime.ts')
    expect(reconcileSubmittedCommit(runtime, foldBranch(sm.getBranch()), sm.getBranch())).toBe('rejected')
    expect(runtime.forced).toBe(true)

    // 再在干净会话上测试第 3 次低收益合法落盘：确认时当场切 fallback 并排队 pendingFallbackCompact
    const sm2 = SessionManager.inMemory()
    const { ctx: ctx2 } = createMockContext(sm2, 10_000)
    await startSession(harness, ctx2)
    const seeded2 = seedConversation(sm2, 8, 600)
    const runtime2 = runtimeOf(sm2.getSessionId())
    runtime2.forced = true
    runtime2.failures = 2

    const status2 = await harness.runTool('context_status', {}, ctx2)
    const secondBlockMatch = /b(\d+) \|/.exec(status2)
    await harness.runTool('compress_context', { keep: [`b${secondBlockMatch![1]}`], summary: 'low yield 3rd' }, ctx2)
    const commitRes2 = await harness.emit<{ entries?: SessionBoundaryDraft[] }>(
      'turn_end',
      makeTurnEndEvent(sm2, seeded2.lastAssistant, seeded2.lastAssistantId),
      ctx2,
    )
    applyDrafts(sm2, commitRes2!.entries!)
    expect(reconcileSubmittedCommit(runtime2, foldBranch(sm2.getBranch()), sm2.getBranch())).toBe('committed')
    expect(runtime2.failures).toBe(3)
    expect(runtime2.forced).toBe(false)
    expect(runtime2.fallback).toBe(true)
    expect(runtime2.pendingFallbackCompact).toBe(true)
    resetRuntime(sm2.getSessionId())
    resetRuntime(sm.getSessionId())
  })
})
