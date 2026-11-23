import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, afterEach, before, beforeEach, mock } from 'node:test';
import pg from 'pg';

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = 'postgresql://invalid:invalid@127.0.0.1:1/invalid';
process.env.DB_READ_MODE = 'postgres';
process.env.PAYMONGO_WEBHOOK_SECRET = 'whsk_test_webhook_verification';

const { default: pool } = await import('../config/database.js');
const { handlePaymongoWebhook, releaseExpiredReservations, __testing } = await import('./secureCheckoutController.js');
const { updateOrderStatusSecure } = await import('./orderWorkflowController.js');
const { default: ordersRouter } = await import('../routes/orders.js');

const makeResponse = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

const checkoutPaidPayload = (eventId = 'evt_checkout_paid_1') => ({
  data: {
    id: eventId,
    attributes: {
      type: 'checkout_session.payment.paid',
      data: {
        id: 'cs_test_checkout_1',
        type: 'checkout_session',
        attributes: {
          metadata: { order_id: '501', payment_id: '701', user_id: '41', source: '10th-west-moto' },
          payments: [{ id: 'pay_test_1', type: 'payment', attributes: { amount: 125050, currency: 'PHP', status: 'paid' } }],
        },
      },
    },
  },
});

const paymentFailedPayload = () => ({
  data: {
    id: 'evt_payment_failed_1',
    attributes: {
      type: 'payment.failed',
      data: {
        id: 'pay_test_failed_1',
        type: 'payment',
        attributes: {
          status: 'failed',
          metadata: { order_id: '502', payment_id: '702', source: '10th-west-moto' },
        },
      },
    },
  },
});

const signedRequest = (payload) => {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = crypto
    .createHmac('sha256', process.env.PAYMONGO_WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex');
  return {
    body: payload,
    rawBody,
    get(name) { return String(name).toLowerCase() === 'paymongo-signature' ? `t=${timestamp},te=${digest}` : undefined; },
  };
};

const createWebhookDatabase = ({ paymentId = 701, orderId = 501, failed = false, recoveryStock = 8 } = {}) => {
  const state = {
    paymentStatus: 'pending',
    orderStatus: 'payment_pending',
    orderPaymentStatus: 'pending',
    reservationStatus: 'active',
    stockDeductions: 0,
    historyWrites: 0,
    notificationWrites: 0,
    eventIds: new Set(),
    cartQuantity: 2, unrelatedCartQuantity: 1, cartCleanup: null,
  };
  const payment = () => ({
    id: paymentId,
    order_id: orderId,
    user_id: 41,
    order_user_id: 41,
    provider: 'paymongo',
    method: 'gcash',
    status: state.paymentStatus,
    amount: '1250.50',
    currency: 'PHP',
    external_checkout_id: failed ? 'cs_test_failed_1' : 'cs_test_checkout_1',
    external_payment_id: failed ? 'pay_test_failed_1' : null,
    order_status: state.orderStatus,
    order_payment_status: state.orderPaymentStatus,
  });
  const client = {
    async query(sql, params = []) {
      const source = String(sql);
      if (source.includes('SELECT * FROM orders WHERE id = $1 FOR UPDATE')) return { rows: [{
        id: orderId, user_id: 41, status: state.orderStatus, payment_method: 'gcash', payment_status: state.orderPaymentStatus,
      }], rowCount: 1 };
      if (source.includes("FROM payments WHERE order_id") && source.includes("status = 'paid'")) {
        return { rows: [], rowCount: Number(state.paymentStatus === 'paid') };
      }
      if (source.includes('SELECT user_id, payment_method, payment_status, payment_metadata FROM orders')) return { rows: [{
        user_id: 41, payment_method: 'gcash', payment_status: state.orderPaymentStatus,
        payment_metadata: { cart_checkout: { source: 'cart', lines: [{ id: 91, product_id: 11, variant_id: null, quantity: 2 }], completed_at: state.cartCleanup } },
      }], rowCount: 1 };
      if (source.includes('SELECT ci.id, ci.quantity FROM cart_items')) return { rows: state.cartQuantity ? [{ id: 91, quantity: state.cartQuantity }] : [], rowCount: state.cartQuantity ? 1 : 0 };
      if (source.startsWith('DELETE FROM cart_items WHERE id')) state.cartQuantity = 0;
      if (source.includes('jsonb_set')) state.cartCleanup = 'completed';
      if (source.includes('INSERT INTO payment_events')) {
        if (state.eventIds.has(params[0])) return { rows: [], rowCount: 0 };
        state.eventIds.add(params[0]);
        return { rows: [{ id: state.eventIds.size }], rowCount: 1 };
      }
      if (source.includes('FROM payments p') && source.includes('JOIN orders o')) {
        return { rows: [payment()], rowCount: 1 };
      }
      if (source.includes("FROM stock_reservations WHERE order_id") && source.includes("status = 'active'")) {
        return state.reservationStatus === 'active'
          ? { rows: [{ product_id: 11, variant_id: null, quantity: 2 }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (source.includes("FROM stock_reservations WHERE order_id") && source.includes("status = 'released'")) return { rows: [{ product_id: 11, variant_id: null, quantity: 2 }], rowCount: 1 };
      if (source.includes('SELECT 1 FROM stock_reservations') && source.includes("status = 'committed'")) {
        return { rows: [], rowCount: Number(state.reservationStatus === 'committed') };
      }
      if (source.includes('AS available FROM products')) return { rows: [{ available: recoveryStock }], rowCount: 1 };
      if (source.includes("UPDATE stock_reservations SET status = 'active'")) state.reservationStatus = 'active';
      if (source.includes('UPDATE products SET stock_quantity = stock_quantity -')) {
        state.stockDeductions += 1;
        return { rows: [{ stock_before: 8, stock_after: 6 }], rowCount: 1 };
      }
      if (source.includes("UPDATE stock_reservations SET status = 'committed'")) state.reservationStatus = 'committed';
      if (source.includes("UPDATE stock_reservations SET status = 'released'")) state.reservationStatus = 'released';
      if (source.includes('SELECT status FROM orders')) return { rows: [{ status: state.orderStatus }], rowCount: 1 };
      if (source.includes("UPDATE orders SET status = 'paid'")) {
        state.orderStatus = 'paid';
        state.orderPaymentStatus = 'paid';
      }
      if (source.includes("UPDATE orders SET payment_status = 'paid'")) {
        state.orderPaymentStatus = 'paid';
        state.orderStatus = source.includes('CASE WHEN status') ? 'paid' : 'payment_pending';
      }
      if (source.includes("UPDATE payments SET status = 'paid'")) state.paymentStatus = 'paid';
      if (source.includes("UPDATE orders SET status = $2, payment_status = $2")) {
        state.orderStatus = params[1];
        state.orderPaymentStatus = params[1];
      }
      if (source.includes('UPDATE payments SET status = $2')) state.paymentStatus = params[1];
      if (source.includes('INSERT INTO order_status_history')) state.historyWrites += 1;
      if (source.includes('INSERT INTO notifications')) state.notificationWrites += 1;
      if (source.includes('UPDATE orders SET status = $2, updated_at')) state.orderStatus = params[1];
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  return { client, state };
};

before(() => {
  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
});
beforeEach(() => { mock.method(globalThis, 'fetch', async () => { throw new Error('Network forbidden in regression tests'); }); });
afterEach(() => {
  mock.restoreAll();
  mock.method(console, 'info', () => {});
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
});
after(async () => pool.end().catch(() => {}));

test('checkout_session.payment.paid extracts checkout, payment, and metadata identifiers', () => {
  const event = __testing.extractPaymongoEvent(checkoutPaidPayload());
  assert.equal(event.eventType, 'checkout_session.payment.paid');
  assert.equal(event.checkoutId, 'cs_test_checkout_1');
  assert.equal(event.externalPaymentId, 'pay_test_1');
  assert.equal(event.paymentId, 701);
  assert.equal(event.orderId, 501);
  assert.equal(event.amount, 125050);
  assert.equal(event.currency, 'PHP');
});

test('expired local reservation reconciles a successful GCash checkout instead of marking it failed', async () => {
  const { client, state } = createWebhookDatabase();
  process.env.PAYMONGO_PUBLIC_KEY = 'pk_test_regression';
  process.env.PAYMONGO_SECRET_KEY = 'sk_test_regression';
  mock.method(pool, 'connect', async () => client);
  mock.method(pool, 'query', async (sql) => String(sql).includes('SELECT DISTINCT')
    ? { rows: [{ order_id: 501 }], rowCount: 1 } : { rows: [], rowCount: 1 });
  mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data: checkoutPaidPayload().data.attributes.data }) }));
  await releaseExpiredReservations();
  assert.equal(state.orderPaymentStatus, 'paid');
  assert.equal(state.paymentStatus, 'paid');
  assert.equal(state.stockDeductions, 1);
});

test('checkout paid selects the successful attempt, even when an earlier attempt failed', () => {
  const payload = checkoutPaidPayload();
  payload.data.attributes.data.attributes.payments.unshift({ id: 'pay_old', attributes: { status: 'failed', amount: 1, currency: 'PHP' } });
  assert.equal(__testing.extractPaymongoEvent(payload).externalPaymentId, 'pay_test_1');
});

test('reconciliation finds a paid intent attempt when the checkout lists an older failure', async () => {
  const { client, state } = createWebhookDatabase();
  const checkout = checkoutPaidPayload().data.attributes.data;
  checkout.attributes.payment_intent = { data: { attributes: { payments: checkout.attributes.payments } } };
  checkout.attributes.payments = [{ id: 'pay_old', attributes: { status: 'failed' } }];
  mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data: checkout }) }));
  const payment = { id: 701, order_id: 501, order_user_id: 41, status: 'pending',
    external_checkout_id: checkout.id, amount: '1250.50', currency: 'PHP' };
  assert.equal(await __testing.reconcilePaymongoPayment(client, payment), 'paid');
  assert.equal(state.orderStatus, 'paid');
  assert.equal(state.stockDeductions, 1);
  assert.equal(state.notificationWrites, 1);
  assert.equal(await __testing.reconcilePaymongoPayment(client, { ...payment, status: 'paid', order_payment_status: 'paid' }), 'paid');
  assert.equal(state.notificationWrites, 1);
});

test('checkout paid parser accepts JSON:API data envelopes used by provider deliveries', () => {
  const payload = checkoutPaidPayload('evt_enveloped');
  const originalResource = payload.data.attributes.data;
  originalResource.attributes.payments = [{ data: originalResource.attributes.payments[0] }];
  payload.data.attributes.data = { data: originalResource };
  const event = __testing.extractPaymongoEvent(payload);
  assert.equal(event.checkoutId, 'cs_test_checkout_1');
  assert.equal(event.externalPaymentId, 'pay_test_1');
  assert.equal(event.orderId, 501);
  assert.equal(event.paymentId, 701);
  assert.equal(event.amount, 125050);
});

test('paid webhook marks payment and order paid and deducts reserved stock exactly once', async () => {
  const { client, state } = createWebhookDatabase();
  mock.method(pool, 'connect', async () => client);
  mock.method(pool, 'query', async (sql) => {
    if (String(sql).includes('INSERT INTO notifications')) state.notificationWrites += 1;
    return { rows: [], rowCount: 1 };
  });

  const payload = checkoutPaidPayload();
  const first = makeResponse();
  await handlePaymongoWebhook(signedRequest(payload), first);
  assert.equal(first.statusCode, 200);
  assert.equal(state.paymentStatus, 'paid');
  assert.equal(state.orderStatus, 'paid');
  assert.equal(state.stockDeductions, 1);
  assert.equal(state.historyWrites, 1);

  const duplicate = makeResponse();
  await handlePaymongoWebhook(signedRequest(payload), duplicate);
  assert.equal(duplicate.statusCode, 200);
  assert.equal(duplicate.body.message, 'Event already processed.');
  assert.equal(state.stockDeductions, 1);
  assert.equal(state.historyWrites, 1);
  assert.equal(state.notificationWrites, 1);

  const secondDelivery = makeResponse();
  await handlePaymongoWebhook(signedRequest(checkoutPaidPayload('evt_checkout_paid_again')), secondDelivery);
  assert.equal(secondDelivery.statusCode, 200);
  assert.equal(state.stockDeductions, 1);
  assert.equal(state.historyWrites, 1);
  assert.equal(state.notificationWrites, 1);
});

const processOrder = async (role, status = 'processing') => {
  const res = makeResponse();
  await updateOrderStatusSecure({ params: { id: 501 }, body: { status },
    user: { id: 42, role }, ip: '127.0.0.1', get: () => 'fixture' }, res);
  return res;
};

for (const role of ['store_staff', 'owner']) {
  test(`${role} can fulfill verified GCash after released stock becomes available`, async () => {
    const { client, state } = createWebhookDatabase();
    Object.assign(state, { paymentStatus: 'paid', orderPaymentStatus: 'paid', reservationStatus: 'released' });
    mock.method(pool, 'connect', async () => client);
    assert.equal((await processOrder(role)).statusCode, 200);
    assert.equal(state.orderStatus, 'processing');
    assert.equal(state.stockDeductions, 1);
    assert.equal(state.notificationWrites, 1);
    assert.equal(state.historyWrites, 1);
    assert.equal((await processOrder(role)).statusCode, 409);
    assert.equal(state.stockDeductions, 1);
    assert.equal(state.notificationWrites, 1);
    assert.equal(state.historyWrites, 1);
  });
}

test('verified GCash remains on hold until released stock can actually be reserved', async () => {
  const { client, state } = createWebhookDatabase({ recoveryStock: 1 });
  state.reservationStatus = 'released';
  mock.method(pool, 'connect', async () => client);
  const webhook = makeResponse();
  await handlePaymongoWebhook(signedRequest(checkoutPaidPayload()), webhook);
  assert.equal(webhook.statusCode, 200);
  assert.equal(state.orderPaymentStatus, 'paid');
  assert.equal(state.orderStatus, 'payment_pending');
  assert.equal((await processOrder('store_staff')).statusCode, 409);
  assert.equal(state.stockDeductions, 0);
  assert.equal(state.notificationWrites, 1);
  assert.equal(state.historyWrites, 1);
});

for (const paymentState of ['pending', 'failed', 'expired', 'cancelled']) {
  test(`${paymentState} GCash cannot be placed into fulfillment or marked paid by an operator`, async () => {
    const { client, state } = createWebhookDatabase();
    Object.assign(state, { paymentStatus: paymentState, orderPaymentStatus: paymentState });
    mock.method(pool, 'connect', async () => client);
    assert.equal((await processOrder('owner')).statusCode, 409);
    const res = makeResponse();
    await updateOrderStatusSecure({ params: { id: 501 }, body: { status: 'paid' },
      user: { id: 42, role: 'store_staff' }, get: () => 'fixture' }, res);
    assert.equal(res.statusCode, 409);
    assert.equal(state.notificationWrites, 0);
    assert.equal(state.historyWrites, 0);
  });
}

test('the status route keeps its role and orders.update permission gates', async () => {
  const route = ordersRouter.stack.find(layer => layer.route?.path === '/:id/status' && layer.route.methods.put).route;
  const [, roleGuard, permissionGuard] = route.stack.map(layer => layer.handle);
  mock.method(pool, 'query', async (_sql, [id]) => ({ rows: [{ has_permission: id === 42 }] }));
  for (const [role, id, allowed] of [
    ['store_staff', 42, true], ['store_staff', 43, false], ['owner', 44, true], ['admin', 45, true],
    ['customer', 46, false], ['super_admin', 47, true], ['cashier', 48, false],
  ]) {
    const req = { user: { id, role } };
    const res = makeResponse();
    let permissionCheck;
    let entered = false;
    roleGuard(req, res, () => { permissionCheck = permissionGuard(req, res, () => { entered = true; }); });
    await permissionCheck;
    assert.equal(entered, allowed, role);
    assert.equal(res.statusCode, allowed ? 200 : 403, role);
  }
});

// Optional real row-lock test. The database must be a disposable loopback PostgreSQL instance.
const localPort = process.env.MOTO_WORKFLOW_TEST_PORT;
test('concurrent checkout callbacks and status requests settle and notify once', { skip: !localPort }, async (t) => {
  assert.match(localPort, /^\d+$/);
  const connection = { host: '127.0.0.1', port: Number(localPort), database: 'moto_workflow_test', user: 'postgres', ssl: false };
  const schema = `workflow_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Pool(connection);
  const db = new pg.Pool({ ...connection, options: `-c search_path=${schema} -c statement_timeout=5000` });
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  mock.method(pool, 'connect', () => db.connect());
  mock.method(pool, 'query', (sql, params) => db.query(sql, params));
  await db.query(`
    CREATE TABLE orders(id int PRIMARY KEY, user_id int, source text, status text, payment_method text,
      payment_status text, payment_metadata jsonb, paid_at timestamptz, payment_reference text, updated_at timestamptz);
    CREATE TABLE payments(id int PRIMARY KEY, order_id int REFERENCES orders, provider text, method text, status text,
      amount numeric, currency text, external_checkout_id text, external_payment_id text, paid_at timestamptz, updated_at timestamptz);
    CREATE TABLE payment_events(id serial PRIMARY KEY, provider text, external_event_id text, event_type text, payload jsonb,
      payment_id int, processing_status text, processed_at timestamptz, UNIQUE(provider, external_event_id));
    CREATE TABLE payment_reconciliations(payment_id int, result text, expected_amount numeric, received_amount numeric,
      expected_currency text, received_currency text, details jsonb);
    CREATE TABLE products(id int PRIMARY KEY, stock_quantity int, reserved_stock int, updated_at timestamptz);
    CREATE TABLE stock_reservations(order_id int, product_id int, variant_id int, quantity int, status text,
      committed_at timestamptz, released_at timestamptz);
    CREATE TABLE stock_movements(product_id int, variant_id int, order_id int, quantity_delta int,
      stock_before int, stock_after int, reason text, reference_type text, reference_id int, created_by int);
    CREATE TABLE order_status_history(order_id int, from_status text, to_status text, source text, changed_by int, note text, metadata jsonb);
    CREATE TABLE audit_logs(actor_user_id int, action text, entity_type text, entity_id text, ip_address inet,
      user_agent text, before_data jsonb, after_data jsonb, metadata jsonb);
    CREATE TABLE notifications(user_id int, type text, title text, message text, reference_id int, reference_type text,
      thumbnail_url text, metadata jsonb);
    INSERT INTO orders(id,user_id,source,status,payment_method,payment_status)
      VALUES (501,41,'online','payment_pending','gcash','pending');
    INSERT INTO payments(id,order_id,provider,method,status,amount,currency,external_checkout_id)
      VALUES (701,501,'paymongo','gcash','pending',1250.50,'PHP','cs_test_checkout_1');
    INSERT INTO products(id,stock_quantity,reserved_stock) VALUES (11,8,2);
    INSERT INTO stock_reservations(order_id,product_id,quantity,status) VALUES (501,11,2,'active');
  `);
  const callbacks = ['evt_concurrent', 'evt_concurrent', 'evt_distinct_delivery'].map(async (id) => {
    const res = makeResponse();
    await handlePaymongoWebhook(signedRequest(checkoutPaidPayload(id)), res);
    return res.statusCode;
  });
  assert.deepEqual(await Promise.all(callbacks), [200, 200, 200]);
  const [{ rows: [order] }, { rows: [product] }] = await Promise.all([
    db.query('SELECT status,payment_status FROM orders WHERE id=501'),
    db.query('SELECT stock_quantity,reserved_stock FROM products WHERE id=11'),
  ]);
  assert.deepEqual(order, { status: 'paid', payment_status: 'paid' });
  assert.deepEqual(product, { stock_quantity: 6, reserved_stock: 0 });

  const updates = await Promise.all([processOrder('store_staff'), processOrder('owner')]);
  assert.deepEqual(updates.map(res => res.statusCode).sort(), [200, 409]);
  const { rows: timeline } = await db.query('SELECT from_status,to_status FROM order_status_history ORDER BY to_status');
  assert.deepEqual(timeline, [
    { from_status: 'payment_pending', to_status: 'paid' },
    { from_status: 'paid', to_status: 'processing' },
  ]);
  const { rows: notifications } = await db.query('SELECT user_id,type,reference_id FROM notifications ORDER BY type');
  assert.deepEqual(notifications, [
    { user_id: 41, type: 'order_status', reference_id: 501 },
    { user_id: 41, type: 'payment_success', reference_id: 501 },
  ]);

  const fulfillment = ['packed', 'ready_for_pickup', 'shipped', 'out_for_delivery', 'delivered'];
  for (const [index, status] of fulfillment.entries()) {
    const res = await processOrder(index % 2 ? 'owner' : 'store_staff', status);
    assert.equal(res.statusCode, 200, status);
    assert.deepEqual(res.body, { order_id: 501, status, payment_status: 'paid' });
  }
  const { rows: historyAfterFulfillment } = await db.query('SELECT to_status FROM order_status_history');
  const { rows: customerUpdates } = await db.query("SELECT metadata->>'status' AS status FROM notifications WHERE type = 'order_status' AND user_id = 41");
  assert.deepEqual(historyAfterFulfillment.map(row => row.to_status).sort(), ['paid', 'processing', ...fulfillment].sort());
  assert.deepEqual(customerUpdates.map(row => row.status).sort(), ['processing', ...fulfillment].sort());
});

test('payment.failed does not require paid amount fields and never marks the order paid', async () => {
  const { client, state } = createWebhookDatabase({ paymentId: 702, orderId: 502, failed: true });
  mock.method(pool, 'connect', async () => client);
  mock.method(pool, 'query', async () => ({ rows: [], rowCount: 1 }));

  mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data: { id: 'cs_test_failed_1', attributes: { payments: [{ id: 'pay_test_failed_1', attributes: { status: 'failed' } }] } } }) }));
  const res = makeResponse();
  await handlePaymongoWebhook(signedRequest(paymentFailedPayload()), res);
  assert.equal(res.statusCode, 200);
  assert.equal(state.paymentStatus, 'failed');
  assert.equal(state.orderStatus, 'failed');
  assert.equal(state.stockDeductions, 0);
});

test('webhook payment lookup falls back to checkout session then metadata order id', async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (calls.length < 2) return { rows: [], rowCount: 0 };
      return { rows: [{ id: 77, order_id: 99, external_checkout_id: 'cs_fallback', provider: 'paymongo' }], rowCount: 1 };
    },
  };
  const result = await __testing.findPaymongoWebhookPayment(client, {
    paymentId: 77,
    checkoutId: 'cs_fallback',
    externalPaymentId: null,
    orderId: 99,
  });
  assert.equal(result.lookup, 'checkout_session_id');
  assert.equal(result.payment.id, 77);
  assert.match(calls[0].sql, /p\.id = \$1/);
  assert.match(calls[1].sql, /p\.external_checkout_id = \$1/);
});

for (const providerStatus of ['pending', 'unknown', 'timeout']) {
  test(`local expiry with provider ${providerStatus} never marks payment failed`, async () => {
    const { client, state } = createWebhookDatabase();
    mock.method(pool, 'connect', async () => client);
    mock.method(pool, 'query', async (sql) => String(sql).includes('SELECT DISTINCT') ? { rows: [{ order_id: 501 }], rowCount: 1 } : { rows: [], rowCount: 1 });
    mock.method(globalThis, 'fetch', async () => {
      if (providerStatus === 'timeout') throw new Error('timeout');
      return { ok: true, json: async () => ({ data: { id: 'cs_test_checkout_1', attributes: { status: 'active', payments: [], payment_intent: { attributes: { status: providerStatus } } } } }) };
    });
    await releaseExpiredReservations();
    assert.equal(state.paymentStatus, 'pending');
    assert.equal(state.orderPaymentStatus, 'pending');
    assert.equal(state.reservationStatus, 'active');
  });
}

test('paid order ignores late failure webhook and unknown provider responses', async () => {
  const { client, state } = createWebhookDatabase();
  mock.method(pool, 'connect', async () => client);
  mock.method(pool, 'query', async () => ({ rows: [], rowCount: 1 }));
  await handlePaymongoWebhook(signedRequest(checkoutPaidPayload()), makeResponse());
  const failed = checkoutPaidPayload('evt_late_failure');
  failed.data.attributes.type = 'checkout_session.payment.failed';
  failed.data.attributes.data.attributes.payments[0].attributes.status = 'failed';
  const res = makeResponse();
  await handlePaymongoWebhook(signedRequest(failed), res);
  assert.equal(res.statusCode, 200);
  assert.equal(state.paymentStatus, 'paid');
  assert.equal(state.orderPaymentStatus, 'paid');
  assert.equal(state.stockDeductions, 1);
  assert.equal(await __testing.reconcilePaymongoPayment(client, { status: 'paid', order_payment_status: 'paid' }), 'paid');
});

test('authoritatively cancelled checkout releases reservation and remains cancelled', async () => {
  const { client, state } = createWebhookDatabase();
  mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({ data: { id: 'cs_test_checkout_1', attributes: { status: 'expired', payments: [] } } }) }));
  const result = await __testing.reconcilePaymongoPayment(client, { id: 701, order_id: 501, status: 'pending', external_checkout_id: 'cs_test_checkout_1' }, { cancelled: true });
  assert.equal(result, 'cancelled');
  assert.equal(state.paymentStatus, 'cancelled');
  assert.equal(state.orderPaymentStatus, 'cancelled');
});

test('expired checkout is terminal even when an old intent still awaits payment', async () => {
  const { client, state } = createWebhookDatabase();
  mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({
    data: { id: 'cs_test_checkout_1', attributes: {
      status: 'expired', payment_intent: { attributes: { status: 'awaiting_payment_method' } },
    } },
  }) }));
  const result = await __testing.reconcilePaymongoPayment(client, {
    id: 701, order_id: 501, status: 'pending', external_checkout_id: 'cs_test_checkout_1',
  });
  assert.equal(result, 'expired');
  assert.equal(state.paymentStatus, 'expired');
  assert.equal(state.orderStatus, 'failed');
  assert.equal(state.stockDeductions, 0);
});

test('invalid signature is rejected before database access', async () => {
  const connect = mock.method(pool, 'connect', async () => { throw new Error('Must not access database'); });
  const res = makeResponse();
  const req = signedRequest(checkoutPaidPayload());
  req.get = () => 't=1,te=invalid';
  await handlePaymongoWebhook(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(connect.mock.callCount(), 0);
});

test('signed webhook with conflicting order metadata is rejected', async () => {
  const { client, state } = createWebhookDatabase();
  mock.method(pool, 'connect', async () => client);
  const payload = checkoutPaidPayload();
  payload.data.attributes.data.attributes.metadata.order_id = '999';
  const res = makeResponse();
  await handlePaymongoWebhook(signedRequest(payload), res);
  assert.equal(res.statusCode, 400);
  assert.equal(state.paymentStatus, 'pending');
});

for (const recoveryStock of [8, 0]) {
  test(`late successful payment repairs a previously released order with ${recoveryStock} available stock`, async () => {
    const { client, state } = createWebhookDatabase({ recoveryStock });
    state.paymentStatus = 'expired';
    state.orderPaymentStatus = 'failed';
    state.orderStatus = 'failed';
    state.reservationStatus = 'released';
    mock.method(pool, 'connect', async () => client);
    mock.method(pool, 'query', async () => ({ rows: [], rowCount: 1 }));
    const res = makeResponse();
    await handlePaymongoWebhook(signedRequest(checkoutPaidPayload()), res);
    assert.equal(res.statusCode, 200);
    assert.equal(state.paymentStatus, 'paid');
    assert.equal(state.orderPaymentStatus, 'paid');
    assert.equal(state.stockDeductions, recoveryStock > 0 ? 1 : 0);
    assert.equal(state.orderStatus, recoveryStock > 0 ? 'paid' : 'payment_pending');
  });
}

test('paid ledger repairs an order downgraded by the old cleanup without deducting stock again', async () => {
  const { client, state } = createWebhookDatabase();
  state.paymentStatus = 'paid';
  state.orderPaymentStatus = 'failed';
  state.orderStatus = 'failed';
  state.reservationStatus = 'committed';
  mock.method(pool, 'connect', async () => client);
  const res = makeResponse();
  await handlePaymongoWebhook(signedRequest(checkoutPaidPayload()), res);
  assert.equal(res.statusCode, 200);
  assert.equal(state.orderPaymentStatus, 'paid');
  assert.equal(state.orderStatus, 'paid');
  assert.equal(state.stockDeductions, 0);
});

test('authoritative GCash webhook clears purchased cart lines exactly once and retains unrelated additions', async () => {
  const { client, state } = createWebhookDatabase();
  mock.method(pool, 'connect', async () => client);
  mock.method(pool, 'query', async () => ({ rows: [], rowCount: 1 }));
  const res = makeResponse(); await handlePaymongoWebhook(signedRequest(checkoutPaidPayload('evt_cart_success')), res);
  assert.equal(res.statusCode, 200); assert.equal(state.orderPaymentStatus, 'paid'); assert.equal(state.cartQuantity, 0);
  assert.equal(state.unrelatedCartQuantity, 1);
  state.cartQuantity = 1; // A later addition must survive another paid event.
  await handlePaymongoWebhook(signedRequest(checkoutPaidPayload('evt_cart_success_again')), makeResponse());
  assert.equal(state.cartQuantity, 1);
});
