# opencode-go-quota

An [OpenCode Desktop](https://opencode.ai) GUI plugin that puts your **OpenCode Go** usage in the
sidebar, right under **New session**:

- **Go plan meters** — 5-hour, weekly and monthly usage as bars with reset countdowns
- **总速度 / Total speed** — every running agent (main session **and subagents**) summed, repainted
  once per second
- **本月 Token / Month tokens** — every session inside the current monthly quota window, not just
  the open one
- **本期折算 / Period cost** — those tokens priced at the Go list price in CNY, with DeepSeek peak
  hours at double rate and cache reads charged at the cache-hit price

```
OpenCode Go           17:53
5 小时          已用 9%
▓▓░░░░░░░░░░░░░░
3小时20分钟后重置
每周             已用 3%
▏░░░░░░░░░░░░░░░
6天14小时后重置
每月             已用 1%
▏░░░░░░░░░░░░░░░
30天22小时后重置
─────────────────
总速度        本月 Token
≈ 64.2 tok/s  430.2M
─────────────────
本期折算        ¥32.72
```

## Install

The plugin is a local GUI plugin: OpenCode Desktop loads it from its own background server, so the
folder has to live where that server looks. `dist/` is committed, so no build step is needed.

**Verified route — drop it in the plugins directory** (local plugin folders there are discovered
automatically when the background server starts):

```sh
git clone https://github.com/wwwwwwwwwwwwwwy/opencode-go-quota.git \
  ~/.config/opencode/plugins/opencode-go-quota
```

On Windows that directory is `%USERPROFILE%\.config\opencode\plugins\`:

```powershell
git clone https://github.com/wwwwwwwwwwwwwwy/opencode-go-quota.git "$env:USERPROFILE\.config\opencode\plugins\opencode-go-quota"
```

**Alternative** — the docs also accept an absolute path in the global config, `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-go-quota"],
}
```

Either way, restart once (`opencode service restart`) or fully quit and reopen OpenCode Desktop. After
that, editing `src/` and rebuilding reloads the card live in every window. It then shows up under
**Settings > Extensions > Plugins** as `opencode-go-quota`.

Requires a Desktop build that ships the GUI plugin SDK (`@opencode/plugin/gui`), tested on 2.4.5.

## How it works

| Part | Source |
| --- | --- |
| Plan meters | `client.experimental.usage.limits` — the same data as the app's Go quota popover |
| Total speed | `/api/session/active` plus the app's session store: every running session, summed, sampled once a second |
| Month tokens | `client.experimental.session.stats` over the current monthly window |
| Period cost | that endpoint again, once per peak window, priced per model per hour |

**Total speed** is an instantaneous rate, not an average over the step: each second the card diffs
the estimated output tokens of every running agent's current step, divides by the elapsed time, and
sums. It fades out within a few seconds when an agent stops writing, and the number of agents being
summed shows next to the label (`×3`). Sessions the window never opened are pulled in with
`message.sync`, and the running set comes from the server, so background sessions and subagents count
too.

**Placement.** The GUI API has no slot for the shell sidebar, so the card is attached to the sidebar
DOM directly under the localized **New session** / **新建会话** row and re-attached by a
`MutationObserver` when the sidebar re-renders. A sidebar redesign in a future Desktop release can
break the anchor; the card then simply does not appear.

**Pricing** (`src/pricing.ts`). Unit prices come from the provider model list (USD per 1M tokens,
off-peak). DeepSeek models on Go are doubled during peak hours — Mon–Fri 01:00–04:00 and
06:00–10:00 **UTC**, everything else including weekends is off-peak. Cache reads use the cache-hit
price, not the input price. Chinese public holidays are not modelled (the upstream docs disagree on
whether they count as off-peak).

The result is a **list-price equivalent**, not a charge: Go is a subscription whose limits are meters,
so nothing is billed per token. The USD→CNY rate comes from `frankfurter.app` (ECB reference rates),
refreshed every six hours; offline, the last known rate is reused and the tooltip says so.

## Privacy

The plugin reads your local session statistics through the app's own server API. Nothing is sent
anywhere except the exchange-rate request to `frankfurter.app`. No API keys, no account IDs, no
telemetry.

## Develop

```sh
npm install
npm run watch     # rebuilds dist/ on save; the app reloads the card in every window
npm run typecheck
```

## License

MIT
