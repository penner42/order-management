import { expect, test, type Page } from '@playwright/test'

async function mockOrders(page: Page) {
  const requests = { pages: [] as number[], accounts: [] as string[], links: [] as string[][], saves: 0 }
  const orders = Array.from({ length: 125 }, (_, index) => {
    const id = index + 1
    return {
      id, store_id: 1, store_account_id: 7, store_order_number: 'Number ' + id,
      status: 'imported', order_payments: [], purchase_date: '2026-12-20T00:00:00Z',
      items: [{ id, order_id: id, description: 'Item ' + id, quantity: 1,
        status: 'shipped', price_paid: '10.00', price_sold: '12.00' }],
    }
  })
  await page.addInitScript(() => localStorage.setItem('auth_token', 'mock'))
  await page.route('**/tracking/link', async route => {
    const numbers: string[] = route.request().postDataJSON().tracking_numbers
    requests.links.push(numbers)
    await route.fulfill({ json: { results: numbers.map(number => ({ carrier: 'Test', url: '/' + number })) } })
  })
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (path.endsWith('accounts')) requests.accounts.push(path)
    if (path === '/api/orders/paged') {
      const current = Number(url.searchParams.get('page'))
      const size = Number(url.searchParams.get('per_page'))
      requests.pages.push(current)
      const items = size ? orders.slice((current - 1) * size, current * size) : orders
      await route.fulfill({ json: {
        items, page: current, per_page: size, total: orders.length,
        pages: size ? Math.ceil(orders.length / size) : 1,
        shipments_by_item: Object.fromEntries(items.map(({ id }) => [id, { id, tracking_number: 'TN' + id }])),
      } })
      return
    }
    if (path === '/api/orders/1' && route.request().method() === 'PATCH') {
      requests.saves++
      Object.assign(orders[0], route.request().postDataJSON())
      await route.fulfill({ json: orders[0] })
      return
    }
    const data: Record<string, unknown> = {
      '/api/auth/me': { id: 1, role: 'user', username: 'mock' },
      '/api/stores': [{ id: 1, name: 'First' }, { id: 2, name: 'Second' }],
      '/api/store-accounts': [{ id: 7, store_id: 1, name: 'Test account' }],
      '/api/buying-groups/receiving-review/has-pending': false,
    }
    await route.fulfill({ json: data[path] ?? [] })
  })
  return requests
}

test('large order pages keep full totals, selections and focused drafts during scrolling', async ({ page }) => {
  const requests = await mockOrders(page)
  await page.goto('/?per_page=100')
  const first = page.getByRole('region', { name: 'Order 1', exact: true })
  await expect(first.locator('input[value="First (Test account)"]')).toBeVisible()
  await expect(page.getByText('Copy all tracking numbers (100)')).toBeVisible()
  await expect(page.getByText('$1000.00', { exact: true })).toBeVisible()
  expect(await page.locator('fieldset').count()).toBeLessThan(20)
  await first.getByRole('checkbox').first().check()
  const draft = first.getByLabel('Order number', { exact: true })
  await draft.fill('Still editing')
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await expect(page.getByRole('region', { name: 'Order 100', exact: true })).toBeVisible()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Still editing')
  expect(requests.saves).toBe(0)
  await draft.evaluate((input: HTMLInputElement) => input.blur())
  await expect.poll(() => requests.saves).toBe(1)
  await expect(first).toHaveCount(0)
  await page.evaluate(() => window.scrollTo(0, 0))
  await expect(draft).toHaveValue('Still editing')
  await expect(first.getByRole('checkbox').first()).toBeChecked()
  await page.getByLabel('Orders per page').selectOption('0')
  await expect(page.getByText('Copy all tracking numbers (125)')).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await expect(page.getByRole('region', { name: 'Order 125', exact: true })).toBeVisible()
  expect(await page.locator('fieldset').count()).toBeLessThan(20)
})

test('one layout at a time, batched accounts and debounced uncached tracking links', async ({ page }) => {
  const requests = await mockOrders(page)
  await page.goto('/')
  const first = page.getByRole('region', { name: 'Order 1', exact: true })
  await expect(first.getByRole('link', { name: 'Test', exact: true })).toBeVisible()
  await expect(first.locator('input[placeholder="Description"]')).toHaveCount(1)
  await expect(first.locator('table')).toHaveCount(1)
  await page.setViewportSize({ width: 390, height: 800 })
  await expect(first.locator('table')).toHaveCount(0)
  await expect(first.locator('input[placeholder="Description"]')).toHaveCount(1)
  const tracking = first.getByPlaceholder('Tracking', { exact: true })
  await tracking.fill('new')
  await tracking.fill('new tracking')
  await expect(first.getByRole('link', { name: 'Track via Test' })).toHaveAttribute('href', '/new tracking')
  expect(requests.links).toHaveLength(2)
  expect(requests.links[1]).toEqual(['new tracking'])
  expect(new Set(requests.accounts)).toEqual(new Set(['/api/store-accounts']))
})

for (const edit of [false, true]) {
  test('next page prefetch ' + (edit ? 'expires on save' : 'is reused'), async ({ page }) => {
    const requests = await mockOrders(page)
    await page.goto('/')
    const nextRequests = () => requests.pages.filter(p => p === 2).length
    await expect.poll(nextRequests).toBe(1)
    if (edit) {
      const input = page.getByLabel('Order number', { exact: true }).first()
      await input.fill('Saved')
      await input.blur()
      await expect(input).toHaveValue('Saved')
      await expect(input).toBeEnabled()
    }
    await page.getByRole('button', { name: 'Next page' }).first().click()
    await expect(page.getByRole('region', { name: 'Order 51', exact: true })).toBeVisible()
    expect(nextRequests()).toBe(edit ? 2 : 1)
  })
}
