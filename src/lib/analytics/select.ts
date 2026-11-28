import { createMixpanelProvider } from './mixpanel.ts'
import { createPostHogProvider } from './posthog.ts'
import { noopAnalytics, type AnalyticsProvider } from './provider.ts'

export type AnalyticsProviderName = 'posthog' | 'mixpanel'

export type AnalyticsEnv = {
  provider?: string
  posthogKey?: string
  posthogHost?: string
  mixpanelToken?: string
}

/** Unset or unknown values stay on PostHog. Mixpanel is only the explicit value. */
export function analyticsProviderName(value: string | undefined): AnalyticsProviderName {
  return value?.trim().toLowerCase() === 'mixpanel' ? 'mixpanel' : 'posthog'
}

/**
 * One wrapper for both providers. No key or token stays a no-op, which is the
 * default: PostHog is selected and VITE_POSTHOG_KEY is empty.
 */
export function selectAnalyticsProvider(env: AnalyticsEnv): AnalyticsProvider {
  const name = analyticsProviderName(env.provider)
  if (name === 'mixpanel') {
    const token = env.mixpanelToken?.trim() ?? ''
    if (!token) return noopAnalytics
    return createMixpanelProvider(token)
  }
  const key = env.posthogKey?.trim() ?? ''
  if (!key) return noopAnalytics
  const host = env.posthogHost?.trim() || 'https://us.i.posthog.com'
  return createPostHogProvider(key, host)
}
