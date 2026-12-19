import { test, expect } from './fixtures'

function session(receiptId: string) {
  return [{
    buying_group_id: 987654, buying_group_name: 'Refresh test group', unknown_receipts: [],
    matches: [{ item_id: 123, order_id: 123, description: 'Refresh headphones', quantity: 1,
      tracking_number: 'REFRESH-TRACK', price_sold: '20.00', expected_amount: '20.00',
      received_ext_total: '20.00', receipt_id: receiptId, scanned_at: '2026-10-21T12:00:00Z',
      selected: true, amount_discrepancy: false }],
  }]
}

test('diagnostics load independently on demand and retry without losing edits', async ({ app }) => {
  const parts: string[] = []
  const review = { ...session('SAVED')[0], rematched_at: '2026-12-19T12:00:00+00:00', unmatched_count: 1, has_raw_csv: true }
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [review] }))
  await app.route('**/api/buying-groups/receiving-review/987654/diagnostics?*', route => {
    const params = new URL(route.request().url()).searchParams
    expect(params.get('revision')).toBe(review.rematched_at)
    const part = params.get('part')!
    parts.push(part)
    if (part === 'unmatched') return route.fulfill({ json: [
      { item_id: 456, order_id: 42, description: 'Unmatched headphones', quantity: 1, tracking_numbers: ['TN-42'] },
    ] })
    if (parts.length === 2) return route.fulfill({ status: 503, json: { detail: 'Details unavailable' } })
    return route.fulfill({ json: 'Raw warehouse response' })
  })
  await app.goto('/receiving-review')
  const input = app.getByLabel('Receipt ID', { exact: true })
  await input.fill('UNSAVED')
  await app.getByRole('button', { name: 'Show unmatched items and API raw response' }).click()
  expect(parts).toEqual([])
  await app.getByRole('button', { name: 'Show unmatched items (1)' }).click()
  await expect(app.getByText(/Unmatched headphones/)).toBeVisible()
  expect(parts).toEqual(['unmatched'])
  await app.getByRole('button', { name: 'Show raw API response' }).click()
  await expect(app.getByRole('alert')).toContainText('Details unavailable')
  await app.getByRole('button', { name: 'Retry' }).click()
  await expect(app.getByText('Raw warehouse response')).toBeVisible()
  await expect(input).toHaveValue('UNSAVED')
  expect(parts).toEqual(['unmatched', 'raw', 'raw'])
})

test('Receiving tab shows a dot until the last match is applied', async ({ app }) => {
  let pending = true
  await app.route('**/api/buying-groups/receiving-review/has-pending', route => route.fulfill({ json: pending }))
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: session('SAVED') }))
  await app.route('**/api/items/bulk-update', route => route.fulfill({ json: { items: [] } }))
  await app.route('**/api/buying-groups/receiving-review/prune', route => {
    pending = false
    return route.fulfill({ json: { deleted: true } })
  })

  await app.goto('/')
  const receivingTab = app.getByRole('link', { name: 'Receiving', exact: true })
  const dot = receivingTab.locator('[aria-hidden="true"]')
  await expect(receivingTab).toHaveAccessibleDescription('Pending matches to approve')
  await expect(dot).toBeVisible()
  await receivingTab.click()

  const desktopViewport = app.viewportSize()!
  await app.setViewportSize({ width: 390, height: 844 })
  await app.getByRole('button', { name: 'Open navigation menu' }).click()
  await expect(receivingTab).toHaveAccessibleDescription('Pending matches to approve')
  await expect(dot).toBeVisible()
  await app.keyboard.press('Escape')
  await app.setViewportSize(desktopViewport)

  await app.getByRole('button', { name: 'Apply 1 selected', exact: true }).click()
  await expect(receivingTab).toHaveAccessibleDescription('')
  await expect(dot).toHaveCount(0)
})

test('Receiving reloads on navigation and deduplicates tab-return events', async ({ app }) => {
  let receipt = 'FIRST'
  let requests = 0
  await app.route('**/api/buying-groups/receiving-review', route => {
    requests++
    return route.fulfill({ json: session(receipt) })
  })
  await app.goto('/receiving-review')
  await expect(app.getByLabel('Receipt ID', { exact: true })).toHaveValue('FIRST')
  receipt = 'SECOND'
  await app.goto('/')
  await app.getByRole('link', { name: 'Receiving', exact: true }).click()
  await expect(app.getByLabel('Receipt ID', { exact: true })).toHaveValue('SECOND')
  const before = requests
  receipt = 'THIRD'
  await app.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(app.getByLabel('Receipt ID', { exact: true })).toHaveValue('THIRD')
  expect(requests).toBe(before + 1)
})

test('tab return preserves unsaved edits until explicit reload', async ({ app }) => {
  let receipt = 'FIRST'
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: session(receipt) }))
  await app.goto('/receiving-review')
  const input = app.getByLabel('Receipt ID', { exact: true })
  await expect(input).toHaveValue('FIRST')
  await input.fill('UNSAVED')
  receipt = 'SECOND'
  await app.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(app.getByText(/Reloading discards unsaved receiving edits/)).toBeVisible()
  await expect(input).toHaveValue('UNSAVED')
  await app.getByRole('button', { name: 'Reload current matches' }).click()
  await expect(input).toHaveValue('SECOND')
})

test('failed background refresh retains matches and allows retry', async ({ app }) => {
  let fail = false
  await app.route('**/api/buying-groups/receiving-review', route => fail
    ? route.fulfill({ status: 500, json: { detail: 'Refresh unavailable' } })
    : route.fulfill({ json: session('SAVED') }))
  await app.goto('/receiving-review')
  await expect(app.getByLabel('Receipt ID', { exact: true })).toHaveValue('SAVED')
  fail = true
  await app.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(app.getByText(/Could not refresh matches/)).toBeVisible()
  await expect(app.getByLabel('Receipt ID', { exact: true })).toHaveValue('SAVED')
  fail = false
  await app.getByRole('button', { name: 'Reload current matches' }).click()
  await expect(app.getByText(/Could not refresh matches/)).toHaveCount(0)
})

test('edits made during a background refresh survive its response', async ({ app }) => {
  let refreshing = false
  let started = false
  let release = () => {}
  const waiting = new Promise<void>(resolve => { release = resolve })
  await app.route('**/api/buying-groups/receiving-review', async route => {
    if (refreshing) { started = true; await waiting }
    await route.fulfill({ json: session(refreshing ? 'SECOND' : 'FIRST') })
  })
  await app.goto('/receiving-review')
  const input = app.getByLabel('Receipt ID', { exact: true })
  await expect(input).toHaveValue('FIRST')
  refreshing = true
  await app.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect.poll(() => started).toBe(true)
  await input.fill('NEW EDIT')
  release()
  await expect(app.getByText(/Reloading discards unsaved receiving edits/)).toBeVisible()
  await expect(input).toHaveValue('NEW EDIT')
})
