import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOwnerReportSections } from '../utils/reportExports.js';

test('Owner exports project only report columns, including one flat row per receipt', () => {
  const sections = buildOwnerReportSections({
    posReport: { transaction_count:1,total_sales:1,total_revenue:19.5,voided_sales:0,refunded_amount:0,
      payment_totals:{cash:19.5},sales:[{receipt_number:'POS-9', created_at:'2026-10-02T00:15:00Z', cashier_name:'Alex',
        items:'Pads ×2',units:2,gross_amount:20,discount_amount:0.5,net_amount:19.5,status:'paid',payment_method:'cash',
        pos_metadata:{secret:'never export'}}]},
    topProducts:[{name:'Pads',total_revenue:20,internal:'never export'}],
  });
  const receipts = sections.find(section => section.title === 'POS transactions');
  assert.ok(receipts);
  assert.equal(receipts.rows[0].receipt_number, 'POS-9');
  assert.equal(receipts.rows[0].net_amount, 19.5);
  for (const { rows } of sections) {
    assert.doesNotMatch(JSON.stringify(rows), /never export|pos_metadata|\[object Object\]/);
  }
});

test('Owner reports retain negative profits as numeric values', () => {
  const sections = buildOwnerReportSections({
    profitReport: { total_revenue: 50, total_cost: 75, gross_profit: -25, net_profit: -25, profit_margin: -50, profit_exact: true },
  });
  const profit = sections.find(section => section.title === 'Profit and Loss');
  assert.equal(profit.rows[0].net_profit, -25);
});
