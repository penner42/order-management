/** Walmart delivery-from-store / Spark / internalized last-mile fulfillment types. */
const WALMART_STORE_DELIVERY_FULFILLMENT_TYPES = new Set([
  'sc_delivery',
  'dfs',
  'internalized_parcel',
  'store_delivery',
  'delivery_from_store',
])

function normalizeFulfillmentToken(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase().replace(/-/g, '_').replace(/\s+/g, '_')
}

// Older imports may hold the retailer's message instead of its status code.
export function walmartFulfillmentStatusLabel(
  value: string | null | undefined,
  tracking?: string | null,
  itemStatus?: string
): string | null {
  if (itemStatus === 'canceled') return 'Canceled'
  const status = normalizeFulfillmentToken(value).replace(/[^a-z0-9]+/g, '_')
  if (/^cancell?ed(_|$)/.test(status)) return 'Canceled'
  if (/^delayed(_|$)/.test(status)) {
    if (/^delayed_(preparing|processing)(_|$)/.test(status)) return 'Delayed (Preparing)'
    if (/^delayed_(on_the_way|shipped|in_transit|out_for_delivery)(_|$)/.test(status) || tracking?.trim()) {
      return 'Delayed (On the way)'
    }
    return 'Delayed'
  }
  if (/^(?:order_)?placed(?:_|$)/.test(status)) return 'Placed'
  if (/^(?:preparing|processing)(?:_|$)/.test(status)) return 'Preparing'
  if (/^(?:arrives|arriving|shipped|on_the_way|in_transit|out_for_delivery)(?:_|$)/.test(status)) return 'On the way'
  if (/^delivered(?:_|$)/.test(status)) return 'Delivered'
  return null
}

export function isWalmart555Tracking(trackingNumber: string | null | undefined): boolean {
  if (!trackingNumber) return false
  const compact = trackingNumber.replace(/[\s-]+/g, '')
  return compact.length === 20 && compact.startsWith('555') && /^\d+$/.test(compact)
}

export function isWalmartStoreDeliveryFulfillment(
  fulfillmentType: string | null | undefined
): boolean {
  const normalized = normalizeFulfillmentToken(fulfillmentType)
  if (!normalized) return false
  if (WALMART_STORE_DELIVERY_FULFILLMENT_TYPES.has(normalized)) return true
  return normalized.includes('store') && normalized.includes('deliver')
}

/**
 * Display tracking for Walmart imports: store-delivery / 555… trackers show as the order id.
 */
export function normalizeTrackingForDisplay(
  storeName: string,
  externalOrderId: string | undefined | null,
  trackingNumber: string | undefined | null,
  fulfillmentType?: string | null,
  status?: { rawStatusType?: string | null; normalizedStatus?: string | null; message?: string | null }
): string | null {
  const storeLower = (storeName || '').trim().toLowerCase()
  const orderId = externalOrderId?.trim() || ''
  const fulfillment = fulfillmentType || null
  const isStoreDelivery = isWalmartStoreDeliveryFulfillment(fulfillment)
  const is555 = isWalmart555Tracking(trackingNumber)

  if (storeLower === 'walmart' && orderId && (is555 || isStoreDelivery)) {
    const progress = normalizeFulfillmentToken(status?.rawStatusType || status?.normalizedStatus || status?.message)
    if (!['shipped', 'on_the_way', 'in_transit', 'out_for_delivery', 'delivered'].includes(progress)) {
      return null
    }
    return orderId
  }
  if (!trackingNumber) return null
  return trackingNumber
}
