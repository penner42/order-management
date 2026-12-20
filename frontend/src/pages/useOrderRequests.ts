import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { api, getMutationVersion } from '../api/client'
import type { OrderListPage } from '../api/types'
import { getTrackingInfoBulk, type TrackingInfo } from '../utils/tracking'

// Stable event handlers let memoized cards call the latest page actions without
// subscribing to every draft, filter, selection and in-flight request.
export function useOrderEvent<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const current = useRef(handler)
  useLayoutEffect(() => { current.current = handler })
  return useCallback((...args: Args) => current.current(...args), [])
}

type Prefetch = {
  path: string
  version: number
  expires: number
  controller: AbortController
  result: Promise<OrderListPage | null>
}

export function useOrderRequests() {
  const next = useRef<Prefetch | null>(null)
  useEffect(() => () => {
    next.current?.controller.abort()
    next.current = null
  }, [])

  // One speculative page per mounted list. A filter change, edit or expired
  // result discards it. A failed prefetch never fails a real navigation.
  const load = useCallback(async (path: string, signal: AbortSignal) => {
    const cached = next.current
    next.current = null
    if (cached) {
      if (cached.path === path && cached.version === getMutationVersion() && cached.expires > Date.now()) {
        const cancel = () => cached.controller.abort()
        signal.addEventListener('abort', cancel)
        const result = await cached.result
        signal.removeEventListener('abort', cancel)
        if (result && cached.version === getMutationVersion()) return result
      } else {
        cached.controller.abort()
      }
    }
    return api.get<OrderListPage>(path, signal)
  }, [])

  const prefetch = useCallback((path: string, data: OrderListPage) => {
    if (!data.per_page || data.page >= data.pages || document.hidden) return
    const [base, query] = path.split('?')
    const params = new URLSearchParams(query)
    params.set('page', String(data.page + 1))
    const nextPath = base + '?' + params.toString()
    const controller = new AbortController()
    next.current?.controller.abort()
    next.current = {
      path: nextPath, version: getMutationVersion(), expires: Date.now() + 15_000, controller,
      result: api.get<OrderListPage>(nextPath, controller.signal).catch(() => null),
    }
  }, [])
  return { load, prefetch }
}

export function useTrackingLinks(numbers: string[], editing: boolean) {
  const [links, setLinks] = useState(() => new Map<string, TrackingInfo>())
  // A bulk lookup can return both known and unrecognized carriers. Give
  // misses a short retry window so a partial result doesn't requeue itself.
  const retryAfter = useRef(new Map<string, number>())
  useEffect(() => {
    const timer = window.setTimeout(async () => {
      const now = Date.now()
      const missing = numbers.filter(number => !links.has(number) && (retryAfter.current.get(number) ?? 0) <= now)
      if (!missing.length) return
      missing.forEach(number => retryAfter.current.set(number, Infinity))
      const results = await getTrackingInfoBulk(missing)
      missing.forEach((number, i) => {
        if (results[i]) retryAfter.current.delete(number)
        else retryAfter.current.set(number, Date.now() + 30_000)
      })
      if (!results.some(Boolean)) return
      setLinks(previous => {
        const updated = new Map(previous)
        results.forEach((info, i) => { if (info) updated.set(missing[i], info) })
        return updated
      })
    }, editing ? 300 : 0)
    return () => window.clearTimeout(timer)
  }, [numbers, editing, links])
  return links
}
