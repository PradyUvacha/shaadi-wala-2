/**
 * Mixpanel provider. Loaded only when VITE_ANALYTICS_PROVIDER=mixpanel and a token is set.
 * With no token the selector returns the no-op instead of this provider.
 */
import type { AnalyticsProps, AnalyticsProvider } from './provider.ts'

type Mixpanel = {
  init: (token: string, options: Record<string, unknown>) => void
  track: (event: string, properties?: AnalyticsProps) => void
  identify: (id: string) => void
  reset: () => void
}

export function createMixpanelProvider(token: string): AnalyticsProvider {
  let client: Mixpanel | null = null
  let loading: Promise<void> | null = null
  const queue: Array<{ event: string; props?: AnalyticsProps }> = []
  let identified: string | null = null

  const load = () => {
    loading ??= import('mixpanel-browser').then((mod) => {
      const mixpanel = mod.default as Mixpanel
      mixpanel.init(token, {
        track_pageview: false,
        autocapture: false,
        persistence: 'localStorage',
      })
      client = mixpanel
      if (identified) mixpanel.identify(identified)
      for (const item of queue.splice(0)) mixpanel.track(item.event, item.props)
    })
  }

  return {
    identify(userId) {
      if (!userId) {
        identified = null
        client?.reset()
        return
      }
      identified = userId
      if (!client) {
        load()
        return
      }
      client.identify(userId)
    },
    reset() {
      identified = null
      client?.reset()
    },
    track(event, props) {
      if (!client) {
        queue.push({ event, props })
        load()
        return
      }
      client.track(event, props)
    },
  }
}
