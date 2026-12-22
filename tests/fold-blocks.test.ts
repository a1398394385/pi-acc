/**
 * 折叠重建、块模型、清单渲染与锚点计价的单元测试（使用真实 SessionManager.inMemory）。
 */

import type { AssistantMessage, ToolCall, ToolResultMessage, Usage, UserMessage } from '@earendil-works/pi-ai'
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { blockId, buildView, protectedEntryIndices, renderManifest } from '../src/blocks.ts'
import { foldBranch, parseCompressRecord } from '../src/fold.ts'
import { anchorOf, currentRoute, localTokens, pricing, totalTokens } from '../src/measure.ts'
import { ACC_COMPRESS_CUSTOM_TYPE, ACC_HINT_CUSTOM_TYPE, ACC_SUMMARY_CUSTOM_TYPE, type AccCompressRecord } from '../src/types.ts'

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }

function makeUsage(input = 100, cacheRead = 0, cacheWrite = 0, output = 20): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: ZERO_COST,
  }
}

function makeUser(text: string, timestamp = 1): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp }
}

function makeAssistant(
  content: AssistantMessage['content'],
  options?: { provider?: string; model?: string; usage?: Usage; timestamp?: number },
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'anthropic-messages',
    provider: options?.provider ?? 'anthropic',
    model: options?.model ?? 'claude-sonnet-4-5',
    usage: options?.usage ?? makeUsage(),
    stopReason: content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop',
    timestamp: options?.timestamp ?? 2,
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

function makeRecord(overrides: Partial<AccCompressRecord> = {}): AccCompressRecord {
  return {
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
    tokensBefore: 1000,
    tokensAfter: 500,
    summaryTokens: 100,
    supersedes: [],
    writeCount: 0,
    timestamp: 100,
    ...overrides,
  }
}

const DEFAULT_VIEW_PARAMS = {
  tailTurns: 0,
  tailTokens: 0,
  tailUserMessages: 0,
  thinkingMode: 'independent' as const,
}

describe('foldBranch 与短号稳定性', () => {
  it('按规则分配短号且 context_edit 移除节点后永不回收', () => {
    const sm = SessionManager.inMemory()
    sm.appendMessage({ role: 'system', content: 'system prompt', timestamp: 0 })
    const u1 = sm.appendMessage(makeUser('hello'))
    const a1 = sm.appendMessage(
      makeAssistant([
        { type: 'thinking', thinking: 'pondering' },
        { type: 'text', text: 'calling tool' },
        makeToolCall('c1', 'read', { description: 'read package json', path: 'package.json' }),
      ]),
    )
    const r1 = sm.appendMessage(makeToolResult('c1', 'read', 'contents of package.json'))
    const hint = sm.appendCustomMessageEntry(ACC_HINT_CUSTOM_TYPE, 'pressure hint', false)
    sm.appendMessage({
      role: 'bashExecution',
      command: 'ls',
      output: 'README.md',
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 4,
    })

    // 删除 u1 后再追加 u2，短号不应复用 u1 的 1
    sm.appendContextEdit(u1, null)
    const u2 = sm.appendMessage(makeUser('second user'))

    const branch = sm.getBranch()
    const fold = foldBranch(branch)
    const projection = sm.buildSessionProjection()

    expect(fold.broken).toBe(false)
    expect(fold.expect).toBe(0)
    // u1(1), a1(2,3), r1(4), hint(0), bash(0), u2(5) -> next=6
    expect(fold.next).toBe(6)

    const byId = new Map(fold.nodes.map(node => [node.entryId, node]))
    expect(byId.has(u1)).toBe(false)
    expect(byId.get(a1)?.base).toBe(2)
    expect(byId.get(a1)?.count).toBe(2)
    expect(byId.get(r1)?.base).toBe(4)
    expect(byId.get(hint)?.count).toBe(0)
    expect(byId.get(hint)?.hint).toBe(true)
    expect(byId.get(u2)?.base).toBe(5)

    // 与 buildSessionProjection 的可见条目顺序严格一致
    const projectedIds = projection.entries.filter(entry => entry.messages.length === 1).map(entry => entry.sourceEntry.id)
    expect(fold.nodes.map(node => node.entryId)).toEqual(projectedIds)
  })

  it('/tree 分支各自独立折叠且短号确定', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('root'))
    const a1 = sm.appendMessage(makeAssistant([{ type: 'text', text: 'shared reply' }]))

    // 分支 A
    const aUser = sm.appendMessage(makeUser('branch A'))
    const foldA = foldBranch(sm.getBranch())

    // 切回 a1 建分支 B
    sm.branch(a1)
    const bUser = sm.appendMessage(makeUser('branch B'))
    const bReply = sm.appendMessage(makeAssistant([{ type: 'text', text: 'branch B reply' }]))
    const foldB = foldBranch(sm.getBranch())

    expect(foldA.nodes.map(node => node.entryId)).toEqual([u1, a1, aUser])
    expect(foldA.next).toBe(5)

    expect(foldB.nodes.map(node => node.entryId)).toEqual([u1, a1, bUser, bReply])
    expect(foldB.nodes.find(node => node.entryId === bUser)?.base).toBe(4)
    expect(foldB.nodes.find(node => node.entryId === bReply)?.base).toBe(5)
    expect(foldB.next).toBe(7)
  })

  it('原生 compaction 裁剪保留 firstKeptEntryId 之后节点并排除 system，且不回收短号', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('old user'))
    const a1 = sm.appendMessage(makeAssistant([{ type: 'text', text: 'old reply' }]))
    const u2 = sm.appendMessage(makeUser('kept user'))
    const sysInWindow = sm.appendMessage({ role: 'system', content: 'mid system', timestamp: 5 })
    const a2 = sm.appendMessage(makeAssistant([{ type: 'text', text: 'kept reply' }]))
    const c1 = sm.appendCompaction('first compaction', u2, 200)
    const u3 = sm.appendMessage(makeUser('after compaction'))
    const c2 = sm.appendCompaction('second compaction', u2, 300)
    const u4 = sm.appendMessage(makeUser('latest user'))

    const branch = sm.getBranch()
    const fold = foldBranch(branch)
    const projection = sm.buildSessionProjection()

    expect(fold.broken).toBe(false)
    // u1(1), a1(2,3), u2(4), sys(0), a2(5,6), c1(0), u3(7), c2(0), u4(8) -> next=9
    expect(fold.next).toBe(9)
    const visibleIds = fold.nodes.map(node => node.entryId)
    expect(visibleIds).toEqual([c2, u2, a2, u3, u4])
    expect(visibleIds).not.toContain(u1)
    expect(visibleIds).not.toContain(a1)
    expect(visibleIds).not.toContain(sysInWindow)
    expect(visibleIds).not.toContain(c1)

    expect(fold.nodes.find(node => node.entryId === c2)?.immutable).toBe(true)
    const projectedIds = projection.entries.filter(entry => entry.messages.length > 0).map(entry => entry.sourceEntry.id)
    expect(visibleIds).toEqual(projectedIds)
  })
})

describe('acc/compress 写入组校验', () => {
  it('parseCompressRecord 校验必填字段并保留可选统计字段', () => {
    const valid = makeRecord({ statusTokens: 1200, hints: 2 })
    expect(parseCompressRecord(valid)).toEqual(valid)
    expect(parseCompressRecord(null)).toBeNull()
    expect(parseCompressRecord({ ...valid, method: 'invalid' })).toBeNull()
    expect(parseCompressRecord({ ...valid, writeCount: -1 })).toBeNull()
    expect(parseCompressRecord({ ...valid, writeCount: 1.5 })).toBeNull()
  })

  it('写入组末尾缺成员时标记 broken 且不发布记录', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('hello'))
    const u2 = sm.appendMessage(makeUser('bye'))
    sm.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: u1, voidedIds: [u2], writeCount: 2 }),
    )
    sm.appendContextEdit(u1, { content: [{ type: 'text', text: 'summary' }] })

    const fold = foldBranch(sm.getBranch())
    expect(fold.broken).toBe(true)
    expect(fold.expect).toBe(1)
    expect(fold.records).toEqual([])
    expect(fold.nodes.find(node => node.entryId === u1)?.summary).toBe(false)
  })

  it('错目标、错操作、其他编辑凑数或声明条数不符均判 broken 且不污染 summaryIds/records', () => {
    // 1. 错目标 context_edit
    const smWrongTarget = SessionManager.inMemory()
    const w1 = smWrongTarget.appendMessage(makeUser('w1'))
    const w2 = smWrongTarget.appendMessage(makeUser('w2'))
    smWrongTarget.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: w1, writeCount: 1 }),
    )
    smWrongTarget.appendContextEdit(w2, { content: [{ type: 'text', text: 'summary' }] })
    const foldWrongTarget = foldBranch(smWrongTarget.getBranch())
    expect(foldWrongTarget.broken).toBe(true)
    expect(foldWrongTarget.expect).toBe(0)
    expect(foldWrongTarget.records).toEqual([])
    expect(foldWrongTarget.nodes.find(node => node.entryId === w1)?.summary).toBe(false)
    expect(foldWrongTarget.nodes.find(node => node.entryId === w2)?.summary).toBe(false)

    // 2. 错操作（声明 host replace，实际为 null）
    const smWrongOp = SessionManager.inMemory()
    const o1 = smWrongOp.appendMessage(makeUser('o1'))
    smWrongOp.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: o1, writeCount: 1 }),
    )
    smWrongOp.appendContextEdit(o1, null)
    const foldWrongOp = foldBranch(smWrongOp.getBranch())
    expect(foldWrongOp.broken).toBe(true)
    expect(foldWrongOp.expect).toBe(0)
    expect(foldWrongOp.records).toEqual([])
    expect(foldWrongOp.nodes.find(node => node.entryId === o1)?.summary).toBeFalsy()

    // 3. 被其他合法编辑凑满条数（声明 voidedIds: [p2]，实际给了 p3 replace）
    const smFiller = SessionManager.inMemory()
    const p1 = smFiller.appendMessage(makeUser('p1'))
    const p2 = smFiller.appendMessage(makeUser('p2'))
    const p3 = smFiller.appendMessage(makeUser('p3'))
    smFiller.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: p1, voidedIds: [p2], stubbedIds: [], writeCount: 2 }),
    )
    smFiller.appendContextEdit(p1, { content: [{ type: 'text', text: 'summary' }] })
    smFiller.appendContextEdit(p3, null)
    const foldFiller = foldBranch(smFiller.getBranch())
    expect(foldFiller.broken).toBe(true)
    expect(foldFiller.expect).toBe(0)
    expect(foldFiller.records).toEqual([])
    expect(foldFiller.nodes.find(node => node.entryId === p1)?.summary).toBe(false)

    // 4. writeCount 与预期成员数不符
    const smMismatch = SessionManager.inMemory()
    const m1 = smMismatch.appendMessage(makeUser('m1'))
    smMismatch.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: m1, writeCount: 2 }),
    )
    smMismatch.appendContextEdit(m1, { content: [{ type: 'text', text: 'summary' }] })
    const foldMismatch = foldBranch(smMismatch.getBranch())
    expect(foldMismatch.broken).toBe(true)
    expect(foldMismatch.expect).toBe(0)
    expect(foldMismatch.records).toEqual([])
    expect(foldMismatch.nodes.find(node => node.entryId === m1)?.summary).toBe(false)

    // 5. 降级追加但末尾缺 acc-summary
    const smMissingSummary = SessionManager.inMemory()
    const d1 = smMissingSummary.appendMessage(makeUser('d1'))
    smMissingSummary.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: null, voidedIds: [d1], degradedAppend: true, writeCount: 2 }),
    )
    smMissingSummary.appendContextEdit(d1, null)
    const foldMissingSummary = foldBranch(smMissingSummary.getBranch())
    expect(foldMissingSummary.broken).toBe(true)
    expect(foldMissingSummary.expect).toBe(1)
    expect(foldMissingSummary.records).toEqual([])
    expect(foldMissingSummary.nodes.every(node => !node.summary)).toBe(true)
  })

  it('写入组中间夹入普通消息时标记 broken', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('hello'))
    sm.appendCustomEntry(ACC_COMPRESS_CUSTOM_TYPE, makeRecord({ hostEntryId: u1, writeCount: 1 }))
    sm.appendMessage(makeUser('intruder'))
    sm.appendContextEdit(u1, { content: [{ type: 'text', text: 'summary' }] })

    const fold = foldBranch(sm.getBranch())
    expect(fold.broken).toBe(true)
  })

  it('孤立 acc-summary 或非法载荷均标记 broken', () => {
    const sm1 = SessionManager.inMemory()
    sm1.appendCustomMessageEntry(ACC_SUMMARY_CUSTOM_TYPE, 'orphan summary', false)
    expect(foldBranch(sm1.getBranch()).broken).toBe(true)

    const sm2 = SessionManager.inMemory()
    sm2.appendCustomEntry(ACC_COMPRESS_CUSTOM_TYPE, { bad: true })
    expect(foldBranch(sm2.getBranch()).broken).toBe(true)

    const sm3 = SessionManager.inMemory()
    const u1 = sm3.appendMessage(makeUser('u1'))
    sm3.appendCustomEntry(ACC_COMPRESS_CUSTOM_TYPE, makeRecord({ hostEntryId: u1, writeCount: 1 }))
    sm3.appendCustomEntry(ACC_COMPRESS_CUSTOM_TYPE, makeRecord({ writeCount: 0 }))
    expect(foldBranch(sm3.getBranch()).broken).toBe(true)
  })

  it('合法写入组收齐后保持 !broken 并记录 summary/stub/depth', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('u1'))
    const a1 = sm.appendMessage(makeAssistant([makeToolCall('c1', 'read', { path: 'a.ts' })]))
    const r1 = sm.appendMessage(makeToolResult('c1', 'read', 'large output'))
    sm.appendCustomEntry(
      ACC_COMPRESS_CUSTOM_TYPE,
      makeRecord({ hostEntryId: u1, stubbedIds: [r1], writeCount: 2, depth: 2 }),
    )
    sm.appendContextEdit(u1, { content: [{ type: 'text', text: 'summary' }] })
    sm.appendContextEdit(r1, { content: [{ type: 'text', text: 'stub' }] })

    const fold = foldBranch(sm.getBranch())
    expect(fold.broken).toBe(false)
    expect(fold.expect).toBe(0)
    expect(fold.depth).toBe(2)
    expect(fold.nodes.find(node => node.entryId === u1)?.summary).toBe(true)
    expect(fold.nodes.find(node => node.entryId === u1)?.genuineUser).toBe(false)
    expect(fold.nodes.find(node => node.entryId === r1)?.stub).toBe(true)
    expect(fold.nodes.find(node => node.entryId === a1)?.summary).toBe(false)
  })
})

describe('buildView / protectedEntryIndices / renderManifest', () => {
  it('with-tools 模式下含 toolCall 的 thinking 块不进候选，工具意图优先取 description', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('inspect files'))
    const a1 = sm.appendMessage(
      makeAssistant([
        { type: 'thinking', thinking: 'let me inspect' },
        { type: 'text', text: 'checking now' },
        makeToolCall('c1', 'read', { description: 'load config', path: 'tsconfig.json' }),
        makeToolCall('c2', 'grep', { pattern: 'foo' }),
      ]),
    )
    const r1 = sm.appendMessage(makeToolResult('c1', 'read', 'tsconfig body'))
    const r2 = sm.appendMessage(makeToolResult('c2', 'grep', 'grep body'))
    const accCall = sm.appendMessage(makeAssistant([makeToolCall('acc1', 'context_status', {})]))
    const accRes = sm.appendMessage(makeToolResult('acc1', 'context_status', 'status report'))

    const branch: SessionEntry[] = sm.getBranch()
    const fold = foldBranch(branch)
    const projection = sm.buildSessionProjection()

    expect(fold.accCallIds.has('acc1')).toBe(true)

    const independent = buildView(fold, projection.entries, pricing, DEFAULT_VIEW_PARAMS)
    const withTools = buildView(fold, projection.entries, pricing, {
      ...DEFAULT_VIEW_PARAMS,
      thinkingMode: 'with-tools',
    })

    const independentIds = independent.candidates.map(block => blockId(block.ref.entryId, block.ref.part))
    const withToolsIds = withTools.candidates.map(block => blockId(block.ref.entryId, block.ref.part))

    expect(independentIds).toContain(`${a1}#r`)
    expect(independentIds).toContain(`${a1}#t`)
    expect(independentIds).toContain(u1)
    expect(independentIds).toContain(r1)
    expect(independentIds).toContain(r2)
    expect(independentIds).not.toContain(accRes)
    expect(independentIds).not.toContain(accCall)

    expect(withToolsIds).not.toContain(`${a1}#r`)
    expect(withToolsIds).toContain(`${a1}#t`)

    expect(independent.candidates.find(block => block.ref.entryId === r1)?.intent).toBe('read: load config')
    expect(independent.candidates.find(block => block.ref.entryId === r2)?.intent).toBe('grep: {"pattern":"foo"}')
  })

  it('protectedEntryIndices 按 tailTurns / tailTokens 先触发者停并并入 tailUserMessages', () => {
    const sm = SessionManager.inMemory()
    const u1 = sm.appendMessage(makeUser('turn 1 user'))
    sm.appendMessage(makeAssistant([{ type: 'text', text: 'x'.repeat(200) }]))
    const u2 = sm.appendMessage(makeUser('turn 2 user'))
    sm.appendMessage(makeAssistant([{ type: 'text', text: 'y'.repeat(200) }]))
    const u3 = sm.appendMessage(makeUser('turn 3 user'))
    sm.appendMessage(makeAssistant([{ type: 'text', text: 'z'.repeat(20) }]))

    const fold = foldBranch(sm.getBranch())
    const projection = sm.buildSessionProjection()
    const view = buildView(fold, projection.entries, pricing, {
      tailTurns: 1,
      tailTokens: 1000,
      tailUserMessages: 2,
      thinkingMode: 'independent',
    })

    const protectedIds = new Set([...view.protectedIndices].map(index => view.entries[index]?.node.entryId))
    expect(protectedIds.has(u3)).toBe(true)
    expect(protectedIds.has(u2)).toBe(true)
    expect(protectedIds.has(u1)).toBe(false)

    const tokenCapped = protectedEntryIndices(view.entries, {
      tailTurns: 10,
      tailTokens: 10,
      tailUserMessages: 0,
    })
    expect(tokenCapped.size).toBeLessThan(view.entries.length)
  })

  it('renderManifest 按 token 降序、同大小按短号升序渲染并在超预算时豁免', () => {
    const candidates = [
      { ref: { entryId: 'e1', part: 'user' as const }, number: 5, tokens: 100, age: 2, intent: 'alpha' },
      { ref: { entryId: 'e2', part: 'user' as const }, number: 2, tokens: 200, age: 3, intent: 'beta' },
      { ref: { entryId: 'e3', part: 'user' as const }, number: 3, tokens: 100, age: 1, intent: 'gamma' },
    ]
    const firstLineCost = pricing.text('b2 | 200 | 3t | beta')
    const secondLineCost = pricing.text('b3 | 100 | 1t | gamma')

    const partial = renderManifest(candidates, pricing, firstLineCost + secondLineCost)
    expect(partial.numbers).toEqual([2, 3])
    expect(partial.exempt).toBe(1)
    expect(partial.text).toBe('b2 | 200 | 3t | beta\nb3 | 100 | 1t | gamma')

    const empty = renderManifest(candidates, pricing, 1)
    expect(empty.numbers).toEqual([])
    expect(empty.exempt).toBe(3)
    expect(empty.text).toBe('')
  })
})

describe('measure 计价与锚点外推', () => {
  it('支持子块计价、currentRoute、有效锚点外推与各类退回本地估算场景', () => {
    const u1 = makeUser('hello world')
    const a1 = makeAssistant(
      [
        { type: 'thinking', thinking: 'abcd'.repeat(10) },
        { type: 'text', text: 'efgh'.repeat(5) },
      ],
      { provider: 'anthropic', model: 'claude-sonnet-4-5', usage: makeUsage(800, 150, 50) },
    )
    const u2 = makeUser('follow up question with more text'.repeat(4))

    expect(pricing.message(a1, [a1.content[0]!])).toBe(10)
    expect(pricing.message(a1, [a1.content[1]!])).toBe(5)
    expect(currentRoute([u1])).toBeUndefined()
    expect(currentRoute([u1, a1, u2])).toEqual({ provider: 'anthropic', model: 'claude-sonnet-4-5' })

    const sm = SessionManager.inMemory()
    sm.appendMessage(u1)
    const a1Id = sm.appendMessage(a1)
    const projection1 = sm.buildSessionProjection()

    const zeroAnchor = anchorOf(
      makeAssistant([{ type: 'text', text: 'hi' }], { usage: makeUsage(0, 0, 0) }),
      'a0',
      projection1.entries,
    )
    expect(zeroAnchor).toBeNull()

    expect(anchorOf(a1, 'missing-id', projection1.entries)).toBeNull()

    const anchor = anchorOf(a1, a1Id, projection1.entries)
    expect(anchor).not.toBeNull()
    expect(anchor!.promptTokens).toBe(1000)
    expect(anchor!.local).toBe(pricing.message(u1))

    // 同轮带有大 toolResult 时，anchorOf 不包含当前 assistant 与同轮后续 toolResult
    const smWithTool = SessionManager.inMemory()
    const uTool = makeUser('run tool')
    const aTool = makeAssistant(
      [{ type: 'text', text: 'calling' }, makeToolCall('tc1', 'read', { path: 'big.txt' })],
      { provider: 'anthropic', model: 'claude-sonnet-4-5', usage: makeUsage(500, 0, 0) },
    )
    const hugeResult = makeToolResult('tc1', 'read', 'x'.repeat(4000))
    smWithTool.appendMessage(uTool)
    const aToolId = smWithTool.appendMessage(aTool)
    smWithTool.appendMessage(hugeResult)
    const toolAnchor = anchorOf(aTool, aToolId, smWithTool.buildSessionProjection().entries)
    expect(toolAnchor).not.toBeNull()
    expect(toolAnchor!.local).toBe(pricing.message(uTool))

    const messages = [u1, a1, u2]
    const local = localTokens(messages)
    const branchIds = new Set(['u1', a1Id, 'u2'])
    const route = currentRoute(messages)

    const extrapolated = totalTokens(messages, anchor, route, branchIds)
    expect(extrapolated).toBe(1000 + (local - anchor!.local))

    // 锚点不在当前分支 -> 退回 local
    expect(totalTokens(messages, anchor, route, new Set(['u1', 'u2']))).toBe(local)
    // 路由切换 -> 退回 local
    expect(totalTokens(messages, anchor, { provider: 'openai', model: 'gpt-5' }, branchIds)).toBe(local)
    // 外推值 <= 0 -> 退回 local
    const hugeLocalAnchor = { ...anchor!, promptTokens: 5, local: 10_000 }
    expect(totalTokens(messages, hugeLocalAnchor, route, branchIds)).toBe(local)
  })
})
