import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import ExcelJS from 'exceljs/dist/exceljs.min.js';
import { ownerFixture } from './ownerPhaseFixture.js';

test('Owner report downloads preserve receipt rows, typed cells and paginated print headers', async ({page}, testInfo) => {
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
  }
  await page.getByRole('button',{name:'7 days',exact:true}).click();
  await expect(page.getByRole('cell',{name:'QA-1',exact:true})).toBeVisible();
  await expect(page.getByRole('cell',{name:'QA-2',exact:true})).toHaveCount(0);
  async function download(label) {
    const pending = page.waitForEvent('download');
    await page.getByRole('button',{name:label,exact:true}).first().click();
    return readFile(await (await pending).path());
  }
  const csv = (await download('CSV')).toString('utf8');
  expect(csv).toContain('10th West Moto');
  expect(csv).toContain('POS Sales Report');
  expect(csv).toContain('Last 7 days');
  expect(csv).toContain('Generated');
  expect(csv).toContain('"20.50","1.00","19.50"');
  expect(csv).not.toMatch(/QA-2|fixture-internal|pos_metadata|\[object Object\]/);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await download('Excel'));
  const cover = workbook.getWorksheet('Report');
  expect(cover.getImages()).toHaveLength(1);
  expect(cover.getCell('B3').value).toContain('Last 7 days');
  const sheet = workbook.getWorksheet('POS transactions');
  expect(sheet.rowCount).toBe(2);
  expect(sheet.getCell('A1').font.bold).toBe(true);
  expect(sheet.getCell('B2').value.toISOString()).toBe('2026-10-02T08:15:00.000Z');
  expect(sheet.getCell('I2').value).toBe(19.5);
  expect(sheet.getCell('I2').numFmt).toContain('0.00');
  expect(sheet.getColumn('E').width).toBeGreaterThanOrEqual(30);
  expect(sheet.getCell('E2').value).toBe('Brake pad ×2, Bolt ×1');
  await page.getByRole('button',{name:'30 days',exact:true}).click();
  await expect(page.getByRole('cell',{name:'QA-90',exact:true})).toBeAttached();
  await page.evaluate(() => {
    const open = window.open.bind(window);
    window.open = (...args) => { const popup = open(...args); popup.print = () => {}; return popup; };
  });
  const pending = page.waitForEvent('popup');
  await page.getByRole('button',{name:'PDF',exact:true}).click();
  const print = await pending;
  await expect(print.locator('h1')).toHaveText('POS Sales Report');
  await expect(print.locator('header')).toContainText('Last 30 days');
  await expect(print.locator('header img')).toBeVisible();
  await expect.poll(() => print.locator('header img').evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  const table = print.locator('section').filter({has:print.getByRole('heading',{name:'POS transactions'})}).locator('table');
  await expect(table.locator('tbody tr')).toHaveCount(90);
  await expect(table.locator('thead')).toHaveCSS('display','table-header-group');
  await expect(table).toContainText('₱19.50');
  const pdf = await print.pdf({preferCSSPageSize:true, printBackground:true, path:testInfo.outputPath('pos-report.pdf')});
  expect(pdf.toString('latin1').match(/\/Type \/Page\b/g).length).toBeGreaterThan(1);
  await print.close();
  await tabs.getByRole('button',{name:'Sales',exact:true}).click();
  const ownerCsv = (await download('CSV')).toString('utf8');
  for (const title of ['Owner Report','Sales Summary','Top Products','Inventory Stock','POS Summary']) expect(ownerCsv).toContain(title);
});
