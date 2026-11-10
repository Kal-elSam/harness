export type PaneState = {
  quota: string[]
  // The pacing snapshot behind `quota`: when the quota was observed (quotaObservedAt, never the response time; null when missing) and the source's stale flag; null when there is none.
  quotaMeta: { at: string | null, stale: boolean } | null
  plan: string[]
  running: string[]
  verdicts: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'kairo-router': { pane: Shaped<PaneState> }
  }
}
