import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import pool from '../config/database.js';
import * as reports from './reportsController.js';

test('Owner metrics use the selected sale cohort, distinct orders and settled returns', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  t.mock.method(pool, 'query', (sql, params) => db.query(sql, params));
  await db.exec(`
    CREATE TABLE categories(id int, name text);
    CREATE TABLE motorcycle_models(id int, model_name text);
    CREATE TABLE products(id int PRIMARY KEY, name text, part_number text, sku text, image text, price numeric,
      store_selling_price numeric, buying_price numeric, stock_quantity int, low_stock_threshold int, category_id int, motorcycle_model_id int,
      motorcycle_model text, is_deleted boolean DEFAULT false);
    INSERT INTO products(id,name,price,buying_price,stock_quantity,low_stock_threshold,motorcycle_model_id)
      VALUES(1,'Pad',50,20,2,2,3),(2,'Bolt',10,2,0,1,null);
    UPDATE products SET store_selling_price=55 WHERE id=1;
    INSERT INTO motorcycle_models VALUES(3,'Wave');
    CREATE TABLE users(id int, name text, email text, is_deleted boolean);
    INSERT INTO users VALUES (1,'Sam',null,false);
    CREATE TABLE orders(id int PRIMARY KEY, user_id int DEFAULT 1, source text DEFAULT 'online',
      created_at timestamptz DEFAULT '2026-11-01 01:00Z', total_amount numeric, discount_amount numeric DEFAULT 0,
      status text DEFAULT 'delivered', payment_status text DEFAULT 'paid', payment_method text DEFAULT 'gcash',
      integrity_status text DEFAULT 'valid', voided_at timestamptz);
    INSERT INTO orders(id,total_amount,discount_amount) VALUES (1,90,10),(2,50,0),(3,50,0),(4,70,0),(5,50,0);
    UPDATE orders SET status='partially_refunded',payment_status='partially_refunded' WHERE id=2;
    UPDATE orders SET status='cancelled' WHERE id=3;
    UPDATE orders SET created_at='2026-10-31 01:00Z',user_id=null WHERE id=4;
    UPDATE orders SET status='processing',payment_status='pending' WHERE id=5;
    CREATE TABLE order_items(id serial,order_id int,product_id int DEFAULT 1,product_name text DEFAULT 'Pad',
      sku_snapshot text,variant_name_snapshot text DEFAULT 'Red',quantity int DEFAULT 1,product_price numeric DEFAULT 50,
      unit_cost_snapshot numeric DEFAULT 20,returned_quantity int DEFAULT 0);
    INSERT INTO order_items(order_id) VALUES(1),(1),(2),(3),(4),(5);
    UPDATE order_items SET returned_quantity=1 WHERE order_id=2;
    CREATE TABLE returns(id int,order_id int,status text,reason text,return_type text,refund_amount numeric,created_at timestamptz);
    INSERT INTO returns VALUES(1,2,'refunded','Damaged','refund',40,'2026-11-01 04:00Z');
    CREATE TABLE return_items(return_id int,order_item_id int,quantity int);
    INSERT INTO return_items VALUES(1,3,1);
    CREATE TABLE refunds(id serial,return_id int,status text,amount numeric,method text,processed_at timestamptz);
    INSERT INTO refunds(return_id,status,amount) VALUES(1,'failed',40),(1,'succeeded',40);
  `);
  const run = async (handler, query = { limit: 'all', start_date: '2026-11-01', end_date: '2026-11-01' }) => {
    let result;
    await handler({ query },
      { json(data) { result = data; }, status(code) { assert.fail('HTTP ' + code); } });
    return result;
  };
  const sales = await run(reports.getSalesReport);
  assert.equal(sales.previous_revenue, 70);
  assert.equal(sales.status_counts.cancelled, 1);
  assert.equal(sales.status_counts.pending, 1);
  assert.equal(sales.payment_totals.gcash, sales.total_revenue);
  for (const range of ['daily','7d']) {
    const summary = await run(reports.getSalesReport, { range });
    assert.ok(Number.isFinite(summary.previous_revenue));
  }
  const products = await run(reports.getTopProducts);
  const pad = products.find(p => p.id === 1);
  assert.equal(pad.variants[0].variant, 'Red');
  assert.equal(pad.variants[0].order_count, 1);
  assert.equal(pad.order_count, 1);
  assert.equal(pad.quantity_sold, 2);
  assert.equal(pad.estimated_profit, 60);
  assert.equal(pad.motorcycle_model, 'Wave');
  assert.equal(products.find(p => p.id === 2).quantity_sold, 0);
  const stock = await run(reports.getStockLevelsReport);
  assert.equal(stock.low_stock.length, 2);
  assert.equal(stock.overview.total_inventory_value, 40);
  assert.equal(stock.overview.potential_revenue, 110);
  const profit = await run(reports.getProfitReport);
  assert.deepEqual([profit.gross_revenue,profit.total_discounts,profit.refunds,profit.net_revenue,profit.total_cost,profit.gross_profit],
    [150,10,40,100,40,60]);
  const returns = await run(reports.getReturnRefundReport);
  assert.equal(returns.total_returns, 1);
  assert.equal(returns.return_rate, 50);
  assert.equal(returns.top_products[0].quantity, 1);
  assert.equal(returns.reasons.Damaged, 1);
  const customers = await run(reports.getCustomerAnalytics);
  assert.equal(customers.new_customers, 1);
  assert.equal(customers.most_active[0].preferred_channel, 'Online');
  await db.exec('UPDATE order_items SET unit_cost_snapshot = NULL WHERE id=1');
  assert.equal((await run(reports.getProfitReport)).gross_profit, null);
  assert.equal((await run(reports.getTopProducts))[0].estimated_profit, null);
});
