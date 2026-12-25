/**
 * 压缩写入计划：把压缩目标集翻译成保持工具配对不变量与写入组原子性的 Pi `SessionBoundaryDraft` 序列。
 */

import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { SessionBoundaryDraft } from '@earendil-works/pi-coding-agent'
import { blockId, pairToolEntries, toolCallKey, type AccView } from './blocks.ts'
import type { AccPricing } from './measure.ts'
import {
  ACC_COMPRESS_CUSTOM_TYPE,
  ACC_SUMMARY_CUSTOM_TYPE,
  ACC_TOOL_NAMES,
  type AccBlock,
  type AccCompressRecord,
  type AccFoldState,
  type AccRewrite,
  type AccWritePlan,
} from './types.ts'

/** 摘要正文前的统一说明。 */
export const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint of earlier history. Continue from the messages after it; do not repeat work it already records.'

/** 调用方保留时被压缩工具结果的残桩占位文本。 */
export const STUB_RESULT_TEXT =
  '[Tool result folded into the compression summary. Call the tool again if you need its output.]'

function filterAssistantContent(
  message: AssistantMessage,
  dropThinking: boolean,
  dropText: boolean,
  accCallIdsToDrop: ReadonlySet<string>,
): AssistantMessage['content'] {
  return message.content.filter((block) => {
    if (block.type === 'thinking') return !dropThinking
    if (block.type === 'text') return !dropText
    if (block.type === 'toolCall') return !accCallIdsToDrop.has(block.id)
    return true
  })
}

/**
 * 生成一次压缩提交给 `turn_end` 的写入计划。
 * 保证工具调用与结果成对、不可编辑节点不被修改、且 `record.writeCount === drafts.length - 1`。
 * @param view - 压缩前块视图。
 * @param fold - 当前分支折叠状态。
 * @param manifest - 当轮清单块列表（未压缩部分记为 `keepEntryIds`）。
 * @param compressedIds - 被选为压缩目标的块标识集合。
 * @param method - `normal` 原位折叠；`strong` 同步重置冻结区与旧摘要。
 * @param forced - 是否由宿主强制轮触发。
 * @param body - 摘要正文。
 * @param tokensBefore - 压缩前请求总量估算 token。
 * @param pricing - 启发式计价器。
 * @param thinkingMode - thinking 块压缩模式，默认 `'independent'`。
 * @param extras - 可选附加统计字段（提示计数、状态返回 token、时间戳）。
 * @returns 完整写入计划。
 */
export function planWrites(
  view: AccView,
  fold: AccFoldState,
  manifest: readonly AccBlock[],
  compressedIds: ReadonlySet<string>,
  method: 'normal' | 'strong',
  forced: boolean,
  body: string,
  tokensBefore: number,
  pricing: AccPricing,
  thinkingMode: 'independent' | 'with-tools' = 'independent',
  extras?: {
    decision?: AccCompressRecord['decision']
    hints?: number
    statusTokens?: number
    timestamp?: number
  },
): AccWritePlan {
  const strong = method === 'strong'
  const targets = new Set(compressedIds)
  if (strong) {
    for (let index = 0; index <= view.zoneEdge && index < view.entries.length; index += 1) {
      const entry = view.entries[index]!
      if (entry.node.immutable || view.protectedIndices.has(index)) continue
      for (const block of entry.blocks) {
        targets.add(blockId(block.ref.entryId, block.ref.part))
      }
    }
  }

  const pairing = pairToolEntries(view.entries)
  const entryIndexById = new Map<string, number>()
  view.entries.forEach((item, idx) => entryIndexById.set(item.node.entryId, idx))
  const inAccCleanupScope = (index: number): boolean => index > view.zoneEdge || strong

  const removed = new Set<string>()
  const rewrites: AccRewrite[] = []
  const rewriteDrafts: SessionBoundaryDraft[] = []
  const rewriteReplacementById = new Map<string, AssistantMessage['content']>()
  const compressedBlocks: AccBlock[] = []
  const supersedes: string[] = []
  const deferredStubCallerIndices: number[] = []
  let firstPrimaryMutationIndex = -1
  const markPrimaryMutation = (index: number): void => {
    if (firstPrimaryMutationIndex === -1) firstPrimaryMutationIndex = index
  }
  let supersededTokens = 0

  // 先处理 assistant 调用方：确保被移除或改写的 toolCall 对应结果同步加入 removed，避免顺序敏感产生孤儿。
  for (let index = 0; index < view.entries.length; index += 1) {
    const entry = view.entries[index]!
    if (entry.node.immutable || entry.message.role !== 'assistant') continue
    const message = entry.message
    const isProtected = view.protectedIndices.has(index)
    const pairs = pairing.byCallEntryId.get(entry.node.entryId) ?? []

    const accCallIdsToDrop = new Set<string>()
    if (inAccCleanupScope(index) && !isProtected) {
      for (const pair of pairs) {
        // 尚未回执、结果不可编辑或结果已进入保护区的调用必须保留，避免破坏配对或误删保护区。
        const resultIndex = pair.resultEntry === undefined ? undefined : entryIndexById.get(pair.resultEntry.node.entryId)
        const resultProtected = resultIndex !== undefined && view.protectedIndices.has(resultIndex)
        if (
          ACC_TOOL_NAMES.has(pair.callBlock.name) &&
          pair.resultEntry !== undefined &&
          !pair.resultEntry.node.immutable &&
          !resultProtected
        ) {
          accCallIdsToDrop.add(pair.callBlock.id)
        }
      }
    }

    const dropped = entry.blocks.filter(block => targets.has(blockId(block.ref.entryId, block.ref.part)))
    compressedBlocks.push(...dropped)

    const hasToolCall = message.content.some(block => block.type === 'toolCall')
    const hasThinking = message.content.some(block => block.type === 'thinking')
    const hasAccCallToDrop = accCallIdsToDrop.size > 0
    const inFrozen = strong && index <= view.zoneEdge && !isProtected

    const thinkingFollowsTools = thinkingMode === 'with-tools' && !isProtected && hasToolCall
    const dropThinking =
      thinkingFollowsTools ||
      entry.blocks.some(block => block.ref.part === 'thinking' && targets.has(blockId(block.ref.entryId, 'thinking')))
    const dropText = entry.blocks.some(
      block => block.ref.part === 'text' && targets.has(blockId(block.ref.entryId, 'text')),
    )

    const anyResultTargeted = pairs.some(pair =>
      pair.resultEntry !== undefined
      && pair.resultEntry.blocks.some(item => targets.has(blockId(item.ref.entryId, item.ref.part))),
    )
    const touched = dropped.length > 0 || hasAccCallToDrop || (thinkingFollowsTools && hasThinking) || inFrozen || anyResultTargeted
    const rest = filterAssistantContent(message, dropThinking, dropText, accCallIdsToDrop)
    let hasStubResult = false
    let hasLiveTargetedResult = false
    const resultsLeave = rest.every((block) => {
      if (block.type !== 'toolCall') return true
      const pair = pairing.byCallKey.get(toolCallKey(entry.node.entryId, block.id))
      if (pair === undefined || pair.resultEntry === undefined || pair.resultEntry.node.immutable) return false
      // 旧残桩不进候选清单，无法通过 targets 命中；在本次清理范围内且残桩与调用方都不在保护尾时，
      // 允许随整组一起离开，避免全残桩调用壳永久滞留。
      if (pair.resultEntry.node.stub) {
        hasStubResult = true
        const resultIndex = entryIndexById.get(pair.resultEntry.node.entryId)
        const resultProtected = resultIndex !== undefined && view.protectedIndices.has(resultIndex)
        return inAccCleanupScope(index) && !isProtected && !resultProtected
      }
      const leaves = pair.resultEntry.blocks.every(item => targets.has(blockId(item.ref.entryId, item.ref.part)))
      if (leaves) hasLiveTargetedResult = true
      return leaves
    })

    if (rest.every(block => block.type === 'toolCall') && resultsLeave) {
      if (!strong && hasStubResult && !hasLiveTargetedResult && !dropThinking && !dropText && !hasAccCallToDrop) {
        // 普通压缩下，纯旧残桩组暂缓到前缀边界确定后再决定是否清理，避免跨越保留业务块破坏左侧 KV 缓存。
        deferredStubCallerIndices.push(index)
        continue
      }
      if (touched || hasStubResult) {
        markPrimaryMutation(index)
        removed.add(entry.node.entryId)
        for (const pair of pairs) {
          if (pair.resultEntry !== undefined && !pair.resultEntry.node.immutable) {
            removed.add(pair.resultEntry.node.entryId)
          }
        }
        continue
      }
    }

    const effectiveDropThinking = dropped.some(block => block.ref.part === 'thinking')
    const effectiveDropText = dropped.some(block => block.ref.part === 'text')
    let effectiveAccCallIdsToDrop = accCallIdsToDrop
    if (thinkingMode === 'with-tools' && effectiveAccCallIdsToDrop.size > 0) {
      const candidateContent = filterAssistantContent(
        message,
        effectiveDropThinking,
        effectiveDropText,
        effectiveAccCallIdsToDrop,
      )
      // with-tools 模式下禁止留下只含 thinking 的消息。
      if (candidateContent.length > 0 && candidateContent.every(block => block.type === 'thinking')) {
        effectiveAccCallIdsToDrop = new Set()
      }
    }
    const dropAccCallsInRewrite = effectiveAccCallIdsToDrop.size > 0
    if (effectiveDropThinking || effectiveDropText || dropAccCallsInRewrite) {
      markPrimaryMutation(index)
      const replacementContent = filterAssistantContent(
        message,
        effectiveDropThinking,
        effectiveDropText,
        effectiveAccCallIdsToDrop,
      )
      rewrites.push({
        entryId: entry.node.entryId,
        dropThinking: effectiveDropThinking,
        dropText: effectiveDropText,
      })
      rewriteDrafts.push({
        type: 'context_edit',
        targetId: entry.node.entryId,
        replacement: { content: replacementContent },
      })
      rewriteReplacementById.set(entry.node.entryId, replacementContent)
      if (dropAccCallsInRewrite) {
        for (const pair of pairs) {
          if (
            effectiveAccCallIdsToDrop.has(pair.callBlock.id) &&
            pair.resultEntry !== undefined &&
            !pair.resultEntry.node.immutable
          ) {
            removed.add(pair.resultEntry.node.entryId)
          }
        }
      }
    }
  }

  const stubbedIds: string[] = []
  for (let index = 0; index < view.entries.length; index += 1) {
    const entry = view.entries[index]!
    if (entry.node.immutable || entry.message.role === 'assistant') continue
    const isProtected = view.protectedIndices.has(index)
    const dropped = entry.blocks.filter(block => targets.has(blockId(block.ref.entryId, block.ref.part)))
    compressedBlocks.push(...dropped)
    const inFrozen = strong && index <= view.zoneEdge && !isProtected

    if (entry.message.role === 'toolResult') {
      const pair = pairing.byResultEntryId.get(entry.node.entryId)
      const isOrphanAccResult =
        inAccCleanupScope(index) &&
        !isProtected &&
        pair === undefined &&
        ACC_TOOL_NAMES.has(entry.message.toolName)
      if (isOrphanAccResult || removed.has(entry.node.entryId)) {
        removed.add(entry.node.entryId)
        continue
      }
      if (dropped.length > 0) {
        markPrimaryMutation(index)
        if (pair === undefined || removed.has(pair.callEntry.node.entryId)) {
          removed.add(entry.node.entryId)
        } else {
          stubbedIds.push(entry.node.entryId)
        }
      }
      continue
    }

    if (dropped.length > 0 || (inFrozen && (entry.blocks.length === 0 || entry.summary))) {
      if (dropped.length > 0) markPrimaryMutation(index)
      removed.add(entry.node.entryId)
      if (entry.summary) {
        supersedes.push(entry.node.entryId)
        supersededTokens += entry.tokens
      }
    }
  }

  // 判定普通压缩清理某个活跃区无块提示或纯残桩壳时，是否会跨越后续被保留的业务节点而破坏前缀 KV 缓存。
  const canCleanWithoutBreakingPrefix = (candidateIndex: number): boolean => {
    if (strong) return true
    if (!inAccCleanupScope(candidateIndex) || view.protectedIndices.has(candidateIndex)) return false
    if (firstPrimaryMutationIndex === -1 || candidateIndex >= firstPrimaryMutationIndex) return true
    for (let cursor = candidateIndex + 1; cursor < firstPrimaryMutationIndex; cursor += 1) {
      const between = view.entries[cursor]
      if (between === undefined || removed.has(between.node.entryId)) continue
      if (between.node.hint) continue
      if (between.message.role === 'toolResult' && between.node.stub) continue
      return false
    }
    return true
  }

  // 倒序清理不破坏前缀缓存的纯旧残桩调用组（包含其配对残桩结果），保证相邻多个纯残桩组可连续回收。
  for (let i = deferredStubCallerIndices.length - 1; i >= 0; i -= 1) {
    const callerIndex = deferredStubCallerIndices[i]!
    if (!canCleanWithoutBreakingPrefix(callerIndex)) continue
    const callerEntry = view.entries[callerIndex]
    if (callerEntry === undefined || callerEntry.node.immutable) continue
    const pairs = pairing.byCallEntryId.get(callerEntry.node.entryId) ?? []
    removed.add(callerEntry.node.entryId)
    for (const pair of pairs) {
      if (pair.resultEntry !== undefined && !pair.resultEntry.node.immutable) {
        removed.add(pair.resultEntry.node.entryId)
      }
    }
  }

  // acc-hint 描述的是压缩前的上下文读数/清单/强压指令且从不成为候选块：
  // 强压时全部清理；普通压缩仅清理非冻结区且不会打断保留块前缀缓存的过期提示。
  for (let index = 0; index < view.entries.length; index += 1) {
    const entry = view.entries[index]!
    if (entry.node.immutable || !entry.node.hint || removed.has(entry.node.entryId)) continue
    if (canCleanWithoutBreakingPrefix(index)) removed.add(entry.node.entryId)
  }

  // 按投影顺序排列 compressedBlocks，保持声明顺序确定。
  const entryOrder = new Map<string, number>()
  view.entries.forEach((entry, index) => entryOrder.set(entry.node.entryId, index))
  compressedBlocks.sort(
    (left, right) => (entryOrder.get(left.ref.entryId) ?? 0) - (entryOrder.get(right.ref.entryId) ?? 0),
  )

  // Pi context_edit 保留原消息 role，因此只选非 immutable 的 user 或 custom 节点作原位宿主。
  let hostEntryId: string | null = null
  for (const entry of view.entries) {
    if (!removed.has(entry.node.entryId) || entry.node.immutable) continue
    if (entry.message.role === 'user' || entry.message.role === 'custom') {
      hostEntryId = entry.node.entryId
      break
    }
  }

  const voidedIds: string[] = []
  for (const entry of view.entries) {
    if (removed.has(entry.node.entryId) && entry.node.entryId !== hostEntryId) {
      voidedIds.push(entry.node.entryId)
    }
  }

  const degradedAppend = hostEntryId === null
  const summaryText = `${CHECKPOINT_PREAMBLE}\n\n${body}`
  const summaryTokens = pricing.text(summaryText)
  const protectedTokens = view.entries.reduce(
    (sum, entry, index) => sum + (view.protectedIndices.has(index) ? entry.tokens : 0),
    0,
  )
  const compressedTokens = compressedBlocks.reduce((sum, block) => sum + block.tokens, 0)
  const depth = fold.depth + 1

  const writeDrafts: SessionBoundaryDraft[] = []
  if (hostEntryId !== null) {
    writeDrafts.push({
      type: 'context_edit',
      targetId: hostEntryId,
      replacement: { content: [{ type: 'text', text: summaryText }] },
    })
  }
  for (const targetId of voidedIds) {
    writeDrafts.push({
      type: 'context_edit',
      targetId,
      replacement: null,
    })
  }
  for (const targetId of stubbedIds) {
    writeDrafts.push({
      type: 'context_edit',
      targetId,
      replacement: { content: [{ type: 'text', text: STUB_RESULT_TEXT }] },
    })
  }
  writeDrafts.push(...rewriteDrafts)
  if (degradedAppend) {
    writeDrafts.push({
      type: 'custom_message',
      customType: ACC_SUMMARY_CUSTOM_TYPE,
      content: [{ type: 'text', text: summaryText }],
      display: false,
    })
  }

  const voidedSet = new Set(voidedIds)
  const stubbedSet = new Set(stubbedIds)
  let delta = 0
  for (const entry of view.entries) {
    const entryId = entry.node.entryId
    if (entryId === hostEntryId) {
      delta += summaryTokens - entry.tokens
    } else if (voidedSet.has(entryId)) {
      delta -= entry.tokens
    } else if (stubbedSet.has(entryId)) {
      delta += pricing.text(STUB_RESULT_TEXT) - entry.tokens
    } else {
      const replacementContent = rewriteReplacementById.get(entryId)
      if (replacementContent !== undefined) {
        delta += pricing.message(entry.message, replacementContent) - entry.tokens
      }
    }
  }
  if (degradedAppend) {
    delta += summaryTokens
  }
  const tokensAfter = Math.max(0, tokensBefore + delta)

  const record: AccCompressRecord = {
    hostEntryId,
    voidedIds,
    stubbedIds,
    rewrites,
    compressedBlockIds: compressedBlocks.map(block => blockId(block.ref.entryId, block.ref.part)),
    keepEntryIds: [
      ...new Set(
        manifest
          .filter(block => !targets.has(blockId(block.ref.entryId, block.ref.part)))
          .map(block => block.ref.entryId),
      ),
    ],
    method,
    forced,
    degradedAppend,
    depth,
    tokensBefore,
    tokensAfter,
    summaryTokens,
    protectedTokens,
    supersedes,
    writeCount: writeDrafts.length,
    timestamp: extras?.timestamp ?? Date.now(),
  }
  if (extras?.decision !== undefined) record.decision = extras.decision
  if (extras?.statusTokens !== undefined) record.statusTokens = extras.statusTokens
  if (extras?.hints !== undefined) record.hints = extras.hints

  const drafts: SessionBoundaryDraft[] = [
    {
      type: 'custom',
      customType: ACC_COMPRESS_CUSTOM_TYPE,
      data: record,
    },
    ...writeDrafts,
  ]

  return {
    record,
    drafts,
    compressed: compressedBlocks,
    compressedTokens,
    supersededTokens,
  }
}
