import { test, expect } from './fixtures'
import type { Order, Shipment } from '../../src/api/types'

test('editing a filtered order keeps its items in sync with the displayed tracking', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('store') })
  const query = data.name('match')
  const order = await data.create<Order>('/orders', {
    store_id: store.id, items: [{ description: query }, { description: 'Other item' }],
  })
  const tracking = data.name('tracking')
  await data.create('/shipments', { tracking_number: tracking, item_ids: order.items.map(item => item.id) })
  await app.goto(`/?q=${query}`)
  const region = app.getByRole('region', { name: `Order ${order.id}`, exact: true })
  const number = region.getByLabel('Order number', { exact: true })
  await number.fill(data.name('edited'))
  const saved = app.waitForResponse(response => response.url().endsWith(`/api/orders/${order.id}`) &&
    response.request().method() === 'PATCH')
  await number.blur()
  expect((await saved).ok()).toBeTruthy()
  await expect(number).toBeEnabled()
  await expect(region.getByRole('textbox', { name: 'Description', exact: true })).toHaveValue(query)
  await expect(region.locator(`input[value="${tracking}"]:visible`)).toHaveCount(1)
})

test('editing tracking preserves shared shipments without fetching the shipment list', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('store') })
  const createOrder = (name: string) => data.create<Order>('/orders', {
    store_id: store.id, store_order_number: data.name(name),
    items: [{ description: name, quantity: 1 }],
  })
  const visible = await createOrder('visible')
  const hidden = await createOrder('hidden')
  const tracking = data.name('shared')
  const shipment = await data.create('/shipments', {
    tracking_number: tracking, item_ids: [visible.items[0].id, hidden.items[0].id],
  })
  const listRequests: string[] = []
  app.on('request', request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/shipments') {
      listRequests.push(request.url())
    }
  })
  await app.setViewportSize({ width: 390, height: 800 })
  await app.goto(`/?order_id=${visible.id}`)
  const input = app.getByPlaceholder('Tracking', { exact: true }).filter({ visible: true })
  await expect(input).toHaveValue(tracking)
  for (const value of ['', tracking, data.name('moved')]) {
    const refresh = app.waitForResponse(response => response.url().includes('/api/orders/paged?'))
    await input.fill(value)
    await input.blur()
    expect((await refresh).ok()).toBeTruthy()
    await expect(input).toBeEnabled()
    await expect(input).toHaveValue(value)
    const saved = await data.get<Shipment>(`/shipments/${shipment.id}`)
    expect(saved.shipment_items.map(link => link.item_id).sort()).toEqual(
      (value === tracking ? [visible.items[0].id, hidden.items[0].id] : [hidden.items[0].id]).sort()
    )
  }
  expect(listRequests).toEqual([])
})
