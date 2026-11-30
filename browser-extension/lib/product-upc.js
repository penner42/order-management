// Shared by extension workers, popups and automated browser imports.
;(function () {
  'use strict'

  const barcodeFields = ['upc', 'UPC', 'upcCode', 'upcNumber', 'gtin8', 'gtin12', 'gtin13', 'gtin14']
  const amazonProductPath = /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?=\/|$)/i
  const amazonOrigin = /^https:\/\/(?:www\.|business\.|smile\.)?amazon\.com$/
  const ambiguous = Symbol('ambiguous product barcode')

  function amazonUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return null
    try {
      const url = new URL(value, 'https://www.amazon.com')
      if (amazonOrigin.test(url.origin) && !url.username && !url.password) return url
    } catch { /* Invalid product URL. */ }
    return null
  }

  function amazonAsinFromUrl(value) {
    const url = amazonUrl(value)
    return url && amazonProductPath.exec(url.pathname)?.[1].toUpperCase()
  }

  function valid(value) {
    return typeof value === 'string' && /^(?:[0-9]{8}|[0-9]{12,14})$/.test(value.trim())
      ? value.trim() : null
  }

  function explicit(...records) {
    const values = new Set()
    for (const record of records) {
      for (const key of barcodeFields) {
        const value = valid(record?.[key])
        if (value) values.add(value)
      }
    }
    return values.size === 1 ? [...values][0] : null
  }

  function text(html) {
    return html.replace(/<[^>]*>/g, ' ').replace(/&(?:nbsp|#160);/g, ' ')
      .replace(/[\u200e\u200f\u202a-\u202e]/g, '').replace(/\s+/g, ' ').trim()
  }

  function attribute(tag, name) {
    return new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
      .exec(tag)?.slice(1).find(value => value !== undefined)
  }

  function amazonDetailUpcs(html, sku, values) {
    // Only the product detail sections can supply barcodes from labeled rows.
    const sections = [...html.matchAll(/<(table|ul)\b(?=[^>]*(?:\bid=["'](?:productDetails_[^"']*|detailBullets_feature_div)["']|\bclass=["'][^"']*\bprodDetTable\b[^"']*["']))[^>]*>([\s\S]*?)<\/\1\s*>/gi)]
    const bullets = /<div\b[^>]*\bid=["']detailBullets_feature_div["'][^>]*>([\s\S]*?)<\/ul\s*>/i.exec(html)
    if (bullets) sections.push([null, null, bullets[1]])
    const rows = sections.flatMap(section => [...section[2].matchAll(/<(tr|li)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)].map(row => text(row[2])))
    const asins = rows.map(row => /^ASIN\s*:?\s*([A-Z0-9]{10})\b/i.exec(row)?.[1].toUpperCase()).filter(Boolean)
    const canonicalAsins = []
    for (const [tag] of html.matchAll(/<(?:input|link)\b[^>]*>/gi)) {
      if (attribute(tag, 'id')?.toUpperCase() === 'ASIN') {
        const asin = attribute(tag, 'value')?.toUpperCase()
        if (/^[A-Z0-9]{10}$/.test(asin || '')) asins.push(asin)
      }
      if (attribute(tag, 'rel')?.toLowerCase() === 'canonical') {
        const asin = amazonAsinFromUrl(attribute(tag, 'href'))
        if (asin) canonicalAsins.push(asin)
      }
    }
    // Canonical URLs can point at the parent listing of a selected variation.
    if (!asins.length) asins.push(...canonicalAsins)
    if (asins.some(asin => asin !== sku)) return false
    if (asins.length) {
      for (const row of rows) {
        const match = /^(?:UPC(?:[- ]A)?(?:\s+(?:Code|Number))?|GTIN(?:[- ](?:8|12|13|14))?)\s*:?\s*([0-9][0-9\s]*)$/i.exec(row)
        if (!match) continue
        const parts = match[1].trim().split(/\s+/)
        if (parts.every(valid)) {
          for (const value of parts) values.add(value)
        } else {
          const value = valid(parts.join(''))
          if (value) values.add(value)
        }
      }
    }
    return true
  }

  function extractResult(html, sku, store) {
    if (typeof html !== 'string') return null
    const values = new Set()
    // Walmart's Next data and schema.org products carry explicit product identity.
    function visit(node) {
      if (!node || typeof node !== 'object') return
      const matches = store === 'amazon'
        ? amazonRecordMatches(node, sku)
        : String(node.usItemId || (node['@type'] === 'Product' && node.sku) || '') === sku
      if (matches) {
        for (const key of store === 'amazon' ? [...barcodeFields, 'gtin'] : barcodeFields) {
          const value = valid(node[key])
          if (value) values.add(value)
        }
      }
      for (const child of Object.values(node)) {
        if (child && typeof child === 'object') visit(child)
      }
    }
    const scripts = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi
    for (const script of html.matchAll(scripts)) {
      try { visit(JSON.parse(script[1])) } catch { /* Non-JSON scripts are irrelevant. */ }
    }
    if (store === 'amazon' && !amazonDetailUpcs(html.replace(scripts, ''), sku, values)) return null
    if (values.size < 2) return values.values().next().value || null
    if (store === 'amazon') {
      const codes = [...values].sort((a, b) => a.length - b.length)
      // A UPC-A can also appear as a zero-padded GTIN-13 or GTIN-14.
      if (codes[0].length >= 12 && codes.every(code => code.padStart(14, '0') === codes[0].padStart(14, '0'))) {
        return codes[0]
      }
    }
    return ambiguous
  }

  function extract(html, sku, store) {
    const result = extractResult(html, sku, store)
    return result === ambiguous ? null : result
  }

  function amazonRecordMatches(node, sku) {
    const isProduct = [node['@type']].flat().includes('Product')
    const asins = []
    if (typeof node.asin === 'string' && /^[A-Z0-9]{10}$/i.test(node.asin)) asins.push(node.asin.toUpperCase())
    if (isProduct) {
      asins.push(...[node.url, node['@id']].map(amazonAsinFromUrl).filter(Boolean))
      if (!asins.length && typeof node.sku === 'string') asins.push(node.sku.toUpperCase())
    }
    return asins.length > 0 && asins.every(asin => asin === sku)
  }

  async function fetchProductUpc(origin, paths, sku, store) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12000)
    try {
      for (const path of paths) {
        if (controller.signal.aborted) break
        try {
          const response = await fetch(origin + path, { credentials: 'include', signal: controller.signal })
          if (!response.ok || new URL(response.url).origin !== origin) continue
          // A redirect to a different ASIN can drop the purchased variation.
          const redirectedAsin = store === 'amazon' && amazonAsinFromUrl(response.url)
          if (redirectedAsin && redirectedAsin !== sku) continue
          const upc = extractResult(await response.text(), sku, store)
          if (upc === ambiguous) return null
          if (upc) return upc
        } catch { /* Try the next product URL if there is time left. */ }
      }
    } finally { clearTimeout(timer) }
    return null
  }

  async function enrich(orders, store, loadHtml) {
    const products = new Map()
    for (const order of orders) {
      const origin = store === 'amazon'
        ? (amazonUrl(globalThis.location?.origin)?.origin || amazonUrl(order.externalOrder?.url)?.origin ||
          'https://www.amazon.com')
        : 'https://www.walmart.com'
      for (const item of order.items || []) {
        let sku = String(item.externalSku || '')
        if (store === 'amazon') {
          sku = /^[A-Z0-9]{10}$/i.test(sku) ? sku.toUpperCase() : amazonAsinFromUrl(item.productUrl)
          if (sku) item.externalSku = sku
        }
        if (item.upc || !sku || (store === 'walmart' && !/^[0-9]{1,20}$/.test(sku))) continue
        const key = `${origin}/${sku}`
        if (!products.has(key)) products.set(key, { origin, sku, items: [] })
        products.get(key).items.push(item)
      }
    }
    const pending = [...products.values()]
    async function worker() {
      while (pending.length) {
        const { origin, sku, items } = pending.shift()
        const paths = store === 'amazon' ? [`/dp/${sku}`, `/gp/product/${sku}`] : [`/ip/${sku}`]
        try {
          const upc = loadHtml ? extract(await loadHtml(sku), sku, store)
            : await fetchProductUpc(origin, paths, sku, store)
          if (upc) for (const item of items) item.upc = upc
        } catch { /* Missing, blocked and discontinued products must not stop imports. */ }
      }
    }
    await Promise.all([worker(), worker()])
    return orders
  }

  globalThis.OrderManagerProductUpc = { valid, explicit, extract, enrich }
})()
