/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL: string
  readonly VITE_SUPABASE_ANON_KEY: string
  readonly VITE_SUPABASE_PUBLISHABLE_KEY?: string
  readonly VITE_AUTH_REDIRECT_URL?: string
  readonly VITE_ENABLE_GOOGLE_AUTH?: string
  readonly VITE_ANALYTICS_PROVIDER?: string
  readonly VITE_POSTHOG_KEY?: string
  readonly VITE_POSTHOG_HOST?: string
  readonly VITE_MIXPANEL_TOKEN?: string
  readonly VITE_SURVEY_DEBUG?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
