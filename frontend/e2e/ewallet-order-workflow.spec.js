import { expect, test } from '@playwright/test';
import { staffFixture, staffPermissions } from './staffPhaseFixture.js';

for (const role of ['store_staff', 'owner']) {
  test(`${role} can process verified GCash through the standard order dialog`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const state = await staffFixture(page, { user: { role } });
    Object.assign(state.orders[0], { status: 'payment_pending', payment_method: 'gcash', payment_status: 'paid' });
    await page.goto(role === 'owner' ? '/#/admin/orders' : '/#/staff/orders');
    await page.getByRole('button', { name: 'View order #88001', exact: true }).click();
    const detail = page.getByRole('dialog', { name: 'Order #88001' });
    await expect(detail.getByText('Payment received. Confirm stock availability before processing.')).toBeVisible();
    await detail.getByRole('button', { name: 'Update Status', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Update Order Status' });
    await expect(dialog.getByRole('button', { name: 'Processing', exact: true })).toBeVisible();
    if (role === 'store_staff') await expect(dialog.getByRole('button', { name: 'Cancelled', exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Update Status', exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(state.orders[0].status).toBe('processing');
    expect(state.calls.filter(call => call.path === '/orders/88001/status')).toHaveLength(1);
  });
}

for (const [paymentState, canUpdate] of [['pending', true], ['failed', true], ['paid', false]]) {
  test(`staff cannot process GCash with payment ${paymentState} and update permission ${canUpdate}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const permissions = canUpdate ? staffPermissions : staffPermissions.filter(permission => permission !== 'orders.update');
    const state = await staffFixture(page, { permissions });
    Object.assign(state.orders[0], {
      status: paymentState === 'failed' ? 'failed' : 'payment_pending', payment_method: 'gcash', payment_status: paymentState,
    });
    await page.goto('/#/staff/orders');
    await page.getByRole('button', { name: 'View order #88001', exact: true }).click();
    const detail = page.getByRole('dialog', { name: 'Order #88001' });
    await expect(detail.getByRole('button', { name: 'Update Status', exact: true })).toBeDisabled();
    expect(state.calls.some(call => call.path === '/orders/88001/status')).toBe(false);
  });
}
