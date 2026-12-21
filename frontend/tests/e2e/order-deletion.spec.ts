import { test, expect } from './fixtures'

test('deleted lines disappear even if the filtered refresh fails', async ({ app, data }) => {
  const store = await data.create('/stores', { name: data.name('store') })
  const query = data.name('order')
  const order = await data.create('/orders', {
    store_id: store.id, store_order_number: query,
    items: [{ description: 'Remove' }, { description: 'Keep' }, { description: 'Hidden', status: 'shipped' }],
  })
  await app.goto(`/?q=${query}&per_page=25`)
  const card = app.getByRole('region', { name: `Order ${order.id}`, exact: true })
  const status = app.getByRole('button', { name: 'Filter by status' })
  await status.click()
  const filtered = app.waitForResponse(response => response.url().includes('/api/orders/paged?') &&
    new URL(response.url()).searchParams.getAll('status').join() === 'purchased')
  await app.getByRole('checkbox', { name: 'Purchased', exact: true }).check()
  const filteredUrl = (await filtered).url()
  await status.click()
  const descriptions = card.getByPlaceholder('Description', { exact: true })
  await expect(descriptions).toHaveCount(2)

  await app.route(filteredUrl, route => route.fulfill({ status: 503, json: { detail: 'Refresh failed' } }), { times: 1 })
  await card.getByRole('row').filter({ has: app.locator('input[value="Remove"]') })
    .getByRole('button', { name: 'Delete line item' }).click()
  const confirm = app.getByRole('dialog').getByRole('button', { name: 'Delete' })
  await confirm.click()
  await expect(descriptions).toHaveCount(1)
  await expect(descriptions).toHaveValue('Keep')
  const retry = app.waitForResponse(filteredUrl)
  await app.getByRole('button', { name: 'Retry' }).click()
  expect((await retry).ok()).toBeTruthy()
  await expect(descriptions).toHaveValue('Keep')

  await card.locator('thead').getByRole('checkbox').check()
  await card.locator('select').filter({ hasText: 'Delete items' }).selectOption('delete_items')
  const refreshed = app.waitForResponse(filteredUrl)
  await confirm.click()
  expect((await refreshed).ok()).toBeTruthy()
  await expect(card).toHaveCount(0)
  await expect(app.getByText('No line items match these filters.')).toBeVisible()
  await expect(app.getByLabel('Search orders')).toHaveValue(query)
  await expect(status).toContainText('Status (1)')
  await expect(app.getByLabel('Orders per page')).toHaveValue('25')
})
