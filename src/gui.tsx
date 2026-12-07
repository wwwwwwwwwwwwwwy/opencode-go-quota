import { Plugin, Style } from "@opencode/plugin/gui"
import css from "./quota.css?inline"
import { mountQuota } from "./quota"

export default Plugin.define({
  i18n: {
    en: {},
    zh: {},
  },
  setup(ctx) {
    ctx.add(Style, css)
    const card = mountQuota(ctx)
    return () => card.dispose()
  },
})
