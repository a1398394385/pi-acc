/**
 * 分支折叠重建：从 Pi branch 条目重建稳定短号、节点事实与压缩写入组完整性。
 */

import type { ContextEditEntry, SessionEntry } from '@earendil-works/pi-coding-agent'
import {
  ACC_COMPRESS_CUSTOM_TYPE,
  ACC_HINT_CUSTOM_TYPE,
  ACC_SUMMARY_CUSTOM_TYPE,
  ACC_TOOL_NAMES,
  type AccCompressRecord,
  type AccFoldState,
  type AccNode,
  type AccNodeRole,
  type AccRewrite,
} from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isRewriteArray(value: unknown): value is AccRewrite[] {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        isRecord(item) &&
        typeof item.entryId === 'string' &&
        typeof item.dropThinking === 'boolean' &&
        typeof item.dropText === 'boolean',
    )
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * 解析并校验 `acc/compress` 自定义条目载荷。
 * @param data - `custom` entry 的 `data` 字段。
 * @returns 合法的压缩声明记录；字段缺失或类型不合法时返回 `null`。
 */
export function parseCompressRecord(data: unknown): AccCompressRecord | null {
  if (!isRecord(data)) return null
  if (data.hostEntryId !== null && typeof data.hostEntryId !== 'string') return null
  if (!isStringArray(data.voidedIds)) return null
  if (!isStringArray(data.stubbedIds)) return null
  if (!isRewriteArray(data.rewrites)) return null
  if (!isStringArray(data.compressedBlockIds)) return null
  if (!isStringArray(data.keepEntryIds)) return null
  if (data.method !== 'normal' && data.method !== 'strong') return null
  if (typeof data.forced !== 'boolean') return null
  if (typeof data.degradedAppend !== 'boolean') return null
  if (!isFiniteNumber(data.depth) || data.depth < 0) return null
  if (!isFiniteNumber(data.tokensBefore)) return null
  if (!isFiniteNumber(data.tokensAfter)) return null
  if (!isFiniteNumber(data.summaryTokens)) return null
  if (data.protectedTokens !== undefined && (!isFiniteNumber(data.protectedTokens) || data.protectedTokens < 0)) return null
  if (data.statusTokens !== undefined && !isFiniteNumber(data.statusTokens)) return null
  if (data.hints !== undefined && !isFiniteNumber(data.hints)) return null
  if (!isStringArray(data.supersedes)) return null
  if (typeof data.writeCount !== 'number' || !Number.isInteger(data.writeCount) || data.writeCount < 0) return null
  if (!isFiniteNumber(data.timestamp)) return null

  let decision: AccCompressRecord['decision']
  if (data.decision !== undefined) {
    if (!isRecord(data.decision)) return null
    const { turn, anchorEntryId } = data.decision
    if (turn !== null && (typeof turn !== 'number' || !Number.isInteger(turn) || turn < 0)) return null
    if (anchorEntryId !== null && typeof anchorEntryId !== 'string') return null
    decision = { turn, anchorEntryId }
  }

  const record: AccCompressRecord = {
    hostEntryId: data.hostEntryId,
    voidedIds: [...data.voidedIds],
    stubbedIds: [...data.stubbedIds],
    rewrites: data.rewrites.map(item => ({
      entryId: item.entryId,
      dropThinking: item.dropThinking,
      dropText: item.dropText,
    })),
    compressedBlockIds: [...data.compressedBlockIds],
    keepEntryIds: [...data.keepEntryIds],
    method: data.method,
    forced: data.forced,
    degradedAppend: data.degradedAppend,
    depth: data.depth,
    tokensBefore: data.tokensBefore,
    tokensAfter: data.tokensAfter,
    summaryTokens: data.summaryTokens,
    supersedes: [...data.supersedes],
    writeCount: data.writeCount,
    timestamp: data.timestamp,
  }
  if (decision !== undefined) record.decision = decision
  if (data.protectedTokens !== undefined) record.protectedTokens = data.protectedTokens
  if (data.statusTokens !== undefined) record.statusTokens = data.statusTokens
  if (data.hints !== undefined) record.hints = data.hints
  return record
}

/** 与 Pi `buildContextEntries` 保持完全一致的原生 compaction 裁剪规则。 */
function applyCompactionWindow(branchEntries: readonly SessionEntry[]): SessionEntry[] {
  let compactionIdx = -1
  for (let index = 0; index < branchEntries.length; index += 1) {
    if (branchEntries[index]?.type === 'compaction') compactionIdx = index
  }
  if (compactionIdx < 0) return [...branchEntries]
  const compaction = branchEntries[compactionIdx]!
  if (compaction.type !== 'compaction') return [...branchEntries]

  const kept: SessionEntry[] = [compaction]
  let foundFirstKept = false
  for (let index = 0; index < compactionIdx; index += 1) {
    const entry = branchEntries[index]!
    if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true
    if (foundFirstKept && !(entry.type === 'message' && entry.message.role === 'system')) {
      kept.push(entry)
    }
  }
  for (let index = compactionIdx + 1; index < branchEntries.length; index += 1) {
    kept.push(branchEntries[index]!)
  }
  return kept
}

interface RawNodeInfo {
  role: AccNodeRole
  count: number
  immutable: boolean
  isAccSummary: boolean
  isAccHint: boolean
}

function classifyEntry(entry: SessionEntry): RawNodeInfo | null {
  if (entry.type === 'message') {
    switch (entry.message.role) {
      case 'user':
        return { role: 'user', count: 1, immutable: false, isAccSummary: false, isAccHint: false }
      case 'assistant':
        return {
          role: 'assistant',
          count: entry.message.content.length > 0 ? 2 : 0,
          immutable: false,
          isAccSummary: false,
          isAccHint: false,
        }
      case 'toolResult':
        return { role: 'toolResult', count: 1, immutable: false, isAccSummary: false, isAccHint: false }
      case 'system':
        return { role: 'system', count: 0, immutable: true, isAccSummary: false, isAccHint: false }
      case 'bashExecution':
        return { role: 'bashExecution', count: 0, immutable: true, isAccSummary: false, isAccHint: false }
      case 'custom':
        return { role: 'custom', count: 1, immutable: false, isAccSummary: false, isAccHint: false }
      case 'branchSummary':
        return { role: 'branchSummary', count: 1, immutable: true, isAccSummary: false, isAccHint: false }
      case 'compactionSummary':
        return { role: 'compaction', count: 0, immutable: true, isAccSummary: false, isAccHint: false }
      default:
        return null
    }
  }
  if (entry.type === 'custom_message') {
    const isAccSummary = entry.customType === ACC_SUMMARY_CUSTOM_TYPE
    const isAccHint = entry.customType === ACC_HINT_CUSTOM_TYPE
    return {
      role: 'custom',
      count: isAccSummary || isAccHint ? 0 : 1,
      immutable: false,
      isAccSummary,
      isAccHint,
    }
  }
  if (entry.type === 'branch_summary') {
    if (!entry.summary) return null
    return { role: 'branchSummary', count: 1, immutable: true, isAccSummary: false, isAccHint: false }
  }
  if (entry.type === 'compaction') {
    return { role: 'compaction', count: 0, immutable: true, isAccSummary: false, isAccHint: false }
  }
  return null
}

type ExpectedMember =
  | { kind: 'edit_replace'; targetId: string }
  | { kind: 'edit_null'; targetId: string }
  | { kind: 'summary_message' }

interface PendingGroup {
  record: AccCompressRecord
  expected: ExpectedMember[]
  cursor: number
  summaryMessageIds: string[]
}

// 顺序必须与 src/writes.ts 的 writeDrafts 拼装顺序严格一致。
function buildExpectedMembers(record: AccCompressRecord): ExpectedMember[] {
  const expected: ExpectedMember[] = []
  if (record.hostEntryId !== null) {
    expected.push({ kind: 'edit_replace', targetId: record.hostEntryId })
  }
  for (const targetId of record.voidedIds) {
    expected.push({ kind: 'edit_null', targetId })
  }
  for (const targetId of record.stubbedIds) {
    expected.push({ kind: 'edit_replace', targetId })
  }
  for (const rewrite of record.rewrites) {
    expected.push({ kind: 'edit_replace', targetId: rewrite.entryId })
  }
  if (record.degradedAppend) {
    expected.push({ kind: 'summary_message' })
  }
  return expected
}

function matchesExpectedMember(entry: SessionEntry, expected: ExpectedMember): boolean {
  switch (expected.kind) {
    case 'edit_replace':
      return entry.type === 'context_edit' && entry.targetId === expected.targetId && entry.replacement !== null
    case 'edit_null':
      return entry.type === 'context_edit' && entry.targetId === expected.targetId && entry.replacement === null
    case 'summary_message':
      return entry.type === 'custom_message' && entry.customType === ACC_SUMMARY_CUSTOM_TYPE
  }
}

/**
 * 沿当前分支从根到叶折叠 ACC 状态。
 * 短号在节点进入分支时分配且永不回收；写入组完整性按完整分支顺序与成员预期逐条校验。
 * @param branchEntries - 从根到当前叶的 session entries。
 * @returns 重建后的折叠状态。
 */
export function foldBranch(branchEntries: readonly SessionEntry[]): AccFoldState {
  let next = 1
  let turn = 0
  let depth = 0
  let pendingGroup: PendingGroup | null = null
  let broken = false
  const accCallIds = new Set<string>()
  const records: AccCompressRecord[] = []
  const summaryIds = new Set<string>()
  const stubIds = new Set<string>()
  const rawNodesById = new Map<string, Omit<AccNode, 'stub' | 'summary' | 'genuineUser'>>()

  const commitPendingGroup = (group: PendingGroup): void => {
    depth = Math.max(depth, group.record.depth)
    if (group.record.hostEntryId !== null) summaryIds.add(group.record.hostEntryId)
    for (const id of group.record.stubbedIds) stubIds.add(id)
    for (const id of group.summaryMessageIds) summaryIds.add(id)
    records.push(group.record)
  }

  for (const entry of branchEntries) {
    if (entry.type === 'message' && entry.message.role === 'assistant') {
      for (const block of entry.message.content) {
        if (block.type === 'toolCall' && ACC_TOOL_NAMES.has(block.name)) {
          accCallIds.add(block.id)
        }
      }
    }

    if (entry.type === 'custom' && entry.customType === ACC_COMPRESS_CUSTOM_TYPE) {
      if (!broken) {
        if (pendingGroup !== null) {
          broken = true
          pendingGroup = null
        } else {
          const parsed = parseCompressRecord(entry.data)
          if (parsed === null) {
            broken = true
          } else {
            const expected = buildExpectedMembers(parsed)
            if (expected.length !== parsed.writeCount) {
              broken = true
            } else if (expected.length === 0) {
              commitPendingGroup({ record: parsed, expected, cursor: 0, summaryMessageIds: [] })
            } else {
              pendingGroup = { record: parsed, expected, cursor: 0, summaryMessageIds: [] }
            }
          }
        }
      }
      continue
    }

    const isAccSummaryMessage =
      entry.type === 'custom_message' && entry.customType === ACC_SUMMARY_CUSTOM_TYPE

    if (!broken) {
      if (pendingGroup !== null) {
        const expected = pendingGroup.expected[pendingGroup.cursor]
        if (expected !== undefined && matchesExpectedMember(entry, expected)) {
          if (isAccSummaryMessage) pendingGroup.summaryMessageIds.push(entry.id)
          pendingGroup.cursor += 1
          if (pendingGroup.cursor === pendingGroup.expected.length) {
            commitPendingGroup(pendingGroup)
            pendingGroup = null
          }
        } else {
          broken = true
          pendingGroup = null
        }
      } else if (isAccSummaryMessage) {
        broken = true
      }
    }

    const info = classifyEntry(entry)
    if (info === null) continue
    if (info.role === 'user') turn += 1

    const base = next
    next += info.count
    rawNodesById.set(entry.id, {
      entryId: entry.id,
      turn,
      base,
      count: info.count,
      role: info.role,
      hint: info.isAccHint,
      immutable: info.immutable,
    })
  }

  const expect = pendingGroup === null ? 0 : pendingGroup.expected.length - pendingGroup.cursor
  if (expect > 0) {
    broken = true
  }

  // 与 Pi buildSessionProjection 保持一致：仅在 compaction 窗口内的 context_edit 生效，且旧 compaction 不产出消息。
  const contextEntries = applyCompactionWindow(branchEntries)
  const edits = new Map<string, ContextEditEntry>()
  for (const entry of contextEntries) {
    if (entry.type === 'context_edit') edits.set(entry.targetId, entry)
  }

  const nodes: AccNode[] = []
  for (let index = 0; index < contextEntries.length; index += 1) {
    const entry = contextEntries[index]!
    if (entry.type === 'compaction' && index > 0) continue
    if (edits.get(entry.id)?.replacement === null) continue
    const raw = rawNodesById.get(entry.id)
    if (raw === undefined) continue
    const summary = summaryIds.has(entry.id)
    nodes.push({
      ...raw,
      stub: stubIds.has(entry.id),
      summary,
      genuineUser: raw.role === 'user' && !summary,
    })
  }

  return {
    next,
    nodes,
    turn,
    depth,
    expect,
    broken,
    accCallIds,
    records,
  }
}
