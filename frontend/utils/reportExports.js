const humanizeKey = (key) => String(key || '')
  .replaceAll('_', ' ')
  .replace(/\b\w/g, (character) => character.toUpperCase());

const BRAND = '10th West Moto';
const column = (key, label = humanizeKey(key), type = 'text', width = 18) => ({ key, label, type, width });
const money = (key, label) => column(key, label, 'money');
const count = (key, label) => column(key, label, 'number');
const currency = new Intl.NumberFormat('en-PH', { style:'currency', currency:'PHP' });

const normalizeCell = value => value == null || typeof value === 'object' ? '' : value;
const columnsFor = (rows, columns) => columns || Object.keys(rows[0] || {}).map(key => column(key));
const display = (value, type) => type === 'money' && typeof value === 'number' ? currency.format(value) : normalizeCell(value);
const csvCell = (value, guardFormula = typeof value === 'string') => {
  const text = String(value ?? '');
  const safe = guardFormula && /^\s*[=+@-]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
};
const rowsToCsv = (rows = [], columns = null) => {
  const fields = columnsFor(rows, columns);
  return [
    fields.map(field => csvCell(field.label)).join(','),
    ...rows.map(row => fields.map(({key,type}) => {
      const value = row[key];
      return type === 'money' && typeof value === 'number'
        ? csvCell(value.toFixed(2), false)
        : csvCell(normalizeCell(value));
    }).join(',')),
  ].join('\r\n');
};

const reportDate = () => new Date().toISOString().slice(0, 10);
const localTime = (value, timeZone) => value ? new Intl.DateTimeFormat('sv-SE', {
  timeZone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit',
}).format(new Date(value)) : '';

export const downloadFile = (filename, blob) => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export const downloadCsv = ({ filename, title, rangeLabel, sections, generatedAt }) => {
  const content = [
    [BRAND, title], ['Reporting period', rangeLabel], ['Generated', generatedAt], [],
  ].map(row => row.map(value => csvCell(value)).join(',')).join('\r\n') + '\r\n' + sections
    .filter(section => section.rows.length || section.title === 'POS transactions')
    .map(section => [csvCell(section.title), rowsToCsv(section.rows, section.columns)].join('\r\n'))
    .join('\r\n\r\n');
  downloadFile(filename + '_' + reportDate() + '.csv', new Blob(['\uFEFF', content, '\r\n'], {type:'text/csv;charset=utf-8'}));
};

const escapeHtml = (value) => String(normalizeCell(value))
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&#39;');

const tableHtml = (section) => {
  if (!section.rows?.length) return '';
  const columns = columnsFor(section.rows, section.columns);
  return `
    <section>
      <h2>${escapeHtml(section.title)}</h2>
      <table>
        <thead><tr>${columns.map((column) => `<th>${escapeHtml(column.label)}</th>`).join('')}</tr></thead>
        <tbody>${section.rows.map((row) => `<tr>${columns.map((column) => `<td>${escapeHtml(display(row[column.key], column.type))}</td>`).join('')}</tr>`).join('')}</tbody>
      </table>
    </section>`;
};

export const openDataReportPdf = async ({ title, rangeLabel, sections, generatedAt }) => {
  const printableSections = sections.filter((section) => section.rows?.length);
  if (!printableSections.length) return false;
  const printWindow = window.open('about:blank', '_blank');
  if (!printWindow) return false;
  printWindow.opener = null;

  let logoUrl;
  try {
    const logo = await fetch('/brand/10th-west-logo.png');
    if (!logo.ok) throw new Error('Could not load the report logo.');
    logoUrl = URL.createObjectURL(await logo.blob());
  } catch (error) {
    printWindow.close();
    throw error;
  }
  if (printWindow.closed) {
    URL.revokeObjectURL(logoUrl);
    return false;
  }

  printWindow.document.open();
  printWindow.document.write(`<!doctype html>
    <html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
    <style>
      @page { size: A4 landscape; margin: 14mm 10mm 16mm; }
      * { box-sizing: border-box; }
      body { print-color-adjust:exact; margin: 0; color: #172033; font: 10px/1.35 Arial, sans-serif; }
      header { border-bottom: 2px solid #f36a21; margin-bottom: 16px; padding-bottom: 10px; }
      .report-brand { display:flex; align-items:center; gap:14px; margin-bottom:12px; color:#111c3d; }
      .report-brand img { width:64px; height:68px; object-fit:contain; background:#000; print-color-adjust:exact; }
      .report-brand strong { font-size:16px; }
      h1 { font-size: 21px; margin: 0 0 4px; }
      h2 { break-after: avoid; font-size: 14px; margin: 18px 0 6px; }
      p { color: #526078; margin: 2px 0; }
      table { border-collapse: collapse; table-layout: auto; width: 100%; }
      thead { display: table-header-group; }
      tr { break-inside: avoid; page-break-inside: avoid; }
      th, td { border: 1px solid #d8dee9; padding: 5px 6px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
      th { background: #111c3d; color: #fff; font-size: 9px; text-transform: uppercase; }
      tbody tr:nth-child(even) { background: #f6f8fb; }
      section { break-inside: auto; }
    </style></head><body>
      <header><div class="report-brand"><img src="${escapeHtml(logoUrl)}" alt="10th West Motorcycle Parts & Accessories" width="64" height="68"><div><strong>10th West Moto</strong><p>Motorcycle Parts & Accessories</p></div></div><h1>${escapeHtml(title)}</h1><p>Reporting period: ${escapeHtml(rangeLabel)}</p><p>Generated: ${escapeHtml(generatedAt)}</p></header>
      ${printableSections.map(tableHtml).join('')}

    </body></html>`);
  printWindow.document.close();
  try {
    await printWindow.document.images[0].decode();
    if (!printWindow.closed) printWindow.print();
  } catch (error) {
    printWindow.close();
    throw error;
  } finally {
    URL.revokeObjectURL(logoUrl);
  }
  return true;
};

export function buildOwnerReportSections({ salesReport, salesTrend, topProducts, stockLevels, stockOverview, profitReport, posReport, returnReport, customerActivity }) {
  const zone = posReport?.business_time_zone || 'Asia/Manila';
  function section(title, columns, records = []) {
    // Explicit columns are also the public projection for every download format.
    const rows = records.map(record => Object.fromEntries(columns.map(({ key, type }) => {
      let value = normalizeCell(record[key]);
      if (value !== '' && ['money','number'].includes(type) && Number.isFinite(Number(value))) value = Number(value);
      if (type === 'datetime') value = localTime(value, zone);
      if (type === 'date') value = String(value).slice(0,10);
      return [key, value];
    }))).filter(record => Object.values(record).some(value => value !== ''));
    return { title, columns, rows };
  }
  const transactions = (posReport?.sales || []).map(sale => ({
    ...sale, receipt_number:sale.receipt_number || String(sale.id), customer_name:sale.customer_name || 'Walk-in',
    status:sale.voided_at || sale.status === 'cancelled' ? 'Voided' : sale.status,
  }));
  return [
    section('Sales Summary', [money('total_revenue','Total sales'),count('total_orders'),money('average_order_value'),count('pos_orders','POS orders')], salesReport ? [salesReport] : []),
    section('Sales Trend', [column('date','Date','date'),count('order_count'),money('revenue'),count('online_orders'),count('pos_orders','POS orders')], salesTrend),
    section('Top Products', [column('name','Product','text',32),column('part_number','Part number'),count('quantity_sold'),money('total_revenue')], topProducts),
    section('Current Inventory', [count('total_products'),count('total_stock'),money('total_inventory_value','Inventory value')], stockOverview ? [stockOverview] : []),
    section('Inventory Stock', [column('category'),count('product_count'),count('total_stock'),count('low_stock_items')], stockLevels),
    section('Profit and Loss', [money('total_revenue','Gross revenue'),money('total_cost'),money('gross_profit'),money('net_profit'),count('profit_margin','Margin (%)')], profitReport ? [{
      ...profitReport,
      total_revenue: profitReport.total_revenue ?? salesReport?.total_revenue,
      total_cost: profitReport.profit_exact ? profitReport.total_cost : 'Not computable',
      gross_profit: profitReport.profit_exact ? profitReport.gross_profit : 'Not computable',
      net_profit: profitReport.profit_exact ? profitReport.net_profit : 'Not computable',
      profit_margin: profitReport.profit_exact ? profitReport.profit_margin : 'Not computable',
    }] : []),
    section('POS Summary', [count('transaction_count','Transactions'),count('total_sales','Completed sales'),money('total_revenue','Net revenue'),
      count('voided_sales','Voided sales'),money('refunded_amount','Settled refunds')], posReport ? [posReport] : []),
    section('POS payment totals', [column('method','Payment method'),money('net','Net revenue')],
      Object.entries(posReport?.payment_totals || {}).map(([method,net]) => ({method,net}))),
    section('POS transactions', [
      column('receipt_number','Transaction/Receipt #','text',26),column('created_at','Date/time','datetime',23),
      column('cashier_name','Cashier'),column('customer_name','Customer'),column('items','Items','text',40),count('units','Quantity'),
      money('gross_amount','Gross amount'),money('discount_amount','Discount'),money('net_amount','Net amount'),
      column('payment_method','Payment method'),column('status','Status'),money('refunded_amount','Refund'),
      column('void_reason','Void reason','text',28),
    ], transactions),
    section('Returns Summary', [count('total_returns'),count('pending_returns'),count('processed_refunds'),money('refunded_amount')], returnReport ? [returnReport] : []),
    section('Returns and Refunds', [count('id','Return #'),count('order_id','Order #'),column('status'),
      column('refund_status','Refund status'),money('refund_amount','Requested amount'),money('processed_refund','Refund amount'),column('refund_method')], returnReport?.returns),
    section('Customer Activity', [count('total','Total customers'),count('newThisMonth','New this month'),count('averageOrderCount','Avg orders per customer')], customerActivity ? [customerActivity] : []),
    section('Most Active Customers', [column('name','Customer','text',30),count('orders'),money('total','Total spent')], customerActivity?.mostActive),
  ];
}

export function ownerReportMetadata({ range, startDate, endDate }, zone = 'Asia/Manila') {
  const generated = localTime(new Date(), zone);
  const dates = startDate === endDate ? startDate : `${startDate} to ${endDate}`;
  const period = range === 'custom' ? dates : range === 'daily' ? `Today (${generated.slice(0, 10)})` : `Last ${parseInt(range, 10)} days`;
  return {
    title: 'Owner Report',
    filename: `owner-report_${range === 'custom' ? dates.replaceAll(' ', '_') : range}`,
    rangeLabel: `${period} (${zone})`,
    generatedAt: `${generated} (${zone})`,
  };
}

export const __testing = { humanizeKey, rowsToCsv, escapeHtml, tableHtml };
