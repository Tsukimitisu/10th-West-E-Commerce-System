import { expect, test } from '@playwright/test';
import { staffFixture } from './staffPhaseFixture.js';
import { superadminFixture } from './superadminFixture.js';

test('Super Admin can reset a managed password and Add user has one close control', async ({ page }) => {
  await superadminFixture(page);
  await page.route(/\/api\/admin\/users(?:\?.*)?$/, route => route.fulfill({ json: { total: 1, users: [
    { id: 33, name: 'Managed Staff', email: 'staff@example.test', role: 'store_staff', is_active: true },
  ] } }));
  let body;
  await page.route('**/api/admin/users/33/reset-password', route => {
    body = route.request().postDataJSON();
    return route.fulfill({ json: { message: 'Password reset' } });
  });
  await page.goto('/#/superadmin/users');
  await page.getByRole('button', { name: /Actions for Managed Staff/ }).filter({ visible: true }).click();
  await page.getByRole('menuitem', { name: 'Reset password' }).click();
  const dialog = page.getByRole('dialog');
  const password = 'Test-Only-Password94!';
  await expect(page.locator('#managed-reset-password')).toBeVisible();
  await page.locator('#managed-reset-password').fill(password);
  await dialog.getByRole('button', { name: 'Reset Password' }).click();
  await expect(dialog).toBeHidden();
  expect(body).toEqual({ newPassword: password });
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(dialog.locator('.brand-dialog-panel').getByRole('button', { name: /^Close/ })).toHaveCount(1);
});

test('Owner password visibility toggles independently', async ({ page }) => {
  await staffFixture(page, { user: { role: 'owner' } });
  await page.goto('/#/admin/account');
  for (const name of ['Current password', 'New password', 'Confirm new password']) {
    const field = page.getByLabel(name, { exact: true });
    await expect(field).toHaveAttribute('type', 'password');
    await page.getByRole('button', { name: 'Show ' + name.toLowerCase(), exact: true }).click({ timeout: 5000 });
    await expect(field).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: 'Hide ' + name.toLowerCase(), exact: true }).click();
    await expect(field).toHaveAttribute('type', 'password');
  }
});

test('Customer sees live password confirmation', async ({ page }) => {
  await staffFixture(page, { user: { role: 'customer' } });
  await page.goto('/#/profile');
  await page.locator('#profile-new-password').fill('Sample123!', { timeout: 10000 });
  const confirm = page.locator('#profile-confirm-password');
  await confirm.fill('Sample');
  await expect(page.getByText(/Passwords do not match/)).toHaveClass(/text-red/);
  await confirm.fill('Sample123!');
  await expect(page.getByText('Passwords match', { exact: true })).toHaveClass(/text-green/);
});
