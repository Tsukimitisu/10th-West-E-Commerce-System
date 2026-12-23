import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs/dist/exceljs.min.js';
import { ownerFixture } from './ownerPhaseFixture.js';
import { staffFixture } from './staffPhaseFixture.js';

const reportFixtures = {
  sales: { total_orders: 3, total_revenue: 1950, average_order_value: 650, pos_orders: 2, online_orders: 1, online_revenue: 800, pos_revenue: 1150, previous_revenue: 975, status_counts: { paid: 3, pending: 1, cancelled: 0, other: 0 }, payment_totals: { cash: 700, gcash: 1250 } },
  profit: { gross_revenue: 2100, total_discounts: 50, refunds: 100, net_revenue: 1950, total_orders: 3, total_revenue: 1950, total_cost: 1100, gross_profit: 850, net_profit: 850, profit_margin: 43.59, profit_exact: true },
  pos: {
    transaction_count: 3, total_sales: 2, voided_sales: 1, total_revenue: 1050, refunded_amount: 100,
    payment_totals: { cash: 700, gcash: 350 },
    sales: [
      { id: 1, receipt_number: 'POS-CASH', created_at: '2026-12-01T02:00:00Z', status: 'paid', payment_method: 'cash', gross_amount: 700, net_amount: 700 },
      { id: 2, receipt_number: 'POS-GCASH', created_at: '2026-12-01T02:10:00Z', status: 'partially_refunded', payment_method: 'gcash', gross_amount: 450, net_amount: 350, refunded_amount: 100 },
      { id: 3, receipt_number: 'POS-VOID', created_at: '2026-12-01T02:20:00Z', status: 'cancelled', void_reason: 'Incorrect part', cashier_name: 'Lee', payment_method: 'cash', gross_amount: 200, net_amount: 0 },
    ],
  },
  customers: { total: 2, new_customers: 1, repeat_rate: 50, average_order_count: 1.5, most_active: [{ name: 'Rider Jo', preferred_channel: 'Online', orders: 2, total: 1300 }] },
  'top-products': [{ name: 'Brake pad kit with fitting hardware for front wheels and oversized rotor assemblies', part_number: 'PAD-1', category_name: 'Parts', motorcycle_model: 'Wave', order_count: 2, variants: [{variant:'Red',name:'Red pad',order_count:1,quantity_sold:1}], quantity_sold: 3, total_revenue: 1950, internal: { value: 'private-fixture' } }],
  'stock-levels': { overview: { total_products: 3, total_stock: 27, total_inventory_value: 9200, potential_revenue: 14000 }, low_stock: [{name:'Pad',sku:'PAD-1',category:'Parts',stock:0,threshold:1}], by_category: [{ category: 'Parts', product_count: 3, total_stock: 27, low_stock_items: 2 }] },
  'daily-trend': [{ date: '2026-12-01', order_count: 3, revenue: 1950, online_orders: 1, pos_orders: 2 }],
  'sales-by-channel': [],
  'returns-refunds': { returns: [] },
};

async function downloadReport(page) {
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download Excel', exact: true }).first().click();
  return readFile(await (await pending).path());
}

function sectionValues(sheet, heading) {
  const row = sheet.getColumn(1).values.findIndex(value => value === heading);
  expect(row, heading).toBeGreaterThan(0);
  return sheet.getRow(row + 2).values.slice(1);
}

test('Excel from the POS tab contains the complete report and the same amounts as the UI', async ({ page }, testInfo) => {
  await ownerFixture(page);
  await page.route('**/api/reports/**', route => {
    const key = new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({ json: reportFixtures[key] });
  });
  await page.goto('/#/admin/reports');
  const tabs = page.getByRole('group', { name: 'Report type' });
  await expect(page.getByText('₱1,950.00', { exact: true })).toBeVisible();
  await expect(page.getByText('Online Revenue', {exact:true})).toBeVisible();
  await expect(page.getByText('100.00%', { exact: true })).toBeVisible();
  await tabs.getByRole('button', { name: 'Products' }).click();
  await page.getByLabel('Motorcycle model').selectOption('Wave');
  await page.getByLabel('Variant').selectOption('Red');
  await expect(page.getByRole('cell', { name: 'Red pad' })).toBeVisible();
  await tabs.getByRole('button', { name: 'Financial' }).click();
  await expect(page.getByText('₱850.00', { exact: true }).first()).toBeVisible();
  await tabs.getByRole('button', { name: 'Inventory' }).click();
  await expect(page.getByText('₱9,200.00', { exact: true })).toBeVisible();
  await tabs.getByRole('button', { name: 'Customers' }).click();
  await expect(page.getByRole('cell', { name: 'Online', exact: true })).toBeVisible();
  await expect(page.getByText('Rider Jo', { exact: true })).toBeVisible();
  await tabs.getByRole('button', { name: 'POS' }).click();
  await expect(page.getByText('₱1,050.00', { exact: true })).toBeVisible();

  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download Excel', exact: true }).click();
  const path = testInfo.outputPath('owner-report.xlsx');
  await (await download).saveAs(path);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await readFile(path));
  expect(workbook.worksheets.map(sheet => sheet.name)).toEqual([
    'Report Summary', 'Sales Trend', 'Top Products', 'Inventory Stock', 'POS Transactions', 'Returns and Refunds',
  ]);
  const summary = workbook.getWorksheet('Report Summary');
  expect(summary.getImages()).toHaveLength(1);
  expect(summary.getCell('A5').fill.fgColor.argb).toBe('FFF36A21');
  expect(summary.getCell('B1').value).toBe('10th West Moto');
  expect(summary.getCell('B2').value).toBe('Owner Report');
  expect(summary.getCell('B3').value).toContain('Last 30 days');
  expect(summary.getCell('B4').value).toBeInstanceOf(Date);
  expect(summary.getCell('C1').master.address).toBe('B1');
  expect(sectionValues(summary, 'Sales Summary').slice(0, 4)).toEqual([1950, 3, 650, 2]);
  expect(sectionValues(summary, 'Profit and Loss')).toEqual([2100, 50, 100, 1950, 1100, 850, 43.59, 850]);
  expect(sectionValues(summary, 'POS Summary')).toEqual([3, 2, 1050, 1, 100]);
  expect(sectionValues(summary, 'Customer Activity')).toEqual([2, 1, 1.5, 50]);
  expect(sectionValues(summary, 'Most Active Customers')).toEqual(['Rider Jo', 2, 1300, 'Online']);

  const trend = workbook.getWorksheet('Sales Trend');
  expect(trend.getCell('A2').value.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  expect(trend.getColumn('A').width).toBeGreaterThanOrEqual(16);
  expect(trend.getCell('A2').numFmt).toBe('yyyy-mm-dd');
  expect(trend.getCell('C2').value).toBe(1950);
  expect(trend.getCell('C2').numFmt).toContain('₱');
  expect(trend.getCell('C2').border.bottom.style).toBe('thin');
  expect(trend.views[0].ySplit).toBe(1);
  const products = workbook.getWorksheet('Top Products');
  expect(products.getCell('A2').value).toBe(reportFixtures['top-products'][0].name);
  expect(products.getCell('C2').value).toBe(3);
  expect(products.getCell('A2').alignment.wrapText).toBe(true);
  expect(products.getRow(2).height).toBeGreaterThan(22);
  const inventory = workbook.getWorksheet('Inventory Stock');
  expect(sectionValues(inventory, 'Current Inventory').slice(0, 3)).toEqual([3, 27, 9200]);
  expect(sectionValues(inventory, 'Inventory Stock')).toEqual(['Parts', 3, 27, 2]);
  await expect(page.getByRole('cell', {name:'Incorrect part'})).toBeVisible();
  await expect(page.getByRole('cell', {name:'Lee'})).toBeVisible();
  const receipts = workbook.getWorksheet('POS Transactions');
  expect(receipts.getColumn(1).values.slice(2)).toEqual(['POS-CASH', 'POS-GCASH', 'POS-VOID']);
  expect(receipts.getCell('L3').value).toBe(100);
  expect(receipts.getCell('K4').value).toBe('Voided');
  for (const sheet of workbook.worksheets) sheet.eachRow(row => row.eachCell(cell => {
    if (typeof cell.value === 'string') expect(cell.value).not.toMatch(/private-fixture|\[object Object\]|^\s*\{/);
  }));
});

test('an account without Owner Reports access cannot reach the export controls', async ({ page }) => {
  const state = await staffFixture(page);
  await page.goto('/#/admin/reports');
  await expect(page).not.toHaveURL(/#\/admin\/reports$/);
  await expect(page.getByRole('button', { name: 'Download Excel', exact: true })).toHaveCount(0);
  expect(state.calls.some(call => call.path.startsWith('/reports/'))).toBe(false);
});

test('current and custom date filters apply to Excel, including empty dates on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ownerFixture(page);
  const datedSales = [
    { day: '2026-12-01', receipt: 'RANGE-ONE', amount: 650 },
    { day: '2026-12-08', receipt: 'RANGE-TWO', amount: 1300 },
  ];
  const requests = [];
  await page.route('**/api/reports/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    const key = pathname.split('/').at(-1);
    const range = searchParams.get('range');
    requests.push({ key, range, start: searchParams.get('start_date'), end: searchParams.get('end_date') });
    const [start, end] = range === 'custom'
      ? [searchParams.get('start_date'), searchParams.get('end_date')]
      : range === 'daily' ? ['2026-12-08', '2026-12-08'] : ['2026-12-01', '2026-12-08'];
    const matches = datedSales.filter(({ day }) => day >= start && day <= end);
    const rows = matches.map(({ day, receipt, amount }) => ({
      id: receipt, receipt_number: receipt, created_at: day + 'T02:00:00Z', net_amount: amount, status: 'paid',
    }));
    const total = matches.reduce((sum, { amount }) => sum + amount, 0);
    const data = {
      ...reportFixtures,
      sales: { total_revenue: total, total_orders: rows.length, pos_orders: rows.length },
      pos: { total_revenue: total, total_sales: rows.length, transaction_count: rows.length, sales: rows },
      'daily-trend': matches.map(({ day, amount }) => ({ date: day, revenue: amount })),
      'top-products': rows.length ? reportFixtures['top-products'] : [],
      customers: rows.length ? reportFixtures.customers : { total: 0, new_this_month: 0, average_order_count: 0, most_active: [] },
    };
    return route.fulfill({ json: data[key] });
  });
  await page.goto('/#/admin/reports');
  await page.getByRole('button', { name: 'POS', exact: true }).click();
  await page.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(page.getByText('₱1,300.00', { exact: true }).first()).toBeVisible();
  const today = new ExcelJS.Workbook();
  await today.xlsx.load(await downloadReport(page));
  expect(today.getWorksheet('Report Summary').getCell('B3').value).toContain('Today');
  expect(today.getWorksheet('POS Transactions').getColumn(1).values.slice(2)).toEqual(['RANGE-TWO']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  for (const [start, end, expected] of [
    ['2026-12-01', '2026-12-08', ['RANGE-ONE', 'RANGE-TWO']],
    ['2026-12-01', '2026-12-01', ['RANGE-ONE']],
    ['2026-11-01', '2026-11-08', ['No data available']],
  ]) {
    await page.getByLabel('Start date').fill(start);
    await page.getByLabel('End date').fill(end);
    await page.getByRole('button', { name: 'Apply dates' }).click();
    await expect(page.getByText(`Reporting period ${start} to ${end}`)).toBeVisible();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await downloadReport(page));
    const summary = workbook.getWorksheet('Report Summary');
    expect(summary.getCell('B3').value).toContain(start === end ? start : `${start} to ${end}`);
    expect(workbook.getWorksheet('POS Transactions').getColumn(1).values.slice(2)).toEqual(expected);
    if (expected[0] === 'No data available') {
      expect(workbook.getWorksheet('Sales Trend').getCell('A2').value).toBe('No data available');
      expect(workbook.getWorksheet('Top Products').getCell('A2').value).toBe('No data available');
      expect(sectionValues(summary, 'Most Active Customers')[0]).toBe('No data available');
    }
    const filtered = requests.filter(request => request.range === 'custom' && request.start === start && request.end === end);
    expect(filtered.map(({ key }) => key).sort()).toEqual([
      'customers', 'daily-trend', 'pos', 'profit', 'returns-refunds', 'sales', 'sales-by-channel', 'top-products',
    ]);
  }
});

test('Owner Reports offers Excel only and preserves receipt rows and typed cells', async ({ page }) => {
  await ownerFixture(page);
  const sales = Array.from({length:90}, (_,i)=>({
    id:i+1, receipt_number:'QA-' + (i+1),created_at:'2026-10-02T00:15:00Z',cashier_name:'Lee',customer_name:'Jo',
    items:'Brake pad ×2, Bolt ×1',units:3,gross_amount:20.5,discount_amount:1,net_amount:19.5,refunded_amount:0,
    payment_method:'cash',status:'paid',pos_metadata:{private:'fixture-internal'},
  }));
  await page.route('**/api/reports/pos?**', route => {
    const short = new URL(route.request().url()).searchParams.get('range') === '7d';
    const rows = short ? sales.slice(0,1) : sales;
    return route.fulfill({json:{transaction_count:rows.length,total_sales:rows.length,total_revenue:19.5*rows.length,
      voided_sales:0,refunded_amount:0,payment_totals:{cash:19.5*rows.length},sales:rows,business_time_zone:'Asia/Manila'}});
  });
  await page.goto('/#/admin/reports');
  const tabs = page.getByRole('group',{name:'Report type'});
  for (const name of ['Products','Inventory','Financial','Returns','Customers','Sales','POS']) {
    await tabs.getByRole('button',{name,exact:true}).click();
    await expect(tabs.getByRole('button',{name,exact:true})).toHaveAttribute('aria-pressed','true');
    await expect(page.getByRole('button', {name:/CSV|PDF/i})).toHaveCount(0);
    await expect(page.getByRole('button', {name:'Download Excel', exact:true})).toHaveCount(1);
  }
  await page.getByRole('button',{name:'7 days',exact:true}).click();
  await expect(page.getByRole('cell',{name:'QA-1',exact:true})).toBeVisible();
  await expect(page.getByRole('cell',{name:'QA-2',exact:true})).toHaveCount(0);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await downloadReport(page));
  const cover = workbook.getWorksheet('Report Summary');
  expect(cover.getImages()).toHaveLength(1);
  expect(cover.getCell('B3').value).toContain('Last 7 days');
  const sheet = workbook.getWorksheet('POS Transactions');
  expect(sheet.rowCount).toBe(2);
  expect(sheet.getCell('A1').font.bold).toBe(true);
  expect(sheet.getCell('B2').value.toISOString()).toBe('2026-10-02T08:15:00.000Z');
  expect(sheet.getCell('I2').value).toBe(19.5);
  expect(sheet.getCell('I2').numFmt).toContain('0.00');
  expect(sheet.getColumn('E').width).toBeGreaterThanOrEqual(30);
  expect(sheet.getCell('E2').value).toBe('Brake pad ×2, Bolt ×1');
  await page.getByRole('button',{name:'30 days',exact:true}).click();
  await expect(page.getByRole('cell',{name:'QA-90',exact:true})).toBeAttached();
  const longerRange = new ExcelJS.Workbook();
  await longerRange.xlsx.load(await downloadReport(page));
  const allReceipts = longerRange.getWorksheet('POS Transactions');
  expect(allReceipts.rowCount).toBe(91);
  expect(allReceipts.getCell('A91').value).toBe('QA-90');
  expect(allReceipts.getRow(2).values).not.toContain('fixture-internal');
});
