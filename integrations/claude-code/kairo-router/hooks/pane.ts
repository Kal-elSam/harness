import { atom, read, update } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'
import type { PaneState } from '../types'

export const PANE = 'kairo'
// Change the tag when a field changes: it declines what an earlier version stored. pane-2 added quotaMeta.
export const PANE_SHAPE = 'pane-2'
const state = atom({ plugin: 'kairo-router', key: 'pane' } as const, { quota: [], quotaMeta: null, plan: [], running: [], verdicts: null } as PaneState, { shape: PANE_SHAPE })

/** Age of a snapshot as short text, from whole elapsed minutes: under 1m, 5m, 2h 5m, 1d 1h. Never negative. */
export function ageText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000)), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24)
  if (days) return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`
  if (hours) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
  return minutes ? `${minutes}m` : 'under 1m'
}
// Pure: the stored generation time against the clock at render. A missing or invalid time is never turned into an age.
export function dataLine(meta: PaneState['quotaMeta'], now: number, format: (iso: string, now: number) => string): string {
  const stale = meta?.stale ? ' - STALE snapshot' : ''
  const at = typeof meta?.at === 'string' ? Date.parse(meta.at) : NaN
  return Number.isFinite(at) ? `Data: ${format(meta!.at as string, now)}, ${ageText(now - at)} old${stale}` : `Data: No information${stale}`
}

// A function patch reads live sources when the update applies, so concurrent
// updates never write back a snapshot taken before another one landed.
export async function setPane($: EngineInterface, patch: Partial<PaneState> | (() => Partial<PaneState>)) {
  try { await update($, state, current => ({ ...current, ...(typeof patch === 'function' ? patch() : patch) })) } catch { /* Display failures cannot interrupt work. */ }
}

/** The rows the pane draws, from stored state and the clock only. An older state without quotaMeta shows no data line. */
export function paneRows(data: PaneState, now: number, format: (iso: string, now: number) => string): string[] {
  return [
    ...(data.quota.length ? [...(data.quotaMeta ? [dataLine(data.quotaMeta, now, format)] : []), ...data.quota] : ['Quota: unavailable']),
    ...(data.plan.length ? data.plan : ['Routing information unavailable']),
    ...(data.running.length ? ['Running:', ...data.running] : ['Running: none']),
    data.verdicts ?? 'Verdicts: unavailable',
  ]
}

/** `format` is the short local time the Pacing line already uses; the clock is the engine's, so tests can fix it. */
export function registerPane(on: On, format: (iso: string, now: number) => string) {
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const data = await read($, state)
    let now = Date.now()
    try { const at = await $.clock.now(); if (typeof at === 'number' && Number.isFinite(at)) now = at } catch { /* The process clock stands in. */ }
    const rows = paneRows(data, now, format)
    return { type: 'Box', props: { flexDirection: 'column' }, children: rows.map(text => ({ type: 'Text', props: {}, children: [text] })) }
  })
}
