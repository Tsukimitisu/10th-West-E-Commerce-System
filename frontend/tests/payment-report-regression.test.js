import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');

test('payment return page polls backend status and renders the saved shipping address', async () => {
  const source = await read('pages/customer/PaymentResult.jsx');
  assert.match(source, /getPaymentOrderStatus\(orderId\)/);
  assert.match(source, /shipping_address_snapshot/);
  assert.match(source, /Shipping address/);
  assert.match(source, /GCash via PayMongo/);
  assert.doesNotMatch(source, /payment procedure/i);
});

test('OAuth callback validates the current session before non-blocking CSRF refresh and navigation', async () => {
  const source = await read('pages/OAuthCallback.jsx');
  const profileIndex = source.indexOf('withTimeout(completeLegacyExchange.then(() => refreshOAuthProfile(');
  const loginIndex = source.indexOf('onLoginRef.current(user)');
  const csrfIndex = source.indexOf('void refreshCsrfAfterSessionRotation()');
  const navigateIndex = source.indexOf("navigate('/', { replace: true })");
  assert.ok(profileIndex >= 0);
  assert.ok(loginIndex > profileIndex);
  assert.ok(csrfIndex > loginIndex);
  assert.ok(navigateIndex > csrfIndex);
});

test('owner refunds are exposed only for a received return request', async () => {
  const source = await read('pages/owner/OrdersView.jsx');
  assert.match(source, /detailOrder\.return_request\?\.status === 'received'/);
  assert.match(source, /processRefund\(approvedReturn\.id/);
  assert.match(source, /Refund can only be processed after the returned item has been received/);
});
