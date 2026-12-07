/**
 * Small helpers shared by the card: session message scanning, token totals and
 * number formatting. Types are kept structural so the card does not depend on
 * the client package at runtime.
 */

export type TokenShape = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export type MessageLike = {
  type: string
  content?: ReadonlyArray<{ type: string; text?: string }>
  time?: { created: number; firstToken?: number; streamed?: number; completed?: number }
  tokens?: TokenShape
  model?: unknown
}

export function totalTokens(tokens: TokenShape): number {
  return tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning
}

export function latestAssistant(messages: readonly MessageLike[]): MessageLike | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message && message.type === "assistant") return message
  }
  return undefined
}

export interface StepSpeed {
  active: boolean
  outputSpeed?: number
  endToEndSpeed?: number
  estimatedSpeed?: number
}

function estimateOutputTokens(message: MessageLike): number | undefined {
  let characters = 0
  for (const part of message.content ?? []) {
    if (part.type === "text" || part.type === "reasoning") characters += (part.text ?? "").length
  }
  if (characters === 0) return undefined
  return characters / 4
}

export function stepSpeed(message: MessageLike, now: number): StepSpeed {
  const time = message.time ?? { created: now }
  const { created, firstToken, streamed, completed } = time
  const ttftMs = firstToken === undefined ? undefined : Math.max(0, firstToken - created)
  const streamEnd = streamed ?? completed
  const streamMs =
    streamEnd === undefined || firstToken === undefined ? undefined : Math.max(0, streamEnd - firstToken)
  const totalMs = completed === undefined ? undefined : Math.max(0, completed - created)
  const active = completed === undefined
  const output = message.tokens?.output
  const outputSpeed =
    output !== undefined && streamMs !== undefined && streamMs > 0 ? output / (streamMs / 1000) : undefined
  const endToEndSpeed =
    output !== undefined && totalMs !== undefined && totalMs > 0 ? output / (totalMs / 1000) : undefined

  const estimatedTokens = active ? estimateOutputTokens(message) : undefined
  const generationStart = firstToken ?? created
  const elapsedMs = active ? Math.max(0, now - generationStart) : undefined
  const estimatedSpeed =
    estimatedTokens !== undefined && elapsedMs !== undefined && elapsedMs > 0
      ? estimatedTokens / (elapsedMs / 1000)
      : undefined

  void ttftMs
  return { active, outputSpeed, endToEndSpeed, estimatedSpeed }
}

export function formatCompact(value: number | undefined): string {
  if (value === undefined) return "—"
  if (value < 1000) return String(Math.round(value))
  if (value < 1_000_000) {
    const scaled = value / 1000
    return `${scaled.toFixed(scaled < 10 ? 2 : 1).replace(/\.0+$/, "")}k`
  }
  if (value < 1_000_000_000) {
    const scaled = value / 1_000_000
    return `${scaled.toFixed(scaled < 10 ? 2 : 1).replace(/\.0+$/, "")}M`
  }
  const scaled = value / 1_000_000_000
  return `${scaled.toFixed(scaled < 10 ? 2 : 1).replace(/\.0+$/, "")}B`
}

export function formatSpeed(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—"
  return `${value.toFixed(value >= 100 ? 0 : 1)} tok/s`
}
