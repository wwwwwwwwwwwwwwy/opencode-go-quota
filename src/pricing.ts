/**
 * Token prices for the Go quota card.
 *
 * Unit prices come from the provider's model list (USD per 1M tokens, off-peak
 * list price). DeepSeek models on the Go plan are billed at twice that price
 * during peak hours, which for DeepSeek are Mon-Fri 01:00-04:00 and 06:00-10:00
 * UTC; every other hour, and all weekend hours, is off-peak.
 */

export type Price = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type Tokens = {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export const emptyTokens = (): Tokens => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

export function addTokens(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

export const PEAK_MULTIPLIER = 2

/** Off-peak list prices per 1M tokens, used when the model list is unavailable. */
export const FALLBACK_PRICES: Record<string, Price> = {
  "opencode-go/deepseek-v4.1-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
  "opencode-go/deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0 },
}

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** DeepSeek peak windows, in UTC hours, on weekdays. */
const PEAK_HOURS: Array<[number, number]> = [
  [1, 4],
  [6, 10],
]

export function isPeakPriced(providerID: string, modelID: string): boolean {
  return providerID === "opencode-go" && modelID.startsWith("deepseek")
}

export function isPeak(at: number): boolean {
  const date = new Date(at)
  const day = date.getUTCDay()
  if (day === 0 || day === 6) return false
  const hour = date.getUTCHours() + date.getUTCMinutes() / 60
  return PEAK_HOURS.some(([from, to]) => hour >= from && hour < to)
}

/** Peak windows (ms ranges) intersecting [from, to], clipped and in order. */
export function peakIntervals(from: number, to: number): Array<[number, number]> {
  const out: Array<[number, number]> = []
  const firstDay = Math.floor(from / DAY) * DAY
  for (let day = firstDay; day <= to; day += DAY) {
    const dow = new Date(day).getUTCDay()
    if (dow === 0 || dow === 6) continue
    for (const [start, end] of PEAK_HOURS) {
      const a = Math.max(day + start * HOUR, from)
      const b = Math.min(day + end * HOUR, to)
      if (b > a) out.push([a, b])
    }
  }
  return out
}

export function costOf(tokens: Tokens, price: Price, peak: boolean): number {
  const factor = peak ? PEAK_MULTIPLIER : 1
  const total =
    tokens.input * price.input +
    (tokens.output + tokens.reasoning) * price.output +
    tokens.cacheRead * price.cacheRead +
    tokens.cacheWrite * price.cacheWrite
  return (total / 1_000_000) * factor
}

export function formatUSD(value: number): string {
  if (!Number.isFinite(value)) return "—"
  if (value === 0) return "$0"
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

/** Current USD→CNY rate from the ECB reference series, or undefined when offline. */
export async function fetchUsdCny(): Promise<number | undefined> {
  try {
    const response = await fetch("https://api.frankfurter.app/latest?from=USD&to=CNY")
    if (!response.ok) return undefined
    const data = (await response.json()) as { rates?: { CNY?: number } }
    const rate = data?.rates?.CNY
    return typeof rate === "number" && rate > 0 ? rate : undefined
  } catch {
    return undefined
  }
}

export function formatCNY(usd: number, rate: number): string {
  const cny = usd * rate
  if (!Number.isFinite(cny)) return "—"
  if (cny === 0) return "¥0"
  if (cny < 0.1) return `¥${cny.toFixed(3)}`
  return `¥${cny.toFixed(2)}`
}

/** One month before `resetsAt`, used as the start of the current monthly window. */
export function periodStart(resetsAt: number): number {
  const date = new Date(resetsAt)
  const day = date.getUTCDate()
  date.setUTCDate(1)
  date.setUTCMonth(date.getUTCMonth() - 1)
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
  date.setUTCDate(Math.min(day, lastDay))
  return date.getTime()
}
