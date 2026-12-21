import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import pool from '../config/database.js';
import { getCustomerAnalytics, getDailySalesTrend, getPosSalesReport } from './reportsController.js';

test('Owner POS reconciles receipt lines, refunds, voids and local sale dates once per order', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  t.mock.method(pool, 'query', (sql, params) => db.query(sql, params));
  await db.exec(`
    CREATE TABLE users(id int PRIMARY KEY, name text);
    CREATE TABLE orders(id int PRIMARY KEY, source text DEFAULT 'pos', receipt_number text, status text DEFAULT 'paid',
      payment_status text DEFAULT 'paid', payment_method text DEFAULT 'cash', total_amount numeric, subtotal_amount numeric,
      discount_amount numeric DEFAULT 0, cashier_id int DEFAULT 10, user_id int, guest_name text, void_reason text,
      voided_at timestamptz, created_at timestamptz DEFAULT '2026-10-01 16:00Z', integrity_status text DEFAULT 'valid');
    CREATE TABLE order_items(id serial, order_id int, product_name text, quantity int, variant_name_snapshot text);
    CREATE TABLE returns(id int, order_id int);
    CREATE TABLE refunds(return_id int, status text, amount numeric);
    INSERT INTO users VALUES (10,'Cashier Lee'),(11,'Rider Jo');
    INSERT INTO orders(id,total_amount) VALUES (1,90.10),(2,75.25),(3,30),(4,40),(5,500),(6,500),(7,500),(8,500),(9,500),(10,20);
    UPDATE orders SET receipt_number='POS-'||id;
    UPDATE orders SET subtotal_amount=100.10,discount_amount=10,user_id=11 WHERE id=1;
    UPDATE orders SET payment_method='gcash',status='partially_refunded',payment_status='partially_refunded' WHERE id=2;
    UPDATE orders SET status='refunded',payment_status='refunded' WHERE id=3;
    UPDATE orders SET status='cancelled',payment_status='refunded',voided_at=created_at,void_reason='Wrong part' WHERE id=4;
    UPDATE orders SET source='online' WHERE id=5;
    UPDATE orders SET integrity_status='quarantined' WHERE id=6;
    UPDATE orders SET created_at='2026-10-02 16:00Z' WHERE id=7;
    UPDATE orders SET created_at='2026-10-01 15:59:59Z' WHERE id=9;
    UPDATE orders SET status='refund_processing',payment_status='processing' WHERE id=10;
    UPDATE orders SET created_at='2026-10-02 15:59:59Z' WHERE id=10;
    INSERT INTO order_items(order_id,product_name,quantity) SELECT id,'Brake pad',1 FROM orders WHERE id<>8;
    INSERT INTO order_items(order_id,product_name,quantity) VALUES (1,'Bolt',2),(2,'Bolt',1);
    INSERT INTO returns VALUES (21,2),(22,2),(23,3),(24,10);
    INSERT INTO refunds VALUES (21,'succeeded',5.10),(22,'completed',10.15),(22,'failed',50),(23,'succeeded',30),(24,'processing',20);
  `);
  let report;
  await getPosSalesReport({query:{start_date:'2026-10-02', end_date:'2026-10-02'}}, {
    json(value) { report = value; }, status(code) { assert.fail(`Unexpected HTTP ${code}`); },
  });
  assert.deepEqual(report.sales.map(s => s.id).sort((a,b)=>a-b), [1,2,3,4,10]);
  assert.equal(report.transaction_count, 5);
  assert.equal(report.total_sales, 4);
  assert.equal(report.voided_sales, 1);
  assert.equal(report.refunded_amount, 45.25);
  assert.equal(report.total_revenue, 170.10);
  assert.deepEqual(report.payment_totals, {cash:110.10, gcash:60});
  const first = report.sales.find(s => s.id === 1);
  assert.equal(first.units, 3);
  assert.match(first.items, /Bolt/);
  assert.equal(first.cashier_name, 'Cashier Lee');
  assert.equal(first.customer_name, 'Rider Jo');
  assert.equal(first.gross_amount, 100.10);
  assert.equal(first.net_amount, 90.10);
  assert.equal(report.sales.find(s=>s.id===4).net_amount, 0);
});

test('trend and customer activity use the same inclusive business dates as the POS report', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  t.mock.method(pool, 'query', (sql, params) => db.query(sql, params));
  await db.exec(`
    CREATE TABLE users(id int PRIMARY KEY, name text, email text, is_deleted boolean DEFAULT false);
    CREATE TABLE orders(id int PRIMARY KEY, user_id int, source text, created_at timestamptz,
      total_amount numeric, status text DEFAULT 'paid', payment_status text DEFAULT 'paid', integrity_status text DEFAULT 'valid');
    CREATE TABLE order_items(order_id int);
    INSERT INTO users(id,name) VALUES (1,'Jo'),(2,'Kai');
    INSERT INTO orders(id,user_id,source,created_at,total_amount) VALUES
      (1,1,'online','2026-11-30 15:59:59Z',30),
      (2,1,'online','2026-11-30 16:00Z',50),
      (3,1,'pos','2026-12-01 15:59:59Z',60),
      (4,2,'pos','2026-12-01 16:00Z',90),
      (5,2,'online','2026-12-01 23:00Z',500);
    UPDATE orders SET payment_status='pending' WHERE id=5;
    INSERT INTO order_items SELECT id FROM orders;
  `);
  const run = async (handler, start, end) => {
    let report;
    await handler({ query: { range: 'custom', start_date: start, end_date: end } }, {
      json(value) { report = value; },
      status(code) { assert.fail(`Unexpected HTTP ${code}`); },
    });
    return report;
  };
  const oneDay = await run(getDailySalesTrend, '2026-12-01', '2026-12-01');
  assert.deepEqual(oneDay.map(({ order_count, revenue, pos_orders }) => [order_count, revenue, pos_orders]), [[2, 110, 1]]);
  const oneDayCustomers = await run(getCustomerAnalytics, '2026-12-01', '2026-12-01');
  assert.equal(oneDayCustomers.total, 1);
  assert.equal(oneDayCustomers.most_active[0].total, 110);
  assert.equal(new Date(oneDayCustomers.most_active[0].first_order_at).toISOString(), '2026-11-30T15:59:59.000Z');
  const twoDays = await run(getDailySalesTrend, '2026-12-01', '2026-12-02');
  assert.deepEqual(twoDays.map(({ revenue }) => revenue), [110, 90]);
  const twoDayCustomers = await run(getCustomerAnalytics, '2026-12-01', '2026-12-02');
  assert.equal(twoDayCustomers.total, 2);
  assert.equal(twoDayCustomers.repeat_rate, 50);
  assert.equal(twoDayCustomers.new_customers, 1);
  assert.deepEqual(twoDayCustomers.most_active.map(c => c.preferred_channel), ['Tie', 'POS']);
  assert.equal(twoDayCustomers.average_order_count, 1.5);
  assert.deepEqual(await run(getDailySalesTrend, '2026-11-01', '2026-11-08'), []);
  assert.deepEqual((await run(getCustomerAnalytics, '2026-11-01', '2026-11-08')).most_active, []);
});
