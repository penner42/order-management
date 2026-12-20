import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { Order } from '../api/types'

type Props = {
  orders: Order[]
  mobile: boolean
  renderOrder: (order: Order) => ReactNode
}

// Variable-height cards can expand after load (payments, bulk actions and
// shipment rows). Keep their measured space in normal document flow so the
// browser can anchor scrolling without a nested scroller or fixed row height.
export function OrderWindow({ orders, mobile, renderOrder }: Props) {
  const list = useRef<HTMLDivElement>(null)
  const [nearby, setNearby] = useState<Set<number> | null>(null)
  const [focused, setFocused] = useState<number | null>(null)
  const virtual = orders.length > 25

  useLayoutEffect(() => {
    if (!virtual) return
    const proximity = new IntersectionObserver(entries => {
      setNearby(previous => {
        const next = new Set(previous)
        for (const entry of entries) {
          const id = Number((entry.target as HTMLElement).dataset.orderId)
          if (entry.isIntersecting) next.add(id)
          else next.delete(id)
        }
        return next
      })
    }, { rootMargin: '900px 0px' })
    const sizes = new ResizeObserver(entries => {
      for (const entry of entries) {
        const slot = entry.target as HTMLElement
        if (slot.firstElementChild && entry.contentRect.height) {
          slot.style.setProperty('--order-height', entry.contentRect.height + 'px')
        }
      }
    })
    for (const slot of list.current!.children) {
      proximity.observe(slot)
      sizes.observe(slot)
    }
    return () => {
      proximity.disconnect()
      sizes.disconnect()
    }
  }, [orders, virtual])

  return (
    <div ref={list} className="space-y-4">
      {orders.map((order, index) => {
        // Keep focused inputs mounted even when scrolling far away. In
        // particular, unmounting a focused field would skip its blur save.
        const mounted = !virtual || focused === order.id || (nearby?.has(order.id) ?? index < 5)
        const estimate = mobile ? 335 + order.items.length * 205 : Math.max(315, 84 + order.items.length * 42)
        return (
          <div
            key={order.id}
            data-order-id={order.id}
            style={mounted ? undefined : { height: 'var(--order-height, ' + estimate + 'px)' }}
            onFocus={() => setFocused(order.id)}
            onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null)
            }}
          >
            {mounted && renderOrder(order)}
          </div>
        )
      })}
    </div>
  )
}
