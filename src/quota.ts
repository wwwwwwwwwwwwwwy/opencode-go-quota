import type { Context } from "@opencode/plugin/gui"
import { estimateOutputTokens, formatCompact, formatSpeed, latestAssistant, stepSpeed, totalTokens } from "./usage"
import {
  addTokens,
  costOf,
  emptyTokens,
  FALLBACK_PRICES,
  fetchUsdCny,
  formatCNY,
  formatUSD,
  isPeakPriced,
  peakIntervals,
  periodStart,
  type Price,
  type Tokens,
} from "./pricing"

/**
 * OpenCode Go quota + usage card.
 *
 * The shell sidebar has no plugin slot, so the card is attached to the sidebar
 * DOM directly under the "New session" row and re-attached whenever the sidebar
 * re-renders. Quota comes from the same endpoint the app's quota popover uses;
 * speed comes from every running session, and the monthly tokens and their
 * price split come from the local session statistics endpoint.
 */

type Meter = { percent: number; limited: boolean; resetsAt: number }
type GoLimits = { rolling?: Meter; weekly?: Meter; monthly?: Meter }
type LimitsResponse = {
  workspace?: { id?: string; name?: string; usageURL?: string }
  go?: GoLimits
}

type StatsModel = {
  model: { providerID: string; id: string }
  tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }
}
type StatsInfo = { tokens?: StatsModel["tokens"]; models?: StatsModel[] }

type Copy = {
  plan: string
  rolling: string
  weekly: string
  monthly: string
  loading: string
  error: string
  empty: string
  used: (percent: string) => string
  resetDH: (d: number, h: number) => string
  resetHM: (h: number, m: number) => string
  resetM: (m: number) => string
  soon: string
  title: string
  stale: string
  speed: string
  tokens: string
  generating: string
  cost: string
  costTitle: string
}

const zh: Copy = {
  plan: "OpenCode Go",
  rolling: "5 小时",
  weekly: "每周",
  monthly: "每月",
  loading: "读取额度…",
  error: "额度读取失败，点此重试",
  empty: "未开通 Go 套餐",
  used: (percent) => `已用 ${percent}`,
  resetDH: (d, h) => `${d}天${h}小时后重置`,
  resetHM: (h, m) => `${h}小时${m}分钟后重置`,
  resetM: (m) => `${m}分钟后重置`,
  soon: "即将重置",
  title: "OpenCode Go 套餐额度 · 点击刷新",
  stale: "读取中",
  speed: "总速度",
  tokens: "本月 Token",
  generating: "生成中",
  cost: "本期折算",
  costTitle: "按 Go 价目表折算，不是实际扣费",
}

const en: Copy = {
  plan: "OpenCode Go",
  rolling: "5-hour",
  weekly: "Weekly",
  monthly: "Monthly",
  loading: "Reading quota…",
  error: "Quota unavailable · click to retry",
  empty: "No Go plan",
  used: (percent) => `${percent} used`,
  resetDH: (d, h) => `Resets in ${d}d ${h}h`,
  resetHM: (h, m) => `Resets in ${h}h ${m}m`,
  resetM: (m) => `Resets in ${m}m`,
  soon: "Resets soon",
  title: "OpenCode Go quota · click to refresh",
  stale: "loading",
  speed: "Total speed",
  tokens: "Month tokens",
  generating: "Generating",
  cost: "Period cost",
  costTitle: "List price equivalent, not an actual charge",
}

const ROW_ORDER = ["rolling", "weekly", "monthly"] as const
type RowKey = (typeof ROW_ORDER)[number]

const SESSION_LABELS = ["新建会话", "New session"]

function copyFor(locale: string): Copy {
  return locale.toLowerCase().startsWith("zh") ? zh : en
}

function formatCountdown(copy: Copy, resetsAt: number): string {
  const delta = resetsAt - Date.now()
  if (!Number.isFinite(resetsAt) || delta <= 0) return copy.soon
  const minutes = Math.floor(delta / 60_000)
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const rest = minutes % 60
  if (days > 0) return copy.resetDH(days, hours)
  if (hours > 0) return copy.resetHM(hours, rest)
  if (minutes > 0) return copy.resetM(minutes)
  return copy.soon
}

function level(percent: number): "" | "gq-warn" | "gq-hot" {
  if (percent >= 90) return "gq-hot"
  if (percent >= 70) return "gq-warn"
  return ""
}

function clock(): string {
  return new Date().toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
}

function bundleOf(tokens: StatsModel["tokens"] | undefined): Tokens {
  if (!tokens) return emptyTokens()
  return {
    input: tokens.input ?? 0,
    output: tokens.output ?? 0,
    reasoning: tokens.reasoning ?? 0,
    cacheRead: tokens.cache?.read ?? 0,
    cacheWrite: tokens.cache?.write ?? 0,
  }
}

function priceLabel(value: number): string {
  return String(value)
}

/** The shell sidebar's "New session" row, whichever element the host renders it as. */
function findAnchor(): HTMLElement | undefined {
  const candidates = document.querySelectorAll<HTMLElement>("button, a, [role='button'], li, div, span")
  for (const el of candidates) {
    const text = (el.textContent ?? "").trim()
    if (!SESSION_LABELS.includes(text)) continue
    const nested = Array.from(el.children).some((child) => (child.textContent ?? "").trim() === text)
    if (nested) continue
    const target = el.closest<HTMLElement>("button, a, [role='button']") ?? el
    const rect = target.getBoundingClientRect()
    if (rect.width < 40 || rect.height < 10) continue
    return target
  }
  return undefined
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index
      index += 1
      out[current] = await fn(items[current])
    }
  })
  await Promise.all(workers)
  return out
}

export type QuotaCard = { refresh: () => void; dispose: () => void }

export function mountQuota(ctx: Context): QuotaCard {
  let copy = copyFor(ctx.locale.locale())
  let disposed = false
  let limits: LimitsResponse | null = null
  let loading = true
  let failed = false
  let speedText = "—"
  let runningAgents = 0
  let tokenText = "—"
  let costUsd: number | undefined
  let rate = 6.67
  let rateAt = 0

  const intervalCache = new Map<string, StatsModel[]>()

  const host = document.createElement("div")
  host.className = "gq-host"
  host.dataset.gqQuota = ""

  const card = document.createElement("div")
  card.className = "gq-card gq-click"
  host.append(card)

  const head = document.createElement("div")
  head.className = "gq-head"
  const nameEl = document.createElement("span")
  nameEl.className = "gq-name"
  const dot = document.createElement("span")
  dot.className = "gq-dot"
  const nameText = document.createElement("span")
  nameEl.append(dot, nameText)
  const state = document.createElement("span")
  state.className = "gq-state"
  head.append(nameEl, state)

  const rows = document.createElement("div")
  rows.className = "gq-rows"

  const msg = document.createElement("div")
  msg.className = "gq-msg"

  card.append(head, rows, msg)

  type Row = {
    root: HTMLDivElement
    label: HTMLSpanElement
    pct: HTMLSpanElement
    fill: HTMLElement
    reset: HTMLDivElement
  }
  const rowEls = new Map<RowKey, Row>()

  for (const key of ROW_ORDER) {
    const root = document.createElement("div")
    root.className = "gq-row"
    const line = document.createElement("div")
    line.className = "gq-line"
    const label = document.createElement("span")
    label.className = "gq-lbl"
    const pct = document.createElement("span")
    pct.className = "gq-pct"
    pct.textContent = "–"
    line.append(label, pct)
    const bar = document.createElement("div")
    bar.className = "gq-bar"
    const fill = document.createElement("i")
    fill.style.width = "0%"
    bar.append(fill)
    const reset = document.createElement("div")
    reset.className = "gq-reset"
    root.append(line, bar, reset)
    rows.append(root)
    rowEls.set(key, { root, label, pct, fill, reset })
  }

  // Session speed + monthly tokens.
  const stats = document.createElement("div")
  stats.className = "gq-stats"

  const cell = (extra: string) => {
    const root = document.createElement("div")
    root.className = `gq-cell${extra ? ` ${extra}` : ""}`
    const label = document.createElement("div")
    label.className = "gq-cell-lbl"
    const value = document.createElement("div")
    value.className = "gq-cell-val"
    value.textContent = "—"
    root.append(label, value)
    return { root, label, value }
  }
  const speedCell = cell("")
  const tokenCell = cell("")
  stats.append(speedCell.root, tokenCell.root)
  card.append(stats)

  // Period cost, folded from the monthly tokens by the Go price list.
  const costLine = document.createElement("div")
  costLine.className = "gq-cost"
  const costName = document.createElement("span")
  costName.className = "gq-cost-name"
  const costValue = document.createElement("span")
  costValue.className = "gq-cost-val"
  costLine.append(costName, costValue)
  card.append(costLine)

  const paintPrices = () => {
    costName.textContent = copy.cost
    costLine.title =
      costUsd === undefined
        ? copy.costTitle
        : `${copy.costTitle}\n≈ ${formatUSD(costUsd)}\n1 USD = ${rate.toFixed(4)} CNY${rateAt ? "" : "（离线估算）"}`
    card.title = failed ? copy.error : copy.title
    costValue.textContent = costUsd === undefined ? "—" : formatCNY(costUsd, rate)
  }
  const paint = () => {
    const go = limits?.go
    const show = !!go
    nameText.textContent = copy.plan
    rows.style.display = show ? "" : "none"
    msg.style.display = show ? "none" : ""
    dot.classList.toggle("gq-live", !!go && !loading && !failed)
    state.textContent = loading ? copy.stale : failed ? "" : clock()

    speedCell.label.textContent = runningAgents > 1 ? `${copy.speed} ×${runningAgents}` : copy.speed
    tokenCell.label.textContent = copy.tokens
    speedCell.value.textContent = speedText
    tokenCell.value.textContent = tokenText

    paintPrices()

    if (!show) {
      msg.textContent = failed ? copy.error : loading ? copy.loading : copy.empty
      return
    }

    for (const key of ROW_ORDER) {
      const row = rowEls.get(key)!
      const meter = go[key]
      row.label.textContent = copy[key]
      if (!meter) {
        row.root.style.display = "none"
        continue
      }
      const percent = Math.max(0, Math.min(100, meter.percent))
      const tone = level(percent)
      row.root.style.display = ""
      row.pct.textContent = copy.used(`${Math.round(percent)}%`)
      row.pct.className = `gq-pct ${tone}`
      row.root.className = `gq-row ${tone}`
      row.fill.style.width = `${percent}%`
      row.reset.textContent = formatCountdown(copy, meter.resetsAt)
    }
  }

  const load = async () => {
    if (disposed) return
    loading = true
    paint()
    try {
      const response = await ctx.client.experimental.usage.limits({})
      if (disposed) return
      limits = (response.data ?? null) as LimitsResponse | null
      failed = false
    } catch {
      if (disposed) return
      failed = true
    }
    loading = false
    paint()
    void loadUsage()
  }

  /** Prices of the models in use, from the provider's model list. */
  const resolvePrices = () => {
    const session = ctx.sessions.current()
    const models = session?.server.data.location.model.list(session.location) ?? []
    const lookup = (key: string): Price | undefined => {
      const [providerID, modelID] = key.split("/")
      const found = models.find(
        (model) =>
          model.providerID === providerID && (model.id === modelID || model.modelID === modelID),
      )
      const cost = found?.cost?.[0]
      if (cost) {
        return { input: cost.input, output: cost.output, cacheRead: cost.cache.read, cacheWrite: cost.cache.write }
      }
      return FALLBACK_PRICES[key]
    }
    return lookup
  }

  const statsRange = async (from: number | undefined, to: number | undefined): Promise<StatsInfo> => {
    const response = await ctx.client.experimental.session.stats({ from, to, tools: "none" })
    return ((response as unknown as { data?: StatsInfo }).data ?? (response as unknown as StatsInfo)) as StatsInfo
  }

  /** Monthly tokens and their list-price cost, split into peak and off-peak. */
  const loadUsage = async () => {
    const resetsAt = limits?.go?.monthly?.resetsAt
    const to = Date.now()
    const from = resetsAt ? periodStart(resetsAt) : undefined

    try {
      const total = await statsRange(from, to)
      if (disposed) return
      tokenText = total.tokens ? formatCompact(totalTokens(total.tokens as never)) : "—"

      const lookup = resolvePrices()
      const modelKey = (model: { providerID: string; id: string }) => `${model.providerID}/${model.id}`

      if (!from) {
        costUsd = undefined
        paintPrices()
        return
      }
      const intervals = peakIntervals(from, to)
      const now = Date.now()
      const stale = intervals.filter(([a, b]) => b > now - 120_000 || !intervalCache.has(`${a}-${b}`))
      const fetched = await mapLimit(stale, 6, async ([a, b]) => {
        try {
          const info = await statsRange(a, b)
          const models = info.models ?? []
          intervalCache.set(`${a}-${b}`, models)
          return models
        } catch {
          return []
        }
      })
      void fetched

      const peakByModel = new Map<string, Tokens>()
      for (const [a, b] of intervals) {
        const models = intervalCache.get(`${a}-${b}`)
        if (!models) continue
        for (const entry of models) {
          const key = modelKey(entry.model)
          peakByModel.set(key, addTokens(peakByModel.get(key) ?? emptyTokens(), bundleOf(entry.tokens)))
        }
      }

      const totalByModel = new Map<string, Tokens>()
      for (const entry of total.models ?? []) {
        const key = modelKey(entry.model)
        totalByModel.set(key, addTokens(totalByModel.get(key) ?? emptyTokens(), bundleOf(entry.tokens)))
      }

      let peakCost = 0
      let offCost = 0
      let peakTokens = 0
      let offTokens = 0
      for (const [key, tokens] of totalByModel) {
        const [providerID, modelID] = key.split("/")
        const price = lookup(key)
        if (!price) continue
        const peak = peakByModel.get(key) ?? emptyTokens()
        const off: Tokens = {
          input: Math.max(0, tokens.input - peak.input),
          output: Math.max(0, tokens.output - peak.output),
          reasoning: Math.max(0, tokens.reasoning - peak.reasoning),
          cacheRead: Math.max(0, tokens.cacheRead - peak.cacheRead),
          cacheWrite: Math.max(0, tokens.cacheWrite - peak.cacheWrite),
        }
        const twice = isPeakPriced(providerID, modelID)
        const splitPeak = twice ? peak : emptyTokens()
        const splitOff = twice ? off : tokens
        peakCost += costOf(splitPeak, price, true)
        offCost += costOf(splitOff, price, false)
        peakTokens += splitPeak.input + splitPeak.output + splitPeak.reasoning + splitPeak.cacheRead + splitPeak.cacheWrite
        offTokens += splitOff.input + splitOff.output + splitOff.reasoning + splitOff.cacheRead + splitOff.cacheWrite
      }

      costUsd = peakCost + offCost
      costLine.dataset.peak = formatUSD(peakCost)
      costLine.dataset.offPeak = formatUSD(offCost)
      costLine.dataset.peakTokens = String(peakTokens)
      costLine.dataset.offTokens = String(offTokens)
      paintPrices()
    } catch {
      if (disposed) return
      costUsd = undefined
      paintPrices()
    }
  }

  /** USD→CNY rate, refreshed at most every six hours. */
  const refreshRate = async () => {
    const value = await fetchUsdCny()
    if (disposed) return
    if (value) {
      rate = value
      rateAt = Date.now()
      paintPrices()
    }
  }

  /** The reactive store of the app's own server; works on the home screen too. */
  const serverData = () => {
    const session = ctx.sessions.current()
    if (session) return session.server.data
    const ids = ctx.servers.list()
    for (const id of ids) {
      const server = ctx.servers.get(id)
      if (server?.builtin && server.data) return server.data
    }
    for (const id of ids) {
      const server = ctx.servers.get(id)
      if (server?.data) return server.data
    }
    return undefined
  }

  // The window only streams messages for sessions it opened. For the others ask
  // the server for just the last assistant message (a few KB) instead of syncing
  // the store, which would re-read a full page of history every tick.
  type LatestMessage = Parameters<typeof estimateOutputTokens>[0] & { id: string }
  const remoteMessages = new Map<string, { at: number; message: LatestMessage }>()
  let polling = false
  const pollRemoteMessages = (ids: string[]) => {
    if (polling || ids.length === 0) return
    const now = Date.now()
    const todo = ids.filter((id) => now - (remoteMessages.get(id)?.at ?? 0) > 2_000)
    if (todo.length === 0) return
    polling = true
    void Promise.all(
      todo.map(async (id) => {
        try {
          const response = await ctx.client.session.message.list({
            sessionID: id,
            limit: 2,
            order: "desc",
            type: "assistant",
          })
          const message = ((response as unknown as { data?: LatestMessage[] }).data ?? [])[0]
          if (message) remoteMessages.set(id, { at: Date.now(), message })
        } catch {
          /* a session that cannot be read just does not contribute this tick */
        }
      }),
    ).finally(() => {
      polling = false
    })
  }

  // The store only knows the sessions this window tracks; ask the server for the
  // full list of running sessions so background agents are counted too.
  let remoteActive: string[] = []
  let activePolledAt = 0
  const pollActive = async () => {
    activePolledAt = Date.now()
    try {
      const map = await ctx.client.session.active()
      remoteActive = Object.entries(map ?? {})
        .filter(([, value]) => (value as { type?: string })?.type !== "idle")
        .map(([id]) => id)
    } catch {
      remoteActive = []
    }
  }

  /** Every running agent (main sessions and subagents), summed; nothing running shows "—". */
  const updateSpeed = () => {
    const data = serverData()
    if (!data) {
      speedText = "—"
      return
    }
    const now = Date.now()

    const local = new Set(data.session.active())
    const ids = new Set<string>([...local, ...remoteActive])

    let streaming = 0
    let running = 0
    let estimating = false
    const seen = new Set<string>()
    const missing: string[] = []

    for (const id of ids) {
      const stored = latestAssistant(data.session.message.list(id))
      let latest = stored as LatestMessage | undefined
      if (!stored) {
        missing.push(id)
        latest = remoteMessages.get(id)?.message
      }
      if (!latest) continue
      const statsNow = stepSpeed(latest as never, now)
      running += 1
      seen.add(id)
      // Real token counts win when the server sent them for this step; otherwise
      // fall back to the app's own estimate (the number the panel shows with ≈).
      const exact = usage.get(id)
      const fresh = exact && now - exact.at < 3_000 ? exact.speed : undefined
      if (fresh === undefined && statsNow.estimatedSpeed !== undefined) estimating = true
      streaming +=
        fresh !== undefined && fresh > 0
          ? fresh
          : (statsNow.estimatedSpeed ?? statsNow.outputSpeed ?? statsNow.endToEndSpeed ?? 0)
    }

    pollRemoteMessages(missing)


    runningAgents = running
    if (running > 0) {
      speedText = estimating ? `≈ ${formatSpeed(streaming)}` : formatSpeed(streaming)
      return
    }
    speedText = "—"
  }

  // Stream events drive the card: the speed moves while the model writes instead
  // of stepping once a second. The timer below only keeps the fade-out and the
  // countdowns alive.
  let subscribed: ReturnType<typeof serverData>
  let unsubscribers: Array<() => void> = []
  let scheduled = false
  const schedule = () => {
    if (scheduled || disposed) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      if (disposed) return
      updateSpeed()
      if (host.isConnected) paint()
      else ensureMounted()
    })
  }
  const EVENTS = [
    "session.step.streamed",
    "session.step.first-token",
    "session.step.ended",
    "session.text.ended",
    "session.reasoning.ended",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
  ] as const
  // The server reports real token counts per session as they change. When those
  // arrive during a step, the speed is exact instead of estimated from text.
  const usage = new Map<string, { output: number; at: number; speed: number }>()
  const onUsage = (event: { data?: { sessionID?: string; tokens?: { output?: number; reasoning?: number } } }) => {
    const data = event?.data
    const id = data?.sessionID
    if (!id) return
    const output = (data?.tokens?.output ?? 0) + (data?.tokens?.reasoning ?? 0)
    const now = Date.now()
    const prev = usage.get(id)
    if (prev) {
      const span = (now - prev.at) / 1000
      const delta = output - prev.output
      if (span > 0.05 && delta >= 0) prev.speed = delta / span
      prev.output = output
      prev.at = now
    } else {
      usage.set(id, { output, at: now, speed: 0 })
    }
    schedule()
  }
  const syncSubscription = () => {
    const data = serverData()
    if (data === subscribed) return
    for (const off of unsubscribers) off()
    unsubscribers = []
    subscribed = data
    if (!data) return
    try {
      const off = (data.on as unknown as (t: string, h: (e: never) => void) => () => void)("session.usage.updated", onUsage as never)
      if (typeof off === "function") unsubscribers.push(off)
    } catch {
      /* usage events are optional */
    }
    for (const type of EVENTS) {
      try {
        const off = (data.on as unknown as (t: string, h: () => void) => () => void)(type, schedule)
        if (typeof off === "function") unsubscribers.push(off)
      } catch {
        /* an event the client does not publish is simply skipped */
      }
    }
  }

  let lastMount = 0
  const ensureMounted = () => {
    if (disposed || host.isConnected) return
    const now = Date.now()
    if (now - lastMount < 250) return
    lastMount = now
    const anchor = findAnchor()
    if (!anchor) return
    anchor.after(host)
  }

  const observer = new MutationObserver(() => ensureMounted())
  observer.observe(document.body, { childList: true, subtree: true })

  card.addEventListener("click", () => {
    intervalCache.clear()
    void load()
    updateSpeed()
    paint()
  })

  ensureMounted()
  void load()
  void refreshRate()
  void pollActive()
  syncSubscription()
  updateSpeed()
  paint()

  const speedTimer = setInterval(() => {
    if (Date.now() - activePolledAt > 2_000) void pollActive()
    syncSubscription()
    updateSpeed()
    if (host.isConnected) paint()
    else ensureMounted()
  }, 1_000)

  const slowTimer = setInterval(() => {
    copy = copyFor(ctx.locale.locale())
    void load()
    if (!rateAt || Date.now() - rateAt > 6 * 3_600_000) void refreshRate()
  }, 60_000)

  return {
    refresh: () => {
      intervalCache.clear()
      void load()
      updateSpeed()
      paint()
    },
    dispose: () => {
      disposed = true
      observer.disconnect()
      for (const off of unsubscribers) off()
      clearInterval(speedTimer)
      clearInterval(slowTimer)
      host.remove()
    },
  }
}
