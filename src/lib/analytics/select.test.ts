import { describe, expect, it } from 'vitest'
import { analyticsProviderName, selectAnalyticsProvider } from './select.ts'
import { noopAnalytics } from './provider.ts'

describe('analytics provider selection', () => {
  it('defaults to posthog and stays a no-op without a key', () => {
    expect(analyticsProviderName(undefined)).toBe('posthog')
    expect(analyticsProviderName('')).toBe('posthog')
    expect(analyticsProviderName('posthog')).toBe('posthog')
    expect(analyticsProviderName('other')).toBe('posthog')
    expect(selectAnalyticsProvider({})).toBe(noopAnalytics)
    expect(selectAnalyticsProvider({ provider: 'posthog', posthogKey: '  ' })).toBe(noopAnalytics)
  })

  it('keeps Mixpanel a no-op when the token is missing', () => {
    expect(analyticsProviderName('mixpanel')).toBe('mixpanel')
    expect(selectAnalyticsProvider({ provider: 'mixpanel' })).toBe(noopAnalytics)
    expect(selectAnalyticsProvider({ provider: 'Mixpanel', mixpanelToken: '   ' })).toBe(noopAnalytics)
    const quiet = selectAnalyticsProvider({ provider: 'mixpanel' })
    quiet.track('app_open')
    quiet.identify('person')
    quiet.reset()
  })

  it('builds a live provider only when that provider has a credential', () => {
    const posthog = selectAnalyticsProvider({ provider: 'posthog', posthogKey: 'ph-test' })
    const mixpanel = selectAnalyticsProvider({ provider: 'mixpanel', mixpanelToken: 'mp-test' })
    expect(posthog).not.toBe(noopAnalytics)
    expect(mixpanel).not.toBe(noopAnalytics)
    expect(posthog).not.toBe(mixpanel)
  })
})