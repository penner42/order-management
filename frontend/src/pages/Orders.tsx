/**
 * Orders page — horizontal strip per order.
 * Left: vertical order box (order #, store, account, group, date, payment).
 * Right: full line-items table (one row per item).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { api, ApiError, getStoredToken } from '../api/client'
import { useGroupSubmissionsEnabled } from '../utils/capabilities'
import { GoBuyMeReservationDialog, isGoBuyMeReservationChoice } from '../components/GoBuyMeReservationDialog'
import type { GoBuyMeReservationChoice, GoBuyMeTrackingSelection } from '../components/GoBuyMeReservationDialog'
import { AlertDialog } from '../components/AlertDialog'
import { OrderScreenshotHistory } from '../components/OrderScreenshotHistory'
import { ConfirmDialog } from '../components/ConfirmDialog'
import type {
  Order,
  OrderListPage,
  BuyingGroup,
  OrderShipment,
  Store,
  StoreAccount,
  PaymentMethod,
  PaymentMethodNested,
  Item,
  ItemStatus,
  EffectiveItemStatus,
} from '../api/types'
import { OrderCard } from './OrderCard'
import {
  copyToClipboard, getEffectiveItemStatus, getNextStatus, isPaymentStatus, orderTotals, parseDecimal,
  type AccountModal, type BulkAction, type BulkModal, type ItemEdit, type OrderEdit,
  type PaymentEdit, type ShipmentModal, type StoreControls, type StoreOption,
} from './orderDisplay'
import { OrderWindow } from './OrderWindow'
import { useOrderEvent, useOrderRequests, useTrackingLinks } from './useOrderRequests'
function toYyyyMmDd(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function dateInputToNoonUtcIso(dateStr: string): string {
  return `${dateStr.trim()}T12:00:00.000Z`
}

// shipped_at / delivered_at live on Shipment; payment dates live on Payment
const STATUS_TO_DATE_FIELD: Record<string, keyof Item> = {
  submitted: 'submitted_at',
  scanned: 'scanned_at',
}

const DEFAULT_STATUSES: EffectiveItemStatus[] = [
  'purchased', 'shipped', 'submitted', 'scanned',
  'no_payment_necessary', 'payment_requested', 'payment_sent', 'payment_received',
  'needs_review',
  'needs_return', 'return_started', 'return_sent', 'return_received', 'return_refunded',
  'lost_package',
]

const STATUS_FILTER_OPTIONS: [string, string][] = [
  ['purchased', 'Purchased'],
  ['shipped', 'Shipped'],
  ['submitted', 'Submitted'],
  ['scanned', 'Scanned'],
  ['payment_requested', 'Payment requested'],
  ['payment_sent', 'Payment sent'],
  ['payment_received', 'Paid'],
  ['no_payment_necessary', 'No payment necessary'],
  ['canceled', 'Canceled'],
  ['needs_review', 'Needs review'],
  ['needs_return', 'Needs return'],
  ['return_started', 'Return started'],
  ['return_sent', 'Return sent'],
  ['return_received', 'Return received'],
  ['return_refunded', 'Refunded'],
  ['lost_package', 'Lost Package'],
]

function buildOrdersPath(opts: {
  filterStatuses: Set<string>
  filterBuyingGroups: Set<number>
  filterStores: Set<number>
  filterStoreAccounts: Set<number>
  filterDateFrom: string
  filterDateTo: string
  searchText: string
  page: number
  perPage: number
  duplicateAudit?: boolean
  showCleared?: boolean
  orderId?: string | null
}): string {
  const params = new URLSearchParams()
  // When searching, include canceled so matches aren't hidden by the default status set.
  const statuses =
    opts.filterStatuses.size > 0
      ? [...opts.filterStatuses]
      : opts.searchText.trim() && !opts.duplicateAudit && !opts.orderId
        ? [...DEFAULT_STATUSES, 'canceled']
        : opts.duplicateAudit || opts.orderId ? [] : DEFAULT_STATUSES
  if (opts.duplicateAudit) params.set('duplicate_audit', 'true')
  if (opts.duplicateAudit && opts.showCleared) params.set('include_cleared', 'true')
  if (opts.orderId) params.set('order_id', opts.orderId)
  statuses.forEach((s) => params.append('status', s))
  opts.filterBuyingGroups.forEach((id) => params.append('buying_group_id', String(id)))
  opts.filterStores.forEach((id) => params.append('store_id', String(id)))
  opts.filterStoreAccounts.forEach((id) => params.append('store_account_id', String(id)))
  if (opts.filterDateFrom) params.set('date_from', opts.filterDateFrom)
  if (opts.filterDateTo) params.set('date_to', opts.filterDateTo)
  // Send UTC bounds so backend compares correctly to UTC purchase_date
  if (opts.filterDateFrom) {
    const start = new Date(opts.filterDateFrom + 'T00:00:00')
    params.set('date_from_utc', start.toISOString())
  }
  if (opts.filterDateTo) {
    const end = new Date(opts.filterDateTo + 'T23:59:59.999')
    params.set('date_to_utc', end.toISOString())
  }
  if (opts.searchText.trim()) params.set('q', opts.searchText.trim())
  params.set('page', String(opts.page))
  params.set('per_page', String(opts.perPage))
  return `/orders/paged?${params.toString()}`
}

const smallScreen = window.matchMedia('(max-width: 767.98px)')
function subscribeLayout(listener: () => void) {
  smallScreen.addEventListener('change', listener)
  return () => smallScreen.removeEventListener('change', listener)
}

export default function Orders({ duplicateAudit = false }: { duplicateAudit?: boolean }) {
  const groupSubmissionsEnabled = useGroupSubmissionsEnabled()
  const mobile = React.useSyncExternalStore(subscribeLayout, () => smallScreen.matches)
  const [orders, setOrders] = useState<Order[]>([])
  const [showCleared, setShowCleared] = useState(false)
  const [auditFindings, setAuditFindings] = useState<OrderListPage['audit_findings']>({})
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshVersion, setRefreshVersion] = useState(0)
  const [reviewSaving, setReviewSaving] = useState(false)
  const [reviewError, setReviewError] = useState<string | null>(null)
  const [lastReview, setLastReview] = useState<{ orderId: number; itemIds: number[] } | null>(null)
  const [groups, setGroups] = useState<BuyingGroup[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedItemIds, setSelectedItemIds] = useState<Set<number>>(new Set())
  const [bulkActionByOrder, setBulkActionByOrder] = useState<Record<number, BulkAction>>({})
  const [bulkActionShippingOrderId, setBulkActionShippingOrderId] = useState<number | null>(null)
  const [bulkStatusModal, setBulkStatusModal] = useState<BulkModal | null>(null)
  const [bulkScanModal, setBulkScanModal] = useState<BulkModal | null>(null)
  const [bulkSubmitModal, setBulkSubmitModal] = useState<BulkModal | null>(null)
  const [scanSingleItemModal, setScanSingleItemModal] = useState<Item | null>(null)
  const [scanReceiptModal, setScanReceiptModal] = useState<ShipmentModal | null>(null)
  const [submitShipmentModal, setSubmitShipmentModal] = useState<ShipmentModal | null>(null)
  const [trackingEdits, setTrackingEdits] = useState<Record<number, string>>({})
  const [savingTrackingId, setSavingTrackingId] = useState<number | null>(null)
  const [submittingTrackingItemId, setSubmittingTrackingItemId] = useState<number | null>(null)
  const [trackingSubmitAlert, setTrackingSubmitAlert] = useState<string | null>(null)
  const [goBuyMeReview, setGoBuyMeReview] = useState<{ itemId: number; review: GoBuyMeReservationChoice } | null>(null)
  const [shipmentsByItem, setShipmentsByItem] = useState<Record<number, OrderShipment>>({})
  const [copyingId, setCopyingId] = useState<number | null>(null)
  const [copiedAllTracking, setCopiedAllTracking] = useState(false)
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<number | null>(null)
  const [screenshotOrder, setScreenshotOrder] = useState<Order | null>(null)
  const [stores, setStores] = useState<Store[]>([])
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethod[]>([])
  const [accountsByStore, setAccountsByStore] = useState<Record<number, StoreAccount[]>>({})
  const [orderEdits, setOrderEdits] = useState<Record<number, OrderEdit>>({})
  const [savingOrderId, setSavingOrderId] = useState<number | null>(null)
  const [itemEdits, setItemEdits] = useState<Record<number, ItemEdit>>({})
  const [paymentEdits, setPaymentEdits] = useState<Record<number, PaymentEdit[]>>({})
  const [savingItemId, setSavingItemId] = useState<number | null>(null)
  const [deletingItemId, setDeletingItemId] = useState<number | null>(null)
  const [copyingItemId, setCopyingItemId] = useState<number | null>(null)
  const [confirmDeleteItemId, setConfirmDeleteItemId] = useState<number | null>(null)
  const [confirmBulkDeleteItemIds, setConfirmBulkDeleteItemIds] = useState<number[] | null>(null)
  const [confirmDeleteOrderId, setConfirmDeleteOrderId] = useState<number | null>(null)
  const [splitModalItem, setSplitModalItem] = useState<Item | null>(null)
  const [deletingOrderId, setDeletingOrderId] = useState<number | null>(null)
  const [advancingGroupKey, setAdvancingGroupKey] = useState<string | null>(null)
  const [addAccountModal, setAddAccountModal] = useState<AccountModal | null>(null)
  const [addAccountName, setAddAccountName] = useState('')
  const [addingAccount, setAddingAccount] = useState(false)
  const [pendingAccountSelection, setPendingAccountSelection] = useState<{ orderId: number; storeId: number; accountId: number } | null>(null)
  const [creatingOrder, setCreatingOrder] = useState(false)
  const [filterStatuses, setFilterStatuses] = useState<Set<string>>(new Set())
  const [filterBuyingGroups, setFilterBuyingGroups] = useState<Set<number>>(new Set())
  const [filterStores, setFilterStores] = useState<Set<number>>(new Set())
  const [filterStoreAccounts, setFilterStoreAccounts] = useState<Set<number>>(new Set())
  const [filterDateFrom, setFilterDateFrom] = useState('')
  const [filterDateTo, setFilterDateTo] = useState('')
  const [filterStatusOpen, setFilterStatusOpen] = useState(false)
  const [filterBuyingGroupOpen, setFilterBuyingGroupOpen] = useState(false)
  const [filterStoreOpen, setFilterStoreOpen] = useState(false)
  const [filterDateOpen, setFilterDateOpen] = useState(false)
  const [showFiltersMobile, setShowFiltersMobile] = useState(false)
  /** BGs with matches for current filters (excl. BG); used to gray out when a status is selected. */
  const [availableBuyingGroupIds, setAvailableBuyingGroupIds] = useState<Set<number> | null>(null)
  const location = useLocation()
  const navigate = useNavigate()
  const orderId = new URLSearchParams(location.search).get('order_id')
  const [page, setPage] = useState(() => {
    const v = new URLSearchParams(location.search).get('page')
    const n = v ? parseInt(v, 10) : 1
    return Number.isFinite(n) && n >= 1 ? n : 1
  })
  const [perPage, setPerPage] = useState(() => {
    const v = new URLSearchParams(location.search).get('per_page')
    const n = v ? parseInt(v, 10) : 50
    const allowed = new Set([0, 25, 50, 100])
    return Number.isFinite(n) && allowed.has(n) ? n : 50
  })
  const [totalOrders, setTotalOrders] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [searchText, setSearchText] = useState(() => {
    const state = location.state as { orderSearch?: string } | null
    if (state?.orderSearch) return state.orderSearch
    const q = new URLSearchParams(location.search).get('q')
    return q ?? ''
  })
  const [searchDebounced, setSearchDebounced] = useState(() => {
    const state = location.state as { orderSearch?: string } | null
    if (state?.orderSearch) return state.orderSearch
    const q = new URLSearchParams(location.search).get('q')
    return q ?? ''
  })

  // Mobile-only draft state: popup edits won't affect the actual query until "Apply".
  const [mobileDraftSearchText, setMobileDraftSearchText] = useState('')
  const [mobileDraftFilterStatuses, setMobileDraftFilterStatuses] = useState<Set<string>>(new Set())
  const [mobileDraftFilterBuyingGroups, setMobileDraftFilterBuyingGroups] = useState<Set<number>>(new Set())
  const [mobileDraftFilterStores, setMobileDraftFilterStores] = useState<Set<number>>(new Set())
  const [mobileDraftFilterStoreAccounts, setMobileDraftFilterStoreAccounts] = useState<Set<number>>(new Set())
  const [mobileDraftFilterDateFrom, setMobileDraftFilterDateFrom] = useState('')
  const [mobileDraftFilterDateTo, setMobileDraftFilterDateTo] = useState('')

  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const restoreSearchFocusRef = useRef<{ start: number; end: number } | null>(null)
  const filterStatusRef = useRef<HTMLDivElement>(null)
  const filterBuyingGroupRef = useRef<HTMLDivElement>(null)
  const filterStoreRef = useRef<HTMLDivElement>(null)
  const filterDateRef = useRef<HTMLDivElement>(null)
  const paymentSaveTimeouts = useRef<Record<number, ReturnType<typeof setTimeout>>>({})
  const storeDropdownRefs = useRef<StoreControls>({})

  useEffect(() => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current)
    searchTimeoutRef.current = setTimeout(() => {
      setSearchDebounced(searchText)
      searchTimeoutRef.current = null
    }, 300)
    return () => {
      if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current)
    }
  }, [searchText])

  const ordersPath = useMemo(
    () =>
      buildOrdersPath({
        filterStatuses,
        filterBuyingGroups,
        filterStores,
        filterStoreAccounts,
        filterDateFrom,
        filterDateTo,
        searchText: searchDebounced,
        page,
        perPage,
        duplicateAudit,
        showCleared,
        orderId,
      }),
    [filterStatuses, filterBuyingGroups, filterStores, filterStoreAccounts, filterDateFrom, filterDateTo, searchDebounced, page, perPage, duplicateAudit, showCleared, orderId]
  )

  const applyOrdersPage = (data: OrderListPage) => {
    setOrders(data.items)
    setShipmentsByItem(data.shipments_by_item ?? {})
    setAuditFindings(data.audit_findings ?? {})
    setTotalOrders(data.total)
    setTotalPages(data.pages)
    if (data.page !== page) setPage(data.page)
    if (data.per_page !== perPage) setPerPage(data.per_page)
    setAvailableBuyingGroupIds(
      data.available_buying_group_ids != null
        ? new Set(data.available_buying_group_ids)
        : null
    )
  }

  const buyingGroupUnavailable = (groupId: number, statusSelected: boolean) =>
    statusSelected && availableBuyingGroupIds != null && !availableBuyingGroupIds.has(groupId)

  /** Format date as YYYY-MM-DD in local time (for display and date inputs). */
  const toYyyyMmDdLocal = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const applyDatePreset = (preset: 'today' | 'week' | 'past7' | 'past30' | 'month' | 'year' | 'lastYear') => {
    const now = new Date()
    const today = toYyyyMmDdLocal(now)
    switch (preset) {
      case 'today':
        setFilterDateFrom(today)
        setFilterDateTo(today)
        break
      case 'week': {
        const day = now.getDay() // 0 = Sunday, 1 = Monday, …
        const start = new Date(now)
        start.setDate(now.getDate() - day) // week starts on Sunday
        setFilterDateFrom(toYyyyMmDdLocal(start))
        setFilterDateTo(today)
        break
      }
      case 'past7': {
        const d = new Date(now)
        d.setDate(d.getDate() - 6)
        setFilterDateFrom(toYyyyMmDdLocal(d))
        setFilterDateTo(today)
        break
      }
      case 'past30': {
        const d = new Date(now)
        d.setDate(d.getDate() - 29)
        setFilterDateFrom(toYyyyMmDdLocal(d))
        setFilterDateTo(today)
        break
      }
      case 'month':
        setFilterDateFrom(toYyyyMmDdLocal(new Date(now.getFullYear(), now.getMonth(), 1)))
        setFilterDateTo(today)
        break
      case 'year':
        setFilterDateFrom(`${now.getFullYear()}-01-01`)
        setFilterDateTo(today)
        break
      case 'lastYear': {
        const y = now.getFullYear() - 1
        setFilterDateFrom(`${y}-01-01`)
        setFilterDateTo(`${y}-12-31`)
        break
      }
    }
    setFilterDateOpen(false)
  }

  const dateRangeLabel =
    !filterDateFrom && !filterDateTo
      ? 'Date range'
      : filterDateFrom && filterDateTo
        ? `${filterDateFrom} – ${filterDateTo}`
        : filterDateFrom
          ? `${filterDateFrom} –`
          : `– ${filterDateTo}`

  const toggleFilterStatus = (status: string) => {
    setFilterStatuses((prev) => {
      const next = new Set(prev)
      if (next.has(status)) next.delete(status)
      else next.add(status)
      return next
    })
  }
  const toggleFilterBuyingGroup = (id: number) => {
    setFilterBuyingGroups((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const toggleFilterStore = (id: number) => {
    if (filterStores.has(id)) {
      const accountIds = (accountsByStore[id] ?? []).map((a) => a.id)
      setFilterStoreAccounts((prev) => {
        const next = new Set(prev)
        accountIds.forEach((aid) => next.delete(aid))
        return next
      })
      setFilterStores((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    } else {
      setFilterStores((prev) => {
        const next = new Set(prev)
        next.add(id)
        return next
      })
    }
  }
  const toggleFilterStoreAccount = (accountId: number, storeId: number) => {
    const storeAccounts = accountsByStore[storeId] ?? []
    const storeIsSelected = filterStores.has(storeId)
    const accountCurrentlyChecked = filterStoreAccounts.has(accountId) || storeIsSelected
    if (accountCurrentlyChecked) {
      if (storeIsSelected) {
        setFilterStores((prev) => {
          const next = new Set(prev)
          next.delete(storeId)
          return next
        })
        setFilterStoreAccounts((prev) => {
          const next = new Set(prev)
          storeAccounts.forEach((a) => {
            if (a.id !== accountId) next.add(a.id)
          })
          return next
        })
      } else {
        setFilterStoreAccounts((prev) => {
          const next = new Set(prev)
          next.delete(accountId)
          return next
        })
      }
    } else {
      setFilterStoreAccounts((prev) => {
        const next = new Set(prev)
        next.add(accountId)
        const allSubaccountsSelected =
          storeAccounts.length > 0 && storeAccounts.every((a) => next.has(a.id))
        if (allSubaccountsSelected) {
          setFilterStores((prevStores) => {
            const nextStores = new Set(prevStores)
            nextStores.add(storeId)
            return nextStores
          })
          storeAccounts.forEach((a) => next.delete(a.id))
        }
        return next
      })
    }
  }

  // ---- Mobile draft filter toggles (only commit on "Apply") ----
  const toggleMobileDraftStatus = (status: string) => {
    setMobileDraftFilterStatuses((prev) => {
      const next = new Set(prev)
      if (next.has(status)) next.delete(status)
      else next.add(status)
      return next
    })
  }

  const toggleMobileDraftBuyingGroup = (id: number) => {
    setMobileDraftFilterBuyingGroups((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleMobileDraftStore = (id: number) => {
    if (mobileDraftFilterStores.has(id)) {
      const accountIds = (accountsByStore[id] ?? []).map((a) => a.id)
      setMobileDraftFilterStoreAccounts((prev) => {
        const next = new Set(prev)
        accountIds.forEach((aid) => next.delete(aid))
        return next
      })
      setMobileDraftFilterStores((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    } else {
      setMobileDraftFilterStores((prev) => {
        const next = new Set(prev)
        next.add(id)
        return next
      })
    }
  }

  const toggleMobileDraftStoreAccount = (accountId: number, storeId: number) => {
    const storeAccounts = accountsByStore[storeId] ?? []
    const storeIsSelected = mobileDraftFilterStores.has(storeId)
    const accountCurrentlyChecked = mobileDraftFilterStoreAccounts.has(accountId) || storeIsSelected
    if (accountCurrentlyChecked) {
      if (storeIsSelected) {
        setMobileDraftFilterStores((prev) => {
          const next = new Set(prev)
          next.delete(storeId)
          return next
        })
        setMobileDraftFilterStoreAccounts((prev) => {
          const next = new Set(prev)
          storeAccounts.forEach((a) => {
            if (a.id !== accountId) next.add(a.id)
          })
          return next
        })
      } else {
        setMobileDraftFilterStoreAccounts((prev) => {
          const next = new Set(prev)
          next.delete(accountId)
          return next
        })
      }
    } else {
      setMobileDraftFilterStoreAccounts((prev) => {
        const next = new Set(prev)
        next.add(accountId)
        const allSubaccountsSelected =
          storeAccounts.length > 0 && storeAccounts.every((a) => next.has(a.id))
        if (allSubaccountsSelected) {
          setMobileDraftFilterStores((prevStores) => {
            const nextStores = new Set(prevStores)
            nextStores.add(storeId)
            return nextStores
          })
          storeAccounts.forEach((a) => next.delete(a.id))
        }
        return next
      })
    }
  }

  const applyDraftDatePreset = (preset: 'today' | 'week' | 'past7' | 'past30' | 'month' | 'year' | 'lastYear') => {
    const now = new Date()
    const today = toYyyyMmDdLocal(now)
    switch (preset) {
      case 'today':
        setMobileDraftFilterDateFrom(today)
        setMobileDraftFilterDateTo(today)
        break
      case 'week': {
        const day = now.getDay() // 0 = Sunday, 1 = Monday, …
        const start = new Date(now)
        start.setDate(now.getDate() - day) // week starts on Sunday
        setMobileDraftFilterDateFrom(toYyyyMmDdLocal(start))
        setMobileDraftFilterDateTo(today)
        break
      }
      case 'past7': {
        const d = new Date(now)
        d.setDate(d.getDate() - 6)
        setMobileDraftFilterDateFrom(toYyyyMmDdLocal(d))
        setMobileDraftFilterDateTo(today)
        break
      }
      case 'past30': {
        const d = new Date(now)
        d.setDate(d.getDate() - 29)
        setMobileDraftFilterDateFrom(toYyyyMmDdLocal(d))
        setMobileDraftFilterDateTo(today)
        break
      }
      case 'month':
        setMobileDraftFilterDateFrom(toYyyyMmDdLocal(new Date(now.getFullYear(), now.getMonth(), 1)))
        setMobileDraftFilterDateTo(today)
        break
      case 'year':
        setMobileDraftFilterDateFrom(`${now.getFullYear()}-01-01`)
        setMobileDraftFilterDateTo(today)
        break
      case 'lastYear': {
        const y = now.getFullYear() - 1
        setMobileDraftFilterDateFrom(`${y}-01-01`)
        setMobileDraftFilterDateTo(`${y}-12-31`)
        break
      }
    }
  }

  const hasActiveFilters =
    filterStatuses.size > 0 ||
    filterBuyingGroups.size > 0 ||
    filterStores.size > 0 ||
    filterStoreAccounts.size > 0 ||
    !!filterDateFrom ||
    !!filterDateTo ||
    !!searchText.trim()

  const hasActiveMobileDraftFilters =
    mobileDraftFilterStatuses.size > 0 ||
    mobileDraftFilterBuyingGroups.size > 0 ||
    mobileDraftFilterStores.size > 0 ||
    mobileDraftFilterStoreAccounts.size > 0 ||
    !!mobileDraftFilterDateFrom ||
    !!mobileDraftFilterDateTo ||
    !!mobileDraftSearchText.trim()

  const didInitPagingRef = useRef(false)
  useEffect(() => {
    if (!didInitPagingRef.current) {
      didInitPagingRef.current = true
      return
    }
    // Changing filters/search/per-page should reset to page 1.
    if (page !== 1) setPage(1)
  }, [filterStatuses, filterBuyingGroups, filterStores, filterStoreAccounts, filterDateFrom, filterDateTo, searchDebounced, perPage])

  const resetFilters = () => {
    setFilterStatuses(new Set())
    setFilterBuyingGroups(new Set())
    setFilterStores(new Set())
    setFilterStoreAccounts(new Set())
    setFilterDateFrom('')
    setFilterDateTo('')
    setSearchText('')
    setSearchDebounced('')
    setFilterStatusOpen(false)
    setFilterBuyingGroupOpen(false)
    setFilterStoreOpen(false)
    setFilterDateOpen(false)
  }

  const syncMobileDraftFromApplied = () => {
    setMobileDraftSearchText(searchText)
    setMobileDraftFilterStatuses(new Set(filterStatuses))
    setMobileDraftFilterBuyingGroups(new Set(filterBuyingGroups))
    setMobileDraftFilterStores(new Set(filterStores))
    setMobileDraftFilterStoreAccounts(new Set(filterStoreAccounts))
    setMobileDraftFilterDateFrom(filterDateFrom)
    setMobileDraftFilterDateTo(filterDateTo)
  }

  const openMobileFilters = () => {
    syncMobileDraftFromApplied()
    setShowFiltersMobile(true)
    // Avoid competing dropdown state under the popup.
    setFilterStatusOpen(false)
    setFilterBuyingGroupOpen(false)
    setFilterStoreOpen(false)
    setFilterDateOpen(false)
  }

  const closeMobileFilters = () => {
    setShowFiltersMobile(false)
    setFilterStatusOpen(false)
    setFilterBuyingGroupOpen(false)
    setFilterStoreOpen(false)
    setFilterDateOpen(false)
  }

  const applyMobileFilters = () => {
    setFilterStatuses(new Set(mobileDraftFilterStatuses))
    setFilterBuyingGroups(new Set(mobileDraftFilterBuyingGroups))
    setFilterStores(new Set(mobileDraftFilterStores))
    setFilterStoreAccounts(new Set(mobileDraftFilterStoreAccounts))
    setFilterDateFrom(mobileDraftFilterDateFrom)
    setFilterDateTo(mobileDraftFilterDateTo)
    setSearchText(mobileDraftSearchText)
    setSearchDebounced(mobileDraftSearchText)
    setShowFiltersMobile(false)
    setFilterStatusOpen(false)
    setFilterBuyingGroupOpen(false)
    setFilterStoreOpen(false)
    setFilterDateOpen(false)
  }

  const resetMobileDraftFilters = () => {
    setMobileDraftFilterStatuses(new Set())
    setMobileDraftFilterBuyingGroups(new Set())
    setMobileDraftFilterStores(new Set())
    setMobileDraftFilterStoreAccounts(new Set())
    setMobileDraftFilterDateFrom('')
    setMobileDraftFilterDateTo('')
    setMobileDraftSearchText('')
  }

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        filterStatusRef.current?.contains(target) ||
        filterBuyingGroupRef.current?.contains(target) ||
        filterStoreRef.current?.contains(target) ||
        filterDateRef.current?.contains(target)
      )
        return
      setFilterStatusOpen(false)
      setFilterBuyingGroupOpen(false)
      setFilterStoreOpen(false)
      setFilterDateOpen(false)
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    Promise.all([
      api.get<BuyingGroup[]>('/buying-groups', signal),
      api.get<Store[]>('/stores', signal),
      api.get<PaymentMethod[]>('/payment-methods', signal),
      api.get<StoreAccount[]>('/store-accounts', signal).catch(error => {
        if (!signal.aborted) console.error(error)
        return []
      }),
    ]).then(([groupsData, storesData, pmData, accounts]) => {
      if (signal.aborted) return
      setGroups(groupsData)
      setStores(storesData)
      setPaymentMethods(pmData)
      const grouped: Record<number, StoreAccount[]> = {}
      for (const account of accounts) {
        const list = grouped[account.store_id] ??= []
        list.push(account)
      }
      setAccountsByStore(grouped)
    }).catch(error => { if (!signal.aborted) console.error(error) })
    return () => controller.abort()
  }, [])

  const storeOptions = useMemo(() => {
    const options: StoreOption[] = []
    for (const store of stores) {
      options.push({ id: store.id, name: store.name, type: 'store', storeId: store.id })
      for (const account of accountsByStore[store.id] ?? []) {
        options.push({
          id: account.id, name: store.name + ' (' + account.name + ')',
          type: 'account', storeId: store.id, accountId: account.id,
        })
      }
    }
    return options
  }, [stores, accountsByStore])

  const { load, prefetch } = useOrderRequests()
  useEffect(() => {
    const el = searchInputRef.current
    const hadFocus = el && document.activeElement === el
    const start = el?.selectionStart ?? null
    const end = el?.selectionEnd ?? null
    if (hadFocus && start != null && end != null) {
      restoreSearchFocusRef.current = { start, end }
    }
    setLoading(true)
    setLoadError(null)
    const controller = new AbortController()
    const { signal } = controller
    let timer: number | undefined
    load(ordersPath, signal)
      .then(data => {
        if (signal.aborted) return
        applyOrdersPage(data)
        timer = window.setTimeout(() => prefetch(ordersPath, data), 500)
      })
      .catch(error => { if (!signal.aborted) setLoadError(error instanceof Error ? error.message : 'Unable to load orders') })
      .finally(() => { if (!signal.aborted) setLoading(false) })
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [ordersPath, refreshVersion, load, prefetch])

  useEffect(() => {
    if (!loading && restoreSearchFocusRef.current) {
      const { start, end } = restoreSearchFocusRef.current
      restoreSearchFocusRef.current = null
      const input = searchInputRef.current
      if (input) {
        input.focus()
        input.setSelectionRange(start, end)
      }
    }
  }, [loading])

  useEffect(() => {
    // Keep URL params in sync for shareable paging (and back/forward).
    const params = new URLSearchParams(location.search)
    const nextPage = params.get('page')
    const nextPerPage = params.get('per_page')
    const p = nextPage ? parseInt(nextPage, 10) : 1
    const pp = nextPerPage ? parseInt(nextPerPage, 10) : 50
    const allowed = new Set([0, 25, 50, 100])
    const parsedPage = Number.isFinite(p) && p >= 1 ? p : 1
    const parsedPerPage = Number.isFinite(pp) && allowed.has(pp) ? pp : 50
    if (parsedPage !== page) setPage(parsedPage)
    if (parsedPerPage !== perPage) setPerPage(parsedPerPage)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search])

  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const curPage = params.get('page')
    const curPerPage = params.get('per_page')
    if (curPage !== String(page) || curPerPage !== String(perPage)) {
      params.set('page', String(page))
      params.set('per_page', String(perPage))
      navigate({ search: `?${params.toString()}` }, { replace: true, state: location.state })
    }
  }, [page, perPage, navigate, location.search, location.state])

  useEffect(() => {
    if (pendingAccountSelection) {
      const ref = storeDropdownRefs.current[pendingAccountSelection.orderId]
      if (ref) {
        const newAccountOption = {
          id: pendingAccountSelection.accountId,
          name: `${stores.find((s) => s.id === pendingAccountSelection.storeId)?.name ?? ''} (${(accountsByStore[pendingAccountSelection.storeId] ?? []).find((a) => a.id === pendingAccountSelection.accountId)?.name ?? ''})`,
          type: 'account' as const,
          storeId: pendingAccountSelection.storeId,
          accountId: pendingAccountSelection.accountId,
        }
        ref.selectItem(newAccountOption)
        ref.setOpen(true)
        setPendingAccountSelection(null)
      }
    }
  }, [pendingAccountSelection, stores, accountsByStore])

  const flatPaymentMethods = useMemo(
    () => paymentMethods.flatMap((pm) => [pm, ...(pm.sub_methods ?? [])]),
    [paymentMethods]
  )
  const paymentMethodOptions = useMemo(() => {
    return flatPaymentMethods.map((pm: PaymentMethod | PaymentMethodNested) => {
      const parent = pm.parent_id != null ? paymentMethods.find((p) => p.id === pm.parent_id) : null
      const name = parent ? `${parent.label} — ${pm.label}` : pm.label
      return { id: pm.id, name }
    })
  }, [paymentMethods, flatPaymentMethods])

  const saveItemTracking = async (itemId: number, newValue: string) => {
    const trimmed = newValue.trim()
    setSavingTrackingId(itemId)
    try {
      const shipment = shipmentsByItem[itemId]
      if (trimmed) {
        await api.post('/shipments', { item_ids: [itemId], tracking_number: trimmed })
      } else if (shipment) {
        await api.delete(`/shipments/${shipment.id}/items/${itemId}`)
      }
      applyOrdersPage(await api.get<OrderListPage>(ordersPath))
      setTrackingEdits((prev) => {
        const next = { ...prev }; delete next[itemId]; return next
      })
    } catch (e) {
      console.error(e)
    } finally {
      setSavingTrackingId(null)
    }
  }

  const submitTrackingToApi = async (itemId: number, selection?: GoBuyMeTrackingSelection) => {
    setSubmittingTrackingItemId(itemId)
    try {
      const res = await api.post<{
        item: Item
        items?: Item[]
        message: string
        affected: number | null
      }>(`/items/${itemId}/submit-tracking`, { gobuyme_selection: selection })
      const updated = res.items?.length ? res.items : [res.item]
      mergeUpdatedItemsIntoOrders(updated)
      setGoBuyMeReview(null)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && isGoBuyMeReservationChoice(e.detail)) {
        setGoBuyMeReview({ itemId, review: e.detail })
      } else {
        setGoBuyMeReview(null)
        setTrackingSubmitAlert(e instanceof Error ? e.message : 'Failed to submit tracking')
      }
    } finally {
      setSubmittingTrackingItemId(null)
    }
  }

  const toggleItemSelect = (itemId: number) => {
    setSelectedItemIds((prev) => {
      const next = new Set(prev)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }
  const toggleSelectAll = (items: { id: number }[]) => {
    const ids = items.map((i) => i.id)
    const allSelected = ids.every((id) => selectedItemIds.has(id))
    setSelectedItemIds(allSelected ? new Set() : new Set(ids))
  }
  const getSelectedIdsForOrder = (order: Order) =>
    (order.items ?? []).filter((i) => selectedItemIds.has(i.id)).map((i) => i.id)

  const getBulkActionState = (orderId: number) =>
    bulkActionByOrder[orderId] ?? { action: '', tracking: '', shippedAt: new Date().toISOString().slice(0, 10) }
  const setBulkActionState = (orderId: number, patch: Partial<BulkAction>) => {
    setBulkActionByOrder((prev) => {
      const current = prev[orderId] ?? { action: '', tracking: '', shippedAt: new Date().toISOString().slice(0, 10) }
      return { ...prev, [orderId]: { ...current, ...patch } }
    })
  }

  const applyBulkInputTracking = async (order: Order) => {
    const ids = getSelectedIdsForOrder(order)
    if (ids.length === 0) return
    const state = getBulkActionState(order.id)
    const tracking = state.tracking.trim()
    if (!tracking) return
    setBulkActionShippingOrderId(order.id)
    try {
      await api.post('/shipments', {
        item_ids: ids,
        tracking_number: tracking,
        shipped_at: state.shippedAt ? `${state.shippedAt}T00:00:00.000Z` : undefined,
      })
      applyOrdersPage(await api.get<OrderListPage>(ordersPath))
      setSelectedItemIds((prev) => {
        const next = new Set(prev); ids.forEach((id) => next.delete(id)); return next
      })
      setBulkActionByOrder((prev) => {
        const next = { ...prev }; delete next[order.id]; return next
      })
    } catch (e) {
      console.error(e)
    } finally {
      setBulkActionShippingOrderId(null)
    }
  }

  const mergeUpdatedItemsIntoOrders = (updatedItems: Item[]) => {
    if (updatedItems.length === 0) return
    setOrders((prev) =>
      prev.map((o) => {
        const itemIds = new Set(updatedItems.filter((i) => i.order_id === o.id).map((i) => i.id))
        if (itemIds.size === 0) return o
        return {
          ...o,
          items: (o.items ?? []).map((i) => (itemIds.has(i.id) ? updatedItems.find((u) => u.id === i.id)! : i)),
        }
      })
    )
  }

  const applySubmitShipment = async (group: { key: string; items: Item[] }, submissionId: string, date: string) => {
    if (!date.trim()) return
    const submittedAt = dateInputToNoonUtcIso(date)
    const toUpdate = group.items.filter((item) => getNextStatus(getEffectiveItemStatus(item)) === 'submitted')
    if (toUpdate.length === 0) return
    setAdvancingGroupKey(group.key)
    try {
      const res = await api.post<{ items: Item[] }>('/items/bulk-update', {
        updates: toUpdate.map((item) => ({
          item_id: item.id,
          status: 'submitted',
          submitted_at: submittedAt,
          submission_id: submissionId.trim() || null,
        })),
      })
      mergeUpdatedItemsIntoOrders(res.items)
      setSubmitShipmentModal(null)
    } catch (e) {
      console.error(e)
    } finally {
      setAdvancingGroupKey(null)
    }
  }

  const applyScanShipment = async (group: { key: string; items: Item[] }, receiptIds: Record<number, string>, date: string) => {
    if (!date.trim()) return
    const scannedAt = dateInputToNoonUtcIso(date)
    const toUpdate = group.items.filter((item) => getNextStatus(getEffectiveItemStatus(item)) === 'scanned')
    if (toUpdate.length === 0) return
    setAdvancingGroupKey(group.key)
    try {
      const res = await api.post<{ items: Item[] }>('/items/bulk-update', {
        updates: toUpdate.map((item) => ({
          item_id: item.id,
          status: 'scanned',
          scanned_at: scannedAt,
          receipt_id: (receiptIds[item.id] ?? '').trim() || null,
        })),
      })
      mergeUpdatedItemsIntoOrders(res.items)
      setScanReceiptModal(null)
    } catch (e) {
      console.error(e)
    } finally {
      setAdvancingGroupKey(null)
    }
  }

  const applyBulkReceived = async (itemIds: number[], receiptIds: Record<number, string>) => {
    const now = new Date().toISOString().slice(0, 19)
    try {
      const res = await api.post<{ items: Item[] }>('/items/bulk-update', {
        updates: itemIds.map((itemId) => ({
          item_id: itemId,
          delivered_at: now,
          receipt_id: (receiptIds[itemId] ?? '').trim() || null,
        })),
      })
      mergeUpdatedItemsIntoOrders(res.items)
      setSelectedItemIds((prev) => {
        const next = new Set(prev); itemIds.forEach((id) => next.delete(id)); return next
      })
      setBulkStatusModal(null)
    } catch (e) {
      console.error(e)
    }
  }

  const applyBulkScanned = async (itemIds: number[], receiptIds: Record<number, string>, date: string) => {
    if (!date.trim()) return
    const scannedAt = dateInputToNoonUtcIso(date)
    try {
      const res = await api.post<{ items: Item[] }>('/items/bulk-update', {
        updates: itemIds.map((itemId) => ({
          item_id: itemId,
          status: 'scanned',
          scanned_at: scannedAt,
          receipt_id: (receiptIds[itemId] ?? '').trim() || null,
        })),
      })
      mergeUpdatedItemsIntoOrders(res.items)
      setSelectedItemIds((prev) => {
        const next = new Set(prev); itemIds.forEach((id) => next.delete(id)); return next
      })
      setBulkScanModal(null)
    } catch (e) {
      console.error(e)
    }
  }

  const applyBulkSubmitted = async (itemIds: number[], submissionId: string, date: string) => {
    if (!date.trim() || itemIds.length === 0) return
    const submittedAt = dateInputToNoonUtcIso(date)
    try {
      const res = await api.post<{ items: Item[] }>('/items/bulk-update', {
        updates: itemIds.map((itemId) => ({
          item_id: itemId,
          status: 'submitted',
          submitted_at: submittedAt,
          submission_id: submissionId.trim() || null,
        })),
      })
      mergeUpdatedItemsIntoOrders(res.items)
      setSelectedItemIds((prev) => {
        const next = new Set(prev); itemIds.forEach((id) => next.delete(id)); return next
      })
      setBulkSubmitModal(null)
    } catch (e) {
      console.error(e)
    }
  }

  // Order patches return every line. Keep the filtered items that match this page’s shipment data.
  const applyOrderUpdate = (updated: Order) => {
    setOrders((prev) => prev.map((o) => o.id === updated.id ? { ...updated, items: o.items } : o))
  }

  const updateOrder = async (orderId: number, data: Partial<Order>) => {
    setSavingOrderId(orderId)
    try {
      const updated = await api.patch<Order>(`/orders/${orderId}`, data)
      applyOrderUpdate(updated)
    } catch (e) {
      console.error(e)
    } finally {
      setSavingOrderId(null)
    }
  }

  const updateOrderPayments = async (orderId: number, payment_methods: { payment_method_id: number; amount: string | null }[]) => {
    setSavingOrderId(orderId)
    try {
      const payload = payment_methods.map((pm) => ({ payment_method_id: pm.payment_method_id, amount: pm.amount?.trim() || null }))
      const updated = await api.patch<Order>(`/orders/${orderId}`, { payment_methods: payload })
      applyOrderUpdate(updated)
    } catch (e) {
      console.error(e)
    } finally {
      setSavingOrderId(null)
    }
  }

  useEffect(() => {
    const orderIds = Object.keys(paymentEdits).map(Number)
    orderIds.forEach((orderId) => {
      if (savingOrderId === orderId) return
      const order = orders.find((o) => o.id === orderId)
      if (!order || !paymentEdits[orderId]?.length) return
      const rows = paymentEdits[orderId]!
      const validRows = rows.filter((r) => r.payment_method_id !== 0)
      const discount = orderEdits[orderId]?.order_discount ?? order.order_discount ?? '0'
      const totalPaid = orderTotals(order.items ?? [], discount)
      const paymentSum = validRows.reduce((s, r) => s + parseDecimal(r.amount), 0)
      const usedIds = new Set(validRows.map((r) => r.payment_method_id))
      const canSave =
        validRows.length > 0 &&
        Math.abs(paymentSum - totalPaid) < 0.01 &&
        usedIds.size === validRows.length
      if (!canSave) return
      const serverRows = (order.order_payments ?? []).map((op) => ({
        payment_method_id: op.payment_method_id,
        amount: op.amount != null ? String(op.amount) : '',
      }))
      const hasChanges =
        validRows.length !== serverRows.length ||
        validRows.some((r, i) => serverRows[i]?.payment_method_id !== r.payment_method_id || (serverRows[i]?.amount ?? '') !== (r.amount ?? ''))
      if (!hasChanges) return
      const t = paymentSaveTimeouts.current[orderId]
      if (t) clearTimeout(t)
      paymentSaveTimeouts.current[orderId] = setTimeout(() => {
        delete paymentSaveTimeouts.current[orderId]
        updateOrderPayments(orderId, validRows.map((r) => ({ payment_method_id: r.payment_method_id, amount: r.amount }))).then(() => {
          setPaymentEdits((prev) => { const next = { ...prev }; delete next[orderId]; return next })
        })
      }, 600)
    })
    return () => {
      orderIds.forEach((id) => {
        const t = paymentSaveTimeouts.current[id]
        if (t) clearTimeout(t)
        delete paymentSaveTimeouts.current[id]
      })
    }
  }, [paymentEdits, orders, savingOrderId])

  const updateItem = async (itemId: number, data: Partial<Item>) => {
    setSavingItemId(itemId)
    try {
      const updated = await api.patch<Item>(`/items/${itemId}`, data)
      setOrders((prev) =>
        prev.map((o) =>
          o.items?.some((i) => i.id === itemId)
            ? { ...o, items: o.items.map((i) => (i.id === itemId ? updated : i)) }
            : o
        )
      )
      setItemEdits((prev) => { const next = { ...prev }; delete next[itemId]; return next })
    } catch (e) {
      console.error(e)
    } finally {
      setSavingItemId(null)
    }
  }

  const advanceShipmentToNextStatus = async (group: { key: string; items: Item[] }) => {
    const toUpdate = group.items.filter((item) => getNextStatus(getEffectiveItemStatus(item)) != null)
    if (toUpdate.length === 0) return
    setAdvancingGroupKey(group.key)
    const now = new Date().toISOString()
    try {
      const next = getNextStatus(getEffectiveItemStatus(toUpdate[0]))
      if (isPaymentStatus(next)) return
      for (const item of toUpdate) {
        const n = getNextStatus(getEffectiveItemStatus(item))
        if (n && !isPaymentStatus(n)) {
          const dateField = STATUS_TO_DATE_FIELD[n]
          const payload: Partial<Item> = { status: n as ItemStatus }
          if (dateField) (payload as any)[dateField] = now.slice(0, 19)
          await updateItem(item.id, payload)
        }
      }
    } finally {
      setAdvancingGroupKey(null)
    }
  }

  const addItem = async (order: Order) => {
    try {
      const newItem = await api.post<Item>('/items', { order_id: order.id, status: 'purchased' })
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, items: [...(o.items ?? []), newItem] } : o))
      )
    } catch (e) {
      console.error(e)
    }
  }

  const copyItem = async (order: Order, item: Item) => {
    setCopyingItemId(item.id)
    try {
      const newItem = await api.post<Item>('/items', {
        order_id: order.id,
        quantity: item.quantity ?? 1,
        description: item.description ?? null,
        price_paid: item.price_paid ?? null,
        price_sold: item.price_sold ?? '0',
        status: item.status,
      })
      const items = order.items ?? []
      const idx = items.findIndex((i) => i.id === item.id)
      const nextItems = idx < 0 ? [...items, newItem] : [...items.slice(0, idx + 1), newItem, ...items.slice(idx + 1)]
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, items: nextItems } : o))
      )
    } catch (e) {
      console.error(e)
    } finally {
      setCopyingItemId(null)
    }
  }

  const removeDeletedItems = (itemIds: number[]) => {
    const deleted = new Set(itemIds)
    setOrders(prev => prev.map(order => {
      if (!order.items.some(item => deleted.has(item.id))) return order
      return { ...order, items: order.items.filter(item => !deleted.has(item.id)) }
    }))
    setSelectedItemIds(prev => new Set([...prev].filter(id => !deleted.has(id))))
    function withoutDeleted<T>(prev: Record<number, T>) {
      const next = { ...prev }
      for (const id of deleted) delete next[id]
      return next
    }
    setItemEdits(withoutDeleted)
    setTrackingEdits(withoutDeleted)
    setShipmentsByItem(withoutDeleted)
    // Reconcile counts and paging with the filters active when the delete finished.
    setRefreshVersion(v => v + 1)
  }

  const deleteItem = async (itemId: number) => {
    setDeletingItemId(itemId)
    try {
      await api.delete(`/items/${itemId}`)
      removeDeletedItems([itemId])
    } catch (e) {
      setTrackingSubmitAlert(e instanceof Error ? e.message : 'Request failed')
    } finally {
      setDeletingItemId(null)
    }
  }

  const deleteItems = async (itemIds: number[]) => {
    if (itemIds.length === 0) return
    try {
      await api.post('/items/bulk-delete', { item_ids: itemIds })
      removeDeletedItems(itemIds)
    } catch (e) {
      setTrackingSubmitAlert(e instanceof Error ? e.message : 'Request failed')
    }
  }

  const splitItem = async (itemId: number, keepQuantity: number, currentQuantity: number, orderId: number) => {
    try {
      await api.patch<Item>(`/items/${itemId}`, { quantity: currentQuantity })
      const { kept, split_off } = await api.post<{ kept: Item; split_off: Item }>(
        `/items/${itemId}/split`,
        { keep_quantity: keepQuantity }
      )
      setOrders((prev) =>
        prev.map((o) => {
          if (o.id !== orderId) return o
          const items = (o.items ?? [])
            .map((i) => (i.id === itemId ? kept : i))
            .concat(split_off)
            .sort((a, b) => a.id - b.id)
          return { ...o, items }
        })
      )
      setSplitModalItem(null)
      setItemEdits((prev) => {
        const next = { ...prev }; delete next[itemId]; return next
      })
    } catch (e) {
      setTrackingSubmitAlert(e instanceof Error ? e.message : 'Request failed')
    }
  }

  const deleteOrder = async (orderId: number) => {
    setDeletingOrderId(orderId)
    try {
      await api.delete(`/orders/${orderId}`)
      setOrders((prev) => prev.filter((o) => o.id !== orderId))
      setOrderEdits((prev) => { const next = { ...prev }; delete next[orderId]; return next })
      setPaymentEdits((prev) => { const next = { ...prev }; delete next[orderId]; return next })
    } catch (e) {
      setTrackingSubmitAlert(e instanceof Error ? e.message : 'Request failed')
    } finally {
      setDeletingOrderId(null)
    }
  }

  const nowIso = () => new Date().toISOString().slice(0, 19)

  const copyOrder = async (o: Order, e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!o.items?.length) return
    setCopyingId(o.id)
    try {
      await api.post<Order>('/orders', {
        store_id: o.store_id,
        store_account_id: o.store_account_id ?? null,
        store_order_number: null,
        purchase_date: nowIso(),
        notes: o.notes ?? undefined,
        buying_group_id: o.buying_group_id ?? null,
        payment_methods: (o.order_payments ?? []).map((op) => ({
          payment_method_id: op.payment_method_id,
          amount: op.amount ?? undefined,
        })),
        items: o.items.map((item) => ({
          price_paid: item.price_paid ?? undefined,
          price_sold: item.price_sold ?? undefined,
          status: 'purchased',
          quantity: item.quantity ?? 1,
          description: item.description ?? undefined,
          shipping: item.shipping ?? undefined,
          sales_tax: item.sales_tax ?? undefined,
        })),
      })
      const refreshed = await api.get<OrderListPage>(
        buildOrdersPath({
          filterStatuses,
          filterBuyingGroups,
          filterStores,
          filterStoreAccounts,
          filterDateFrom,
          filterDateTo,
          searchText: searchDebounced,
          page: 1,
          perPage,
        })
      )
      applyOrdersPage(refreshed)
    } catch (err) {
      console.error(err)
    } finally {
      setCopyingId(null)
    }
  }

  const downloadInvoice = async (o: Order) => {
    if (downloadingInvoiceId != null) return
    setDownloadingInvoiceId(o.id)
    try {
      const token = getStoredToken()
      const res = await fetch(`/api/orders/${o.id}/invoice`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({ detail: res.statusText }))
        throw new Error(err.detail || 'Failed to download invoice')
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `invoice-${o.store_order_number || o.id}.pdf`
      a.click()
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error(err)
    } finally {
      setDownloadingInvoiceId(null)
    }
  }

  const visibleOrders = useMemo(
    () => orders.filter((o) => (o.items?.length ?? 0) > 0),
    [orders]
  )

  const visibleTrackingNumbers = useMemo(() => {
    const numbers = new Set<string>()
    for (const o of visibleOrders) {
      for (const item of o.items ?? []) {
        const tn = (trackingEdits[item.id] ?? shipmentsByItem[item.id]?.tracking_number ?? '').trim()
        if (tn) numbers.add(tn)
      }
    }
    return [...numbers]
  }, [visibleOrders, trackingEdits, shipmentsByItem])

  const trackingLinks = useTrackingLinks(visibleTrackingNumbers, Object.keys(trackingEdits).length > 0)

  const copyAllVisibleTrackingNumbers = () => {
    if (visibleTrackingNumbers.length === 0) return
    copyToClipboard(visibleTrackingNumbers.join('\n'))
    setCopiedAllTracking(true)
    window.setTimeout(() => setCopiedAllTracking(false), 1500)
  }

  const pageButtons = useMemo(() => {
    const pages = totalPages
    if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1)
    const out: Array<number | '…'> = [1]
    const left = Math.max(2, page - 1)
    const right = Math.min(pages - 1, page + 1)
    if (left > 2) out.push('…')
    for (let p = left; p <= right; p++) out.push(p)
    if (right < pages - 1) out.push('…')
    out.push(pages)
    return out
  }, [page, totalPages])

  const rangeLabel = useMemo(() => {
    if (totalOrders === 0) return '0 of 0'
    if (visibleOrders.length === 0) return ''
    if (perPage === 0) return `1–${totalOrders} of ${totalOrders}`
    const start = (page - 1) * perPage + 1
    const end = Math.min(totalOrders, start + visibleOrders.length - 1)
    return `${start}–${end} of ${totalOrders}`
  }, [page, perPage, totalOrders, visibleOrders.length])

  const listTotals = useMemo(() => {
    let totalCost = 0
    let totalPayout = 0

    for (const o of visibleOrders) {
      const discount = parseDecimal(orderEdits[o.id]?.order_discount ?? o.order_discount ?? '0')
      const insurance = parseDecimal(orderEdits[o.id]?.insurance_cost ?? o.insurance_cost ?? '0')
      for (const item of o.items ?? []) {
        const edits = itemEdits[item.id]
        const qty = edits?.quantity ?? item.quantity ?? 1
        const itemCost = parseDecimal(edits?.price_paid ?? item.price_paid)
        const itemPayout = parseDecimal(edits?.price_sold ?? item.price_sold)
        const itemShipping = parseDecimal(edits?.shipping ?? item.shipping)
        const itemSalesTax = parseDecimal(edits?.sales_tax ?? item.sales_tax)

        totalCost += (itemCost + itemShipping + itemSalesTax) * qty
        totalPayout += itemPayout * qty
      }
      totalCost -= discount
      totalPayout -= Math.max(0, insurance)
    }

    return { totalCost, totalPayout }
  }, [visibleOrders, itemEdits, orderEdits])

  const reviewDuplicateLines = async (orderId: number, itemIds: number[], notDuplicate = true) => {
    if (reviewSaving) return
    setReviewSaving(true)
    setReviewError(null)
    try {
      await api.post(`/orders/${orderId}/duplicate-audit/review`, { item_ids: itemIds, not_duplicate: notDuplicate })
      setLastReview(notDuplicate ? { orderId, itemIds } : null)
      setRefreshVersion(v => v + 1)
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : 'Unable to save duplicate review')
    } finally {
      setReviewSaving(false)
    }
  }

  const cardProps = {
    mobile, duplicateAudit, reviewSaving, groupSubmissionsEnabled, groups, storeOptions, storeDropdownRefs,
    paymentMethodOptions, shipmentsByItem, trackingLinks, advancingGroupKey, itemEdits, trackingEdits,
    selectedItemIds, setRefreshVersion, setGroups, setBulkStatusModal, setBulkScanModal,
    setBulkSubmitModal, setScanSingleItemModal, setScanReceiptModal, setSubmitShipmentModal,
    setTrackingEdits, setScreenshotOrder, setStores, setPaymentMethods, setOrderEdits, setItemEdits,
    setPaymentEdits, setConfirmDeleteItemId, setConfirmBulkDeleteItemIds, setConfirmDeleteOrderId,
    setSplitModalItem, setAddAccountModal, setAddAccountName,
    reviewDuplicateLines: useOrderEvent(reviewDuplicateLines),
    updateOrder: useOrderEvent(updateOrder),
    updateItem: useOrderEvent(updateItem),
    addItem: useOrderEvent(addItem),
    toggleSelectAll: useOrderEvent(toggleSelectAll),
    toggleItemSelect: useOrderEvent(toggleItemSelect),
    copyOrder: useOrderEvent(copyOrder),
    downloadInvoice: useOrderEvent(downloadInvoice),
    saveItemTracking: useOrderEvent(saveItemTracking),
    submitTrackingToApi: useOrderEvent(submitTrackingToApi),
    advanceShipmentToNextStatus: useOrderEvent(advanceShipmentToNextStatus),
    copyItem: useOrderEvent(copyItem),
    setBulkActionState: useOrderEvent(setBulkActionState),
    applyBulkInputTracking: useOrderEvent(applyBulkInputTracking),
  }
  const renderOrder = (o: Order) => {
    const forItem = (id: number | null) => id != null && o.items.some(item => item.id === id) ? id : null
    return (
      <OrderCard key={o.id} o={o} {...cardProps}
        findings={auditFindings?.[o.id]}
        orderEdit={orderEdits[o.id]}
        paymentEdit={paymentEdits[o.id]}
        bulkAction={bulkActionByOrder[o.id]}
        savingOrderId={savingOrderId === o.id ? o.id : null}
        copyingId={copyingId === o.id ? o.id : null}
        downloadingInvoiceId={downloadingInvoiceId === o.id ? o.id : null}
        deletingOrderId={deletingOrderId === o.id ? o.id : null}
        bulkActionShippingOrderId={bulkActionShippingOrderId === o.id ? o.id : null}
        savingItemId={forItem(savingItemId)}
        savingTrackingId={forItem(savingTrackingId)}
        deletingItemId={forItem(deletingItemId)}
        copyingItemId={forItem(copyingItemId)}
        submittingTrackingItemId={forItem(submittingTrackingItemId)}
      />
    )
  }

  return (
    <div className="space-y-6">
      {!duplicateAudit && orderId && <Link to="/" className="inline-block text-sm text-brand-700 dark:text-brand-400 underline">Back to all orders</Link>}
      {duplicateAudit && (
        <div className="text-sm text-ink-muted dark:text-gray-300 space-y-2">
          <p>Review orders with matching tracking numbers and unit costs, or item costs above recorded payments. Signals suggest duplicates; shared packages and incomplete payment records can also explain them.</p>
          <p>Mark correct lines as Not duplicates to exclude them from future findings. Orders are shown in full for comparison; use Review in Orders to change order details.</p>
          <button type="button" onClick={() => setRefreshVersion(v => v + 1)} disabled={loading} className="px-3 py-1.5 rounded-lg border border-brand-200 dark:border-gray-600 disabled:opacity-50">Refresh audit</button>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={showCleared} onChange={event => { setShowCleared(event.target.checked); setPage(1) }} />
            Show cleared
          </label>
          {!loading && !loadError && <p role="status">{totalOrders} {showCleared ? 'matching' : 'flagged'} order{totalOrders === 1 ? '' : 's'}</p>}
        </div>
      )}
      {duplicateAudit && lastReview && (
        <div role="status" className="rounded-lg border border-brand-200 dark:border-gray-600 p-3 text-sm text-ink dark:text-gray-200">
          Marked {lastReview.itemIds.length} line{lastReview.itemIds.length === 1 ? '' : 's'} as not {lastReview.itemIds.length === 1 ? 'a duplicate' : 'duplicates'}.
          <button type="button" disabled={reviewSaving || loading} onClick={() => reviewDuplicateLines(lastReview.orderId, lastReview.itemIds, false)} className="ml-3 underline text-brand-700 dark:text-brand-400 disabled:opacity-50">Undo</button>
        </div>
      )}
      {reviewError && <div role="alert" className="text-red-600 dark:text-red-400">{reviewError}</div>}
      {loadError && <div role="alert" className="text-red-600 dark:text-red-400">{loadError} <button type="button" className="underline" onClick={() => setRefreshVersion(v => v + 1)}>Retry</button></div>}
      <div
        className={`flex items-center justify-between gap-2 sm:gap-4 flex-wrap transition-opacity duration-200 ${
          loading ? 'opacity-50 pointer-events-none' : ''
        }`}
      >
        <div className="flex items-center gap-2 shrink-0">
          <h1 className="text-xl font-semibold text-ink dark:text-gray-100">{duplicateAudit ? 'Duplicate audit' : 'Orders'}</h1>
          <span className="inline-flex w-4 h-4 items-center justify-center" aria-hidden={!loading}>
            {loading && (
              <span
                className="inline-block w-4 h-4 border-2 border-brand-200 border-t-brand-600 dark:border-gray-600 dark:border-t-brand-400 rounded-full animate-spin"
                aria-label="Loading"
              />
            )}
          </span>
        </div>
        <div className="flex-1 flex flex-col gap-2 min-w-0">
          <div className="flex items-center gap-2 justify-end w-full sm:justify-center flex-wrap">
            <button
              type="button"
              className={`inline-flex items-center justify-center w-10 h-10 rounded-lg border sm:hidden ${
                hasActiveFilters
                  ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                  : 'border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200'
              }`}
              onClick={() => {
                if (showFiltersMobile) closeMobileFilters()
                else openMobileFilters()
              }}
              aria-expanded={showFiltersMobile}
              aria-controls="orders-mobile-filters-popup"
              aria-label="Filters"
              title="Filters"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="w-5 h-5"
                aria-hidden="true"
              >
                <path d="M22 3H2l8 9v7l4 2v-9l8-9z" />
              </svg>
            </button>
          </div>

          {showFiltersMobile && (
            <div
              className="fixed inset-0 bg-black/40 z-50 sm:hidden"
              role="dialog"
              aria-modal="true"
              aria-label="Filters"
              onClick={closeMobileFilters}
            >
              <div
                id="orders-mobile-filters-popup"
                className="absolute inset-x-0 bottom-0 bg-white dark:bg-gray-800 rounded-t-xl shadow-xl max-h-[85vh] overflow-auto border-t border-brand-200/80 dark:border-gray-700"
                onClick={(e) => e.stopPropagation()}
              >
                <div className="p-4 border-b border-brand-200/80 dark:border-gray-700 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-ink dark:text-gray-200 font-semibold">Filters</div>
                    <div className="text-xs text-ink-muted dark:text-gray-400">
                      Apply changes to update the list
                    </div>
                  </div>
                  <button
                    type="button"
                    className="inline-flex items-center justify-center w-10 h-10 rounded-lg border border-brand-200 dark:border-gray-700 bg-white dark:bg-gray-700 text-ink dark:text-gray-200"
                    onClick={closeMobileFilters}
                    aria-label="Close filters"
                    title="Close"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5" aria-hidden="true">
                      <path d="M18 6 6 18M6 6l12 12" />
                    </svg>
                  </button>
                </div>

                <div className="p-4 space-y-5">
                  <div>
                    <label className="block text-xs font-medium text-ink-muted dark:text-gray-400 mb-2">Search</label>
                    <input
                      type="search"
                      placeholder="Search order #, item, store, amount…"
                      value={mobileDraftSearchText}
                      onChange={(e) => setMobileDraftSearchText(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && (e.currentTarget as HTMLInputElement).blur()}
                      className="h-10 w-full rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-ink dark:text-gray-200 text-sm px-3 placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-brand-500"
                      aria-label="Search orders"
                    />
                  </div>

                  <div className="space-y-3">
                    <div className="text-xs font-medium text-ink-muted dark:text-gray-400">Status</div>
                    <div className="grid grid-cols-2 gap-2">
                      {STATUS_FILTER_OPTIONS.map(([value, label]) => (
                        <label
                          key={value}
                          className="flex items-center gap-2 px-2 py-1.5 rounded-lg border border-brand-200/60 dark:border-gray-700/60 bg-white/60 dark:bg-gray-700/40"
                        >
                          <input
                            type="checkbox"
                            checked={mobileDraftFilterStatuses.has(value)}
                            onChange={() => toggleMobileDraftStatus(value)}
                            className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                          />
                          <span className="text-sm text-ink dark:text-gray-200">{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-3">
                    <div className="text-xs font-medium text-ink-muted dark:text-gray-400">Buying groups</div>
                    <div className="max-h-36 overflow-auto rounded-lg border border-brand-200/70 dark:border-gray-700/70 bg-white/60 dark:bg-gray-700/40 p-2">
                      {groups.length === 0 ? (
                        <div className="text-sm text-ink-muted dark:text-gray-400 px-2 py-2">No buying groups</div>
                      ) : (
                        groups.map((g) => {
                          const unavailable = buyingGroupUnavailable(g.id, mobileDraftFilterStatuses.size > 0)
                          return (
                            <label
                              key={g.id}
                              className={`flex items-center gap-2 px-2 py-1.5 rounded ${
                                unavailable
                                  ? 'opacity-40 cursor-default'
                                  : 'hover:bg-brand-50 dark:hover:bg-gray-600/30 cursor-pointer'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={mobileDraftFilterBuyingGroups.has(g.id)}
                                onChange={() => toggleMobileDraftBuyingGroup(g.id)}
                                className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                              />
                              <span className={`text-sm ${unavailable ? 'text-ink-muted dark:text-gray-500' : 'text-ink dark:text-gray-200'}`}>
                                {g.name}
                              </span>
                            </label>
                          )
                        })
                      )}
                    </div>
                  </div>

                  <div className="space-y-3">
                    <div className="text-xs font-medium text-ink-muted dark:text-gray-400">Stores</div>
                    <div className="max-h-44 overflow-auto rounded-lg border border-brand-200/70 dark:border-gray-700/70 bg-white/60 dark:bg-gray-700/40 p-2 space-y-2">
                      {stores.length === 0 ? (
                        <div className="text-sm text-ink-muted dark:text-gray-400 px-2 py-2">No stores</div>
                      ) : (
                        stores.map((s) => {
                          const storeAccounts = accountsByStore[s.id] ?? []
                          const storeChecked = mobileDraftFilterStores.has(s.id)
                          const someAccountsSelected = storeAccounts.some((a) => mobileDraftFilterStoreAccounts.has(a.id))
                          const storeIndeterminate = !storeChecked && someAccountsSelected
                          return (
                            <div key={s.id} className="border border-brand-200/60 dark:border-gray-700/60 rounded-lg bg-white/50 dark:bg-gray-700/30 p-2">
                              <label className="flex items-center gap-2 cursor-pointer">
                                <input
                                  ref={(el) => {
                                    if (el) el.indeterminate = storeIndeterminate
                                  }}
                                  type="checkbox"
                                  checked={storeChecked}
                                  onChange={() => toggleMobileDraftStore(s.id)}
                                  className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                                />
                                <span className="text-sm text-ink dark:text-gray-200">{s.name}</span>
                              </label>
                              <div className="pl-6 mt-2 space-y-1">
                                {storeAccounts.length === 0 ? (
                                  <div className="text-xs text-ink-muted dark:text-gray-400 px-2">No accounts</div>
                                ) : (
                                  storeAccounts.map((a) => (
                                    <label
                                      key={a.id}
                                      className="flex items-center gap-2 cursor-pointer hover:bg-brand-50 dark:hover:bg-gray-600/30 rounded px-2 py-1.5"
                                    >
                                      <input
                                        type="checkbox"
                                        checked={mobileDraftFilterStoreAccounts.has(a.id) || storeChecked}
                                        onChange={() => toggleMobileDraftStoreAccount(a.id, s.id)}
                                        className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                                      />
                                      <span className="text-sm text-ink dark:text-gray-200">{a.name}</span>
                                    </label>
                                  ))
                                )}
                              </div>
                            </div>
                          )
                        })
                      )}
                    </div>
                  </div>

                  <div className="space-y-3">
                    <div className="text-xs font-medium text-ink-muted dark:text-gray-400">Date range</div>
                    <div className="rounded-lg border border-brand-200/70 dark:border-gray-700/70 bg-white/60 dark:bg-gray-700/40 p-3 space-y-3">
                      <div>
                        <div className="text-xs font-medium text-ink-muted dark:text-gray-400 mb-2">Presets</div>
                        <div className="flex flex-wrap gap-1">
                          {(['today', 'week', 'past7', 'past30', 'month', 'year', 'lastYear'] as const).map((p) => (
                            <button
                              key={p}
                              type="button"
                              onClick={() => applyDraftDatePreset(p)}
                              className="px-2 py-1 rounded text-xs font-medium text-ink dark:text-gray-200 hover:bg-brand-100 dark:hover:bg-gray-600 transition border border-brand-200/70 dark:border-gray-700/70"
                            >
                              {p === 'today' && 'Today'}
                              {p === 'week' && 'This Week'}
                              {p === 'past7' && 'Past 7 Days'}
                              {p === 'past30' && 'Past 30 Days'}
                              {p === 'month' && 'This Month'}
                              {p === 'year' && 'This Year'}
                              {p === 'lastYear' && 'Last Year'}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <input
                          type="date"
                          value={mobileDraftFilterDateFrom}
                          onChange={(e) => setMobileDraftFilterDateFrom(e.target.value)}
                          className="flex-1 px-2 py-1.5 rounded border border-brand-200 dark:border-gray-600 text-sm text-ink dark:text-gray-200 bg-white dark:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent min-w-0"
                          title="From date"
                        />
                        <span className="text-ink-muted text-xs">–</span>
                        <input
                          type="date"
                          value={mobileDraftFilterDateTo}
                          onChange={(e) => setMobileDraftFilterDateTo(e.target.value)}
                          className="flex-1 px-2 py-1.5 rounded border border-brand-200 dark:border-gray-600 text-sm text-ink dark:text-gray-200 bg-white dark:bg-gray-700 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent min-w-0"
                          title="To date"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <div className="p-4 border-t border-brand-200/80 dark:border-gray-700 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      resetMobileDraftFilters()
                    }}
                    disabled={!hasActiveMobileDraftFilters}
                    className={`px-3 py-2 rounded-lg border text-sm transition shrink-0 ${
                      hasActiveMobileDraftFilters
                        ? 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50 dark:hover:bg-gray-700'
                        : 'border-brand-200 dark:border-gray-600 text-ink-muted dark:text-gray-500 opacity-60 cursor-not-allowed'
                    }`}
                  >
                    Reset
                  </button>
                  <div className="flex-1" />
                  <button
                    type="button"
                    onClick={closeMobileFilters}
                    className="px-3 py-2 border border-brand-300 dark:border-gray-700 rounded-lg text-sm"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={applyMobileFilters}
                    className="px-3 py-2 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 transition font-medium"
                  >
                    Apply
                  </button>
                </div>
              </div>
            </div>
          )}

          <div
            id="orders-mobile-filters"
            className="hidden sm:flex items-center gap-3 flex-wrap justify-center"
          >
        <div ref={filterStatusRef} className="relative w-full sm:w-[110px] shrink-0">
          <button
            type="button"
            onClick={() => {
              setFilterBuyingGroupOpen(false)
              setFilterStoreOpen(false)
              setFilterDateOpen(false)
              setFilterStatusOpen((v) => !v)
            }}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-medium transition w-full justify-between ${
              filterStatuses.size > 0
                ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                : 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50/50 dark:hover:bg-gray-700'
            }`}
            aria-label="Filter by status"
            aria-expanded={filterStatusOpen}
          >
            <span className="truncate">Status{filterStatuses.size > 0 ? ` (${filterStatuses.size})` : ''}</span>
            <span className="inline-block transition-transform shrink-0" style={{ transform: filterStatusOpen ? 'rotate(180deg)' : 'none' }}>▾</span>
          </button>
          {filterStatusOpen && (
            <div className="absolute left-0 top-full mt-1 z-50 py-2 min-w-[180px] rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg max-h-64 overflow-auto">
              {STATUS_FILTER_OPTIONS.map(([value, label]) => (
                <label key={value} className="flex items-center gap-2 px-3 py-1.5 hover:bg-brand-50 dark:hover:bg-gray-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={filterStatuses.has(value)}
                    onChange={() => toggleFilterStatus(value)}
                    className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                  />
                  <span className="text-sm text-ink dark:text-gray-200">{label}</span>
                </label>
              ))}
            </div>
          )}
        </div>
        <div ref={filterBuyingGroupRef} className="relative w-full sm:w-[145px] shrink-0">
          <button
            type="button"
            onClick={() => {
              setFilterStatusOpen(false)
              setFilterStoreOpen(false)
              setFilterDateOpen(false)
              setFilterBuyingGroupOpen((v) => !v)
            }}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-medium transition w-full justify-between ${
              filterBuyingGroups.size > 0
                ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                : 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50/50 dark:hover:bg-gray-700'
            }`}
            aria-label="Filter by buying group"
            aria-expanded={filterBuyingGroupOpen}
          >
            <span className="truncate">Buying group{filterBuyingGroups.size > 0 ? ` (${filterBuyingGroups.size})` : ''}</span>
            <span className="inline-block transition-transform shrink-0" style={{ transform: filterBuyingGroupOpen ? 'rotate(180deg)' : 'none' }}>▾</span>
          </button>
          {filterBuyingGroupOpen && (
            <div className="absolute left-0 top-full mt-1 z-50 py-2 min-w-[180px] rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg max-h-64 overflow-auto">
              {groups.length === 0 ? (
                <div className="px-3 py-2 text-sm text-ink-muted">No buying groups</div>
              ) : (
                groups.map((g) => {
                  const unavailable = buyingGroupUnavailable(g.id, filterStatuses.size > 0)
                  return (
                    <label
                      key={g.id}
                      className={`flex items-center gap-2 px-3 py-1.5 ${
                        unavailable
                          ? 'opacity-40 cursor-default'
                          : 'hover:bg-brand-50 dark:hover:bg-gray-700 cursor-pointer'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={filterBuyingGroups.has(g.id)}
                        onChange={() => toggleFilterBuyingGroup(g.id)}
                        className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                      />
                      <span className={`text-sm ${unavailable ? 'text-ink-muted dark:text-gray-500' : 'text-ink dark:text-gray-200'}`}>
                        {g.name}
                      </span>
                    </label>
                  )
                })
              )}
            </div>
          )}
        </div>
        <div ref={filterStoreRef} className="relative w-full sm:w-[120px] shrink-0">
          <button
            type="button"
            onClick={() => {
              setFilterStatusOpen(false)
              setFilterBuyingGroupOpen(false)
              setFilterDateOpen(false)
              setFilterStoreOpen((v) => !v)
            }}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-medium transition w-full justify-between ${
              filterStores.size > 0 || filterStoreAccounts.size > 0
                ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                : 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50/50 dark:hover:bg-gray-700'
            }`}
            aria-label="Filter by store"
            aria-expanded={filterStoreOpen}
          >
            <span className="truncate">Store{filterStores.size > 0 || filterStoreAccounts.size > 0 ? ` (${filterStores.size + filterStoreAccounts.size})` : ''}</span>
            <span className="inline-block transition-transform shrink-0" style={{ transform: filterStoreOpen ? 'rotate(180deg)' : 'none' }}>▾</span>
          </button>
          {filterStoreOpen && (
            <div className="absolute left-0 top-full mt-1 z-50 py-2 min-w-[180px] rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg max-h-64 overflow-auto">
              {stores.length === 0 ? (
                <div className="px-3 py-2 text-sm text-ink-muted">No stores</div>
              ) : (
                stores.map((s) => {
                  const storeAccounts = accountsByStore[s.id] ?? []
                  const storeChecked = filterStores.has(s.id)
                  const someAccountsSelected = storeAccounts.some((a) => filterStoreAccounts.has(a.id))
                  const storeIndeterminate = !storeChecked && someAccountsSelected
                  return (
                    <div key={s.id}>
                      <label className="flex items-center gap-2 px-3 py-1.5 hover:bg-brand-50 dark:hover:bg-gray-700 cursor-pointer">
                        <input
                          ref={(el) => {
                            if (el) el.indeterminate = storeIndeterminate
                          }}
                          type="checkbox"
                          checked={storeChecked}
                          onChange={() => toggleFilterStore(s.id)}
                          className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                        />
                        <span className="text-sm text-ink dark:text-gray-200">{s.name}</span>
                      </label>
                      {storeAccounts.map((a) => (
                        <label
                          key={a.id}
                          className="flex items-center gap-2 pl-8 pr-3 py-1.5 hover:bg-brand-50 dark:hover:bg-gray-700 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={filterStoreAccounts.has(a.id) || storeChecked}
                            onChange={() => toggleFilterStoreAccount(a.id, s.id)}
                            className="rounded border-brand-300 text-brand-600 focus:ring-brand-500"
                          />
                          <span className="text-sm text-ink dark:text-gray-200">{a.name}</span>
                        </label>
                      ))}
                    </div>
                  )
                })
              )}
            </div>
          )}
        </div>
        <div ref={filterDateRef} className="relative w-full sm:w-[240px] shrink-0">
          <button
            type="button"
            onClick={() => {
              setFilterStatusOpen(false)
              setFilterBuyingGroupOpen(false)
              setFilterStoreOpen(false)
              setFilterDateOpen((v) => !v)
            }}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm font-medium transition w-full justify-between ${
              filterDateFrom || filterDateTo
                ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                : 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50/50 dark:hover:bg-gray-700'
            }`}
            aria-label="Filter by date range"
            aria-expanded={filterDateOpen}
          >
            <span className="truncate">{dateRangeLabel}</span>
            <span className="inline-block transition-transform shrink-0" style={{ transform: filterDateOpen ? 'rotate(180deg)' : 'none' }}>▾</span>
          </button>
          {filterDateOpen && (
            <div className="absolute left-0 top-full mt-1 z-50 py-2 min-w-[260px] rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 shadow-lg">
              <div className="px-3 pb-2 mb-2 border-b border-brand-100 dark:border-gray-600">
                <div className="text-xs font-medium text-ink-muted dark:text-gray-400 mb-2">Presets</div>
                <div className="flex flex-wrap gap-1">
                  {(['today', 'week', 'past7', 'past30', 'month', 'year', 'lastYear'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => applyDatePreset(p)}
                      className="px-2 py-1 rounded text-xs font-medium text-ink dark:text-gray-200 hover:bg-brand-100 dark:hover:bg-gray-700 transition"
                    >
                      {p === 'today' && 'Today'}
                      {p === 'week' && 'This Week'}
                      {p === 'past7' && 'Past 7 Days'}
                      {p === 'past30' && 'Past 30 Days'}
                      {p === 'month' && 'This Month'}
                      {p === 'year' && 'This Year'}
                      {p === 'lastYear' && 'Last Year'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="px-3 space-y-2">
                <div className="text-xs font-medium text-ink-muted dark:text-gray-400 mb-1">Custom range</div>
                <div className="flex items-center gap-2">
                  <input
                    type="date"
                    value={filterDateFrom}
                    onChange={(e) => setFilterDateFrom(e.target.value)}
                    className="flex-1 px-2 py-1.5 rounded border border-brand-200 dark:border-gray-600 text-sm text-ink dark:text-gray-200 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent min-w-0"
                    title="From date"
                  />
                  <span className="text-ink-muted text-xs">–</span>
                  <input
                    type="date"
                    value={filterDateTo}
                    onChange={(e) => setFilterDateTo(e.target.value)}
                    className="flex-1 px-2 py-1.5 rounded border border-brand-200 dark:border-gray-600 text-sm text-ink dark:text-gray-200 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-brand-500 focus:border-transparent min-w-0"
                    title="To date"
                  />
                </div>
              </div>
            </div>
          )}
        </div>
        <input
          ref={searchInputRef}
          type="search"
          placeholder="Search order #, item, store, amount…"
          value={searchText}
          onChange={(e) => setSearchText(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
          className="h-10 w-full sm:h-8 sm:w-[220px] shrink-0 rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 text-sm px-3 sm:px-2 placeholder:text-ink-muted focus:outline-none focus:ring-1 focus:ring-brand-500"
          aria-label="Search orders"
        />
        <button
          type="button"
          onClick={resetFilters}
          disabled={!hasActiveFilters}
          className={`px-3 py-1.5 rounded-lg border text-sm transition shrink-0 ${
            hasActiveFilters
              ? 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50 dark:hover:bg-gray-700'
              : 'border-brand-200 dark:border-gray-600 text-ink-muted dark:text-gray-500 opacity-60 cursor-not-allowed'
          }`}
        >
          Reset Filters
        </button>
          </div>
          <div className="flex items-center justify-end sm:justify-center">
            <button
              type="button"
              onClick={copyAllVisibleTrackingNumbers}
              disabled={visibleTrackingNumbers.length === 0}
              className={`px-3 py-1.5 rounded-lg border text-sm transition shrink-0 ${
                visibleTrackingNumbers.length > 0
                  ? 'border-brand-200 dark:border-gray-600 text-ink dark:text-gray-200 hover:bg-brand-50 dark:hover:bg-gray-700'
                  : 'border-brand-200 dark:border-gray-600 text-ink-muted dark:text-gray-500 opacity-60 cursor-not-allowed'
              }`}
              title={
                visibleTrackingNumbers.length > 0
                  ? `Copy ${visibleTrackingNumbers.length} tracking number${visibleTrackingNumbers.length === 1 ? '' : 's'} from the current view`
                  : 'No tracking numbers in the current view'
              }
            >
              {copiedAllTracking
                ? 'Copied!'
                : `Copy all tracking numbers${visibleTrackingNumbers.length > 0 ? ` (${visibleTrackingNumbers.length})` : ''}`}
            </button>
          </div>
        </div>
        {!duplicateAudit && (
          <Link
            to="/import/best-buy"
            className="shrink-0 rounded-lg border border-brand-200 px-3 py-2 text-sm font-medium text-brand-700 hover:bg-brand-50 dark:border-gray-600 dark:text-brand-400 dark:hover:bg-gray-700"
          >
            Import Best Buy
          </Link>
        )}
        {!duplicateAudit && <button
          onClick={handleCreateNewOrder}
          disabled={creatingOrder}
          aria-label="New order"
          title="New order"
          className="sm:px-4 sm:py-2 px-0 py-0 bg-brand-600 text-white rounded-lg font-medium hover:bg-brand-700 transition shrink-0 disabled:opacity-60 w-10 h-10 sm:w-auto sm:h-auto inline-flex items-center justify-center"
        >
          <span className="sm:hidden inline-flex items-center justify-center">
            {creatingOrder ? (
              <span
                className="inline-block w-5 h-5 border-2 border-white/40 border-t-white rounded-full animate-spin"
                aria-label="Creating order"
              />
            ) : (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-5 h-5" aria-hidden="true">
                <path d="M12 5v14" />
                <path d="M5 12h14" />
              </svg>
            )}
          </span>
          <span className="hidden sm:inline">
            {creatingOrder ? 'Creating…' : 'New order'}
          </span>
        </button>}
      </div>

      <div
        className={`space-y-4 transition-opacity duration-200 ${
          loading ? 'opacity-50 pointer-events-none' : ''
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-ink-muted">
          <div className="shrink-0">{rangeLabel}</div>
          <div className="flex items-center gap-2 shrink-0">
            <select
              value={perPage}
              onChange={(e) => {
                const n = parseInt(e.target.value, 10)
                setPerPage(Number.isFinite(n) ? n : 50)
                setPage(1)
              }}
              className="h-8 shrink-0 rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 text-sm px-2 focus:outline-none focus:ring-1 focus:ring-brand-500"
              aria-label="Orders per page"
              title="Orders per page"
            >
              <option value={25}>25 / page</option>
              <option value={50}>50 / page</option>
              <option value={100}>100 / page</option>
              <option value={0}>All</option>
            </select>
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={loading || page <= 1}
              className="h-8 px-2 rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 disabled:opacity-50"
              aria-label="Previous page"
              title="Previous page"
            >
              Prev
            </button>
            {pageButtons.map((p, idx) =>
              p === '…' ? (
                <span key={`ellipsis-${idx}`} className="px-1 text-ink-muted" aria-hidden>
                  …
                </span>
              ) : (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPage(p)}
                  disabled={loading}
                  className={`h-8 min-w-8 px-2 rounded border text-sm ${
                    p === page
                      ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                      : 'border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 hover:bg-brand-50/50 dark:hover:bg-gray-700'
                  }`}
                  aria-label={`Page ${p}`}
                >
                  {p}
                </button>
              )
            )}
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={loading || page >= totalPages}
              className="h-8 px-2 rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 disabled:opacity-50"
              aria-label="Next page"
              title="Next page"
            >
              Next
            </button>
          </div>
        </div>
        {visibleOrders.length === 0 ? (
          <div className="bg-white dark:bg-gray-800 rounded-xl border border-brand-200/80 dark:border-gray-700 py-12 text-center text-ink-muted">
            {loading ? 'Loading orders…'
              : loadError ? 'Orders could not be loaded.'
              : duplicateAudit ? (showCleared ? 'No duplicate audit orders match these filters.' : 'No potentially duplicate orders match these filters.')
              : hasActiveFilters ? 'No line items match these filters.'
              : orderId || totalOrders > 0 ? 'No line items to show.'
              : 'No orders yet. Create one to get started.'}
          </div>
        ) : (
          <OrderWindow orders={visibleOrders} mobile={mobile} renderOrder={renderOrder} />
        )}
      </div>

      {visibleOrders.length > 0 && (
        <>
          <div className="mt-4 bg-white dark:bg-gray-800 rounded-xl border border-brand-200/80 dark:border-gray-700 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-4 text-sm">
              <div className="font-medium text-ink-muted">Totals for visible orders</div>
              <div className="flex flex-wrap gap-4 text-xs sm:text-sm">
                <div className="flex flex-col">
                  <span className="text-ink-muted">Total Cost</span>
                  <span className="font-mono tabular-nums">${listTotals.totalCost.toFixed(2)}</span>
                </div>
                <div className="flex flex-col">
                  <span className="text-ink-muted">Total Payout</span>
                  <span className="font-mono tabular-nums">${listTotals.totalPayout.toFixed(2)}</span>
                </div>
              </div>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm text-ink-muted">
            <div className="shrink-0">{rangeLabel}</div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={loading || page <= 1}
                className="h-8 px-2 rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 disabled:opacity-50"
                aria-label="Previous page"
                title="Previous page"
              >
                Prev
              </button>
              {pageButtons.map((p, idx) =>
                p === '…' ? (
                  <span key={`bottom-ellipsis-${idx}`} className="px-1 text-ink-muted" aria-hidden>
                    …
                  </span>
                ) : (
                  <button
                    key={`bottom-${p}`}
                    type="button"
                    onClick={() => setPage(p)}
                    disabled={loading}
                    className={`h-8 min-w-8 px-2 rounded border text-sm ${
                      p === page
                        ? 'border-brand-500 bg-brand-50 text-brand-700 dark:bg-brand-900/30 dark:border-brand-600 dark:text-brand-400'
                        : 'border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 hover:bg-brand-50/50 dark:hover:bg-gray-700'
                    }`}
                    aria-label={`Page ${p}`}
                  >
                    {p}
                  </button>
                )
              )}
              <button
                type="button"
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                disabled={loading || page >= totalPages}
                className="h-8 px-2 rounded border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-800 text-ink dark:text-gray-200 disabled:opacity-50"
                aria-label="Next page"
                title="Next page"
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}

      {screenshotOrder && <OrderScreenshotHistory key={screenshotOrder.id} orderId={screenshotOrder.id}
        orderNumber={screenshotOrder.store_order_number || String(screenshotOrder.id)}
        onClose={() => setScreenshotOrder(null)} />}

      <ConfirmDialog
        open={confirmDeleteItemId !== null}
        message="Delete this line item? This cannot be undone."
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          if (confirmDeleteItemId !== null) {
            deleteItem(confirmDeleteItemId)
            setConfirmDeleteItemId(null)
          }
        }}
        onCancel={() => setConfirmDeleteItemId(null)}
      />
      <ConfirmDialog
        open={confirmBulkDeleteItemIds !== null && confirmBulkDeleteItemIds.length > 0}
        message={`Delete ${confirmBulkDeleteItemIds?.length ?? 0} selected items? This cannot be undone.`}
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          const ids = confirmBulkDeleteItemIds ?? []
          setConfirmBulkDeleteItemIds(null)
          deleteItems(ids)
        }}
        onCancel={() => setConfirmBulkDeleteItemIds(null)}
      />
      <ConfirmDialog
        open={confirmDeleteOrderId !== null}
        message="Delete this order and all its line items? This cannot be undone."
        confirmLabel="Delete order"
        danger
        onConfirm={() => {
          if (confirmDeleteOrderId !== null) {
            deleteOrder(confirmDeleteOrderId)
            setConfirmDeleteOrderId(null)
          }
        }}
        onCancel={() => setConfirmDeleteOrderId(null)}
      />
      <AlertDialog
        open={trackingSubmitAlert !== null}
        message={trackingSubmitAlert ?? ''}
        onClose={() => setTrackingSubmitAlert(null)}
      />
      {goBuyMeReview && (
        <GoBuyMeReservationDialog
          key={goBuyMeReview.itemId}
          review={goBuyMeReview.review}
          busy={submittingTrackingItemId === goBuyMeReview.itemId}
          onSubmit={(selection) => submitTrackingToApi(goBuyMeReview.itemId, selection)}
          onClose={() => setGoBuyMeReview(null)}
        />
      )}
      {bulkStatusModal && (
        <BulkStatusModal
          order={bulkStatusModal.order}
          itemIds={bulkStatusModal.itemIds}
          onApply={(receiptIds) => applyBulkReceived(bulkStatusModal.itemIds, receiptIds)}
          onClose={() => setBulkStatusModal(null)}
        />
      )}
      {bulkScanModal && (
        <BulkScanModal
          order={bulkScanModal.order}
          itemIds={bulkScanModal.itemIds}
          onApply={(receiptIds, date) => applyBulkScanned(Object.keys(receiptIds).map(Number), receiptIds, date)}
          onClose={() => setBulkScanModal(null)}
        />
      )}
      {bulkSubmitModal && (
        <BulkSubmitModal
          order={bulkSubmitModal.order}
          itemIds={bulkSubmitModal.itemIds}
          onApply={(submissionId, date, eligibleIds) => applyBulkSubmitted(eligibleIds, submissionId, date)}
          onClose={() => setBulkSubmitModal(null)}
        />
      )}
      {scanSingleItemModal && (
        <ScanSingleItemModal
          item={scanSingleItemModal}
          onApply={async (receiptId, date) => {
            if (!date.trim()) return
            await updateItem(scanSingleItemModal.id, {
              status: 'scanned',
              scanned_at: dateInputToNoonUtcIso(date),
              receipt_id: receiptId.trim() || null,
            })
            setScanSingleItemModal(null)
          }}
          onClose={() => setScanSingleItemModal(null)}
        />
      )}
      {scanReceiptModal && (
        <ScanReceiptModal
          group={scanReceiptModal.group}
          onApply={(receiptIds, date) => applyScanShipment(scanReceiptModal.group, receiptIds, date)}
          onClose={() => setScanReceiptModal(null)}
          applying={advancingGroupKey === scanReceiptModal.group.key}
        />
      )}
      {submitShipmentModal && (
        <SubmitShipmentModal
          group={submitShipmentModal.group}
          onApply={(submissionId, date) => applySubmitShipment(submitShipmentModal.group, submissionId, date)}
          onClose={() => setSubmitShipmentModal(null)}
          applying={advancingGroupKey === submitShipmentModal.group.key}
        />
      )}
      {splitModalItem && (
        <SplitItemModal
          item={splitModalItem}
          onConfirm={(keepQuantity) =>
            splitItem(splitModalItem.id, keepQuantity, splitModalItem.quantity ?? 1, splitModalItem.order_id)
          }
          onClose={() => setSplitModalItem(null)}
        />
      )}
      {addAccountModal && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={() => setAddAccountModal(null)}>
          <div
            className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-sm w-full mx-4 border border-brand-200/80 dark:border-gray-700"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-medium text-ink mb-4">Add Account</h3>
            <p className="text-sm text-ink-muted mb-4">
              Add a new account for <span className="font-medium text-ink">{addAccountModal.storeName}</span>
            </p>
            <input
              type="text"
              value={addAccountName}
              onChange={(e) => setAddAccountName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && addAccountName.trim() && !addingAccount) {
                  handleAddAccount()
                }
              }}
              placeholder="Account name"
              autoFocus
              className="w-full h-10 rounded-lg border border-brand-200 dark:border-gray-600 px-3 py-2 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 mb-6"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddAccountModal(null)}
                className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleAddAccount}
                disabled={!addAccountName.trim() || addingAccount}
                className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
              >
                {addingAccount ? 'Adding…' : 'Add'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )

  async function handleAddAccount() {
    if (!addAccountName.trim() || !addAccountModal) return
    setAddingAccount(true)
    try {
      const a = await api.post<StoreAccount>(`/stores/${addAccountModal.storeId}/accounts`, { name: addAccountName.trim() })
      setAccountsByStore((prev) => ({
        ...prev,
        [addAccountModal.storeId]: [...(prev[addAccountModal.storeId] ?? []), a],
      }))
      setPendingAccountSelection({ orderId: addAccountModal.orderId, storeId: addAccountModal.storeId, accountId: a.id })
      setAddAccountModal(null)
      setAddAccountName('')
    } catch (err) {
      console.error(err)
    } finally {
      setAddingAccount(false)
    }
  }

  async function handleCreateNewOrder() {
    if (stores.length === 0) {
      console.error('No stores available to create an order')
      return
    }
    setCreatingOrder(true)
    try {
      const newOrder = await api.post<Order>('/orders', {
        store_id: stores[0].id,
        purchase_date: nowIso(),
      })
      await api.post<Item>('/items', { order_id: newOrder.id, status: 'purchased' })
      const refreshed = await api.get<OrderListPage>(
        buildOrdersPath({
          filterStatuses,
          filterBuyingGroups,
          filterStores,
          filterStoreAccounts,
          filterDateFrom,
          filterDateTo,
          searchText: searchDebounced,
          page: 1,
          perPage,
        })
      )
      applyOrdersPage(refreshed)
    } catch (err) {
      console.error(err)
    } finally {
      setCreatingOrder(false)
    }
  }
}

function ScanSingleItemModal({
  item,
  onApply,
  onClose,
}: {
  item: Item
  onApply: (receiptId: string, date: string) => Promise<void>
  onClose: () => void
}) {
  const [receiptId, setReceiptId] = useState(item.receipt_id ?? '')
  const [date, setDate] = useState(() => toYyyyMmDd(new Date()))
  const [applying, setApplying] = useState(false)
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-md w-full mx-4 border border-brand-200/80 dark:border-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-2">Mark as Scanned</h3>
        <p className="text-sm text-ink-muted mb-4">{item.description || 'Item'}</p>
        <label htmlFor="scan-single-date" className="block text-sm font-medium text-ink mb-1">
          Date
        </label>
        <input
          id="scan-single-date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="w-full rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-ink mb-4"
        />
        <label className="block text-sm font-medium text-ink mb-2">Receipt ID (optional)</label>
        <input
          type="text"
          value={receiptId}
          onChange={(e) => setReceiptId(e.target.value)}
          placeholder="Receipt ID"
          className="w-full h-10 rounded-lg border border-brand-200 dark:border-gray-600 px-3 py-2 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 mb-6"
        />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => {
              setApplying(true)
              try {
                await onApply(receiptId, date)
              } finally {
                setApplying(false)
              }
            }}
            disabled={applying || !date.trim()}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function BulkSubmitModal({
  order,
  itemIds,
  onApply,
  onClose,
}: {
  order: Order
  itemIds: number[]
  onApply: (submissionId: string, date: string, eligibleIds: number[]) => Promise<void>
  onClose: () => void
}) {
  const items = (order.items ?? []).filter((i) => itemIds.includes(i.id) && getNextStatus(getEffectiveItemStatus(i)) === 'submitted')
  const [submissionId, setSubmissionId] = useState('')
  const [date, setDate] = useState(() => toYyyyMmDd(new Date()))
  const [applying, setApplying] = useState(false)
  if (items.length === 0) {
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
        <div
          className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-md w-full mx-4 border border-brand-200/80 dark:border-gray-700"
          onClick={(e) => e.stopPropagation()}
        >
          <h3 className="text-lg font-medium text-ink mb-2">Mark as Submitted</h3>
          <p className="text-sm text-ink-muted mb-4">None of the selected items can be marked submitted (they must be in Shipped status).</p>
          <div className="flex justify-end">
            <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
              Close
            </button>
          </div>
        </div>
      </div>
    )
  }
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-md w-full mx-4 border border-brand-200/80 dark:border-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-2">
          Mark {items.length} item{items.length !== 1 ? 's' : ''} as Submitted
        </h3>
        <p className="text-sm text-ink-muted mb-4">
          {items.length < itemIds.length
            ? `${itemIds.length - items.length} selected item${itemIds.length - items.length !== 1 ? 's' : ''} skipped (not Shipped).`
            : 'Set the submission date and optional ID for the selected items.'}
        </p>
        <label htmlFor="bulk-submit-date" className="block text-sm font-medium text-ink mb-1">
          Date
        </label>
        <input
          id="bulk-submit-date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="w-full rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-ink mb-4"
        />
        <label htmlFor="bulk-submit-id" className="block text-sm font-medium text-ink mb-2">
          Submission ID (optional)
        </label>
        <input
          id="bulk-submit-id"
          type="text"
          value={submissionId}
          onChange={(e) => setSubmissionId(e.target.value)}
          placeholder="ID the buying group assigns to this submission"
          className="w-full h-10 rounded-lg border border-brand-200 dark:border-gray-600 px-3 py-2 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 mb-6"
        />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => {
              setApplying(true)
              try {
                await onApply(submissionId, date, items.map((i) => i.id))
              } finally {
                setApplying(false)
              }
            }}
            disabled={applying || !date.trim()}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function BulkScanModal({
  order,
  itemIds,
  onApply,
  onClose,
}: {
  order: Order
  itemIds: number[]
  onApply: (receiptIds: Record<number, string>, date: string) => Promise<void>
  onClose: () => void
}) {
  const items = (order.items ?? []).filter((i) => itemIds.includes(i.id) && getNextStatus(getEffectiveItemStatus(i)) === 'scanned')
  const [receiptIds, setReceiptIds] = useState<Record<number, string>>(() =>
    items.reduce<Record<number, string>>((acc, i) => {
      acc[i.id] = i.receipt_id ?? ''
      return acc
    }, {})
  )
  const [date, setDate] = useState(() => toYyyyMmDd(new Date()))
  const [applying, setApplying] = useState(false)
  if (items.length === 0) {
    return (
      <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
        <div
          className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-md w-full mx-4 border border-brand-200/80 dark:border-gray-700"
          onClick={(e) => e.stopPropagation()}
        >
          <h3 className="text-lg font-medium text-ink mb-2">Mark scanned</h3>
          <p className="text-sm text-ink-muted mb-4">None of the selected items can be marked scanned (they must be in Delivered status).</p>
          <div className="flex justify-end">
            <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
              Close
            </button>
          </div>
        </div>
      </div>
    )
  }
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-2xl w-full mx-4 border border-brand-200/80 dark:border-gray-700 max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-4">
          Mark {items.length} item{items.length !== 1 ? 's' : ''} as Scanned
        </h3>
        <label htmlFor="bulk-scan-date" className="block text-sm font-medium text-ink mb-1">
          Date
        </label>
        <input
          id="bulk-scan-date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="w-full rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-ink mb-4"
        />
        <div className="overflow-auto flex-1 min-h-0">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left border-b border-brand-200 dark:border-gray-600">
                <th className="py-2 px-2 font-medium text-ink-muted w-12">Qty</th>
                <th className="py-2 px-2 font-medium text-ink-muted">Description</th>
                <th className="py-2 px-2 font-medium text-ink-muted min-w-[10rem]">Receipt ID</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="border-b border-brand-100 dark:border-gray-700 last:border-0">
                  <td className="py-2 px-2">{item.quantity ?? 1}</td>
                  <td className="py-2 px-2 text-ink">{item.description || '—'}</td>
                  <td className="py-2 px-2">
                    <input
                      type="text"
                      value={receiptIds[item.id] ?? ''}
                      onChange={(e) => setReceiptIds((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder="Receipt ID (optional)"
                      className="w-full min-w-[10rem] h-8 rounded border border-brand-200 dark:border-gray-600 px-2 py-1 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end gap-2 mt-4 pt-4 border-t border-brand-200 dark:border-gray-600">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => {
              setApplying(true)
              try {
                await onApply(receiptIds, date)
              } finally {
                setApplying(false)
              }
            }}
            disabled={applying || !date.trim()}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function BulkStatusModal({
  order,
  itemIds,
  onApply,
  onClose,
}: {
  order: Order
  itemIds: number[]
  onApply: (receiptIds: Record<number, string>) => Promise<void>
  onClose: () => void
}) {
  const items = (order.items ?? []).filter((i) => itemIds.includes(i.id))
  const [receiptIds, setReceiptIds] = useState<Record<number, string>>(() =>
    items.reduce<Record<number, string>>((acc, i) => {
      acc[i.id] = i.receipt_id ?? ''
      return acc
    }, {})
  )
  const [applying, setApplying] = useState(false)
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-2xl w-full mx-4 border border-brand-200/80 dark:border-gray-700 max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-4">
          Mark {items.length} item{items.length !== 1 ? 's' : ''} as Received
        </h3>
        <div className="overflow-auto flex-1 min-h-0">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left border-b border-brand-200 dark:border-gray-600">
                <th className="py-2 px-2 font-medium text-ink-muted w-12">Qty</th>
                <th className="py-2 px-2 font-medium text-ink-muted">Description</th>
                <th className="py-2 px-2 font-medium text-ink-muted min-w-[10rem]">Receipt ID</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} className="border-b border-brand-100 dark:border-gray-700 last:border-0">
                  <td className="py-2 px-2">{item.quantity ?? 1}</td>
                  <td className="py-2 px-2 text-ink">{item.description || '—'}</td>
                  <td className="py-2 px-2">
                    <input
                      type="text"
                      value={receiptIds[item.id] ?? ''}
                      onChange={(e) => setReceiptIds((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder="Receipt ID (optional)"
                      className="w-full min-w-[10rem] h-8 rounded border border-brand-200 dark:border-gray-600 px-2 py-1 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end gap-2 mt-4 pt-4 border-t border-brand-200 dark:border-gray-600">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => {
              setApplying(true)
              try {
                await onApply(receiptIds)
              } finally {
                setApplying(false)
              }
            }}
            disabled={applying}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ScanReceiptModal({
  group,
  onApply,
  onClose,
  applying,
}: {
  group: { key: string; label: string; trackingNumber: string | null; items: Item[] }
  onApply: (receiptIds: Record<number, string>, date: string) => Promise<void>
  onClose: () => void
  applying: boolean
}) {
  const toUpdate = group.items.filter((item) => getNextStatus(getEffectiveItemStatus(item)) === 'scanned')
  const [receiptIds, setReceiptIds] = useState<Record<number, string>>(() =>
    toUpdate.reduce<Record<number, string>>((acc, i) => {
      acc[i.id] = i.receipt_id ?? ''
      return acc
    }, {})
  )
  const [date, setDate] = useState(() => toYyyyMmDd(new Date()))
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-2xl w-full mx-4 border border-brand-200/80 dark:border-gray-700 max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-2">Mark as Scanned</h3>
        <p className="text-sm text-ink-muted mb-4">
          {toUpdate.length} item{toUpdate.length !== 1 ? 's' : ''} in this shipment
          {group.trackingNumber && <span className="ml-1 font-mono text-ink">({group.trackingNumber})</span>}
        </p>
        <label htmlFor="scan-receipt-date" className="block text-sm font-medium text-ink mb-1">
          Date
        </label>
        <input
          id="scan-receipt-date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="w-full rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-ink mb-4"
        />
        <div className="overflow-auto flex-1 min-h-0">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left border-b border-brand-200 dark:border-gray-600">
                <th className="py-2 px-2 font-medium text-ink-muted w-12">Qty</th>
                <th className="py-2 px-2 font-medium text-ink-muted">Description</th>
                <th className="py-2 px-2 font-medium text-ink-muted min-w-[10rem]">Receipt ID</th>
              </tr>
            </thead>
            <tbody>
              {toUpdate.map((item) => (
                <tr key={item.id} className="border-b border-brand-100 dark:border-gray-700 last:border-0">
                  <td className="py-2 px-2">{item.quantity ?? 1}</td>
                  <td className="py-2 px-2 text-ink">{item.description || '—'}</td>
                  <td className="py-2 px-2">
                    <input
                      type="text"
                      value={receiptIds[item.id] ?? ''}
                      onChange={(e) => setReceiptIds((prev) => ({ ...prev, [item.id]: e.target.value }))}
                      placeholder="Receipt ID (optional)"
                      className="w-full h-8 rounded border border-brand-200 dark:border-gray-600 px-2 py-1 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end gap-2 mt-4 pt-4 border-t border-brand-200 dark:border-gray-600">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => await onApply(receiptIds, date)}
            disabled={applying || !date.trim()}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function SubmitShipmentModal({
  group,
  onApply,
  onClose,
  applying,
}: {
  group: { key: string; label: string; trackingNumber: string | null; items: Item[] }
  onApply: (submissionId: string, date: string) => Promise<void>
  onClose: () => void
  applying: boolean
}) {
  const [submissionId, setSubmissionId] = useState('')
  const [date, setDate] = useState(() => toYyyyMmDd(new Date()))
  const itemCount = group.items.length
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-md w-full mx-4 border border-brand-200/80 dark:border-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-2">Mark shipment as Submitted</h3>
        <p className="text-sm text-ink-muted mb-4">
          {itemCount} item{itemCount !== 1 ? 's' : ''} in this shipment
          {group.trackingNumber && <span className="ml-1 font-mono text-ink">({group.trackingNumber})</span>}
        </p>
        <label htmlFor="submit-shipment-date" className="block text-sm font-medium text-ink mb-1">
          Date
        </label>
        <input
          id="submit-shipment-date"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="w-full rounded-lg border border-brand-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-sm text-ink mb-4"
        />
        <label className="block text-sm font-medium text-ink mb-2">Submission ID (optional)</label>
        <input
          type="text"
          value={submissionId}
          onChange={(e) => setSubmissionId(e.target.value)}
          placeholder="ID the buying group assigns to this submission"
          className="w-full h-10 rounded-lg border border-brand-200 dark:border-gray-600 px-3 py-2 text-sm bg-white dark:bg-gray-700 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500 mb-6"
        />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={async () => await onApply(submissionId, date)}
            disabled={applying || !date.trim()}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

function SplitItemModal({
  item,
  onConfirm,
  onClose,
}: {
  item: Item
  onConfirm: (keepQuantity: number) => void
  onClose: () => void
}) {
  const qty = item.quantity ?? 1
  const [keepQuantity, setKeepQuantity] = useState(1)
  const splitOff = Math.max(0, qty - keepQuantity)
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 max-w-md w-full mx-4 border border-brand-200/80 dark:border-gray-700"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-lg font-medium text-ink mb-2">Split for separate shipping</h3>
        <p className="text-sm text-ink-muted mb-4">
          Split {qty}× {item.description || 'Item'} into two lines so they can ship with different tracking numbers.
        </p>
        <div className="flex gap-4 items-center mb-6">
          <label className="flex items-center gap-2">
            <span className="text-sm text-ink-muted">Keep</span>
            <input
              type="number"
              min={1}
              max={Math.max(1, qty - 1)}
              value={keepQuantity}
              onChange={(e) => setKeepQuantity(Math.max(1, Math.min(qty - 1, parseInt(e.target.value, 10) || 1)))}
              className="w-16 rounded border border-brand-200 dark:border-gray-600 px-2 py-1.5 text-sm bg-white dark:bg-gray-700"
            />
            <span className="text-sm text-ink-muted">here</span>
          </label>
          <span className="text-ink-muted">→</span>
          <span className="text-sm text-ink-muted">Split off {splitOff} as new line</span>
        </div>
        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="px-3 py-1.5 border border-brand-300 dark:border-gray-600 rounded-lg text-sm text-ink hover:bg-brand-50 dark:hover:bg-gray-700"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm(keepQuantity)}
            disabled={splitOff < 1}
            className="px-3 py-1.5 bg-brand-600 text-white rounded-lg text-sm hover:bg-brand-700 disabled:opacity-50"
          >
            Split
          </button>
        </div>
      </div>
    </div>
  )
}
