/**
 * 块模型：把折叠节点与 Pi 投影消息对齐为逻辑块视图，计算候选窗口、尾部保护区与清单文本。
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai'
import type { ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'
import type { AccPricing } from './measure.ts'
import type { AccParams } from './plan.ts'
import {
  ACC_TOOL_NAMES,
  type AccBlock,
  type AccBlockPart,
  type AccFoldState,
  type AccNode,
  type AccToolBlock,
} from './types.ts'

/** 投影中单个可见节点及其持有的逻辑块。 */
export interface AccEntry {
  node: AccNode
  message: AgentMessage
  /** 节点当前持有的块，按 content 顺序；不可编辑或无块节点为空数组。 */
  blocks: AccBlock[]
  /** 节点消息的估算 token 数。 */
  tokens: number
  /** 是否为 ACC 摘要节点。 */
  summary: boolean
}

/** 一次快照的块视图。 */
export interface AccView {
  /** 当前投影中可见节点列表（按投影顺序）。 */
  entries: AccEntry[]
  /** 全部活跃块（按投影顺序）。 */
  blocks: AccBlock[]
  /** 本轮可压缩候选块：位于最后一个摘要之后、不在保护区、非残桩/提示/摘要/不可编辑/ACC 工具结果。 */
  candidates: AccBlock[]
  /** 尾部保护区覆盖的 entry 下标集合。 */
  protectedIndices: ReadonlySet<number>
  /** 受保护条目持有的块。 */
  protectedBlocks: AccBlock[]
  /** 最后一个 ACC 摘要的条目下标；-1 表示尚无摘要。 */
  zoneEdge: number
  /** 存活摘要节点的 token 之和。 */
  zoneTokens: number
  /** 最后一个 ACC 摘要条目；尚无摘要时为 `undefined`。 */
  lastSummary: AccEntry | undefined
}

/** 一轮候选清单渲染结果。 */
export interface AccManifest {
  /** 清单文本，每行格式：`bN | tokens | age | intent`。 */
  text: string
  /** 纳入清单的短号列表（按渲染顺序）。 */
  numbers: number[]
  /** 因超出预算而本轮豁免的候选块数。 */
  exempt: number
}

/**
 * 逻辑块的持久标识：`thinking` 用 `#r`，`text` 用 `#t`，`user` / `tool` 用裸 entryId。
 * @param entryId - 块所在 session entry 的 id。
 * @param part - 块在 entry 中的逻辑位置。
 * @returns 持久块标识。
 */
export function blockId(entryId: string, part: AccBlockPart): string {
  if (part === 'thinking') return `${entryId}#r`
  if (part === 'text') return `${entryId}#t`
  return entryId
}

function clip(text: string, limit = 100): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

function messageContentText(message: AgentMessage): string {
  if (message.role === 'user' || message.role === 'custom' || message.role === 'toolResult') {
    if (typeof message.content === 'string') return message.content
    return message.content.map(block => (block.type === 'text' ? block.text : '')).join('')
  }
  return ''
}

function toolIntent(call: ToolCall): string {
  const desc = call.arguments.description
  if (typeof desc === 'string' && desc.trim() !== '') {
    return `${call.name}: ${desc}`
  }
  return `${call.name}: ${JSON.stringify(call.arguments)}`
}

/** 一条 toolCall 与其紧随 toolResult 的邻接配对记录。 */
export interface ToolCallPair {
  /** 调用方 assistant entry。 */
  callEntry: AccEntry
  /** 调用方 assistant 消息。 */
  callMessage: AssistantMessage
  /** 对应的 toolCall 内容块。 */
  callBlock: ToolCall
  /** 紧随窗口内匹配到的 toolResult entry；未回执时为 `undefined`。 */
  resultEntry: AccEntry | undefined
}

/** 邻接工具配对索引：按 `(assistantEntryId, toolCallId)` 与 `toolResultEntryId` 精确绑定。 */
export interface ToolEntryPairing {
  byCallKey: Map<string, ToolCallPair>
  byResultEntryId: Map<string, ToolCallPair>
  byCallEntryId: Map<string, ToolCallPair[]>
}

/** 构造调用方配对索引键。 */
export function toolCallKey(assistantEntryId: string, toolCallId: string): string {
  return `${assistantEntryId}\0${toolCallId}`
}

/**
 * 基于相邻消息窗口配对 `toolCall` 与 `toolResult`，避免跨轮复用相同 `toolCallId` 互相覆盖。
 * @param entries - 投影顺序条目列表。
 * @returns 调用方与结果的精确配对索引。
 */
export function pairToolEntries(entries: readonly AccEntry[]): ToolEntryPairing {
  const byCallKey = new Map<string, ToolCallPair>()
  const byResultEntryId = new Map<string, ToolCallPair>()
  const byCallEntryId = new Map<string, ToolCallPair[]>()

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!
    if (entry.message.role !== 'assistant') continue
    const callMessage = entry.message
    const pairs: ToolCallPair[] = []
    const unmatched = new Map<string, ToolCallPair>()

    for (const block of callMessage.content) {
      if (block.type !== 'toolCall') continue
      const pair: ToolCallPair = {
        callEntry: entry,
        callMessage,
        callBlock: block,
        resultEntry: undefined,
      }
      pairs.push(pair)
      if (!unmatched.has(block.id)) {
        unmatched.set(block.id, pair)
      }
      const key = toolCallKey(entry.node.entryId, block.id)
      if (!byCallKey.has(key)) {
        byCallKey.set(key, pair)
      }
    }

    if (pairs.length === 0) continue
    byCallEntryId.set(entry.node.entryId, pairs)

    for (let nextIndex = index + 1; nextIndex < entries.length; nextIndex += 1) {
      const candidate = entries[nextIndex]!
      if (candidate.message.role === 'system') continue
      if (candidate.message.role !== 'toolResult') break
      const pair = unmatched.get(candidate.message.toolCallId)
      if (pair === undefined) continue
      pair.resultEntry = candidate
      unmatched.delete(candidate.message.toolCallId)
      byResultEntryId.set(candidate.node.entryId, pair)
    }
  }

  return { byCallKey, byResultEntryId, byCallEntryId }
}

/**
 * 合成当前快照的块视图：活跃块、候选、保护区与冻结区边界。
 * @param fold - 当前分支的折叠状态。
 * @param projectedEntries - Pi `buildSessionProjection` 的条目列表。
 * @param pricing - 启发式计价器。
 * @param params - 保护区参数与 thinking 压缩模式。
 * @returns 本轮块视图。
 */
export function buildView(
  fold: AccFoldState,
  projectedEntries: readonly ProjectedSessionEntry[],
  pricing: AccPricing,
  params: Pick<AccParams, 'tailTurns' | 'tailTokens' | 'tailUserMessages'> & {
    thinkingMode: 'independent' | 'with-tools'
  },
): AccView {
  const projectedByEntryId = new Map<string, { message: AgentMessage; tokens: number }>()
  for (const projected of projectedEntries) {
    if (projected.messages.length > 0) {
      const message = projected.messages[projected.messages.length - 1]!
      let tokens = 0
      for (const item of projected.messages) tokens += pricing.message(item)
      projectedByEntryId.set(projected.sourceEntry.id, { message, tokens })
    }
  }

  const entries: AccEntry[] = []
  for (const node of fold.nodes) {
    const projected = projectedByEntryId.get(node.entryId)
    if (projected === undefined) continue
    const { message, tokens } = projected
    entries.push({
      node,
      message,
      blocks: [],
      tokens,
      summary: node.summary,
    })
  }

  const pairing = pairToolEntries(entries)

  const blocks: AccBlock[] = []
  for (const entry of entries) {
    const { node, message } = entry
    if (node.count === 0 || node.immutable || node.summary || node.hint) continue
    if (message.role === 'assistant') {
      const thinking = message.content.filter(block => block.type === 'thinking')
      const text = message.content.filter(block => block.type === 'text')
      if (thinking.length > 0) {
        entry.blocks.push({
          ref: { entryId: node.entryId, part: 'thinking' },
          number: node.base,
          tokens: pricing.message(message, thinking),
          age: 0,
          intent: clip(thinking.map(block => block.thinking).join('')),
        })
      }
      if (text.length > 0) {
        entry.blocks.push({
          ref: { entryId: node.entryId, part: 'text' },
          number: node.base + 1,
          tokens: pricing.message(message, text),
          age: 0,
          intent: clip(text.map(block => block.text).join('')),
        })
      }
    } else if (message.role === 'toolResult') {
      const pair = pairing.byResultEntryId.get(node.entryId)
      const toolBlock: AccToolBlock = {
        ref: { entryId: node.entryId, part: 'tool' },
        number: node.base,
        tokens:
          pricing.message(message) +
          (pair === undefined ? 0 : pricing.message(pair.callMessage, [pair.callBlock])),
        age: 0,
        intent: clip(pair === undefined ? messageContentText(message) : toolIntent(pair.callBlock)),
        callId: message.toolCallId,
      }
      entry.blocks.push(toolBlock)
    } else {
      entry.blocks.push({
        ref: { entryId: node.entryId, part: 'user' },
        number: node.base,
        tokens: pricing.message(message),
        age: 0,
        intent: clip(messageContentText(message)),
      })
    }
    blocks.push(...entry.blocks)
  }

  let age = 0
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    for (const block of entry.blocks) block.age = age
    if (entry.node.genuineUser) age += 1
  }

  let zoneEdge = -1
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.summary) {
      zoneEdge = index
      break
    }
  }
  const protectedIndices = protectedEntryIndices(entries, params)

  const accResultEntryIds = new Set<string>()
  for (const entry of entries) {
    if (entry.message.role !== 'toolResult') continue
    const pair = pairing.byResultEntryId.get(entry.node.entryId)
    const isAccResult =
      pair !== undefined
        ? ACC_TOOL_NAMES.has(pair.callBlock.name)
        : ACC_TOOL_NAMES.has(entry.message.toolName)
    if (isAccResult) {
      accResultEntryIds.add(entry.node.entryId)
    }
  }

  const candidates = entries.flatMap((entry, index) => {
    if (
      index <= zoneEdge ||
      protectedIndices.has(index) ||
      entry.node.stub ||
      entry.node.hint ||
      entry.summary ||
      entry.node.immutable ||
      accResultEntryIds.has(entry.node.entryId)
    ) {
      return []
    }
    if (
      params.thinkingMode === 'with-tools' &&
      entry.message.role === 'assistant' &&
      entry.message.content.some(block => block.type === 'toolCall')
    ) {
      return entry.blocks.filter(block => block.ref.part !== 'thinking')
    }
    return entry.blocks
  })

  return {
    entries,
    blocks,
    candidates,
    protectedIndices,
    protectedBlocks: entries.flatMap((entry, index) => (protectedIndices.has(index) ? entry.blocks : [])),
    zoneEdge,
    zoneTokens: entries.reduce((sum, entry) => sum + (entry.summary ? entry.tokens : 0), 0),
    lastSummary: zoneEdge === -1 ? undefined : entries[zoneEdge],
  }
}

/**
 * 计算尾部保护区覆盖的 entry 下标集合：连续尾段（turn 与 token 上限先触发者生效）
 * 与最近 `tailUserMessages` 条真实用户消息取并集。
 * @param entries - 投影顺序条目列表。
 * @param params - 保护区参数。
 * @returns 受保护条目下标集合。
 */
export function protectedEntryIndices(
  entries: readonly AccEntry[],
  params: Pick<AccParams, 'tailTurns' | 'tailTokens' | 'tailUserMessages'>,
): ReadonlySet<number> {
  const indices = new Set<number>()
  let turns = 0
  let tokens = 0
  let lastTurn: number | undefined
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    indices.add(index)
    tokens += entry.tokens
    if (entry.node.turn !== lastTurn) {
      lastTurn = entry.node.turn
      turns += 1
    }
    if (turns > params.tailTurns || tokens > params.tailTokens) break
  }

  let users = 0
  for (let index = entries.length - 1; index >= 0 && users < params.tailUserMessages; index -= 1) {
    if (entries[index]!.node.genuineUser) {
      indices.add(index)
      users += 1
    }
  }
  return indices
}

/**
 * 渲染当轮候选清单：按 block token 降序（同大小按短号升序），超出预算的较小块本轮豁免。
 * @param candidates - 本轮候选块列表。
 * @param pricing - 启发式计价器。
 * @param budget - 清单可用 token 预算。
 * @returns 清单文本、纳入短号与豁免数量。
 */
export function renderManifest(candidates: readonly AccBlock[], pricing: AccPricing, budget: number): AccManifest {
  const ranked = [...candidates].sort((left, right) => right.tokens - left.tokens || left.number - right.number)
  const lines: string[] = []
  const numbers: number[] = []
  let used = 0
  let exempt = 0
  for (const block of ranked) {
    const line = `b${block.number} | ${block.tokens} | ${block.age}t | ${block.intent}`
    const cost = pricing.text(line)
    if (used + cost > budget) {
      exempt += 1
      continue
    }
    lines.push(line)
    numbers.push(block.number)
    used += cost
  }
  return { text: lines.join('\n'), numbers, exempt }
}
