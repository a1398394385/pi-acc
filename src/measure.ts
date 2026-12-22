/**
 * 锚点计价账本：基于 provider 实报用量与 Pi 本地启发式估算外推完整请求 token 总量。
 */

import type { AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { estimateTokens, type ProjectedSessionEntry } from '@earendil-works/pi-coding-agent'
import { getTokenCounter, type AccTokenCounter } from 'acc-tokenizer'

const ESTIMATED_IMAGE_CHARS = 4800
const ESTIMATED_IMAGE_TOKENS = Math.ceil(ESTIMATED_IMAGE_CHARS / 4)

/** 启发式计价接口：支持整条消息、子内容块数组与纯文本估算。 */
export interface AccPricing {
  /** @param message - 目标消息。@param content - 可选子内容块数组；省略时计价整条消息。@returns 估算 token 数。 */
  message(message: AgentMessage, content?: readonly unknown[]): number
  /** @param text - 待计价文本。@returns 估算 token 数。 */
  text(text: string): number
}

/** 一次 provider 实报用量与同一时刻本地估算的配对锚点。 */
export interface AccAnchor {
  /** provider 实报 prompt token（input + cacheRead + cacheWrite）。 */
  promptTokens: number
  /** 采样时刻请求侧（不含当前 assistant 回复）的本地估算 token。 */
  local: number
  /** 采样请求的 provider 标识。 */
  provider: string
  /** 采样请求的 model 标识。 */
  model: string
  /** 采样 assistant entry 的 id。 */
  entryId: string
}

/** 当前模型路由；尚无 assistant 消息或未知时为 `undefined`。 */
export type ModelRoute = { readonly provider: string; readonly model: string } | undefined

const messagePriceCache = new WeakMap<AgentMessage, Map<string, number>>()
const FALLBACK_CACHE_KEY = '__fallback__'

function countContentBlocks(content: readonly unknown[], countText: (text: string) => number): number {
  let tokens = 0
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') {
      tokens += countText(record.text)
    } else if (record.type === 'thinking' && typeof record.thinking === 'string') {
      tokens += countText(record.thinking)
    } else if (record.type === 'toolCall') {
      if (typeof record.name === 'string') tokens += countText(record.name)
      if (record.arguments !== undefined) tokens += countText(JSON.stringify(record.arguments))
    } else if (record.type === 'image') {
      tokens += ESTIMATED_IMAGE_TOKENS
    }
  }
  return tokens
}

function estimateContentChars(content: readonly unknown[]): number {
  let chars = 0
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const record = block as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown }
    if (record.type === 'text' && typeof record.text === 'string') {
      chars += record.text.length
    } else if (record.type === 'thinking' && typeof record.thinking === 'string') {
      chars += record.thinking.length
    } else if (record.type === 'toolCall') {
      if (typeof record.name === 'string') chars += record.name.length
      if (record.arguments !== undefined) chars += JSON.stringify(record.arguments).length
    } else if (record.type === 'image') {
      chars += ESTIMATED_IMAGE_CHARS
    }
  }
  return Math.ceil(chars / 4)
}

function priceCached(message: AgentMessage, bucketKey: string, compute: () => number): number {
  let bucket = messagePriceCache.get(message)
  if (bucket === undefined) {
    bucket = new Map<string, number>()
    messagePriceCache.set(message, bucket)
  }
  let price = bucket.get(bucketKey)
  if (price === undefined) {
    price = compute()
    bucket.set(bucketKey, price)
  }
  return price
}

function priceMessageWithCounter(message: AgentMessage, counter: AccTokenCounter): number {
  const record = message as { content?: unknown }
  if (typeof record.content === 'string') return counter(record.content)
  if (Array.isArray(record.content)) return countContentBlocks(record.content, counter)
  return estimateTokens(message)
}

/** ACC 默认启发式计价：整条消息按引用缓存复用 Pi 的 `estimateTokens`。 */
export const pricing: AccPricing = {
  message(message, content) {
    if (content !== undefined) return estimateContentChars(content)
    return priceCached(message, FALLBACK_CACHE_KEY, () => estimateTokens(message))
  },
  text(text) {
    return Math.ceil(text.length / 4)
  },
}

const pricingByBucket = new Map<string, AccPricing>()

/**
 * 构造指定模型对应的计价器；未知模型或缺失原生绑定时退回默认 `pricing`。
 * 整条消息缓存按模型族分桶，避免切换模型后复用旧词表缓存。
 * @param modelId - 模型标识（允许携带 `provider/` 前缀）。
 * @returns 对应模型的计价器。
 */
export function createPricing(modelId?: string): AccPricing {
  if (!modelId) return pricing
  const counter = getTokenCounter(modelId)
  if (!counter.exact || counter.family === null) return pricing
  const bucketKey = counter.family
  const existing = pricingByBucket.get(bucketKey)
  if (existing !== undefined) return existing
  const created: AccPricing = {
    message(message, content) {
      if (content !== undefined) return countContentBlocks(content, counter)
      return priceCached(message, bucketKey, () => priceMessageWithCounter(message, counter))
    },
    text(text) {
      return counter(text)
    },
  }
  pricingByBucket.set(bucketKey, created)
  return created
}

/**
 * 计算消息列表的本地 token 总和。
 * @param messages - 投影后的消息列表。
 * @param activePricing - 当前模型计价器；省略时使用默认回退计价。
 * @returns 本地估算 token 总量。
 */
export function localTokens(
  messages: readonly AgentMessage[],
  activePricing: AccPricing = pricing,
): number {
  let total = 0
  for (const message of messages) total += activePricing.message(message)
  return total
}

/**
 * 为刚落盘的 assistant 消息采样用量锚点。
 * @param message - 带 usage 的 assistant 消息。
 * @param entryId - 该消息对应的 session entry id。
 * @param projectedEntries - 采样时刻的投影条目列表；仅累加 `entryId` 之前的消息，排除回复本身与同轮后续 `toolResult`。
 * @param activePricing - 当前模型计价器；省略时使用默认回退计价。
 * @returns 有效锚点；provider 未上报有效 prompt token 或投影中找不到 `entryId` 时返回 `null`。
 */
export function anchorOf(
  message: AssistantMessage,
  entryId: string,
  projectedEntries: readonly ProjectedSessionEntry[],
  activePricing: AccPricing = pricing,
): AccAnchor | null {
  const promptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return null
  const targetIndex = projectedEntries.findIndex(entry => entry.sourceEntry.id === entryId)
  if (targetIndex < 0) return null
  let local = 0
  for (let index = 0; index < targetIndex; index += 1) {
    const projected = projectedEntries[index]!
    for (const item of projected.messages) {
      local += activePricing.message(item)
    }
  }
  return {
    promptTokens,
    local,
    provider: message.provider,
    model: message.model,
    entryId,
  }
}

/**
 * 外推完整请求总量。锚点缺失、不在当前分支、路由不一致或外推值 `<= 0` 时退回本地估算。
 * @param messages - 当前投影消息列表。
 * @param anchor - 最近采样锚点。
 * @param selection - 当前判定路由。
 * @param branchEntryIds - 当前分支包含的 entry id 集合。
 * @param activePricing - 当前模型计价器；省略时使用默认回退计价。
 * @returns 判定用的 token 总量。
 */
export function totalTokens(
  messages: readonly AgentMessage[],
  anchor: AccAnchor | null,
  selection: ModelRoute,
  branchEntryIds: ReadonlySet<string>,
  activePricing: AccPricing = pricing,
): number {
  const local = localTokens(messages, activePricing)
  if (
    anchor === null ||
    selection === undefined ||
    !branchEntryIds.has(anchor.entryId) ||
    anchor.provider !== selection.provider ||
    anchor.model !== selection.model
  ) {
    return local
  }
  const extrapolated = anchor.promptTokens + (local - anchor.local)
  return extrapolated > 0 ? extrapolated : local
}

/**
 * 获取消息列表中最后一条 assistant 消息的模型路由。
 * @param messages - 投影后的消息列表。
 * @returns 最近 assistant 消息的 `{ provider, model }`；无 assistant 消息时为 `undefined`。
 */
export function currentRoute(messages: readonly AgentMessage[]): ModelRoute {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (
      message !== undefined
      && message.role === 'assistant'
      && message.api !== 'pi-virtual'
      && message.stopReason !== 'error'
      && message.stopReason !== 'aborted'
    ) {
      return { provider: message.provider, model: message.model }
    }
  }
  return undefined
}
