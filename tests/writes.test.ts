/**
 * 写入计划与配对不变量测试：覆盖整组移除、残桩替换、ACC 工具清理、宿主选择、strong 替换与折叠自洽闭环。
 */

import type { AssistantMessage, ToolCall, ToolResultMessage, Usage, UserMessage } from '@earendil-works/pi-ai'
import { SessionManager, type SessionBoundaryDraft } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { blockId, buildView } from '../src/blocks.ts'
import { foldBranch } from '../src/fold.ts'
import { pricing } from '../src/measure.ts'
import { ACC_SUMMARY_CUSTOM_TYPE } from '../src/types.ts'
import { CHECKPOINT_PREAMBLE, STUB_RESULT_TEXT, planWrites } from '../src/writes.ts'

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

function makeUsage(input = 100): Usage {
  return { input, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: input + 20, cost: ZERO_COST }
}

function makeUser(text: string, timestamp = 1): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp }
}

function makeAssistant(content: AssistantMessage['content'], timestamp = 2): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    usage: makeUsage(),
    stopReason: content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp,
  }
}

function makeToolCall(id: string, name: string, args: ToolCall['arguments'] = {}): ToolCall {
  return { type: 'toolCall', id, name, arguments: args }
}

function makeToolResult(toolCallId: string, toolName: string, text: string, timestamp = 3): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp,
  }
}

function applyDrafts(sm: SessionManager, drafts: readonly SessionBoundaryDraft[]): void {
  for (const draft of drafts) {
    switch (draft.type) {
      case 'custom':
        sm.appendCustomEntry(draft.customType, draft.data)
        break
      case 'custom_message':
        sm.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details)
        break
      case 'context_edit':
        sm.appendContextEdit(draft.targetId, draft.replacement)
        break
      case 'compaction':
        sm.appendCompaction(draft.summary, draft.firstKeptEntryId, 0, draft.details, true, draft.usage)
        break
    }
  }
}

function assertToolPairing(sm: SessionManager): void {
  const projection = sm.buildSessionProjection()
  const callIds = new Set<string>()
  const resultIds = new Set<string>()
  for (const message of projection.messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') callIds.add(block.id)
      }
    } else if (message.role === 'toolResult') {
      resultIds.add(message.toolCallId)
    }
  }
  expect(resultIds).toEqual(callIds)
}

const NO_TAIL = {
  tailTurns: 0,
  tailTokens: 0,
  tailUserMessages: 0,
  thinkingMode: 'independent' as const,
}

describe('planWrites 工具配对与宿主策略', () => {
  it('部分结果保留时留下调用方并将被压结果替换为残桩', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('start'))
    const a1 = sm.appendMessage(
      makeAssistant([
        { type: 'thinking', thinking: 'plan calls' },
        { type: 'text', text: 'running two reads' },
        makeToolCall('c1', 'read', { path: 'one.ts' }),
        makeToolCall('c2', 'read', { path: 'two.ts' }),
      ]),
    )
    const r1 = sm.appendMessage(makeToolResult('c1', 'read', 'first file content'))
    const r2 = sm.appendMessage(makeToolResult('c2', 'read', 'second file content'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    // 只压 u1、a1#r 与 r1，保留 r2 与 a1#t
    const compressedIds = new Set([u1, `${a1}#r`, r1])
    const plan = planWrites(
      view,
      fold,
      view.candidates,
      compressedIds,
      'normal',
      false,
      'summary body',
      2000,
      pricing,
      'independent',
      { hints: 1, statusTokens: 1500, timestamp: 1234 },
    )

    expect(plan.record.writeCount).toBe(plan.drafts.length - 1)
    expect(plan.record.hostEntryId).toBe(u1)
    expect(plan.record.degradedAppend).toBe(false)
    expect(plan.record.stubbedIds).toEqual([r1])
    expect(plan.record.voidedIds).not.toContain(a1)
    expect(plan.record.voidedIds).not.toContain(r1)
    expect(plan.record.voidedIds).not.toContain(r2)
    expect(plan.record.rewrites).toEqual([{ entryId: a1, dropThinking: true, dropText: false }])
    expect(plan.record.hints).toBe(1)
    expect(plan.record.statusTokens).toBe(1500)
    expect(plan.record.timestamp).toBe(1234)

    applyDrafts(sm, plan.drafts)
    assertToolPairing(sm)

    const foldAfter = foldBranch(sm.getBranch())
    const viewAfter = buildView(foldAfter, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    expect(foldAfter.broken).toBe(false)
    expect(foldAfter.expect).toBe(0)
    expect(foldAfter.depth).toBe(1)
    expect(viewAfter.entries.find(entry => entry.node.entryId === u1)?.summary).toBe(true)
    expect(viewAfter.entries.find(entry => entry.node.entryId === r1)?.node.stub).toBe(true)
    expect(viewAfter.candidates.some(block => block.ref.entryId === r1)).toBe(false)
    const stubMessage = viewAfter.entries.find(entry => entry.node.entryId === r1)?.message
    expect(stubMessage?.role).toBe('toolResult')
    if (stubMessage?.role === 'toolResult') {
      expect(stubMessage.content).toEqual([{ type: 'text', text: STUB_RESULT_TEXT }])
    }
  })

  it('无 user/custom 宿主时降级尾部追加 acc-summary 并整组移除调用方与结果', () => {
    const sm = SessionManager.inMemory()
    sm.appendMessage(makeUser('kept user'))
    const a1 = sm.appendMessage(
      makeAssistant([
        { type: 'thinking', thinking: 'thinking text' },
        makeToolCall('c1', 'read', { path: 'a.ts' }),
      ]),
    )
    const r1 = sm.appendMessage(makeToolResult('c1', 'read', 'file content'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, {
      ...NO_TAIL,
      thinkingMode: 'with-tools',
    })
    // with-tools 下只选中 r1，thinking 随工具调用整组离开
    const plan = planWrites(
      view,
      fold,
      view.candidates,
      new Set([r1]),
      'normal',
      false,
      'degraded summary',
      1000,
      pricing,
      'with-tools',
    )

    expect(plan.record.hostEntryId).toBeNull()
    expect(plan.record.degradedAppend).toBe(true)
    expect(plan.record.voidedIds).toEqual([a1, r1])
    expect(plan.record.stubbedIds).toEqual([])
    expect(plan.record.writeCount).toBe(plan.drafts.length - 1)
    const lastDraft = plan.drafts[plan.drafts.length - 1]
    expect(lastDraft?.type).toBe('custom_message')
    if (lastDraft?.type === 'custom_message') {
      expect(lastDraft.customType).toBe(ACC_SUMMARY_CUSTOM_TYPE)
      expect(lastDraft.content).toEqual([{ type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\ndegraded summary` }])
    }

    applyDrafts(sm, plan.drafts)
    assertToolPairing(sm)

    const foldAfter = foldBranch(sm.getBranch())
    expect(foldAfter.broken).toBe(false)
    expect(foldAfter.nodes.some(node => node.summary)).toBe(true)
    expect(foldAfter.nodes.some(node => node.entryId === a1)).toBe(false)
    expect(foldAfter.nodes.some(node => node.entryId === r1)).toBe(false)
  })

  it('清理已回执的 ACC 自身工具调用，保护尚未回执的调用', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('first'))
    const aMixed = sm.appendMessage(
      makeAssistant([
        makeToolCall('acc-done', 'context_status', {}),
        makeToolCall('normal-1', 'read', { path: 'x.ts' }),
      ]),
    )
    const rAccDone = sm.appendMessage(makeToolResult('acc-done', 'context_status', 'status'))
    const rNormal = sm.appendMessage(makeToolResult('normal-1', 'read', 'x content'))
    const aPending = sm.appendMessage(makeAssistant([makeToolCall('acc-pending', 'compress_context', {})]))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    const plan = planWrites(view, fold, view.candidates, new Set([u1]), 'normal', false, 'sum', 1000, pricing)

    expect(plan.record.voidedIds).toContain(rAccDone)
    expect(plan.record.voidedIds).not.toContain(aMixed)
    expect(plan.record.voidedIds).not.toContain(rNormal)
    expect(plan.record.voidedIds).not.toContain(aPending)
    expect(plan.record.writeCount).toBe(plan.drafts.length - 1)

    applyDrafts(sm, plan.drafts)
    const projection = sm.buildSessionProjection()
    const callIds: string[] = []
    for (const message of projection.messages) {
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block.type === 'toolCall') callIds.push(block.id)
        }
      }
    }
    expect(callIds).toContain('normal-1')
    expect(callIds).toContain('acc-pending')
    expect(callIds).not.toContain('acc-done')
    expect(foldBranch(sm.getBranch()).broken).toBe(false)
  })

  it('strong 压缩替换冻结区旧摘要、记录 supersedes 且不触碰 immutable 节点', () => {
    const sm = SessionManager.inMemory()
    const sys = sm.appendMessage({ role: 'system', content: 'sys prompt', timestamp: 0 })
    const u1 = sm.appendMessage(makeUser('turn 1'))
    const bash = sm.appendMessage({
      role: 'bashExecution',
      command: 'pwd',
      output: '/repo',
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 2,
    })
    const u2 = sm.appendMessage(makeUser('turn 2'))

    // 先做一次 normal 压缩，u1 成为旧摘要
    const fold1 = foldBranch(sm.getBranch())
    const view1 = buildView(fold1, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    const plan1 = planWrites(view1, fold1, view1.candidates, new Set([u1]), 'normal', false, 'old summary', 500, pricing)
    applyDrafts(sm, plan1.drafts)

    const u3 = sm.appendMessage(makeUser('turn 3'))

    // 再做一次 strong 压缩，纳入 u2 并重置旧摘要 u1
    const fold2 = foldBranch(sm.getBranch())
    const view2 = buildView(fold2, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    expect(view2.zoneEdge).toBeGreaterThanOrEqual(0)

    const plan2 = planWrites(
      view2,
      fold2,
      view2.candidates,
      new Set([blockId(u2, 'user')]),
      'strong',
      true,
      'merged summary',
      800,
      pricing,
    )

    expect(plan2.record.method).toBe('strong')
    expect(plan2.record.forced).toBe(true)
    expect(plan2.record.depth).toBe(2)
    expect(plan2.record.supersedes).toEqual([u1])
    expect(plan2.record.hostEntryId).toBe(u1)
    expect(plan2.record.voidedIds).toContain(u2)
    expect(plan2.record.voidedIds).not.toContain(sys)
    expect(plan2.record.voidedIds).not.toContain(bash)
    expect(plan2.record.compressedBlockIds).not.toContain(u1)
    expect(plan2.supersededTokens).toBeGreaterThan(0)
    expect(plan2.record.tokensAfter).toBe(
      Math.max(0, 800 - plan2.compressedTokens - plan2.supersededTokens + plan2.record.summaryTokens),
    )
    expect(plan2.record.writeCount).toBe(plan2.drafts.length - 1)

    applyDrafts(sm, plan2.drafts)
    const fold3 = foldBranch(sm.getBranch())
    const view3 = buildView(fold3, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    expect(fold3.broken).toBe(false)
    expect(fold3.expect).toBe(0)
    expect(fold3.depth).toBe(2)
    expect(view3.entries.some(entry => entry.node.entryId === sys)).toBe(true)
    expect(view3.entries.some(entry => entry.node.entryId === bash)).toBe(true)
    expect(view3.entries.some(entry => entry.node.entryId === u3)).toBe(true)
    expect(view3.entries.find(entry => entry.node.entryId === u1)?.summary).toBe(true)
  })

  it('跨轮复用相同 toolCallId 时按邻接窗口精确配对，不误删也不产生孤儿', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('turn 1'))
    const aAcc = sm.appendMessage(makeAssistant([makeToolCall('dup', 'context_status', {})]))
    const rAcc = sm.appendMessage(makeToolResult('dup', 'context_status', 'status 1'))
    const u2 = sm.appendMessage(makeUser('turn 2'))
    const aRead = sm.appendMessage(makeAssistant([makeToolCall('dup', 'read', { path: 'keep.ts' })]))
    const rRead = sm.appendMessage(makeToolResult('dup', 'read', 'keep body'))
    sm.appendMessage(makeUser('turn 3 tail'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    // 第二轮普通 read 结果必须仍在候选中，不能被第一轮同 ID 的 ACC 调用误伤
    expect(view.candidates.some(block => block.ref.entryId === rAcc)).toBe(false)
    expect(view.candidates.some(block => block.ref.entryId === rRead)).toBe(true)

    const plan = planWrites(view, fold, view.candidates, new Set([u1]), 'normal', false, 'sum', 1000, pricing)
    expect(plan.record.voidedIds).toContain(aAcc)
    expect(plan.record.voidedIds).toContain(rAcc)
    expect(plan.record.voidedIds).not.toContain(aRead)
    expect(plan.record.voidedIds).not.toContain(rRead)
    expect(plan.record.voidedIds).not.toContain(u2)

    applyDrafts(sm, plan.drafts)
    assertToolPairing(sm)
    expect(foldBranch(sm.getBranch()).broken).toBe(false)
    const remainingIds = sm.buildSessionProjection().entries.map(entry => entry.sourceEntry.id)
    expect(remainingIds).toContain(aRead)
    expect(remainingIds).toContain(rRead)
  })

  it('with-tools 模式下保护区内的 ACC 调用不被清理，避免产生孤立 thinking', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('old turn'))
    const u2 = sm.appendMessage(makeUser('recent turn'))
    const aAcc = sm.appendMessage(
      makeAssistant([
        { type: 'thinking', thinking: 'checking context' },
        makeToolCall('acc-prot', 'context_status', {}),
      ]),
    )
    const rAcc = sm.appendMessage(makeToolResult('acc-prot', 'context_status', 'status'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, {
      tailTurns: 1,
      tailTokens: 1000,
      tailUserMessages: 1,
      thinkingMode: 'with-tools',
    })
    const plan = planWrites(
      view,
      fold,
      view.candidates,
      new Set([u1]),
      'normal',
      false,
      'sum',
      1000,
      pricing,
      'with-tools',
    )

    expect(plan.record.voidedIds).not.toContain(aAcc)
    expect(plan.record.voidedIds).not.toContain(rAcc)
    expect(plan.record.rewrites.some(rewrite => rewrite.entryId === aAcc)).toBe(false)

    applyDrafts(sm, plan.drafts)
    assertToolPairing(sm)
    const accEntry = sm.buildSessionProjection().messages.find(message => message.role === 'assistant')
    expect(accEntry?.role).toBe('assistant')
    if (accEntry?.role === 'assistant') {
      expect(accEntry.content.some(block => block.type === 'toolCall' && block.id === 'acc-prot')).toBe(true)
    }
    expect(u2).toBeTruthy()
    expect(foldBranch(sm.getBranch()).broken).toBe(false)
  })

  it('strong 模式跳过冻结区内受保护的节点，不纳入 targets 也不移除', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('protected user before summary'))
    const u2 = sm.appendMessage(makeUser('old content'))

    const fold1 = foldBranch(sm.getBranch())
    const view1 = buildView(fold1, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    const plan1 = planWrites(view1, fold1, view1.candidates, new Set([u2]), 'normal', false, 'old summary', 500, pricing)
    applyDrafts(sm, plan1.drafts)

    const u3 = sm.appendMessage(makeUser('latest user'))
    const fold2 = foldBranch(sm.getBranch())
    const view2 = buildView(fold2, sm.buildSessionProjection().entries, pricing, {
      tailTurns: 0,
      tailTokens: 0,
      tailUserMessages: 2,
      thinkingMode: 'independent',
    })
    const u1Index = view2.entries.findIndex(entry => entry.node.entryId === u1)
    expect(u1Index).toBeLessThanOrEqual(view2.zoneEdge)
    expect(view2.protectedIndices.has(u1Index)).toBe(true)

    const plan2 = planWrites(view2, fold2, view2.candidates, new Set(), 'strong', true, 'merged', 800, pricing)
    expect(plan2.record.voidedIds).not.toContain(u1)
    expect(plan2.record.compressedBlockIds).not.toContain(u1)
    expect(plan2.record.hostEntryId).not.toBe(u1)

    applyDrafts(sm, plan2.drafts)
    const remainingIds = sm.buildSessionProjection().entries.map(entry => entry.sourceEntry.id)
    expect(remainingIds).toContain(u1)
    expect(remainingIds).toContain(u3)
    expect(foldBranch(sm.getBranch()).broken).toBe(false)
  })

  it('残桩与 ACC 清理时的 record.tokensAfter 精确匹配草稿改写前后差值', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('start turn content'))
    const a1 = sm.appendMessage(
      makeAssistant([
        { type: 'thinking', thinking: 'long reasoning text '.repeat(10) },
        makeToolCall('c1', 'read', { path: 'one.ts' }),
        makeToolCall('c2', 'read', { path: 'two.ts' }),
      ]),
    )
    const r1 = sm.appendMessage(makeToolResult('c1', 'read', 'large file output '.repeat(20)))
    sm.appendMessage(makeToolResult('c2', 'read', 'kept output'))
    const aAcc = sm.appendMessage(makeAssistant([makeToolCall('acc1', 'context_status', {})]))
    const rAcc = sm.appendMessage(makeToolResult('acc1', 'context_status', 'acc status payload '.repeat(10)))
    sm.appendMessage(makeUser('tail after acc'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    const tokensBefore = 5000
    const plan = planWrites(
      view,
      fold,
      view.candidates,
      new Set([u1, `${a1}#r`, r1]),
      'normal',
      false,
      'compact summary',
      tokensBefore,
      pricing,
    )

    const u1Entry = view.entries.find(entry => entry.node.entryId === u1)!
    const a1Entry = view.entries.find(entry => entry.node.entryId === a1)!
    const r1Entry = view.entries.find(entry => entry.node.entryId === r1)!
    const aAccEntry = view.entries.find(entry => entry.node.entryId === aAcc)!
    const rAccEntry = view.entries.find(entry => entry.node.entryId === rAcc)!
    const remainingA1Content =
      a1Entry.message.role === 'assistant'
        ? a1Entry.message.content.filter(block => block.type !== 'thinking')
        : []

    const expectedDelta =
      (plan.record.summaryTokens - u1Entry.tokens) +
      (pricing.message(a1Entry.message, remainingA1Content) - a1Entry.tokens) +
      (pricing.text(STUB_RESULT_TEXT) - r1Entry.tokens) -
      aAccEntry.tokens -
      rAccEntry.tokens
    expect(plan.record.tokensAfter).toBe(Math.max(0, tokensBefore + expectedDelta))
    expect(plan.record.tokensAfter).not.toBe(
      Math.max(0, tokensBefore - plan.compressedTokens - plan.supersededTokens + plan.record.summaryTokens),
    )
  })

  it('保护区边界落在 ACC 调用与结果之间时，不清理该 ACC 工具对', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('old context'))
    const aAcc = sm.appendMessage(makeAssistant([makeToolCall('acc-split', 'context_status', {})]))
    const rAcc = sm.appendMessage(makeToolResult('acc-split', 'context_status', 'tail status'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, {
      tailTurns: 0,
      tailTokens: 0,
      tailUserMessages: 0,
      thinkingMode: 'independent',
    })
    // 最后一条 rAcc 永远处于保护区内，而 aAcc 在保护区外
    const rAccIdx = view.entries.findIndex(entry => entry.node.entryId === rAcc)
    const aAccIdx = view.entries.findIndex(entry => entry.node.entryId === aAcc)
    expect(view.protectedIndices.has(rAccIdx)).toBe(true)
    expect(view.protectedIndices.has(aAccIdx)).toBe(false)

    const plan = planWrites(view, fold, view.candidates, new Set([u1]), 'normal', false, 'sum', 1000, pricing)
    expect(plan.record.voidedIds).not.toContain(aAcc)
    expect(plan.record.voidedIds).not.toContain(rAcc)
    expect(plan.record.rewrites.some(rw => rw.entryId === aAcc)).toBe(false)

    applyDrafts(sm, plan.drafts)
    assertToolPairing(sm)
  })

  it('assistant(call) 与 toolResult 之间夹有 system 消息时仍精确配对', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('turn 1'))
    const a1 = sm.appendMessage(makeAssistant([makeToolCall('sys-mid', 'read', { path: 'a.ts' })]))
    sm.appendMessage({ role: 'system', content: 'mid system notice', timestamp: 99 })
    const r1 = sm.appendMessage(makeToolResult('sys-mid', 'read', 'file content'))
    sm.appendMessage(makeUser('turn 2 tail'))

    const fold = foldBranch(sm.getBranch())
    const view = buildView(fold, sm.buildSessionProjection().entries, pricing, NO_TAIL)
    const plan = planWrites(view, fold, view.candidates, new Set([u1, r1]), 'normal', false, 'sum', 1000, pricing)
    expect(plan.record.voidedIds).toContain(a1)
    expect(plan.record.voidedIds).toContain(r1)

    applyDrafts(sm, plan.drafts)
    assertToolPairing(sm)
  })
})
