import assert from 'node:assert/strict';
import test from 'node:test';
import { buildOwnerReportSections, __testing } from '../utils/reportExports.js';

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
  const csv = __testing.rowsToCsv(receipts.rows, receipts.columns);
  assert.match(csv, /Transaction\/Receipt #/);
  assert.match(csv, /POS-9/);
  assert.match(csv, /19\.50/);
  for (const section of sections.filter(section=>section.rows.length)) {
    const text = __testing.rowsToCsv(section.rows,section.columns);
    assert.doesNotMatch(text, /never export|\{|"\[|\[object Object\]/);
  }
});
