const humanizeKey = (key) => String(key || '')
  .replaceAll('_', ' ')
  .replace(/\b\w/g, (character) => character.toUpperCase());

const column = (key, label = humanizeKey(key), type = 'text', width = 18) => ({ key, label, type, width });
const money = (key, label) => column(key, label, 'money');
const count = (key, label) => column(key, label, 'number');
const normalizeCell = value => value == null || typeof value === 'object' ? '' : value;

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

export function buildOwnerReportSections({ salesReport, salesTrend, topProducts, stockLevels, stockOverview, profitReport, posReport, returnReport, customerActivity }) {
  const zone = posReport?.business_time_zone || 'Asia/Manila';
  function section(title, columns, records = []) {
    // Explicit columns are also the public projection for the Excel export.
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
