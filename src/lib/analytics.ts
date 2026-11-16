/**
 * Product analytics. Events, identify, and reset go to whichever provider
 * selectAnalyticsProvider chose. The default is PostHog with no key, which
 * stays a no-op. Mixpanel is used only when VITE_ANALYTICS_PROVIDER=mixpanel
 * and VITE_MIXPANEL_TOKEN is set.
 */
import { selectAnalyticsProvider } from './analytics/select.ts'
import { noopAnalytics, type AnalyticsProps, type AnalyticsProvider } from './analytics/provider.ts'

export const ANALYTICS_EVENTS = [
  'sign_up',
  'wedding_created',
  'onboarding_completed',
  'invite_sent',
  'invite_accepted',
  'first_task_added',
  'first_guest_added',
  'first_budget_item_added',
  'app_open',
] as const

export type AnalyticsEvent = (typeof ANALYTICS_EVENTS)[number]

let provider: AnalyticsProvider = noopAnalytics

export function setAnalyticsProvider(next: AnalyticsProvider): void {
  provider = next
}

export function analyticsEnabled(): boolean {
  return provider !== noopAnalytics
}

export function initAnalytics(): void {
  setAnalyticsProvider(selectAnalyticsProvider({
    provider: import.meta.env.VITE_ANALYTICS_PROVIDER,
    posthogKey: import.meta.env.VITE_POSTHOG_KEY,
    posthogHost: import.meta.env.VITE_POSTHOG_HOST,
    mixpanelToken: import.meta.env.VITE_MIXPANEL_TOKEN,
  }))
}

export function identifyUser(userId: string | null): void {
  if (userId) provider.identify(userId)
  else resetAnalytics()
}

export function resetAnalytics(): void {
  provider.reset()
}

let appOpened = false

export function trackAppOpen(): void {
  if (appOpened) return
  appOpened = true
  track('app_open')
}

export function track(event: AnalyticsEvent, props?: AnalyticsProps): void {
  provider.track(event, props)
}
