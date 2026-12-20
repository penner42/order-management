import type { EffectiveItemStatus, Item, ItemStatus, Order } from '../api/types'

export const STATUS_PROGRESSION: EffectiveItemStatus[] = [
  'shipped',
  'submitted',
  'scanned',
  'payment_requested',
  'payment_sent',
  'payment_received',
]

export function getEffectiveItemStatus(item: Item): EffectiveItemStatus {
  if (item.payment_received_at) return 'payment_received'
  if (item.payment_sent_at) return 'payment_sent'
  if (item.payment_requested_at) return 'payment_requested'
  return item.status
}

export function getNextStatus(current: EffectiveItemStatus): EffectiveItemStatus | null {
  const idx = STATUS_PROGRESSION.indexOf(current)
  if (idx < 0 || idx >= STATUS_PROGRESSION.length - 1) return null
  return STATUS_PROGRESSION[idx + 1]
}

export function copyToClipboard(text: string): void {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(console.error)
    return
  }
  const el = document.createElement('textarea')
  el.value = text
  el.setAttribute('readonly', '')
  el.style.position = 'absolute'
  el.style.left = '-9999px'
  document.body.appendChild(el)
  el.select()
  try {
    document.execCommand('copy')
  } finally {
    document.body.removeChild(el)
  }
}

export function isPaymentStatus(status: string | null): boolean {
  return status === 'payment_requested' || status === 'payment_sent' || status === 'payment_received'
}

export const parseDecimal = (s: string | null | undefined): number => {
  if (s == null || String(s).trim() === '') return 0
  const n = parseFloat(String(s))
  return Number.isNaN(n) ? 0 : n
}

export const orderTotals = (
  items: { price_paid?: string | null; quantity?: number; shipping?: string | null; sales_tax?: string | null }[],
  orderDiscount: string | null | undefined
) => {
  let totalPaid = 0
  for (const item of items) {
    const qty = Math.max(0, item.quantity ?? 1)
    totalPaid += (parseDecimal(item.price_paid) + parseDecimal(item.shipping) + parseDecimal(item.sales_tax)) * qty
  }
  const discount = Math.max(0, parseDecimal(orderDiscount))
  return Math.max(0, totalPaid - discount)
}

export type OrderEdit = { purchase_date?: string; order_discount?: string; insurance_cost?: string }
export type ItemEdit = { quantity?: number; price_paid?: string; price_sold?: string; shipping?: string; sales_tax?: string; status?: ItemStatus }
export type PaymentEdit = { payment_method_id: number; amount: string }
export type BulkAction = { action: string; tracking: string; shippedAt: string }
export type BulkModal = { order: Order; itemIds: number[] }
export type ShipmentModal = { group: { key: string; label: string; trackingNumber: string | null; items: Item[] } }
export type StoreOption = { id: number; name: string; type: 'store' | 'account'; storeId: number; accountId?: number }
export type StoreControls = Record<number, { setOpen: (open: boolean) => void; selectItem: (item: StoreOption) => void }>
export type AccountModal = { orderId: number; storeName: string; storeId: number }
