import { test, expect } from './fixtures'
import type { Item } from '../../src/api/types'

test('shows a waiting BuyingGroup.com check after reloading and links its completed review', async ({ app, data }) => {
  const groupName = data.name('buyinggroup-background')
  const group = await data.create('/buying-groups', {
    name: groupName, api_framework: 'buyinggroup', payment_sync_enabled: false,
  })
  const jobId = 'receiving-job'
  let starts = 0
  let finished = false
  await app.route(`**/api/buying-groups/${group.id}/check-receiving`, route => {
    starts += 1
    return route.fulfill({ json: { job_id: jobId } })
  })
  await app.route(`**/api/buying-groups/${group.id}/receiving-check-job`, route => route.fulfill({ json: starts ? {
    id: jobId, profile_id: 1, kind: 'buyinggroup_receiving', status: finished ? 'succeeded' : 'running',
    message: finished ? 'Receiving check complete.' : 'BuyingGroup.com is throttling requests. The check will resume automatically.',
    review_url: finished ? `/receiving-review?highlight=${group.id}` : null,
    progress: { completed_requests: 42, retry_at: new Date(Date.now() + 60000).toISOString() },
  } : null }))
  await app.goto('/settings/buying-groups')
  const row = app.getByRole('listitem').filter({ hasText: groupName })
  await row.getByRole('button', { name: 'Check receiving' }).click()
  await expect(row.getByText('42 requests completed')).toBeVisible()
  await app.reload()
  await expect(row.getByText(/the check will resume automatically/i)).toBeVisible()
  finished = true
  await expect(row.getByRole('link', { name: 'Open receiving review' })).toHaveAttribute('href', `/receiving-review?highlight=${group.id}`)
  expect(starts).toBe(1)
})

test('connects the BuyingGroup.com browser from Buying Groups', async ({ app, data }) => {
  const groupName = data.name('buyinggroup-browser')
  const group = await data.create('/buying-groups', {
    name: groupName, api_framework: 'buyinggroup', payment_sync_enabled: false,
  })
  const profileId = 999899
  const loginUrl = 'https://buyinggroup.com/login'
  await app.route(`**/api/buying-groups/${group.id}/browser-connection`, route => route.fulfill({
    json: { profile_id: route.request().method() === 'POST' ? profileId : null, status: 'logged_out', login_url: loginUrl },
  }))
  await app.route(`**/api/browser-profiles/${profileId}/login/start`, route =>
    route.fulfill({ json: { profile_id: profileId, login_url: loginUrl } }))
  await app.route(`**/api/browser-profiles/${profileId}/login/done`, route =>
    route.fulfill({ json: { id: profileId, status: 'ready' } }))
  await app.routeWebSocket(url => url.pathname === `/api/browser-profiles/${profileId}/live`, socket => {
    socket.onMessage(() => {})
    socket.send(JSON.stringify({ type: 'status', url: loginUrl }))
  })
  await app.goto('/settings/buying-groups')
  const row = app.getByRole('listitem').filter({ hasText: groupName })
  await row.getByRole('button', { name: 'Sign in with browser' }).click()
  await expect(app.getByLabel('Address bar')).toHaveValue(loginUrl)
  await app.getByRole('button', { name: 'Done', exact: true }).click()
  await expect(row.getByText('Browser connected', { exact: true })).toBeVisible()
  await expect(row.getByRole('button', { name: 'Check receiving' })).toBeEnabled()
})

test('Check receiving loads BuyingGroup.com returns and can mark an item Needs return', async ({ app, data }) => {
  const groupName = data.name('buyinggroup-returns')
  const group = await data.create('/buying-groups', {
    name: groupName, api_framework: 'buyinggroup', api_username: 'test', api_password: 'test',
    payment_sync_enabled: false,
  })
  const returned = { warehouse_id: 'buyinggroup:task-1', description: 'Headphones',
    tracking_numbers: ['BG-TRACK'], source_reference: 'R-901', source_status: 'Ready' }
  const session = { buying_group_id: group.id, buying_group_name: groupName, buyinggroup_returns: true,
    matches: [], damaged_items: [returned] }
  let checked = false
  await app.route(`**/api/buying-groups/${group.id}/check-receiving`, route => {
    checked = true
    return route.fulfill({ json: { review_path: `/receiving-review?highlight=${group.id}` } })
  })
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: checked ? [session] : [] }))
  await app.route('**/api/buying-groups/receiving-review/candidates?*', route => route.fulfill({ json: { total: 1, items: [{
    item_id: 7, order_id: 8, buying_group_id: group.id, store_order_number: 'BG-ORDER', receipt_id: 'R-901',
    quantity: 1, status: 'scanned', price_sold: '20.00', expected_amount: '20.00', tracking_numbers: ['BG-TRACK'],
  }] } }))
  await app.route('**/api/buying-groups/receiving-review/match-damage', route => {
    expect(route.request().postDataJSON()).toEqual({
      buying_group_id: group.id, warehouse_id: returned.warehouse_id, item_id: 7, expected_quantity: 1,
    })
    return route.fulfill({ json: { ...session, damaged_items: [] } })
  })
  await app.goto('/settings/buying-groups')
  await app.getByRole('listitem').filter({ hasText: groupName }).getByRole('button', { name: 'Check receiving' }).click()
  await app.getByRole('button', { name: 'Match return' }).click()
  const dialog = app.getByRole('dialog', { name: 'Match return' })
  await expect(dialog.getByText('Receipt match')).toBeVisible()
  await dialog.getByRole('radio', { name: /BG-ORDER/ }).check()
  await dialog.getByRole('button', { name: 'Mark Needs return' }).click()
  await expect(app.getByText('Unit marked Needs return.', { exact: true })).toBeVisible()
})

test('matches one damaged D&R unit from Receiving', async ({ app }) => {
  const tracking = 'DAMAGED-TRACKING'
  const damage = { warehouse_id: 'WH-DAMAGE-1', description: 'Headphones', tracking_numbers: [tracking] }
  const match = { item_id: 5, order_id: 10, description: 'Headphones', quantity: 2, original_quantity: 2,
    receipt_id: 'R-1, R-2', tracking_number: tracking, row_id: '5:received', selected: true }
  const session = { buying_group_id: 1, buying_group_name: 'Deal & Runner', matches: [match], damaged_items: [damage] }
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [session] }))
  await app.route('**/api/buying-groups/receiving-review/candidates?*', route => {
    expect(new URL(route.request().url()).searchParams.get('damaged_warehouse_id')).toBe(damage.warehouse_id)
    return route.fulfill({ json: { total: 1, items: [{
      item_id: 5, order_id: 10, buying_group_id: 1, store_order_number: 'ORDER-1', description: 'Headphones',
      quantity: 2, status: 'submitted', price_sold: '20.00', expected_amount: '40.00', tracking_numbers: [tracking],
    }] } })
  })
  await app.route('**/api/buying-groups/receiving-review/match-damage', route => {
    expect(route.request().postDataJSON()).toEqual({
      buying_group_id: 1, warehouse_id: damage.warehouse_id, item_id: 5, expected_quantity: 2,
    })
    return route.fulfill({ json: { ...session, damaged_items: [],
      matches: [{ ...match, quantity: 1, original_quantity: 1, receipt_id: 'R-1' }] } })
  })
  await app.goto('/receiving-review')
  await app.getByRole('button', { name: 'Match damaged item' }).click()
  const dialog = app.getByRole('dialog', { name: 'Match damaged item' })
  await expect(dialog.getByText('Tracking match', { exact: true })).toBeVisible()
  await dialog.getByRole('radio', { name: /ORDER-1/ }).check()
  await expect(dialog.getByText('One unit will be split off', { exact: false })).toBeVisible()
  await dialog.getByRole('button', { name: 'Mark Needs return' }).click()
  await expect(app.getByText('Damaged unit marked Needs return.')).toBeVisible()
  await expect(app.getByRole('button', { name: 'Match damaged item' })).toHaveCount(0)
  await expect(app.getByRole('textbox', { name: 'Receipt ID' })).toHaveValue('R-1')
})

test('links two unresolved receipts to one line using the lower payout', async ({ app }) => {
  const tracking = 'SHARED-TRACKING'
  const receipts = ['R-1', 'R-2'].map(id => ({
    receipt_key: id, receipt_id: id, tracking_number: tracking, quantity: 1,
    description: 'Headphones', received_ext_total: '19.00',
  }))
  const line = {
    item_id: 1, order_id: 1, buying_group_id: 1, store_order_number: 'ORDER-1',
    description: 'Headphones', quantity: 2, status: 'submitted', price_sold: '20.00',
    expected_amount: '40.00', tracking_numbers: [tracking],
  }
  const session = { buying_group_id: 1, buying_group_name: 'Deal & Runner' }
  await app.route('**/api/buying-groups/receiving-review', route =>
    route.fulfill({ json: [{ ...session, matches: [], unknown_receipts: receipts }] }))
  await app.route('**/api/buying-groups/receiving-review/candidates?*', route =>
    route.fulfill({ json: { total: 1, items: [line] } }))
  await app.route('**/api/buying-groups/receiving-review/link', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      receipt_keys: ['R-1', 'R-2'], item_ids: [1], receipt_tracking_number: tracking,
    })
    return route.fulfill({ json: { ...session, unknown_receipts: [], matches: [{
      ...line, tracking_number: tracking, receipt_tracking_number: tracking,
      receipt_id: 'R-1, R-2', received_ext_total: '38.00', amount_discrepancy: true,
      scanned_at: '2026-11-24', row_id: 'manual:combined:1', manual_receipt_key: 'combined',
    }] } })
  })
  await app.route('**/api/items/bulk-update', route => {
    expect(route.request().postDataJSON().updates).toMatchObject([{
      item_id: 1, receipt_id: 'R-1, R-2', price_sold: '19.00', receiving_row_id: 'manual:combined:1',
    }])
    return route.fulfill({ json: {} })
  })
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
  await app.goto('/receiving-review')
  await app.getByText('Unresolved receipt items (2 receipts)', { exact: true }).click()
  await app.getByRole('checkbox', { name: 'Select receipt R-1' }).check()
  await app.getByRole('checkbox', { name: 'Select receipt R-2' }).check()
  await app.getByRole('button', { name: 'Link selected receipts' }).click()
  const dialog = app.getByRole('dialog', { name: 'Link receipts to one order line' })
  await expect(dialog.getByText('2 receipts · 2 units · Received total $38.00')).toBeVisible()
  await dialog.getByRole('checkbox', { name: /2 × Headphones/ }).check()
  await dialog.getByRole('button', { name: 'Add to review' }).click()
  await app.getByRole('checkbox', { name: 'Use received' }).check()
  await app.getByRole('button', { name: 'Apply 1 selected' }).click()
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
})

for (const reloadBetweenBatches of [false, true]) {
  test(`receiving two items then the third preserves exactly three lines (reload: ${reloadBetweenBatches})`, async ({ app, data }) => {
    const store = await data.create('/stores', { name: data.name('batch-store') })
    const groupName = data.name('batch-group')
    const group = await data.create('/buying-groups', { name: groupName })
    const orderNumber = data.name('batch-order')
    const order = await data.create<{ id: number; items: Item[] }>('/orders', {
      store_id: store.id, buying_group_id: group.id, store_order_number: orderNumber,
      items: Array.from({ length: 3 }, (_, index) => ({
        description: `Batch iPad ${index + 1}`, quantity: 1, status: 'submitted',
        price_paid: '599.00', price_sold: '612.00',
      })),
    })
    const matches = order.items.map((item, index) => ({
      item_id: item.id, order_id: order.id, store_order_number: orderNumber,
      description: item.description, quantity: 1, tracking_number: `BATCH-TRACK-${index}`,
      price_sold: '612.00', expected_amount: '612.00', received_ext_total: '612.00',
      receipt_id: `BATCH-RECEIPT-${index}`, scanned_at: '2026-11-05T12:00:00Z',
      selected: true, amount_discrepancy: false,
    }))
    const prunedIds = new Set<number>()
    // Mock only the external warehouse queue; item updates use the real API.
    await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
      buying_group_id: group.id, buying_group_name: groupName,
      matches: matches.filter(match => !prunedIds.has(match.item_id)), unknown_receipts: [],
    }] }))
    await app.route('**/api/buying-groups/receiving-review/prune', async route => {
      for (const id of route.request().postDataJSON().item_ids) prunedIds.add(id)
      await route.fulfill({ json: { deleted: false } })
    })
    await app.goto('/receiving-review')
    await app.getByRole('checkbox', { name: 'Select item Batch iPad 3', exact: true }).uncheck()
    await app.getByRole('button', { name: 'Apply 2 selected', exact: true }).click()
    await expect.poll(() => data.get<{ items: Item[] }>(`/orders/${order.id}`).then(saved =>
      [...saved.items].sort((a, b) => a.id - b.id).map(item => item.status))).toEqual(['scanned', 'scanned', 'submitted'])
    if (reloadBetweenBatches) await app.reload()
    await app.getByRole('checkbox', { name: 'Select item Batch iPad 3', exact: true }).check()
    await app.getByRole('button', { name: 'Apply 1 selected', exact: true }).click()
    await expect(app.getByText('All listed rows were applied.')).toBeVisible()
    const saved = await data.get<{ items: Item[] }>(`/orders/${order.id}`)
    expect(saved.items).toHaveLength(3)
    expect([...saved.items].sort((a, b) => a.id - b.id).map(item => ({ id: item.id, description: item.description, status: item.status,
      quantity: item.quantity, receipt_id: item.receipt_id }))).toEqual(order.items.map((item, index) => ({
      id: item.id, description: item.description, status: 'scanned', quantity: 1,
      receipt_id: `BATCH-RECEIPT-${index}`,
    })))
    await app.goto(`/?q=${encodeURIComponent(orderNumber)}`)
    await expect(app.locator('input[placeholder="Description"]:visible')).toHaveCount(3)
    await app.reload()
    await expect(app.locator('input[placeholder="Description"]:visible')).toHaveCount(3)
  })
}

test('receipt search opens another-group order and refreshes after correction', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('cross-group-store') })
  const groupName = data.name('receipt-group')
  const group = await data.create('/buying-groups', { name: groupName })
  const wrongName = data.name('wrong-group')
  const wrong = await data.create('/buying-groups', { name: wrongName })
  const orderNumber = data.name('cross-group-order')
  const order = await data.create<{ id: number; items: Item[] }>('/orders', {
    store_id: store.id, buying_group_id: group.id, store_order_number: orderNumber,
    items: [{ description: 'Cross-group headphones', quantity: 1, status: 'submitted', price_sold: '20.00' }],
  })
  const item = order.items[0]
  const misassigned = await data.request.patch(`/api/orders/${order.id}`, {
    headers: data.headers, data: { buying_group_id: wrong.id },
  })
  expect(misassigned.ok()).toBeTruthy()
  const tracking = data.name('cross-group-tracking')
  await data.create('/shipments', { tracking_number: tracking, item_ids: [item.id] })
  const receipt = { receipt_key: 'cross-group', receipt_id: 'CROSS-GROUP', tracking_number: tracking, quantity: 1 }
  let staged = false
  const match = { item_id: item.id, order_id: order.id, description: item.description, quantity: 1,
    tracking_number: tracking, receipt_tracking_number: tracking, receipt_id: receipt.receipt_id,
    price_sold: '20.00', expected_amount: '20.00', received_ext_total: '20.00',
    update_receipt_only: true, selected: true, row_id: 'manual:cross-group', manual_receipt_key: receipt.receipt_key }
  const session = () => ({ buying_group_id: group.id, buying_group_name: groupName,
    matches: staged ? [match] : [], unknown_receipts: staged ? [] : [receipt] })
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [session()] }))
  // The warehouse queue is isolated; candidate searches and order correction use the real API.
  // Supply tracking suggestions for this mocked queue (real queue lookup is covered in backend tests).
  await app.route('**/api/buying-groups/receiving-review/candidates?*', async route => {
    const response = await route.fetch()
    const result = await response.json()
    const current = await data.get<{ buying_group_id: number }>(`/orders/${order.id}`)
    result.suggestions = current.buying_group_id === group.id ? [] : [{
      ...match, buying_group_id: wrong.id, buying_group_name: wrongName,
      store_order_number: orderNumber, payment_linked: true, tracking_numbers: [tracking],
    }]
    await route.fulfill({ json: result })
  })
  await app.route('**/api/buying-groups/receiving-review/link', route => {
    expect(route.request().postDataJSON().item_ids).toEqual([item.id])
    staged = true
    return route.fulfill({ json: session() })
  })
  await app.route('**/api/items/bulk-update', async route => {
    const body = route.request().postDataJSON()
    const updates = body.updates.map(({ receiving_group_id: _group, receiving_row_id: _row, ...fields }: Record<string, unknown>) => fields)
    const response = await data.request.post('/api/items/bulk-update', { headers: data.headers, data: { updates } })
    expect(response.ok()).toBeTruthy()
    await route.fulfill({ response })
  })
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
  await app.goto('/receiving-review')
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await app.getByRole('button', { name: 'Link to order item' }).click()
  const dialog = app.getByRole('dialog', { name: 'Link receipt to order items', exact: true })
  const suggestions = dialog.getByRole('complementary', { name: 'Possible matches in other groups' })
  await expect(suggestions).toContainText(wrongName)
  await dialog.getByLabel('Search order number, description, or receipt ID').fill(orderNumber)
  await expect(dialog.getByText('0 order lines in this buying group')).toBeVisible()
  await expect(suggestions).toBeVisible()
  await dialog.getByRole('checkbox', { name: 'Search all buying groups', exact: true }).check()
  const candidate = dialog.getByRole('checkbox', { name: /Cross-group headphones/ })
  await expect(candidate).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Add to review', exact: true })).toBeDisabled()
  const popupPromise = app.waitForEvent('popup')
  await suggestions.getByRole('link', { name: 'Open order to correct group' }).click()
  const orderPage = await popupPromise
  await expect(orderPage).toHaveURL(new RegExp(`order_id=${order.id}$`))
  const groupInput = orderPage.getByPlaceholder('Buying group…', { exact: true })
  await expect(groupInput).toHaveValue(wrongName)
  await groupInput.fill(groupName)
  const saved = orderPage.waitForResponse(r => r.url().endsWith(`/api/orders/${order.id}`) && r.request().method() === 'PATCH')
  await orderPage.getByRole('option', { name: groupName, exact: true }).click()
  expect((await saved).ok()).toBeTruthy()
  await orderPage.close()
  await dialog.getByRole('button', { name: 'Refresh order lines' }).click()
  await expect(suggestions).toHaveCount(0)
  await expect(candidate).toBeEnabled()
  await candidate.check()
  await dialog.getByRole('button', { name: 'Refresh order lines' }).click()
  await expect(candidate).not.toBeChecked()
  await candidate.check()
  await dialog.getByRole('button', { name: 'Add to review', exact: true }).click()
  await app.getByRole('button', { name: 'Apply 1 selected' }).click()
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
  expect(await data.get<Item>(`/items/${item.id}`)).toMatchObject({ status: 'submitted', receipt_id: receipt.receipt_id })
})

test('partial BG receipt stores UPC on received unit and splits missing unit for review', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('bg-upc-store') })
  const groupName = data.name('bg-upc-group')
  const group = await data.create('/buying-groups', { name: groupName })
  const order = await data.create<{ id: number; items: Item[] }>('/orders', {
    store_id: store.id, buying_group_id: group.id,
    items: [{ description: 'HP laptop', quantity: 2, status: 'submitted', price_sold: '199.00' }],
  })
  const item = order.items[0]
  const tracking = data.name('bg-upc-tracking')
  const shipment = await data.create('/shipments', { tracking_number: tracking, item_ids: [item.id] })
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
    buying_group_id: group.id, buying_group_name: groupName,
    matches: [
      { item_id: item.id, order_id: order.id, description: 'HP laptop', quantity: 1,
        tracking_number: tracking, price_sold: '199.00', expected_amount: '199.00',
        received_ext_total: '199.00', reward: '6.00', receipt_id: 'BG-PARTIAL',
        receipt_upc: '199764359179', split_keep_quantity: 1, original_quantity: 2,
        match_kind: 'received', row_id: 'received', selected: true, amount_discrepancy: false,
        scanned_at: '2026-10-21T12:00:00Z' },
      { item_id: item.id, order_id: order.id, description: 'HP laptop', quantity: 1,
        tracking_number: tracking, price_sold: '199.00', expected_amount: '199.00',
        received_qty: 0, match_kind: 'not_received', row_id: 'missing', selected: false },
    ],
    unknown_receipts: [{ receipt_key: 'task', receipt_id: 'BG-PARTIAL', tracking_number: tracking,
      description: 'Task', receipt_upc: '987654321098', quantity: 1, received_status: 'Not confirmed', linkable: false }],
  }] }))
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
  await app.goto('/receiving-review')
  await expect(app.getByText('Receipt UPC: 199764359179')).toBeVisible()
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await expect(app.getByRole('button', { name: 'Link to order item' })).toBeDisabled()
  await app.getByRole('button', { name: 'Apply 1 selected' }).click()
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
  const saved = await data.get<{ items: Item[] }>(`/orders/${order.id}`)
  expect(saved.items).toHaveLength(2)
  expect(saved.items.find(i => i.id === item.id)).toMatchObject({
    quantity: 1, status: 'scanned', price_sold: '199.00', receipt_id: 'BG-PARTIAL',
    receipt_upc: '199764359179', reward: '6.00',
  })
  const missing = saved.items.find(i => i.id !== item.id)!
  expect(missing).toMatchObject({ quantity: 1, status: 'needs_review', receipt_id: null, receipt_upc: null, reward: null })
  const linked = await data.get<{ shipment_items: Array<{ item_id: number }> }>(`/shipments/${shipment.id}`)
  expect(linked.shipment_items.map(link => link.item_id).sort()).toEqual(saved.items.map(i => i.id).sort())
})

test('applying the higher Dell payout first preserves the other receipt on the same tracking', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('dnr-store') })
  const groupName = data.name('dnr-group')
  const group = await data.create('/buying-groups', { name: groupName })
  const order = await data.create<{ id: number; items: Item[] }>('/orders', {
    store_id: store.id, buying_group_id: group.id,
    items: [{ description: 'Dell laptop', quantity: 3, status: 'shipped', price_sold: '387.99' }],
  })
  const item = order.items[0]
  const tracking = data.name('dnr-tracking')
  await data.create('/shipments', { tracking_number: tracking, item_ids: [item.id] })
  const common = {
    item_id: item.id, order_id: order.id, description: item.description,
    tracking_number: tracking, price_sold: '387.99', original_quantity: 3,
    match_kind: 'received', selected: true, scanned_at: '2026-11-24T12:00:00Z',
  }
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
    buying_group_id: group.id, buying_group_name: groupName, unknown_receipts: [],
    matches: [
      { ...common, quantity: 1, split_keep_quantity: 1, row_id: 'original-payout',
        receipt_id: 'R1', expected_amount: '387.99', received_ext_total: '387.99', amount_discrepancy: false },
      { ...common, quantity: 2, row_id: 'higher-payout', receipt_id: 'R2, R3',
        expected_amount: '775.98', received_ext_total: '822.12', amount_discrepancy: true },
    ],
  }] }))
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
  await app.goto('/receiving-review')
  const original = app.getByRole('checkbox', { name: 'Select item Dell laptop', exact: true }).first()
  await original.uncheck()
  await app.getByLabel('Use received', { exact: true }).check()
  await app.getByRole('button', { name: 'Apply 1 selected', exact: true }).click()
  await expect.poll(() => data.get<{ items: Item[] }>(`/orders/${order.id}`).then(saved =>
    saved.items.find(i => i.id === item.id))).toMatchObject({
    quantity: 2, status: 'scanned', receipt_id: 'R2, R3', price_sold: '411.06',
  })
  await original.check()
  await app.getByRole('button', { name: 'Apply 1 selected', exact: true }).click()
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
  const saved = await data.get<{ items: Item[] }>(`/orders/${order.id}`)
  expect(saved.items).toHaveLength(2)
  expect(saved.items.find(i => i.id !== item.id)).toMatchObject({
    quantity: 1, status: 'scanned', receipt_id: 'R1', price_sold: '387.99',
    receipt_tracking_number: tracking,
  })
})

test('applying receiving review separates a tracking reward included in an existing scan price', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('bonus-price-store') })
  const group = await data.create('/buying-groups', { name: data.name('bonus-price-group') })
  const order = await data.create<{ id: number; items: Item[] }>('/orders', {
    store_id: store.id, buying_group_id: group.id,
    items: [{ description: 'Tracking reward headphones', quantity: 2, status: 'scanned',
      scanned_at: '2026-10-15T12:00:00Z', receipt_id: 'BONUS-RECEIPT', price_sold: '20.05' }],
  })
  const item = order.items[0]
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
    buying_group_id: group.id, buying_group_name: data.name('bonus-price-group'), unknown_receipts: [],
    matches: [{ item_id: item.id, order_id: order.id, description: item.description, quantity: 2,
      tracking_number: 'BONUS-TRACK', price_sold: '20.05', expected_amount: '40.10',
      received_ext_total: '40.00', reward: '0.10', receipt_id: 'BONUS-RECEIPT',
      tracking_reward_adjusted_price: '20.00', scanned_at: null,
      saved_scanned_at: '2026-10-15T00:00:00Z', update_receipt_only: true,
      selected: true, amount_discrepancy: true }],
  }] }))
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
  const before = await data.get<Item>(`/items/${item.id}`)
  await app.goto('/receiving-review')
  await expect(app.getByText('Separate tracking reward from payout')).toBeVisible()
  await expect(app.getByLabel('Scan date')).toHaveValue('2026-10-15')
  const posted = app.waitForRequest('**/api/items/bulk-update')
  await app.getByRole('button', { name: 'Apply 1 selected', exact: true }).click()
  expect((await posted).postDataJSON().updates[0]).not.toHaveProperty('scanned_at')
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
  expect(await data.get<Item>(`/items/${item.id}`)).toMatchObject({
    price_sold: '20.00', reward: '0.10', status: 'scanned',
    scanned_at: before.scanned_at, receipt_id: before.receipt_id, quantity: 2,
  })
})

test('UPC-only review shows the saved scan date, confirmed payout and tracking reward', async ({ app }) => {
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
    buying_group_id: 1, buying_group_name: 'BuyingGroup.com', unknown_receipts: [],
    matches: [{ item_id: 1, order_id: 1, description: 'ASUS Vivobook', quantity: 5,
      tracking_number: 'ASUS-TRACK', price_sold: '300.00', expected_amount: '1500.00',
      received_ext_total: '1500.00', confirmed_reward: '0.05', receipt_id: 'ASUS-RECEIPT',
      receipt_upc: '199291148536', scanned_at: null,
      saved_scanned_at: '2026-10-12T00:00:00Z', update_receipt_only: true,
      selected: true, amount_discrepancy: false }],
  }] }))
  await app.goto('/receiving-review')
  const row = app.getByRole('row').filter({ hasText: 'ASUS Vivobook' })
  await expect(row.getByRole('cell', { name: '$1500.00', exact: true })).toHaveCount(2)
  await expect(row.getByRole('cell', { name: '$0.05', exact: true })).toBeVisible()
  await expect(row.getByLabel('Scan date')).toHaveValue('2026-10-12')
})

test('received reward is saved separately from unit payout', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('reward-store') })
  const group = await data.create('/buying-groups', { name: data.name('reward-group') })
  const orderNumber = data.name('reward-order')
  const order = await data.create<{ id: number; items: Item[] }>('/orders', {
    store_id: store.id, buying_group_id: group.id, store_order_number: orderNumber,
    items: [{ description: 'Reward headphones', quantity: 2, status: 'submitted', price_sold: '20.00' }],
  })
  const item = order.items[0]
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
    buying_group_id: group.id, buying_group_name: data.name('reward-group'), unknown_receipts: [],
    matches: [{ item_id: item.id, order_id: order.id, description: item.description, quantity: 2,
      tracking_number: 'REWARD-TRACK', price_sold: '20.00', expected_amount: '40.00',
      received_ext_total: '40.00', reward: '0.05', receipt_id: 'REWARD-RECEIPT',
      scanned_at: '2026-10-15T12:00:00Z', selected: true, amount_discrepancy: false }],
  }] }))
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
  await app.goto('/receiving-review')
  await expect(app.getByRole('columnheader', { name: 'Reward', exact: true })).toBeVisible()
  await expect(app.getByRole('cell', { name: '$0.05', exact: true })).toBeVisible()
  await app.getByRole('button', { name: 'Apply 1 selected' }).click()
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
  expect(await data.get<Item>(`/items/${item.id}`)).toMatchObject({ reward: '0.05', price_sold: '20.00', status: 'scanned' })
  await app.goto(`/?q=${encodeURIComponent(orderNumber)}`)
  await expect(app.getByRole('columnheader', { name: 'Reward', exact: true })).toHaveCount(0)
  await expect(app.getByLabel('Payout price')).toHaveValue('20.00')
  await app.reload()
  await expect(app.getByLabel('Payout price')).toHaveValue('20.00')
  expect(await data.get<Item>(`/items/${item.id}`)).toMatchObject({ reward: '0.05', price_sold: '20.00' })
})

test('receipt candidates only hide lines with receipts and show dates and expected payouts', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('matching-store') })
  const group = await data.create('/buying-groups', { name: data.name('matching-group') })
  await data.create('/orders', {
    store_id: store.id, buying_group_id: group.id, store_order_number: data.name('matching-order'),
    purchase_date: '2026-10-01T12:00:00Z',
    items: [
      { description: 'Unreceived headphones', quantity: 2, status: 'submitted', price_sold: '12.34',
        submitted_at: '2026-10-03T12:00:00Z' },
      { description: 'Received headphones', quantity: 2, status: 'scanned', price_sold: '23.45',
        submitted_at: '2026-10-04T12:00:00Z', scanned_at: '2026-10-05T12:00:00Z', receipt_id: 'EXISTING' },
      { description: 'Scanned without receipt', quantity: 1, status: 'scanned', price_sold: '10.00',
        scanned_at: '2026-10-06T12:00:00Z' },
    ],
  })
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
    buying_group_id: group.id, buying_group_name: data.name('matching-group'), matches: [],
    unknown_receipts: [{ receipt_key: 'dates-payout', receipt_id: 'DATES', tracking_number: 'UNKNOWN', quantity: 2 }],
  }] }))
  await app.goto('/receiving-review')
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await app.getByRole('button', { name: 'Link to order item' }).click()
  const dialog = app.getByRole('dialog', { name: 'Link receipt to order items', exact: true })
  const showReceived = dialog.getByRole('checkbox', { name: 'Show lines with receipts', exact: true })
  await expect(showReceived).not.toBeChecked()
  await expect(dialog.getByText('2 order lines in this buying group')).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: /Scanned without receipt/ })).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: /Received headphones/ })).toHaveCount(0)
  await expect(dialog.getByText('Expected payout: $24.68 total · $12.34 per unit')).toBeVisible()
  await expect(dialog.getByText('Purchased: 2026-10-01 · Submitted: 2026-10-03 · Received: —')).toBeVisible()
  await showReceived.check()
  await expect(dialog.getByText('3 order lines in this buying group')).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: /Received headphones/ })).toBeVisible()
  await expect(dialog.getByText('Expected payout: $46.90 total · $23.45 per unit')).toBeVisible()
  await expect(dialog.getByText('Purchased: 2026-10-01 · Submitted: 2026-10-04 · Received: 2026-10-05')).toBeVisible()
  await showReceived.uncheck()
  await expect(dialog.getByText('2 order lines in this buying group')).toBeVisible()
  await expect(dialog.getByRole('checkbox', { name: /Received headphones/ })).toHaveCount(0)
})

test('unknown receipt selects whole items across searches and pages up to its total', async ({ app }) => {
  const receipt = { receipt_key: 'multi', receipt_id: 'MULTI', tracking_number: 'UNKNOWN', quantity: 3 }
  const candidates = [2, 1, 4].map((quantity, index) => ({
    item_id: 800 + index, order_id: 900 + index, store_order_number: `ORDER-${index}`,
    buying_group_id: 901, buying_group_name: 'Multiple orders',
    description: `Headphones ${index}`, quantity, status: 'submitted', receipt_id: null,
    receipt_tracking_number: null, tracking_numbers: [], payment_linked: false, store: 'Test store',
  }))
  const matches = candidates.slice(0, 2).map(item => ({
    ...item, tracking_number: receipt.tracking_number, receipt_tracking_number: receipt.tracking_number,
    receipt_id: receipt.receipt_id, row_id: `manual:multi:${item.item_id}`, manual_receipt_key: 'multi',
    received_ext_total: String(item.quantity * 25), expected_amount: String(item.quantity * 20),
  }))
  let staged = false
  const session = () => ({ buying_group_id: 901, buying_group_name: 'Multiple orders',
    matches: staged ? matches : [], unknown_receipts: staged ? [] : [receipt] })
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [session()] }))
  await app.route('**/api/buying-groups/receiving-review/candidates?*', route => {
    const params = new URL(route.request().url()).searchParams
    const items = params.get('q') ? [candidates[1]] : params.get('page') === '2' ? [candidates[1]] : [candidates[0], candidates[2]]
    return route.fulfill({ json: { items, total: params.get('q') ? 1 : 26 } })
  })
  await app.route('**/api/buying-groups/receiving-review/link', route => {
    expect(route.request().postDataJSON().item_ids.sort()).toEqual([800, 801])
    expect(route.request().postDataJSON().split_quantity).toBeUndefined()
    staged = true
    return route.fulfill({ json: session() })
  })
  await app.route('**/api/buying-groups/receiving-review/unlink', route => {
    expect(route.request().postDataJSON().receipt_key).toBe('multi')
    staged = false
    return route.fulfill({ json: session() })
  })
  await app.goto('/receiving-review')
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await app.getByRole('button', { name: 'Link to order item' }).click()
  const dialog = app.getByRole('dialog', { name: 'Link receipt to order items', exact: true })
  const add = dialog.getByRole('button', { name: 'Add to review', exact: true })
  const candidateCheckboxes = dialog.getByRole('checkbox', { name: /ORDER-/ })
  await expect(candidateCheckboxes.nth(1)).toBeDisabled()
  await candidateCheckboxes.first().check()
  await expect(add).toBeDisabled()
  await dialog.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(candidateCheckboxes).toHaveCount(1)
  await candidateCheckboxes.check()
  await expect(dialog.getByText('Selected 3 of 3 units across 2 order items.')).toBeVisible()
  await expect(add).toBeEnabled()
  await dialog.getByLabel('Search order number, description, or receipt ID').fill('Headphones 1')
  await expect(candidateCheckboxes).toBeChecked()
  await expect(add).toBeEnabled()
  await dialog.getByRole('button', { name: 'Remove Headphones 0', exact: true }).click()
  await expect(add).toBeDisabled()
  await dialog.getByLabel('Search order number, description, or receipt ID').fill('')
  await dialog.getByRole('checkbox', { name: /ORDER-0/ }).check()
  await add.click()
  const selections = app.getByRole('checkbox', { name: /Select item Headphones/ })
  await expect(selections).toHaveCount(2)
  await selections.first().uncheck()
  await expect(selections.nth(1)).not.toBeChecked()
  await selections.first().check()
  await expect(selections.nth(1)).toBeChecked()
  await app.getByRole('button', { name: 'Unlink', exact: true }).first().click()
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await expect(app.getByRole('button', { name: 'Link to order item' })).toBeVisible()
  await expect(selections).toHaveCount(0)
})

test('unknown receipts are visible within each buying group, including groups with no matches', async ({ app }) => {
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({
    json: [
      {
        buying_group_id: 901, buying_group_name: 'Warehouse Alpha', matches: [],
        unknown_receipts: [{
          receipt_id: 'receipt-alpha', tracking_number: 'UNKNOWN-ALPHA',
          tracking_numbers: ['UNKNOWN-ALPHA', 'ALTERNATE-ALPHA'],
          bg_order_id: 'group-order-alpha', description: 'Wireless headphones', quantity: 2,
          received_price: '25.00', received_ext_total: '50.00', reward: '7.25', received_status: 'Received',
          created_dt: '2026-10-15', scanned_at: '2026-10-15T12:00:00Z',
          delivery: 'Main warehouse', note: 'Box needs review',
          receipt_key: 'alpha', has_source_data: true,
        }],
      },
      {
        buying_group_id: 902, buying_group_name: 'Warehouse Beta', matches: [],
        unknown_receipts: [{ tracking_number: 'UNKNOWN-BETA', receipt_id: 'receipt-beta' }],
      },
    ],
  }))
  let detailsRequests = 0
  await app.route('**/api/buying-groups/receiving-review/901/diagnostics?*', route => {
    detailsRequests++
    expect(new URL(route.request().url()).searchParams.get('key')).toBe('alpha')
    return route.fulfill({ json: { sku: 'HEADPHONE-SKU', warehouse_item_id: 'warehouse-123' } })
  })
  await app.goto('/receiving-review')
  const alpha = app.locator('section').filter({ hasText: 'Warehouse Alpha' })
  const beta = app.locator('section').filter({ hasText: 'Warehouse Beta' })
  await alpha.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await beta.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  for (const text of ['UNKNOWN-ALPHA', 'ALTERNATE-ALPHA', 'Wireless headphones', '$25.00', '$50.00', '$7.25',
    'receipt-alpha', 'group-order-alpha', 'Received', '2026-10-15T12:00:00Z', 'Main warehouse', 'Box needs review']) {
    await expect(alpha.getByText(text, { exact: false }).first()).toBeVisible()
  }
  await expect(alpha.getByText('UNKNOWN-BETA', { exact: true })).toHaveCount(0)
  await expect(beta.getByText('UNKNOWN-BETA', { exact: true })).toBeVisible()
  expect(detailsRequests).toBe(0)
  await alpha.getByText('All receipt details', { exact: true }).click()
  await expect(alpha.locator('pre')).toContainText('HEADPHONE-SKU')
  expect(detailsRequests).toBe(1)
  await expect(alpha.locator('pre')).toContainText('warehouse-123')
  await expect(app.getByRole('button', { name: /Apply \d+ selected/ })).toHaveCount(0)
  await app.reload()
  await alpha.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await beta.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await expect(alpha.getByText('UNKNOWN-ALPHA', { exact: true })).toBeVisible()
  await expect(beta.getByText('UNKNOWN-BETA', { exact: true })).toBeVisible()
})

test('manual receipt review requires a manual split, then supports unlink and apply', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('receipt-store') })
  const group = await data.create('/buying-groups', { name: data.name('receipt-group') })
  const orderNumber = data.name('receipt-order')
  const order = await data.create<{ id: number; items: Item[] }>('/orders', {
    store_id: store.id, buying_group_id: group.id, store_order_number: orderNumber,
    items: [{ description: 'Receipt test headphones', quantity: 3, status: 'submitted', price_sold: '20.00' }],
  })
  const item = order.items[0]
  const originalTracking = data.name('original-tracking')
  const shipment = await data.create('/shipments', { tracking_number: originalTracking, item_ids: [item.id], notes: 'Original shipment notes' })
  const receipt = {
    receipt_key: 'test-receipt-key', receipt_id: 'TEST-RECEIPT', tracking_number: 'WRONG-SCAN',
    tracking_numbers: ['WRONG-SCAN', 'ALTERNATE-SCAN'], description: 'Warehouse headphones', quantity: 1,
    received_price: '25.00', received_ext_total: '25.00', scanned_at: '2026-10-15T12:00:00Z',
  }
  const match = {
    item_id: item.id, order_id: order.id, store_order_number: orderNumber, description: item.description,
    quantity: 1, tracking_number: 'WRONG-SCAN', receipt_tracking_number: 'WRONG-SCAN',
    price_sold: '20.00', expected_amount: '20.00', receipt_id: receipt.receipt_id,
    scanned_at: receipt.scanned_at, received_ext_total: '25.00', amount_discrepancy: true,
    selected: true, row_id: 'manual:test-receipt-key', manual_receipt_key: receipt.receipt_key,
  }
  let staged = false
  let applied = false
  const session = () => ({
    buying_group_id: group.id, buying_group_name: data.name('receipt-group'),
    matches: staged && !applied ? [match] : [], unknown_receipts: staged || applied ? [] : [receipt],
  })
  // Isolate the warehouse queue; exercise real item persistence and splitting.
  // Server queue validation, atomic application, and refresh behavior have backend coverage.
  await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: applied ? [] : [session()] }))
  await app.route('**/api/buying-groups/receiving-review/candidates?*', async route => {
    const search = new URL(route.request().url()).searchParams.get('q') || ''
    const current = await data.get<Item>(`/items/${item.id}`)
    const items = orderNumber.includes(search) ? [{
      item_id: item.id, order_id: order.id, store_order_number: orderNumber, store: 'Receipt store',
      buying_group_id: group.id, buying_group_name: 'Receipt group',
      description: current.description, quantity: current.quantity, status: current.status,
      receipt_id: null, receipt_tracking_number: null, payment_linked: false, tracking_numbers: [originalTracking],
    }] : []
    await route.fulfill({ json: { items, total: items.length, page: 1 } })
  })
  await app.route('**/api/buying-groups/receiving-review/link', async route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ buying_group_id: group.id, receipt_key: receipt.receipt_key,
      item_ids: [item.id], receipt_tracking_number: 'WRONG-SCAN' })
    expect(body.split_quantity).toBeUndefined()
    staged = true
    await route.fulfill({ json: session() })
  })
  await app.route('**/api/buying-groups/receiving-review/unlink', route => {
    staged = false
    return route.fulfill({ json: session() })
  })
  await app.route('**/api/items/bulk-update', async route => {
    const body = route.request().postDataJSON()
    expect(body.updates[0]).toMatchObject({ item_id: item.id, receipt_id: receipt.receipt_id,
      receipt_tracking_number: 'WRONG-SCAN', receiving_group_id: group.id, receiving_row_id: match.row_id })
    const updates = body.updates.map(({ receiving_group_id: _group, receiving_row_id: _row, ...fields }: Record<string, unknown>) => fields)
    const saved = await data.request.post('/api/items/bulk-update', { headers: data.headers, data: { updates } })
    expect(saved.ok()).toBeTruthy()
    applied = true
    await route.fulfill({ response: saved })
  })
  await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))

  await app.goto('/receiving-review')
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await app.getByRole('button', { name: 'Link to order item' }).click()
  const dialog = app.getByRole('dialog', { name: 'Link receipt to order items', exact: true })
  await dialog.getByLabel('Search order number, description, or receipt ID').fill(orderNumber)
  const candidateCheckbox = dialog.getByRole('checkbox', { name: /Receipt test headphones/ })
  await expect(candidateCheckbox).toBeDisabled()
  await expect(dialog.getByText('Exceeds the remaining receipt quantity.', { exact: false })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Add to review', exact: true })).toBeDisabled()
  expect((await data.get<Item>(`/items/${item.id}`)).quantity).toBe(3)
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  const split = await data.request.post(`/api/items/${item.id}/split`, {
    headers: data.headers, data: { keep_quantity: 1, copy_tracking: true },
  })
  expect(split.ok()).toBeTruthy()
  await app.getByRole('button', { name: 'Link to order item' }).click()
  await candidateCheckbox.check()
  await dialog.getByRole('button', { name: 'Add to review', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(app.getByText('Manually linked', { exact: false })).toBeVisible()
  expect((await data.get<Item>(`/items/${item.id}`)).receipt_id).toBeNull()
  await app.getByRole('button', { name: 'Unlink', exact: true }).click()
  await app.getByText('Unresolved receipt items (1 receipt)', { exact: true }).click()
  await app.getByRole('button', { name: 'Link to order item' }).click()
  await candidateCheckbox.check()
  await dialog.getByRole('button', { name: 'Add to review', exact: true }).click()
  await app.reload()
  await expect(app.getByText('Manually linked', { exact: false })).toBeVisible()
  await app.getByRole('button', { name: 'Apply 1 selected' }).click()
  await expect(app.getByText('All listed rows were applied.')).toBeVisible()
  const savedItem = await data.get<Item>(`/items/${item.id}`)
  expect(savedItem.receipt_id).toBe(receipt.receipt_id)
  expect(savedItem.receipt_tracking_number).toBe('WRONG-SCAN')
  const savedShipment = await data.get<{ tracking_number: string; notes: string }>(`/shipments/${shipment.id}`)
  expect(savedShipment).toMatchObject({ tracking_number: originalTracking, notes: 'Original shipment notes' })
  await app.goto(`/?q=${encodeURIComponent(orderNumber)}`)
  await expect(app.getByPlaceholder('Description').first()).toHaveValue('Receipt test headphones')
  await expect(app.getByLabel('Receipt ID', { exact: true })).toHaveCount(0)
  await expect(app.getByLabel('Receipt tracking number', { exact: true })).toHaveCount(0)
  expect(await data.get<Item>(`/items/${item.id}`)).toMatchObject({
    receipt_id: receipt.receipt_id,
    receipt_tracking_number: 'WRONG-SCAN',
  })
})

for (const provider of ['bfmr', 'usabg', 'dealandrunner', 'parsefile', 'gobuyme']) {
  test(`${provider} UPC-only receipt backfill preserves received item details`, async ({ app, data }) => {
    const store = await data.create('/stores', { name: data.name('upc-store') })
    const groupName = data.name(`${provider}-upc-group`)
    const group = await data.create('/buying-groups', { name: groupName, api_framework: provider })
    const order = await data.create<{ id: number; items: Item[] }>('/orders', {
      store_id: store.id, buying_group_id: group.id,
      items: [{ description: 'Received headphones', quantity: 2, status: 'scanned',
        receipt_id: 'UPC-RECEIPT', scanned_at: '2026-10-01T14:33:15Z',
        price_sold: '21.00', reward: '2.50' }],
    })
    const item = order.items[0]
    const before = await data.get<Item>(`/items/${item.id}`)
    await app.route('**/api/buying-groups/receiving-review', route => route.fulfill({ json: [{
      buying_group_id: group.id, buying_group_name: groupName, unknown_receipts: [],
      matches: [{ item_id: item.id, order_id: order.id, description: item.description, quantity: 2,
        tracking_number: 'UPC-TRACK', price_sold: '21.00', expected_amount: '42.00',
        receipt_id: 'UPC-RECEIPT', receipt_upc: '000012345678', scanned_at: null,
        received_ext_total: null, reward: null, update_receipt_only: true,
        selected: true, amount_discrepancy: false }],
    }] }))
    await app.route('**/api/buying-groups/receiving-review/prune', route => route.fulfill({ json: { deleted: true } }))
    await app.goto('/receiving-review')
    await expect(app.getByText('Receipt UPC: 000012345678')).toBeVisible()
    await app.getByRole('button', { name: 'Apply 1 selected' }).click()
    await expect(app.getByText('All listed rows were applied.')).toBeVisible()
    const after = await data.get<Item>(`/items/${item.id}`)
    expect(after).toMatchObject({ receipt_upc: '000012345678', receipt_id: before.receipt_id,
      quantity: before.quantity, status: before.status, price_sold: before.price_sold,
      reward: before.reward, scanned_at: before.scanned_at })
  })
}
