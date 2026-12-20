import React, { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import type {
  BuyingGroup, EffectiveItemStatus, Item, ItemStatus, Order, OrderListPage, OrderShipment, PaymentMethod, Store,
} from '../api/types'
import type { GoBuyMeTrackingSelection } from '../components/GoBuyMeReservationDialog'
import {
  copyToClipboard, getEffectiveItemStatus, getNextStatus, isPaymentStatus, orderTotals, parseDecimal,
  STATUS_PROGRESSION, type AccountModal, type BulkAction, type BulkModal, type ItemEdit, type OrderEdit,
  type PaymentEdit, type ShipmentModal, type StoreControls, type StoreOption,
} from './orderDisplay'
import { supportsBuyingGroupBrowser } from '../utils/buyingGroupBrowser'
import { BfmrOrderNumber } from '../components/BfmrOrderNumber'
import { BestBuyOrderDetails } from '../components/BestBuyOrderDetails'
import { SearchableCombobox } from '../components/SearchableCombobox'
import { DuplicateAuditDetails } from '../components/DuplicateAuditDetails'
import { walmartFulfillmentStatusLabel } from '../utils/walmartTracking'
import type { TrackingInfo } from '../utils/tracking'

/** Format UTC ISO date string for datetime-local input in the user's local timezone. */
function toLocalDatetimeLocal(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const h = String(d.getHours()).padStart(2, '0')
  const min = String(d.getMinutes()).padStart(2, '0')
  return `${y}-${m}-${day}T${h}:${min}`
}

const STATUS_LABELS: Record<string, string> = {
  purchased: 'Purchased',
  shipped: 'Shipped',
  submitted: 'Submitted',
  scanned: 'Scanned',
  payment_requested: 'Payment requested',
  payment_sent: 'Payment sent',
  payment_received: 'Paid',
  no_payment_necessary: 'No payment necessary',
  canceled: 'Canceled',
  needs_review: 'Needs review',
  needs_return: 'Needs return',
  return_started: 'Return started',
  return_sent: 'Return sent',
  return_received: 'Return received',
  return_refunded: 'Refunded',
  lost_package: 'Lost Package',
}

// Row background by status for at-a-glance color coding (light + dark)
function getStatusRowClass(status: string): string {
  switch (status) {
    case 'purchased':
      return 'bg-gray-100/80 dark:bg-gray-700/50'
    case 'shipped':
    case 'submitted':
      return 'bg-yellow-100/80 dark:bg-yellow-600/30'
    case 'scanned':
    case 'payment_requested':
    case 'payment_sent':
      return 'bg-indigo-100/80 dark:bg-indigo-900/35'
    case 'payment_received':
    case 'no_payment_necessary':
      return 'bg-emerald-100/80 dark:bg-emerald-900/30'
    case 'canceled':
    case 'needs_review':
    case 'needs_return':
    case 'return_started':
    case 'return_sent':
    case 'return_received':
    case 'return_refunded':
    case 'lost_package':
      return 'bg-slate-100/70 dark:bg-slate-800/40'
    default:
      return 'bg-gray-100/80 dark:bg-gray-700/50'
  }
}

// Input/select background to match row status color (light: slightly more opaque for readability; dark: same as row)
function getStatusInputClass(status: string): string {
  switch (status) {
    case 'purchased':
      return 'bg-gray-50/90 dark:bg-gray-700/50'
    case 'shipped':
    case 'submitted':
      return 'bg-yellow-100/90 dark:bg-yellow-600/30'
    case 'scanned':
    case 'payment_requested':
    case 'payment_sent':
      return 'bg-indigo-50/90 dark:bg-indigo-900/35'
    case 'payment_received':
    case 'no_payment_necessary':
      return 'bg-emerald-50/90 dark:bg-emerald-900/30'
    case 'canceled':
    case 'needs_review':
    case 'needs_return':
    case 'return_started':
    case 'return_sent':
    case 'return_received':
    case 'return_refunded':
    case 'lost_package':
      return 'bg-slate-50/90 dark:bg-slate-800/40'
    default:
      return 'bg-gray-50/90 dark:bg-gray-700/50'
  }
}

/** Payment statuses remain visible, but can only be changed on the Payments page. */
const ITEM_STATUSES_FOR_EDIT: EffectiveItemStatus[] = [
  'purchased', 'shipped', 'submitted', 'scanned',
  'no_payment_necessary', 'payment_requested', 'payment_sent', 'payment_received', 'canceled',
  'needs_review',
  'needs_return', 'return_started', 'return_sent', 'return_received', 'return_refunded',
  'lost_package',
]

type Setter<T> = React.Dispatch<React.SetStateAction<T>>

type ItemGroup = { key: string; label: string; trackingNumber: string | null; shipment: OrderShipment | null; items: Item[] }
const groupOrderItemsByShipment = (order: Order, shipmentsByItem: Record<number, OrderShipment>) => {
  const byKey = new Map<string | number, ItemGroup>()
  for (const item of order.items ?? []) {
    const shipment = shipmentsByItem[item.id]
    const key = shipment?.id ?? 'unshipped'
    if (!byKey.has(key)) {
      byKey.set(key, {
        key: String(key),
        label: shipment ? 'Shipment' : 'Unshipped',
        trackingNumber: shipment?.tracking_number?.trim() ?? null,
        shipment: shipment ?? null,
        items: [],
      })
    }
    byKey.get(key)!.items.push(item)
  }
  const unshipped = byKey.get('unshipped')
  const shipped = Array.from(byKey.entries())
    .filter(([k]) => k !== 'unshipped')
    .sort(([a], [b]) => (a as number) - (b as number))
    .map(([, g]) => g)
  return [...(unshipped ? [unshipped] : []), ...shipped].map(group => {
    const next = new Set(group.items.map(item => getNextStatus(getEffectiveItemStatus(item))))
    return { ...group, lowestNext: STATUS_PROGRESSION.find(status => next.has(status)) ?? null }
  })
}

interface OrderCardProps {
  o: Order
  mobile: boolean
  duplicateAudit: boolean
  findings: NonNullable<OrderListPage['audit_findings']>[number] | undefined
  reviewSaving: boolean
  groupSubmissionsEnabled: boolean
  groups: BuyingGroup[]
  storeOptions: StoreOption[]
  storeDropdownRefs: React.MutableRefObject<StoreControls>
  paymentMethodOptions: { id: number; name: string }[]
  shipmentsByItem: Record<number, OrderShipment>
  trackingLinks: Map<string, TrackingInfo>
  orderEdit: OrderEdit | undefined
  paymentEdit: PaymentEdit[] | undefined
  bulkAction: BulkAction | undefined
  advancingGroupKey: string | null
  itemEdits: Record<number, ItemEdit>
  trackingEdits: Record<number, string>
  selectedItemIds: Set<number>
  savingOrderId: number | null
  copyingId: number | null
  downloadingInvoiceId: number | null
  deletingOrderId: number | null
  bulkActionShippingOrderId: number | null
  savingItemId: number | null
  savingTrackingId: number | null
  deletingItemId: number | null
  copyingItemId: number | null
  submittingTrackingItemId: number | null
  setRefreshVersion: Setter<number>
  setGroups: Setter<BuyingGroup[]>
  setBulkStatusModal: Setter<BulkModal | null>
  setBulkScanModal: Setter<BulkModal | null>
  setBulkSubmitModal: Setter<BulkModal | null>
  setScanSingleItemModal: Setter<Item | null>
  setScanReceiptModal: Setter<ShipmentModal | null>
  setSubmitShipmentModal: Setter<ShipmentModal | null>
  setTrackingEdits: Setter<Record<number, string>>
  setScreenshotOrder: Setter<Order | null>
  setStores: Setter<Store[]>
  setPaymentMethods: Setter<PaymentMethod[]>
  setOrderEdits: Setter<Record<number, OrderEdit>>
  setItemEdits: Setter<Record<number, ItemEdit>>
  setPaymentEdits: Setter<Record<number, PaymentEdit[]>>
  setConfirmDeleteItemId: Setter<number | null>
  setConfirmBulkDeleteItemIds: Setter<number[] | null>
  setConfirmDeleteOrderId: Setter<number | null>
  setSplitModalItem: Setter<Item | null>
  setAddAccountModal: Setter<AccountModal | null>
  setAddAccountName: Setter<string>
  reviewDuplicateLines: (orderId: number, itemIds: number[], notDuplicate?: boolean) => void
  updateOrder: (orderId: number, data: Partial<Order>) => void
  updateItem: (itemId: number, data: Partial<Item>) => void
  addItem: (order: Order) => void
  toggleSelectAll: (items: { id: number }[]) => void
  toggleItemSelect: (itemId: number) => void
  copyOrder: (o: Order, e: React.MouseEvent) => void
  downloadInvoice: (o: Order) => void
  saveItemTracking: (itemId: number, newValue: string) => void
  submitTrackingToApi: (itemId: number, selection?: GoBuyMeTrackingSelection) => void
  advanceShipmentToNextStatus: (group: { key: string; items: Item[] }) => void
  copyItem: (order: Order, item: Item) => void
  setBulkActionState: (orderId: number, patch: Partial<BulkAction>) => void
  applyBulkInputTracking: (order: Order) => void
}

// Only compare line drafts and selections belonging to this order. They live
// above the card so page totals and bulk actions also see off-screen changes.
function sameCard(prev: OrderCardProps, next: OrderCardProps) {
  for (const key of Object.keys(next) as (keyof OrderCardProps)[]) {
    if (prev[key] === next[key]) continue
    if (key === 'itemEdits' || key === 'trackingEdits') {
      if (next.o.items.some(item => prev[key][item.id] !== next[key][item.id])) return false
    } else if (key === 'selectedItemIds') {
      if (next.o.items.some(item => prev[key].has(item.id) !== next[key].has(item.id))) return false
    } else if (key === 'trackingLinks') {
      for (const item of next.o.items) {
        const number = (next.trackingEdits[item.id] ?? next.shipmentsByItem[item.id]?.tracking_number ?? '').trim()
        if (prev.trackingLinks.get(number) !== next.trackingLinks.get(number)) return false
      }
    } else return false
  }
  return true
}

export const OrderCard = React.memo(function OrderCard({
  o, mobile, duplicateAudit, findings, reviewSaving, groupSubmissionsEnabled, groups, storeOptions,
  storeDropdownRefs, paymentMethodOptions, shipmentsByItem, trackingLinks, orderEdit, paymentEdit,
  bulkAction, advancingGroupKey, itemEdits, trackingEdits, selectedItemIds, savingOrderId, copyingId,
  downloadingInvoiceId, deletingOrderId, bulkActionShippingOrderId, savingItemId, savingTrackingId,
  deletingItemId, copyingItemId, submittingTrackingItemId, setRefreshVersion, setGroups,
  setBulkStatusModal, setBulkScanModal, setBulkSubmitModal, setScanSingleItemModal, setScanReceiptModal,
  setSubmitShipmentModal, setTrackingEdits, setScreenshotOrder, setStores, setPaymentMethods,
  setOrderEdits, setItemEdits, setPaymentEdits, setConfirmDeleteItemId, setConfirmBulkDeleteItemIds,
  setConfirmDeleteOrderId, setSplitModalItem, setAddAccountModal, setAddAccountName, reviewDuplicateLines,
  updateOrder, updateItem, addItem, toggleSelectAll, toggleItemSelect, copyOrder, downloadInvoice,
  saveItemTracking, submitTrackingToApi, advanceShipmentToNextStatus, copyItem, setBulkActionState,
  applyBulkInputTracking,
}: OrderCardProps) {
  const [numberDraft, setNumberDraft] = useState<string | null>(null)
  const [descriptionDrafts, setDescriptionDrafts] = useState<Record<number, string>>({})
  const selectedIds = o.items.filter(item => selectedItemIds.has(item.id)).map(item => item.id)
  const bulk = bulkAction ?? { action: '', tracking: '', shippedAt: new Date().toISOString().slice(0, 10) }
  const getTracking = (itemId: number) => shipmentsByItem[itemId]?.tracking_number?.trim() ?? ''
  const shipmentGroups = useMemo(() => groupOrderItemsByShipment(o, shipmentsByItem), [o, shipmentsByItem])
  const rewardsByItem = useMemo(() => {
    const result = new Map<number, NonNullable<Order['tracking_rewards']>>()
    for (const reward of o.tracking_rewards ?? []) {
      const ids = new Set(reward.item_ids)
      const first = o.items.find(item => ids.has(item.id))
      if (first) result.set(first.id, [...(result.get(first.id) ?? []), reward])
    }
    return result
  }, [o.items, o.tracking_rewards])
  React.useLayoutEffect(() => () => { delete storeDropdownRefs.current[o.id] }, [storeDropdownRefs, o.id])
  const canPreviewBfmrOrderNumber = (order: Order, item: Item) =>
    groups.find(g => g.id === order.buying_group_id)?.api_framework === 'bfmr' &&
    !['canceled', 'needs_return', 'return_started', 'return_sent', 'return_received', 'return_refunded', 'lost_package', 'no_payment_necessary'].includes(item.status)

  const canSubmitTrackingToApi = (order: Order, item: Item, tracking: string) => {
    if (item.status !== 'shipped') return false
    if (!tracking.trim()) return false
    const bg = groups.find((g) => g.id === order.buying_group_id)
    if (!bg) return false
    if (supportsBuyingGroupBrowser(bg)) return true
    if (bg.api_framework === 'gobuyme') {
      return Boolean(bg.api_username?.trim() && bg.api_password?.trim() && bg.bearer_token?.trim())
    }
    if (bg.api_framework === 'parsefile') {
      // Blank api_url uses the Parsefile framework default.
      return Boolean(bg.bearer_token?.trim()) && Boolean(bg.base_url?.trim())
    }
    if (
      bg.api_framework === 'usabg' ||
      bg.api_framework === 'buyinggroup' ||
      bg.api_framework === 'dealandrunner' ||
      bg.api_framework === 'bfmr'
    ) {
      // Blank base_url uses the framework default; login uses username/password
      // (BFMR stores API-KEY / API-SECRET in those fields).
      return Boolean(bg.api_username?.trim()) && Boolean(bg.api_password?.trim())
    }
    return false
  }

  const orderPayout = (
    items: { id: number; price_sold?: string | null; quantity?: number }[],
    insuranceCost: string | null | undefined
  ) => {
    let payout = 0
    for (const item of items) {
      const edits = itemEdits[item.id]
      const qty = Math.max(0, edits?.quantity ?? item.quantity ?? 1)
      payout += parseDecimal(edits?.price_sold ?? item.price_sold) * qty
    }
    const insurance = Math.max(0, parseDecimal(insuranceCost))
    return Math.max(0, payout - insurance)
  }

  const paymentRows =
    paymentEdit ??
    (o.order_payments ?? []).map((op) => ({
      payment_method_id: op.payment_method_id,
      amount: op.amount != null ? String(op.amount) : '',
    }))
  const discount = orderEdit?.order_discount ?? o.order_discount ?? '0'
  const insurance = orderEdit?.insurance_cost ?? o.insurance_cost ?? '0'
  const totalPaid = useMemo(() => orderTotals(o.items, discount), [o.items, discount])
  const totalPayout = useMemo(() => orderPayout(o.items, insurance), [o.items, insurance, itemEdits])
  const itemCount = o.items?.length ?? 0
  const isWalmart = (o.imported_from_store ?? o.store?.name)?.trim().toLowerCase().replace(/\.com$/, '') === 'walmart'

  return (
    <div className="space-y-2">
      {duplicateAudit && <DuplicateAuditDetails order={o} findings={findings ?? []} saving={reviewSaving} onMarkNotDuplicate={(ids, notDuplicate) => reviewDuplicateLines(o.id, ids, notDuplicate)} />}
      {/* Keep the shared order layout read-only while reviewing audit signals. */}
      <fieldset
        disabled={duplicateAudit}
        role="region"
        aria-label={`Order ${o.id}`}
        className="min-w-0 flex flex-col lg:flex-row gap-0 border-2 border-brand-400 dark:border-gray-400 rounded-xl overflow-hidden bg-brand-50/50 dark:bg-gray-600/80"
      >
        {/* Left: vertical order box */}
        <div
          className="w-full lg:w-[400px] shrink-0 flex flex-col gap-2 p-3 lg:border-r-2 border-brand-400 dark:border-gray-400 bg-white/80 dark:bg-gray-700/80 overflow-hidden border-b-2 lg:border-b-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <label className="text-xs text-ink-muted shrink-0 w-14">Order #</label>
            <input
              type="text"
              aria-label="Order number"
              value={numberDraft ?? o.store_order_number ?? ''}
              onChange={e => setNumberDraft(e.target.value)}
              onBlur={e => {
                const v = e.target.value.trim()
                if (v !== (o.store_order_number ?? '')) updateOrder(o.id, { store_order_number: v || null })
                setNumberDraft(null)
              }}
              disabled={savingOrderId === o.id}
              className="flex-1 min-w-0 h-6 rounded border border-brand-200 dark:border-gray-600 bg-transparent px-1.5 py-0 text-sm font-medium text-brand-700 dark:text-brand-400 focus:border-brand-300 focus:bg-white dark:focus:bg-gray-700 focus:outline-none focus:ring-1 focus:ring-brand-500 disabled:opacity-60"
            />
          </div>
          {!duplicateAudit && o.has_best_buy_order_link && (
            <Link to={`/import/best-buy/${o.id}`} className="self-start text-xs text-brand-600 hover:underline dark:text-brand-400">
              Check Best Buy tracking
            </Link>
          )}
          {!duplicateAudit && o.has_best_buy_details && <BestBuyOrderDetails orderId={o.id} />}
          <div className="flex items-center gap-2 min-w-0">
            <label className="text-xs text-ink-muted shrink-0 w-14">Date</label>
            <input
              type="datetime-local"
              value={
                orderEdit?.purchase_date ??
                toLocalDatetimeLocal(o.purchase_date ?? null)
              }
              onChange={(e) =>
                setOrderEdits((prev) => ({
                  ...prev,
                  [o.id]: { ...prev[o.id], purchase_date: e.target.value || '' },
                }))
              }
              onBlur={(e) => {
                const v = e.target.value.trim() || null
                const current = toLocalDatetimeLocal(o.purchase_date ?? null)
                if ((v ?? '') !== current)
                  updateOrder(o.id, { purchase_date: v ? new Date(v).toISOString() : null })
                setOrderEdits((prev) => {
                  const next = { ...prev }
                  if (next[o.id]) {
                    next[o.id] = { ...next[o.id] }
                    delete next[o.id].purchase_date
                    if (Object.keys(next[o.id]).length === 0) delete next[o.id]
                  }
                  return next
                })
              }}
              disabled={savingOrderId === o.id}
              className="flex-1 min-w-0 h-6 rounded border border-brand-200 dark:border-gray-600 px-1.5 py-0 text-sm font-mono !bg-brand-50/50 dark:!bg-gray-600/80 disabled:opacity-60"
            />
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <label className="text-xs text-ink-muted shrink-0 w-14">Store</label>
            <div className="min-w-0 flex-1">
            <SearchableCombobox<{ id: number; name: string; type: 'store' | 'account'; storeId?: number; accountId?: number }>
                onControlRef={(api) => {
                  storeDropdownRefs.current[o.id] = api
                }}
                inputClassName="h-6 py-0 px-2 text-sm rounded border border-brand-200 dark:border-gray-600 w-full min-w-0 text-ink focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent disabled:opacity-60 dark:bg-gray-700"
                options={storeOptions}
                value={storeOptions.find(option => o.store_account_id
                  ? option.type === 'account' && option.accountId === o.store_account_id
                  : option.type === 'store' && option.storeId === o.store_id) ?? null}
                onChange={(item) => {
                  if (!item) return
                  updateOrder(o.id, {
                    store_id: item.storeId,
                    store_account_id: item.accountId ?? null,
                  })
                }}
                onCreate={async (name) => {
                  const s = await api.post<Store>('/stores', { name })
                  setStores((prev) => [...prev, s].sort((a, b) => a.name.localeCompare(b.name)))
                  updateOrder(o.id, { store_id: s.id, store_account_id: null })
                  return {
                    id: s.id,
                    name: s.name,
                    type: 'store',
                    storeId: s.id,
                  }
                }}
                renderOption={(opt) => {
                  if (opt.type === 'account') {
                    return <span className="pl-4">{opt.name}</span>
                  }
                  return (
                    <span className="flex items-center w-full">
                      <span className="flex-1">{opt.name}</span>
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.stopPropagation()
                          e.preventDefault()
                          setAddAccountModal({ orderId: o.id, storeName: opt.name, storeId: opt.storeId! })
                          setAddAccountName('')
                        }}
                        className="p-0.5 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600"
                        aria-label={`Add account to ${opt.name}`}
                        title={`Add account to ${opt.name}`}
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                        </svg>
                      </button>
                    </span>
                  )
                }}
                placeholder="Store or account…"
              />
            </div>
          </div>
          <div className="flex items-center gap-2 min-w-0">
            <label className="text-xs text-ink-muted shrink-0 w-14">Group</label>
            <div className="min-w-0 flex-1">
            <SearchableCombobox<BuyingGroup>
              inputClassName="h-6 py-0 px-2 text-sm rounded border border-brand-200 dark:border-gray-600 w-full min-w-0 text-ink focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent disabled:opacity-60 dark:bg-gray-700"
              options={groups}
              value={groups.find((g) => g.id === o.buying_group_id) ?? null}
              onChange={(g) => updateOrder(o.id, { buying_group_id: g?.id ?? null })}
              onCreate={async (name) => {
                const g = await api.post<BuyingGroup>('/buying-groups', { name })
                setGroups((prev) => [...prev, g].sort((a, b) => a.name.localeCompare(b.name)))
                updateOrder(o.id, { buying_group_id: g.id })
                return g
              }}
              placeholder="Buying group…"
              allowEmpty
              disabled={savingOrderId === o.id}
            />
            </div>
            <label className="text-xs text-ink-muted shrink-0">Discount</label>
            <input
              type="text"
              inputMode="decimal"
              placeholder="0.00"
              value={orderEdit?.order_discount ?? (o.order_discount ?? '0')}
              onChange={(e) =>
                setOrderEdits((prev) => ({ ...prev, [o.id]: { ...prev[o.id], order_discount: e.target.value } }))
              }
              onBlur={(e) => {
                const raw = e.target.value.trim()
                const parsed = raw === '' || raw === '.' ? 0 : parseDecimal(raw)
                const nextValue = Number.isFinite(parsed) ? parsed.toFixed(2) : '0.00'
                const current = parseDecimal(o.order_discount ?? '0')
                if (Math.abs(parsed - current) >= 0.005) updateOrder(o.id, { order_discount: nextValue })
                setOrderEdits((prev) => {
                  const next = { ...prev }
                  if (next[o.id]) {
                    next[o.id] = { ...next[o.id] }
                    delete next[o.id].order_discount
                    if (Object.keys(next[o.id]).length === 0) delete next[o.id]
                  }
                  return next
                })
              }}
              disabled={savingOrderId === o.id}
              className="w-24 h-6 rounded border border-brand-200 dark:border-gray-600 px-1 py-0 text-sm font-mono !bg-brand-50/50 dark:!bg-gray-600/80 shrink-0 disabled:opacity-60"
            />
          </div>
          <div className="space-y-1">
            {(() => {
              const displayPaymentRows =
                paymentRows.length > 0 ? paymentRows : [{ payment_method_id: 0, amount: '' }]
              const paymentSum = displayPaymentRows.reduce((s, r) => s + (parseDecimal(r.amount) || 0), 0)
              const amountRemaining = Math.max(0, totalPaid - paymentSum)
              const orderTotalReached = paymentSum >= totalPaid - 1e-9
              return displayPaymentRows.map((row, idx) => (
                <div key={idx} className="flex items-center gap-1 flex-nowrap">
                  <span className={idx === 0 ? 'text-xs font-medium text-ink-muted shrink-0 w-14' : 'w-14 shrink-0'}>
                    {idx === 0 ? 'Payment' : null}
                  </span>
                  <div className="min-w-0 flex-1 max-w-[11rem]">
                    <SearchableCombobox<{ id: number; name: string }>
                      inputClassName="h-6 py-0 px-2 text-sm rounded border border-brand-200 dark:border-gray-600 w-full min-w-0 text-ink focus:outline-none focus:ring-2 focus:ring-brand-500 dark:bg-gray-700"
                      options={paymentMethodOptions}
                      value={row.payment_method_id ? paymentMethodOptions.find((opt) => opt.id === row.payment_method_id) ?? null : null}
                      onChange={(opt) =>
                        setPaymentEdits((prev) => ({
                          ...prev,
                          [o.id]: displayPaymentRows.map((r, i) => (i === idx ? { ...r, payment_method_id: opt?.id ?? 0 } : r)),
                        }))
                      }
                      onCreate={async (label) => {
                        const pm = await api.post<PaymentMethod>('/payment-methods', { label })
                        setPaymentMethods((prev) => [...prev, pm].sort((a, b) => a.label.localeCompare(b.label)))
                        setPaymentEdits((prev) => ({
                          ...prev,
                          [o.id]: displayPaymentRows.map((r, i) => (i === idx ? { ...r, payment_method_id: pm.id } : r)),
                        }))
                        return { id: pm.id, name: pm.label }
                      }}
                      placeholder="Payment…"
                    />
                  </div>
                  <input
                    type="text"
                    placeholder="Amt"
                    value={row.amount}
                    onChange={(e) => {
                      const raw = e.target.value
                      const otherSum = displayPaymentRows.reduce((s, r, i) => (i === idx ? s : s + parseDecimal(r.amount)), 0)
                      const maxAmount = Math.max(0, totalPaid - otherSum)
                      const num = parseDecimal(raw)
                      const amount =
                        raw.trim() === '' || String(raw) === '.' || Number.isNaN(parseFloat(raw))
                          ? raw
                          : num > maxAmount
                            ? maxAmount.toFixed(2)
                            : raw
                      setPaymentEdits((prev) => ({
                        ...prev,
                        [o.id]: displayPaymentRows.map((r, i) => (i === idx ? { ...r, amount } : r)),
                      }))
                    }}
                    className="w-20 h-6 rounded border border-brand-200 dark:border-gray-600 px-1 py-0 text-sm font-mono !bg-brand-50/50 dark:!bg-gray-600/80 shrink-0"
                  />
                  {idx === displayPaymentRows.length - 1 ? (
                    <button
                      type="button"
                      onClick={() => {
                        setPaymentEdits((prev) => ({
                          ...prev,
                          [o.id]: [
                            ...displayPaymentRows,
                            {
                              payment_method_id: 0,
                              amount: amountRemaining > 0 ? amountRemaining.toFixed(2) : '',
                            },
                          ],
                        }))
                      }}
                      disabled={savingOrderId === o.id || orderTotalReached}
                      className="p-0.5 rounded text-ink-muted hover:text-ink hover:bg-brand-100 dark:hover:bg-gray-600 shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                      aria-label="Add payment method"
                      title={orderTotalReached ? 'Order total already reached' : 'Add payment method'}
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() =>
                      setPaymentEdits((prev) => ({
                        ...prev,
                        [o.id]: displayPaymentRows.filter((_, i) => i !== idx),
                      }))
                    }
                    className="p-0.5 rounded text-ink-muted hover:text-ink hover:bg-brand-100 dark:hover:bg-gray-600 shrink-0"
                    aria-label="Remove payment"
                  >
                    <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                    </svg>
                  </button>
                </div>
              ))
            })()}
            <div className="flex items-center justify-between gap-2 flex-nowrap pt-0.5">
              <div className="flex items-center gap-2 min-w-0">
                <label className="text-xs text-ink-muted shrink-0 whitespace-nowrap">Insurance</label>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={orderEdit?.insurance_cost ?? (o.insurance_cost ?? '0')}
                  onChange={(e) =>
                    setOrderEdits((prev) => ({ ...prev, [o.id]: { ...prev[o.id], insurance_cost: e.target.value } }))
                  }
                  onBlur={(e) => {
                    const raw = e.target.value.trim()
                    const parsed = raw === '' || raw === '.' ? 0 : parseDecimal(raw)
                    const nextValue = Number.isFinite(parsed) ? parsed.toFixed(2) : '0.00'
                    const current = parseDecimal(o.insurance_cost ?? '0')
                    if (Math.abs(parsed - current) >= 0.005) updateOrder(o.id, { insurance_cost: nextValue })
                    setOrderEdits((prev) => {
                      const next = { ...prev }
                      if (next[o.id]) {
                        next[o.id] = { ...next[o.id] }
                        delete next[o.id].insurance_cost
                        if (Object.keys(next[o.id]).length === 0) delete next[o.id]
                      }
                      return next
                    })
                  }}
                  disabled={savingOrderId === o.id}
                  className="w-24 h-6 rounded border border-brand-200 dark:border-gray-600 px-1 py-0 text-sm font-mono !bg-brand-50/50 dark:!bg-gray-600/80 shrink-0 disabled:opacity-60"
                />
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-xs font-medium text-ink-muted whitespace-nowrap">Total payout</span>
                <span className="text-sm font-mono tabular-nums">${totalPayout.toFixed(2)}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Right: line items table */}
        <div className="flex-1 min-w-0">
          {itemCount === 0 ? (
            <div className="p-4 text-sm text-ink-muted flex items-center gap-2">
              No line items.
              <button
                type="button"
                onClick={() => addItem(o)}
                className="text-brand-600 dark:text-brand-400 hover:underline"
              >
                Add item
              </button>
            </div>
          ) : (
            <div className="line-items-section rounded-lg overflow-hidden">
              {mobile ? <>
                <div className="bg-white/70 dark:bg-gray-700/70 border-b border-brand-200 dark:border-gray-600 px-2 py-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={o.items!.every((i) => selectedItemIds.has(i.id)) && o.items!.length > 0}
                      onChange={() => toggleSelectAll(o.items!)}
                      className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                      aria-label="Select all line items"
                    />
                    <div className="text-xs font-medium text-ink-muted">Line items ({itemCount})</div>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => addItem(o)}
                      className="p-2 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600"
                      title="Add line item"
                      aria-label="Add line item"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                    </button>
                    <button type="button" title="Screenshot history" aria-label="Screenshot history"
                      onClick={() => setScreenshotOrder(o)}
                      className="p-2 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600">
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7h4l2-3h6l2 3h4v13H3V7z" />
                        <circle cx="12" cy="13" r="4" strokeWidth={2} />
                      </svg>
                    </button>
                    {o.has_invoice && (
                      <button
                        type="button"
                        title="Download invoice"
                        onClick={() => downloadInvoice(o)}
                        disabled={downloadingInvoiceId === o.id}
                        className="p-2 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600 transition disabled:opacity-50"
                        aria-label="Download invoice"
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                      </button>
                    )}
                    {o.items && o.items.length > 0 && (
                      <button
                        type="button"
                        title="Copy order"
                        onClick={(e) => copyOrder(o, e)}
                        disabled={copyingId === o.id}
                        className="p-2 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600 transition disabled:opacity-50"
                        aria-label="Copy order"
                      >
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                        </svg>
                      </button>
                    )}
                    <button
                      type="button"
                      title={o.items?.some((item) => item.payment_id != null) ? 'Cannot delete an order linked to a payment' : 'Delete order'}
                      onClick={() => setConfirmDeleteOrderId(o.id)}
                      disabled={deletingOrderId === o.id || o.items?.some((item) => item.payment_id != null)}
                      className="p-2 rounded text-red-600 hover:text-red-700 hover:bg-red-100 dark:text-red-400 dark:hover:bg-red-900/40 transition disabled:opacity-50"
                      aria-label="Delete order"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </div>
                </div>

                <div className="p-2 space-y-2">
                  {shipmentGroups.flatMap((group) =>
                    group.items.map((item, itemIndex) => {
                      const isFirstInGroup = itemIndex === 0
                      const effectiveStatus = getEffectiveItemStatus(item)
                      const { lowestNext } = group
                      const advanceLabel = lowestNext ? STATUS_LABELS[lowestNext] ?? lowestNext : null
                      const isSubmitted = lowestNext === 'submitted'
                      const isScanned = lowestNext === 'scanned'
                      const hideAdvanceButton = isPaymentStatus(lowestNext)
                      const trackingRaw = trackingEdits[item.id] ?? getTracking(item.id)
                      const trackingInfo = trackingLinks.get(trackingRaw.trim())
                      const walmartStatus = isWalmart ? walmartFulfillmentStatusLabel(group.shipment?.status, group.trackingNumber, item.status) : null

                      return (
                        <div key={item.id} className={`rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 p-2 ${getStatusRowClass(effectiveStatus)}`}>
                          <div className="flex items-start gap-2">
                            <input
                              type="checkbox"
                              checked={selectedItemIds.has(item.id)}
                              onChange={() => toggleItemSelect(item.id)}
                              className="mt-1 rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                              aria-label="Select line item"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <input
                                  type="number"
                                  min={1}
                                  aria-label="Quantity"
                                  value={itemEdits[item.id]?.quantity ?? (item.quantity ?? 1)}
                                  onChange={(e) => {
                                    const n = parseInt(e.target.value, 10)
                                    if (!Number.isNaN(n) && n >= 1)
                                      setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], quantity: n } }))
                                  }}
                                  onBlur={() => {
                                    const v = itemEdits[item.id]?.quantity
                                    if (v != null && v !== (item.quantity ?? 1)) updateItem(item.id, { quantity: v })
                                  }}
                                  disabled={savingItemId === item.id}
                                  className={`w-16 h-9 rounded border border-brand-200 dark:border-gray-600 px-2 py-1 text-sm text-center focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                                <select
                                  value={itemEdits[item.id]?.status ?? effectiveStatus}
                                  onChange={(e) => {
                                    const s = e.target.value as ItemStatus
                                    setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], status: s } }))
                                    updateItem(item.id, { status: s })
                                  }}
                                  disabled={savingItemId === item.id}
                                  className={`flex-1 min-w-0 h-9 rounded border border-brand-200 dark:border-gray-600 px-2 py-1 text-sm focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                  aria-label="Status"
                                >
                                  {ITEM_STATUSES_FOR_EDIT.map((val) => (
                                    <option key={val} value={val} disabled={isPaymentStatus(val)} className={isPaymentStatus(val) ? 'text-gray-400' : undefined}>
                                      {STATUS_LABELS[val]}
                                    </option>
                                  ))}
                                </select>
                              </div>

                              <div className="mt-2">
                                <input
                                  type="text"
                                  value={descriptionDrafts[item.id] ?? item.description ?? ''}
                                  onChange={e => setDescriptionDrafts({ ...descriptionDrafts, [item.id]: e.target.value })}
                                  onBlur={e => {
                                    const v = e.target.value.trim()
                                    if (v !== (item.description ?? '')) updateItem(item.id, { description: v || null })
                                    setDescriptionDrafts(prev => { const next = { ...prev }; delete next[item.id]; return next })
                                  }}
                                  placeholder="Description"
                                  disabled={savingItemId === item.id}
                                  className={`w-full h-9 rounded border border-brand-200 dark:border-gray-600 px-3 py-1.5 text-sm focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                                {(item.upc || walmartStatus) && (
                                  <div className="mt-1 flex flex-wrap gap-x-2 text-xs">
                                    {item.upc && <span className="text-ink-muted select-text">UPC: {item.upc}</span>}
                                    {walmartStatus && <span className="font-medium text-ink">Status: {walmartStatus}</span>}
                                  </div>
                                )}
                              </div>

                              <div className="mt-2 flex items-center gap-2 min-w-0">
                                <div className="flex flex-1 items-stretch min-w-0 h-9 rounded border border-brand-200 dark:border-gray-600 focus-within:border-brand-500 overflow-hidden">
                                  <input
                                    type="text"
                                    value={trackingRaw}
                                    onChange={(e) => setTrackingEdits((prev) => ({ ...prev, [item.id]: e.target.value }))}
                                    onBlur={(e) => {
                                      const v = e.target.value
                                      const current = getTracking(item.id)
                                      if (v.trim() !== current.trim() || (v === '' && current !== '')) saveItemTracking(item.id, v)
                                      else
                                        setTrackingEdits((prev) => {
                                          const next = { ...prev }
                                          delete next[item.id]
                                          return next
                                        })
                                    }}
                                    disabled={savingTrackingId === item.id}
                                    className="flex-1 min-w-0 h-9 border-0 px-3 py-1.5 text-sm focus:ring-0 focus:outline-none disabled:opacity-60"
                                    placeholder="Tracking"
                                  />
                                  {trackingInfo && trackingInfo.url && (
                                    <a
                                      href={trackingInfo.url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="shrink-0 inline-flex items-center gap-1 px-3 text-sm font-medium text-brand-600 dark:text-brand-400 border-l border-brand-200 dark:border-gray-600 hover:bg-brand-50 dark:hover:bg-gray-700/50"
                                      title={`Track via ${trackingInfo.carrier}`}
                                      aria-label={`Track via ${trackingInfo.carrier}`}
                                    >
                                      <span className="whitespace-nowrap">{trackingInfo.carrier}</span>
                                      <svg className="w-4 h-4 shrink-0 opacity-70" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                      </svg>
                                    </a>
                                  )}
                                </div>
                                {canPreviewBfmrOrderNumber(o, item) && o.buying_group_id &&
                                  <BfmrOrderNumber orderId={o.id} groupId={o.buying_group_id} enabled={groupSubmissionsEnabled} submitted={o.bfmr_submitted_item_ids?.includes(item.id)}
                                    onSaved={() => setRefreshVersion(value => value + 1)} />}
                                {canSubmitTrackingToApi(o, item, trackingRaw) && (
                                  <button
                                    type="button"
                                    onClick={() => submitTrackingToApi(item.id)}
                                    disabled={!groupSubmissionsEnabled || submittingTrackingItemId === item.id}
                                    className="shrink-0 px-2 py-1 rounded text-xs font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-50"
                                    title={groupSubmissionsEnabled ? 'Submit tracking to buying group' : 'Group submissions are disabled in this environment'}
                                    aria-label="Submit tracking to buying group"
                                  >
                                    {submittingTrackingItemId === item.id ? '…' : 'Submit'}
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="flex flex-col items-end gap-1">
                              {getNextStatus(effectiveStatus) === 'scanned' ? (
                                <button
                                  type="button"
                                  onClick={() => setScanSingleItemModal(item)}
                                  className="px-2 py-1 rounded text-xs font-medium bg-brand-600 text-white hover:bg-brand-700"
                                  title="Mark as Scanned"
                                  aria-label="Mark as Scanned"
                                >
                                  Scanned
                                </button>
                              ) : isFirstInGroup && advanceLabel && !hideAdvanceButton ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isSubmitted) setSubmitShipmentModal({ group })
                                    else if (isScanned) setScanReceiptModal({ group })
                                    else advanceShipmentToNextStatus(group)
                                  }}
                                  disabled={advancingGroupKey === group.key}
                                  className="px-2 py-1 rounded text-xs font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-50"
                                  title={isSubmitted ? 'Mark as Submitted' : isScanned ? 'Mark as Scanned' : `Advance to ${advanceLabel}`}
                                  aria-label={isSubmitted ? 'Mark as Submitted' : isScanned ? 'Mark as Scanned' : `Advance to ${advanceLabel}`}
                                >
                                  {advancingGroupKey === group.key ? '…' : advanceLabel}
                                </button>
                              ) : null}
                              <div className="flex items-center justify-end gap-1">
                                {(item.quantity ?? 1) >= 2 ? (
                                  <button
                                    type="button"
                                    onClick={() => setSplitModalItem(item)}
                                    disabled={item.payment_id != null}
                                    className="p-2 rounded text-ink-muted hover:text-red-600 hover:bg-brand-100 dark:hover:bg-gray-600 transition disabled:opacity-50"
                                    title={item.payment_id != null ? 'Cannot split a line linked to a payment' : 'Split for separate shipping'}
                                    aria-label="Split for separate shipping"
                                  >
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}>
                                      <circle cx="6" cy="7" r="3" />
                                      <circle cx="6" cy="17" r="3" />
                                      <path d="M8.6 8.6l10.4 10.4M8.6 15.4l10.4 -10.4" />
                                    </svg>
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => copyItem(o, item)}
                                  disabled={copyingItemId === item.id}
                                  className="p-2 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600 disabled:opacity-50"
                                  title="Copy line item"
                                  aria-label="Copy line item"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                                  </svg>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteItemId(item.id)}
                                  disabled={deletingItemId === item.id || item.payment_id != null}
                                  className="p-2 rounded text-ink-muted hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50"
                                  title={item.payment_id != null ? 'Cannot delete a line linked to a payment' : 'Delete line item'}
                                  aria-label="Delete line item"
                                >
                                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                  </svg>
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      )
                    }),
                  )}
                </div>

              </> : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-brand-100/50 dark:bg-gray-700/50 text-left border-b border-brand-200 dark:border-gray-600">
                        <th className="w-8 py-1 px-2">
                          <input
                            type="checkbox"
                            checked={o.items!.every((i) => selectedItemIds.has(i.id)) && o.items!.length > 0}
                            onChange={() => toggleSelectAll(o.items!)}
                            className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                          />
                        </th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-12">Qty</th>
                        <th className="py-1 px-2 font-medium text-ink-muted">Description</th>
                        <th className="py-1 px-2 font-medium text-ink-muted">Tracking</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Cost</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Payout</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Subtotal</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Shipping</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Sales Tax</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Total Cost</th>
                        <th className="py-1 px-2 font-medium text-ink-muted w-0 whitespace-nowrap">Total Payout</th>
                        <th className="py-1 px-2 font-medium text-ink-muted">Status</th>
                        <th className="w-8 py-1 px-1.5 text-right">
                          <div className="flex items-center justify-end gap-0.5">
                            <button
                              type="button"
                              onClick={() => addItem(o)}
                              className="p-1.5 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600"
                              title="Add line item"
                              aria-label="Add line item"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                              </svg>
                            </button>
                            <button type="button" title="Screenshot history" aria-label="Screenshot history"
                              onClick={() => setScreenshotOrder(o)}
                              className="p-1.5 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600">
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 7h4l2-3h6l2 3h4v13H3V7z" />
                                <circle cx="12" cy="13" r="4" strokeWidth={2} />
                              </svg>
                            </button>
                            {o.has_invoice && (
                              <button
                                type="button"
                                title="Download invoice"
                                onClick={() => downloadInvoice(o)}
                                disabled={downloadingInvoiceId === o.id}
                                className="p-1.5 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600 transition disabled:opacity-50"
                                aria-label="Download invoice"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                                </svg>
                              </button>
                            )}
                            {o.items && o.items.length > 0 && (
                              <button
                                type="button"
                                title="Copy order"
                                onClick={(e) => copyOrder(o, e)}
                                disabled={copyingId === o.id}
                                className="p-1.5 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600 transition disabled:opacity-50"
                                aria-label="Copy order"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                                </svg>
                              </button>
                            )}
                            <button
                              type="button"
                              title={o.items?.some((item) => item.payment_id != null) ? 'Cannot delete an order linked to a payment' : 'Delete order'}
                              onClick={() => setConfirmDeleteOrderId(o.id)}
                              disabled={deletingOrderId === o.id || o.items?.some((item) => item.payment_id != null)}
                              className="p-1.5 rounded text-red-600 hover:text-red-700 hover:bg-red-100 dark:text-red-400 dark:hover:bg-red-900/40 transition disabled:opacity-50"
                              aria-label="Delete order"
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </div>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {shipmentGroups.map((group) =>
                        group.items.map((item, itemIndex) => {
                          const isFirstInGroup = itemIndex === 0
                          const effectiveStatus = getEffectiveItemStatus(item)
                          const { lowestNext } = group
                          const advanceLabel = lowestNext ? STATUS_LABELS[lowestNext] ?? lowestNext : null
                          const isSubmitted = lowestNext === 'submitted'
                          const isScanned = lowestNext === 'scanned'
                          const hideAdvanceButton = isPaymentStatus(lowestNext)
                          const trackingRaw = trackingEdits[item.id] ?? getTracking(item.id)
                          const trackingInfo = trackingLinks.get(trackingRaw.trim())
                          const walmartStatus = isWalmart ? walmartFulfillmentStatusLabel(group.shipment?.status, group.trackingNumber, item.status) : null
                          const scanRewards = rewardsByItem.get(item.id) ?? []
                          return (
                            <tr key={item.id} className={getStatusRowClass(effectiveStatus)}>
                              <td className="py-1 px-2">
                                <input
                                  type="checkbox"
                                  checked={selectedItemIds.has(item.id)}
                                  onChange={() => toggleItemSelect(item.id)}
                                  className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                                />
                              </td>
                              <td className="py-1 px-2">
                                <input
                                  type="number"
                                  min={1}
                                  aria-label="Quantity"
                                  value={itemEdits[item.id]?.quantity ?? (item.quantity ?? 1)}
                                  onChange={(e) => {
                                    const n = parseInt(e.target.value, 10)
                                    if (!Number.isNaN(n) && n >= 1)
                                      setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], quantity: n } }))
                                  }}
                                  onBlur={() => {
                                    const v = itemEdits[item.id]?.quantity
                                    if (v != null && v !== (item.quantity ?? 1)) updateItem(item.id, { quantity: v })
                                  }}
                                  disabled={savingItemId === item.id}
                                  className={`w-12 h-5 rounded border border-brand-200 dark:border-gray-600 px-1 py-0 text-sm text-center focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                              </td>
                              <td className="py-1 px-2">
                                <input
                                  type="text"
                                  value={descriptionDrafts[item.id] ?? item.description ?? ''}
                                  onChange={e => setDescriptionDrafts({ ...descriptionDrafts, [item.id]: e.target.value })}
                                  onBlur={e => {
                                    const v = e.target.value.trim()
                                    if (v !== (item.description ?? '')) updateItem(item.id, { description: v || null })
                                    setDescriptionDrafts(prev => { const next = { ...prev }; delete next[item.id]; return next })
                                  }}
                                  placeholder="Description"
                                  disabled={savingItemId === item.id}
                                  className={`w-full min-w-[7rem] h-5 rounded border border-brand-200 dark:border-gray-600 px-2 py-0 text-sm focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                                {(item.upc || walmartStatus) && (
                                  <div className="mt-1 flex flex-wrap gap-x-2 text-xs">
                                    {item.upc && <span className="text-ink-muted select-text">UPC: {item.upc}</span>}
                                    {walmartStatus && <span className="font-medium text-ink">Status: {walmartStatus}</span>}
                                  </div>
                                )}
                              </td>
                              <td className="py-1 px-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <div className="flex flex-1 items-stretch min-w-0 h-5 rounded border border-brand-200 dark:border-gray-600 focus-within:border-brand-500">
                                    <input
                                      type="text"
                                      value={trackingRaw}
                                      onChange={(e) => setTrackingEdits((prev) => ({ ...prev, [item.id]: e.target.value }))}
                                      onBlur={(e) => {
                                        const v = e.target.value
                                        const current = getTracking(item.id)
                                        if (v.trim() !== current.trim() || (v === '' && current !== '')) saveItemTracking(item.id, v)
                                        else setTrackingEdits((prev) => { const next = { ...prev }; delete next[item.id]; return next })
                                      }}
                                      placeholder=""
                                      disabled={savingTrackingId === item.id}
                                      className="flex-1 min-w-[5rem] h-5 border-0 rounded-l px-2 py-0 text-sm focus:ring-0 focus:outline-none disabled:opacity-60"
                                    />
                                    {trackingInfo && trackingInfo.url && (
                                      <a
                                        href={trackingInfo.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="shrink-0 flex items-center gap-1 h-5 border-l border-brand-200 dark:border-gray-600 pl-2 pr-2 py-0 text-xs font-medium text-brand-600 dark:text-brand-400 hover:bg-brand-50 dark:hover:bg-gray-700/50"
                                        title={`Track via ${trackingInfo.carrier}`}
                                      >
                                        <span className="whitespace-nowrap">{trackingInfo.carrier}</span>
                                        <svg className="w-3.5 h-3.5 shrink-0 opacity-70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                        </svg>
                                      </a>
                                    )}
                                  </div>
                                  {scanRewards.map((reward) => (
                                    <span key={reward.id} className="text-xs text-ink-muted whitespace-nowrap" title={`Tracking reward for ${reward.tracking_number}; counted once across its item lines`}>
                                      {reward.tracking_number.replace(/[\s-]/g, '').toLowerCase() !== trackingRaw.replace(/[\s-]/g, '').toLowerCase() && `Warehouse tracking ${reward.tracking_number}: `}
                                      Scan reward ${parseDecimal(reward.amount).toFixed(2)}
                                      {reward.shared_order_count > 1 && ' · shared across orders'}
                                    </span>
                                  ))}
                                  {canPreviewBfmrOrderNumber(o, item) && o.buying_group_id &&
                                    <BfmrOrderNumber orderId={o.id} groupId={o.buying_group_id} enabled={groupSubmissionsEnabled} submitted={o.bfmr_submitted_item_ids?.includes(item.id)}
                                      onSaved={() => setRefreshVersion(value => value + 1)} />}
                                  {canSubmitTrackingToApi(o, item, trackingRaw) && (
                                    <button
                                      type="button"
                                      onClick={() => submitTrackingToApi(item.id)}
                                      disabled={!groupSubmissionsEnabled || submittingTrackingItemId === item.id}
                                      className="shrink-0 px-1.5 py-0.5 rounded text-xs font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-50"
                                      title={groupSubmissionsEnabled ? 'Submit tracking to buying group' : 'Group submissions are disabled in this environment'}
                                      aria-label="Submit tracking to buying group"
                                    >
                                      {submittingTrackingItemId === item.id ? '…' : 'Submit'}
                                    </button>
                                  )}
                                </div>
                              </td>
                              <td className="py-1 px-2">
                                <input
                                  type="text"
                                  aria-label="Purchase price"
                                  value={itemEdits[item.id]?.price_paid ?? (item.price_paid ?? '')}
                                  onChange={(e) =>
                                    setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], price_paid: e.target.value } }))
                                  }
                                  onBlur={() => {
                                    const v = (itemEdits[item.id]?.price_paid ?? item.price_paid ?? '').trim()
                                    if (v !== (item.price_paid ?? '')) updateItem(item.id, { price_paid: v || null })
                                  }}
                                  placeholder="0.00"
                                  disabled={savingItemId === item.id}
                                  className={`w-20 h-5 rounded border border-brand-200 dark:border-gray-600 px-1.5 py-0 text-sm font-mono focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                              </td>
                              <td className="py-1 px-2">
                                <input
                                  type="text"
                                  aria-label="Payout price"
                                  value={itemEdits[item.id]?.price_sold ?? (item.price_sold ?? '')}
                                  onChange={(e) =>
                                    setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], price_sold: e.target.value } }))
                                  }
                                  onBlur={() => {
                                    const v = (itemEdits[item.id]?.price_sold ?? item.price_sold ?? '').trim()
                                    if (v !== (item.price_sold ?? '')) updateItem(item.id, { price_sold: v || '0' })
                                  }}
                                  placeholder="0.00"
                                  disabled={savingItemId === item.id}
                                  className={`w-20 h-5 rounded border border-brand-200 dark:border-gray-600 px-1.5 py-0 text-sm font-mono focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                              </td>
                              <td className="py-1 px-2 text-right font-mono text-sm tabular-nums">
                                ${((parseDecimal(itemEdits[item.id]?.price_paid ?? item.price_paid) * (itemEdits[item.id]?.quantity ?? item.quantity ?? 1))).toFixed(2)}
                              </td>
                              <td className="py-1 px-2">
                                <input
                                  type="text"
                                  value={itemEdits[item.id]?.shipping ?? (item.shipping ?? '')}
                                  onChange={(e) =>
                                    setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], shipping: e.target.value } }))
                                  }
                                  onBlur={() => {
                                    const v = (itemEdits[item.id]?.shipping ?? item.shipping ?? '').trim()
                                    if (v !== (item.shipping ?? '')) updateItem(item.id, { shipping: v || null })
                                  }}
                                  placeholder="0.00"
                                  disabled={savingItemId === item.id}
                                  className={`w-20 h-5 rounded border border-brand-200 dark:border-gray-600 px-1.5 py-0 text-sm font-mono focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                              </td>
                              <td className="py-1 px-2">
                                <input
                                  type="text"
                                  value={itemEdits[item.id]?.sales_tax ?? (item.sales_tax ?? '')}
                                  onChange={(e) =>
                                    setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], sales_tax: e.target.value } }))
                                  }
                                  onBlur={() => {
                                    const v = (itemEdits[item.id]?.sales_tax ?? item.sales_tax ?? '').trim()
                                    if (v !== (item.sales_tax ?? '')) updateItem(item.id, { sales_tax: v || null })
                                  }}
                                  placeholder="0.00"
                                  disabled={savingItemId === item.id}
                                  className={`w-20 h-5 rounded border border-brand-200 dark:border-gray-600 px-1.5 py-0 text-sm font-mono focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                />
                              </td>
                              <td className="py-1 px-2 text-right font-mono text-sm tabular-nums">
                                ${((parseDecimal(itemEdits[item.id]?.price_paid ?? item.price_paid) + parseDecimal(itemEdits[item.id]?.shipping ?? item.shipping) + parseDecimal(itemEdits[item.id]?.sales_tax ?? item.sales_tax)) * (itemEdits[item.id]?.quantity ?? item.quantity ?? 1)).toFixed(2)}
                              </td>
                              <td className="py-1 px-2 text-right font-mono text-sm tabular-nums">
                                ${((parseDecimal(itemEdits[item.id]?.price_sold ?? item.price_sold) * (itemEdits[item.id]?.quantity ?? item.quantity ?? 1))).toFixed(2)}
                              </td>
                              <td className="py-1 px-2">
                                <select
                                  value={itemEdits[item.id]?.status ?? effectiveStatus}
                                  onChange={(e) => {
                                    const s = e.target.value as ItemStatus
                                    setItemEdits((prev) => ({ ...prev, [item.id]: { ...prev[item.id], status: s } }))
                                    updateItem(item.id, { status: s })
                                  }}
                                  disabled={savingItemId === item.id}
                                  className={`min-w-[6.5rem] h-5 rounded border border-brand-200 dark:border-gray-600 px-1.5 py-0 text-sm focus:border-brand-500 focus:outline-none disabled:opacity-60 ${getStatusInputClass(effectiveStatus)}`}
                                >
                                  {ITEM_STATUSES_FOR_EDIT.map((val) => (
                                    <option key={val} value={val} disabled={isPaymentStatus(val)} className={isPaymentStatus(val) ? 'text-gray-400' : undefined}>
                                      {STATUS_LABELS[val]}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="py-1 px-1.5 text-right w-8">
                                <div className="flex items-center justify-end gap-0.5">
                                  {getNextStatus(effectiveStatus) === 'scanned' ? (
                                    <button
                                      type="button"
                                      onClick={() => setScanSingleItemModal(item)}
                                      className="p-1 rounded text-xs font-medium bg-brand-600 text-white hover:bg-brand-700"
                                      title="Mark as Scanned"
                                      aria-label="Mark as Scanned"
                                    >
                                      Scanned
                                    </button>
                                  ) : isFirstInGroup && advanceLabel && !hideAdvanceButton ? (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        if (isSubmitted) setSubmitShipmentModal({ group })
                                        else if (isScanned) setScanReceiptModal({ group })
                                        else advanceShipmentToNextStatus(group)
                                      }}
                                      disabled={advancingGroupKey === group.key}
                                      className="p-1 rounded text-xs font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-50"
                                      title={isSubmitted ? 'Mark as Submitted' : isScanned ? 'Mark as Scanned' : `Advance to ${advanceLabel}`}
                                      aria-label={isSubmitted ? 'Mark as Submitted' : isScanned ? 'Mark as Scanned' : `Advance to ${advanceLabel}`}
                                    >
                                      {advancingGroupKey === group.key ? '…' : advanceLabel}
                                    </button>
                                  ) : null}
                                  {(item.quantity ?? 1) >= 2 ? (
                                    <button
                                      type="button"
                                      onClick={() => setSplitModalItem(item)}
                                      disabled={item.payment_id != null}
                                      className="p-1 rounded text-ink-muted hover:text-red-600 hover:bg-brand-100 dark:hover:bg-gray-600 transition shrink-0 disabled:opacity-50"
                                      title={item.payment_id != null ? 'Cannot split a line linked to a payment' : 'Split for separate shipping'}
                                      aria-label="Split for separate shipping"
                                    >
                                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}>
                                        <circle cx="6" cy="7" r="3" />
                                        <circle cx="6" cy="17" r="3" />
                                        <path d="M8.6 8.6l10.4 10.4M8.6 15.4l10.4 -10.4" />
                                      </svg>
                                    </button>
                                  ) : (
                                    <span className="inline-block w-6 h-6 shrink-0" aria-hidden />
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => copyItem(o, item)}
                                    disabled={copyingItemId === item.id}
                                    className="p-1 rounded text-ink-muted hover:text-brand-600 hover:bg-brand-100 dark:hover:bg-gray-600 disabled:opacity-50"
                                    title="Copy line item"
                                    aria-label="Copy line item"
                                  >
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                                    </svg>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteItemId(item.id)}
                                    disabled={deletingItemId === item.id || item.payment_id != null}
                                    className="p-1 rounded text-ink-muted hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:opacity-50"
                                    title={item.payment_id != null ? 'Cannot delete a line linked to a payment' : 'Delete line item'}
                                    aria-label="Delete line item"
                                  >
                                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                                    </svg>
                                  </button>
                                </div>
                              </td>
                            </tr>
                          )
                        }),
                      )}
                    </tbody>
                  </table>
                </div>
              )}
              {selectedIds.length > 0 && (
                <div className="mt-2 px-2 pb-2 flex flex-wrap items-center gap-3">
                  <select
                    value={bulk.action}
                    onChange={(e) => {
                      const v = e.target.value
                      if (v === 'mark_received') {
                        const ids = selectedIds
                        if (ids.length > 0) {
                          setBulkStatusModal({ order: o, itemIds: ids })
                          setBulkActionState(o.id, { action: '' })
                        }
                      } else if (v === 'mark_submitted') {
                        const ids = selectedIds
                        if (ids.length > 0) {
                          setBulkSubmitModal({ order: o, itemIds: ids })
                          setBulkActionState(o.id, { action: '' })
                        }
                      } else if (v === 'mark_scanned') {
                        const ids = selectedIds
                        if (ids.length > 0) {
                          setBulkScanModal({ order: o, itemIds: ids })
                          setBulkActionState(o.id, { action: '' })
                        }
                      } else if (v === 'delete_items') {
                        const ids = selectedIds
                        if (ids.length > 0) {
                          setConfirmBulkDeleteItemIds(ids)
                          setBulkActionState(o.id, { action: '' })
                        }
                      } else if (v === 'copy_tracking') {
                        const ids = selectedIds
                        const numbers = [...new Set(ids.map((id) => getTracking(id)).filter(Boolean))]
                        if (numbers.length > 0) {
                          copyToClipboard(numbers.join('\n'))
                        }
                        setBulkActionState(o.id, { action: '' })
                      } else if (v === 'copy_tracking_usabg') {
                        const ids = selectedIds
                        const selectedItems = (o.items ?? []).filter((item) => ids.includes(item.id))
                        const byTracking = new Map<string, number>()
                        for (const item of selectedItems) {
                          const tn = getTracking(item.id)?.trim()
                          if (!tn) continue
                          const qty = itemEdits[item.id]?.quantity ?? item.quantity ?? 1
                          const priceSold = itemEdits[item.id]?.price_sold ?? item.price_sold ?? ''
                          const payout = parseDecimal(priceSold) * qty
                          byTracking.set(tn, (byTracking.get(tn) ?? 0) + payout)
                        }
                        if (byTracking.size > 0) {
                          const lines = [...byTracking.entries()].map(([tracking, total]) => `${tracking}${total.toFixed(2)}`)
                          copyToClipboard(lines.join('\n'))
                        }
                        setBulkActionState(o.id, { action: '' })
                      } else setBulkActionState(o.id, { action: v })
                    }}
                    className="h-6 rounded-lg border border-brand-200 dark:border-gray-600 px-2 py-0 text-sm !bg-brand-50/50 dark:!bg-gray-600/80"
                  >
                    <option value="">Choose action…</option>
                    <option value="copy_tracking">Copy Tracking Numbers</option>
                    <option value="copy_tracking_usabg">Copy Tracking Numbers (USABG)</option>
                    <option value="input_tracking">Input Tracking</option>
                    <option value="mark_received">Mark as Received</option>
                    <option value="mark_submitted">Mark as Submitted</option>
                    <option value="mark_scanned">Mark scanned</option>
                    <option disabled>────────────</option>
                    <option value="delete_items" disabled={(o.items ?? []).some((item) => selectedItemIds.has(item.id) && item.payment_id != null)}>Delete items</option>
                  </select>
                  {bulk.action === 'input_tracking' && (
                    <>
                      <input
                        type="text"
                        placeholder="Tracking number"
                        value={bulk.tracking}
                        onChange={(e) => setBulkActionState(o.id, { tracking: e.target.value })}
                        className="h-6 rounded-lg border border-brand-200 dark:border-gray-600 px-3 py-0 text-sm w-48 !bg-brand-50/50 dark:!bg-gray-600/80"
                      />
                      <input
                        type="date"
                        value={bulk.shippedAt}
                        onChange={(e) => setBulkActionState(o.id, { shippedAt: e.target.value })}
                        className="h-6 rounded-lg border border-brand-200 dark:border-gray-600 px-2 py-0 text-sm"
                      />
                      <button
                        type="button"
                        disabled={!bulk.tracking.trim() || bulkActionShippingOrderId === o.id}
                        onClick={() => applyBulkInputTracking(o)}
                        className="text-sm px-3 py-1.5 bg-brand-600 text-white rounded-lg hover:bg-brand-700 disabled:opacity-50"
                      >
                        {bulkActionShippingOrderId === o.id ? 'Applying…' : 'Apply'}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </fieldset>
    </div>
  )
}, sameCard)
