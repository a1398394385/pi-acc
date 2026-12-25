import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { describe, expect, it } from 'vitest'
import { buildView, pairToolEntries, type AccEntry } from '../src/blocks.ts'
import { createPricing } from '../src/measure.ts'
import { concurrentCompressReason } from '../src/tools.ts'
import type { AccFoldState, AccNode } from '../src/types.ts'
import { planWrites } from '../src/writes.ts'

function node(entryId: string, turn: number, extra: Partial<AccNode> = {}): AccNode {
  return {
    entryId,
    role: 'user',
    turn,
    base: 0,
    count: 1,
    immutable: false,
    summary: false,
    hint: false,
    stub: false,
    genuineUser: false,
    ...extra,
  }
}

function assistantCall(id: string, name = 'bash'): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: { cmd: 'echo ok' } }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: 1,
  }
}

function toolResult(id: string, text: string, name = 'bash'): AgentMessage {
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: 2,
  }
}

function hintMessage(text = '[context: 100K/160K]'): AgentMessage {
  return {
    role: 'custom',
    customType: 'acc-hint',
    content: [{ type: 'text', text }],
    display: false,
    timestamp: 3,
  }
}

function userMessage(text: string): AgentMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: 4,
  }
}

describe('FIFO tool pairing', () => {
  it('pairs repeated toolCallIds in FIFO order even across intervening acc-hint entries', () => {
    const entries: AccEntry[] = [
      { node: node('a1', 1, { count: 0 }), message: assistantCall('dup'), blocks: [], tokens: 10, summary: false },
      { node: node('h1', 1, { count: 0, hint: true }), message: hintMessage(), blocks: [], tokens: 5, summary: false },
      { node: node('t1', 1, { base: 1 }), message: toolResult('dup', 'first'), blocks: [], tokens: 10, summary: false },
      { node: node('a2', 2, { count: 0 }), message: assistantCall('dup'), blocks: [], tokens: 10, summary: false },
      { node: node('t2', 2, { base: 2 }), message: toolResult('dup', 'second'), blocks: [], tokens: 10, summary: false },
    ]
    const pairing = pairToolEntries(entries)
    expect(pairing.byResultEntryId.get('t1')?.callEntry.node.entryId).toBe('a1')
    expect(pairing.byResultEntryId.get('t2')?.callEntry.node.entryId).toBe('a2')
  })
})

describe('residue cleanup on compression', () => {
  const pricing = createPricing()

  function makeView(
    items: Array<{ node: AccNode; message: AgentMessage }>,
    tailTurns = 1,
  ) {
    const fold: AccFoldState = {
      nodes: items.map(item => item.node),
      records: [],
      depth: 0,
      turn: items.at(-1)?.node.turn ?? 0,
      next: 100,
      expect: 0,
      broken: false,
      accCallIds: new Set(),
    }
    const projected = items.map(item => ({
      sourceEntry: { id: item.node.entryId } as never,
      messages: [item.message],
    }))
    return {
      fold,
      view: buildView(fold, projected, pricing, {
        tailTurns,
        tailTokens: 0,
        tailUserMessages: 0,
        thinkingMode: 'independent',
      }),
    }
  }

  it('removes stale acc-hint and pure stub caller groups on strong compression while keeping protected tail', () => {
    const { fold, view } = makeView([
      { node: node('u1', 1, { base: 1, genuineUser: true }), message: userMessage('start') },
      { node: node('a1', 1, { count: 0 }), message: assistantCall('c1') },
      { node: node('t1', 1, { base: 2, stub: true }), message: toolResult('c1', '[stub]') },
      { node: node('h1', 1, { count: 0, hint: true }), message: hintMessage() },
      { node: node('u2', 2, { base: 3, genuineUser: true }), message: userMessage('tail') },
    ], 1)

    const plan = planWrites(
      view,
      fold,
      view.candidates,
      new Set(['u1']),
      'strong',
      true,
      'established: ok\nworkspace: clean\nremaining: continue',
      100,
      pricing,
    )
    expect(plan.record.voidedIds).toContain('a1')
    expect(plan.record.voidedIds).toContain('t1')
    expect(plan.record.voidedIds).toContain('h1')
    expect(plan.record.voidedIds).not.toContain('u2')
  })

  it('keeps stale acc-hint and pure stub caller before a kept business entry on normal compression', () => {
    const { fold, view } = makeView([
      { node: node('a1', 1, { count: 0 }), message: assistantCall('c1') },
      { node: node('t1', 1, { base: 1, stub: true }), message: toolResult('c1', '[stub]') },
      { node: node('h1', 1, { count: 0, hint: true }), message: hintMessage() },
      { node: node('u1', 1, { base: 2, genuineUser: true }), message: userMessage('kept business') },
      { node: node('u2', 2, { base: 3, genuineUser: true }), message: userMessage('compress me') },
      { node: node('u3', 3, { base: 4, genuineUser: true }), message: userMessage('tail') },
    ], 1)

    const plan = planWrites(
      view,
      fold,
      view.candidates,
      new Set(['u2']),
      'normal',
      false,
      'established: ok\nworkspace: clean\nremaining: continue',
      100,
      pricing,
    )
    expect(plan.record.voidedIds).not.toContain('a1')
    expect(plan.record.voidedIds).not.toContain('t1')
    expect(plan.record.voidedIds).not.toContain('h1')
    expect(plan.record.hostEntryId).toBe('u2')
  })
})

describe('concurrentCompressReason', () => {
  it('rejects compress_context when called alongside another tool call in the same step', () => {
    const parallel: AgentMessage = {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} },
        { type: 'toolCall', id: 'c2', name: 'compress_context', arguments: { keep: [], summary: 'x' } },
      ],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 1,
    }
    expect(concurrentCompressReason('c2', [parallel])).toContain('must be called alone')
    expect(concurrentCompressReason('c1', [assistantCall('c1', 'compress_context')])).toBeUndefined()
  })
})
