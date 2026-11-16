export type AnalyticsProps = Record<string, string | number | boolean>

/** Both providers implement this. A missing key or token uses the no-op. */
export interface AnalyticsProvider {
  identify(userId: string | null): void
  reset(): void
  track(event: string, props?: AnalyticsProps): void
}

export const noopAnalytics: AnalyticsProvider = {
  identify() {},
  reset() {},
  track() {},
}
