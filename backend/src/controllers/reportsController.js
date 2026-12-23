import { resolveStoreSellingPrice, roundCurrency } from '../services/catalogPricing.js';
import pool from '../config/database.js';
import { isDatabaseConnectivityError, shouldUseDatabaseReadFallback, supabaseRestFetch } from '../services/supabaseRest.js';

const REVENUE_ORDER_STATUSES = ['paid', 'processing', 'packed', 'ready_for_pickup', 'shipped', 'out_for_delivery', 'delivered'];
const REVENUE_ORDER_STATUS_SQL = REVENUE_ORDER_STATUSES.map((status) => `'${status}'`).join(', ');
const PAID_REPORT_STATUSES = new Set(REVENUE_ORDER_STATUSES);
const BUSINESS_TIME_ZONE = process.env.BUSINESS_TIME_ZONE || 'Asia/Manila';
const RANGE_DAYS = { daily: 0, weekly: 7, '7d': 7, monthly: 30, '30d': 30, '90d': 90 };
const businessClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: BUSINESS_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const recognizedSaleSql = (alias) => `${alias}.status IN (${REVENUE_ORDER_STATUS_SQL})
  AND ${alias}.payment_status IN ('paid', 'partially_refunded')
  AND COALESCE(${alias}.integrity_status, 'valid') = 'valid'
  AND EXISTS (SELECT 1 FROM order_items valid_items WHERE valid_items.order_id = ${alias}.id)`;

const buildDateFilter = ({ range = '30d', startDate, endDate, alias = 'o', startIndex = 1 } = {}) => {
  const column = `${alias}.created_at`;
  const normalizedRange = String(range || '30d').toLowerCase();
  if (startDate && endDate) {
    return {
      sql: `AND ${column} >= ($${startIndex + 1}::date::timestamp AT TIME ZONE $${startIndex})
        AND ${column} < (($${startIndex + 2}::date + 1)::timestamp AT TIME ZONE $${startIndex})`,
      params: [BUSINESS_TIME_ZONE, startDate, endDate],
    };
  }
  const days = RANGE_DAYS[normalizedRange] ?? 30;
  return {
    sql: days === 0
      ? `AND (${column} AT TIME ZONE $${startIndex})::date = (NOW() AT TIME ZONE $${startIndex})::date`
      : `AND (${column} AT TIME ZONE $${startIndex}) >= (NOW() AT TIME ZONE $${startIndex}) - ($${startIndex + 1}::int * INTERVAL '1 day')`,
    params: days === 0 ? [BUSINESS_TIME_ZONE] : [BUSINESS_TIME_ZONE, days],
  };
};

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const resolveDateWindow = ({ range = 'daily', start_date, end_date, days } = {}) => {
  if (start_date && end_date) return { start: `${start_date} 00:00:00`, end: `${end_date} 23:59:59` };
  const now = businessClock.format(new Date());
  const span = days ?? RANGE_DAYS[range] ?? 30;
  if (span === 0) return { start: `${now.slice(0, 10)} 00:00:00`, end: `${now.slice(0, 10)} 23:59:59` };
  const start = new Date(now.replace(' ', 'T') + 'Z');
  start.setUTCDate(start.getUTCDate() - span);
  return { start: start.toISOString().slice(0, 19).replace('T', ' ') };
};

const getReportOrdersFallback = async (filters = {}) => {
  const { start, end } = resolveDateWindow(filters);
  // Bound the REST read in UTC, then apply the exact business wall-clock range.
  const dayMs = 86_400_000;
  const utcBound = (local, offset) => new Date(Date.parse(local.replace(' ', 'T') + 'Z') + offset).toISOString();
  const bounds = [`created_at.gte.${utcBound(start, -dayMs)}`];
  if (end) bounds.push(`created_at.lte.${utcBound(end, dayMs)}`);
  const orders = await supabaseRestFetch('orders', {
    select: 'id,total_amount,discount_amount,source,status,payment_status,integrity_status,user_id,created_at',
    status: `in.(${REVENUE_ORDER_STATUSES.join(',')})`,
    and: `(${bounds.join(',')})`,
    order: 'created_at.desc',
    limit: 5000,
  }).catch((error) => {
    console.error('Reports orders Supabase REST fallback error:', error);
    return [];
  });

  return (Array.isArray(orders) ? orders : [])
    .filter((order) => PAID_REPORT_STATUSES.has(String(order.status || '').toLowerCase())
      && ['paid', 'partially_refunded'].includes(String(order.payment_status || '').toLowerCase())
      && String(order.integrity_status || 'valid') === 'valid')
    .filter((order) => {
      const date = new Date(order.created_at);
      if (!Number.isFinite(date.getTime())) return false;
      const local = businessClock.format(date);
      return local >= start && (!end || local <= end);
    });
};

const getProductsFallback = async () => {
  const products = await supabaseRestFetch('products', {
    is_deleted: 'is.false',
    select: 'id,name,sku,part_number,image,price,store_selling_price,buying_price,stock_quantity,low_stock_threshold,category_id,categories(name)',
    limit: 5000,
  }).catch((error) => {
    console.error('Reports products Supabase REST fallback error:', error);
    return [];
  });

  return Array.isArray(products) ? products : [];
};

const getOrderItemsFallback = async (orderIds) => {
  if (!orderIds.length) return [];
  const items = await supabaseRestFetch('order_items', {
    select: 'id,order_id,product_id,product_name,sku_snapshot,quantity,product_price,unit_cost_snapshot',
    order_id: `in.(${orderIds.join(',')})`,
    limit: 10000,
  }).catch((error) => {
    console.error('Reports order items Supabase REST fallback error:', error);
    return [];
  });

  return Array.isArray(items) ? items : [];
};

const salesReportFallback = async ({ range = 'daily', start_date, end_date } = {}) => {
  const orders = await getReportOrdersFallback({ range, start_date, end_date });
  const totalRevenue = orders.reduce((sum, order) => sum + toNumber(order.total_amount), 0);
  const totalDiscounts = orders.reduce((sum, order) => sum + toNumber(order.discount_amount), 0);
  const onlineOrders = orders.filter((order) => order.source === 'online');
  const posOrders = orders.filter((order) => order.source === 'pos');

  return {
    range,
    start_date: start_date || null,
    end_date: end_date || null,
    total_orders: orders.length,
    total_revenue: totalRevenue,
    average_order_value: orders.length ? totalRevenue / orders.length : 0,
    total_discounts: totalDiscounts,
    online_orders: onlineOrders.length,
    pos_orders: posOrders.length,
    online_revenue: onlineOrders.reduce((sum, order) => sum + toNumber(order.total_amount), 0),
    pos_revenue: posOrders.reduce((sum, order) => sum + toNumber(order.total_amount), 0),
  };
};

const stockLevelsFallback = async () => summarizeStock(await getProductsFallback());
const summarizeStock = (products) => {
  const lowStock = [];
  const inventoryValue = priceOf => {
    let total = 0;
    for (const product of products) {
      if (!toNumber(product.stock_quantity)) continue;
      const price = priceOf(product);
      if (price == null) return null;
      total += product.stock_quantity * price;
    }
    return roundCurrency(total);
  };
  const totalStock = products.reduce((sum, product) => sum + toNumber(product.stock_quantity), 0);
  const byCategory = new Map();

  products.forEach((product) => {
    const category = (product.categories?.name || product.category_name)?.trim() || 'No category assigned';
    const current = byCategory.get(category) || { category, product_count: 0, total_stock: 0, low_stock_items: 0 };
    current.product_count += 1;
    current.total_stock += toNumber(product.stock_quantity);
    if (toNumber(product.stock_quantity) <= toNumber(product.low_stock_threshold)) {
      current.low_stock_items += 1;
      lowStock.push({ name: product.name, sku: product.sku || product.part_number, category,
        stock: toNumber(product.stock_quantity), threshold: product.low_stock_threshold });
    }
    byCategory.set(category, current);
  });

  return {
    overview: {
      total_products: products.length,
      total_stock: totalStock,
      out_of_stock_count: products.filter((product) => toNumber(product.stock_quantity) === 0).length,
      low_stock_count: products.filter((product) => toNumber(product.stock_quantity) > 0 && toNumber(product.stock_quantity) <= toNumber(product.low_stock_threshold)).length,
      in_stock_count: products.filter((product) => toNumber(product.stock_quantity) > toNumber(product.low_stock_threshold)).length,
      total_inventory_value: inventoryValue(p => p.buying_price),
      potential_revenue: inventoryValue(resolveStoreSellingPrice),
    },
    low_stock: lowStock.sort((a, b) => a.stock - b.stock),
    by_category: Array.from(byCategory.values()).sort((a, b) => b.total_stock - a.total_stock),
  };
};

const topProductsFallback = async ({ limit = 10, range, start_date, end_date } = {}) => {
  const orders = await getReportOrdersFallback({ range, start_date, end_date });
  const orderIds = orders.map((order) => Number(order.id)).filter(Boolean);
  const [items, products] = await Promise.all([getOrderItemsFallback(orderIds), getProductsFallback()]);
  const productMap = new Map(products.map((product) => [Number(product.id), product]));
  const totals = new Map();

  items.forEach((item) => {
    const productId = Number(item.product_id);
    const product = productMap.get(productId);
    const current = totals.get(productId) || {
      ...(product || {}),
      id: productId,
      name: product?.name || item.product_name || `Archived product #${productId}`,
      part_number: product?.part_number || item.sku_snapshot || null,
      category_name: product?.categories?.name || product?.category_name || 'Archived',
      order_count: 0,
      estimated_profit: 0,
      total_sold: 0,
      quantity_sold: 0,
      total_revenue: 0,
    };
    current.orderIds ??= new Set();
    current.orderIds.add(item.order_id);
    current.order_count = current.orderIds.size;
    current.total_sold += toNumber(item.quantity);
    current.quantity_sold += toNumber(item.quantity);
    if (item.unit_cost_snapshot == null || item.product_price == null) current.estimated_profit = null;
    else if (current.estimated_profit != null) current.estimated_profit += (item.product_price - item.unit_cost_snapshot) * item.quantity;
    current.total_revenue += toNumber(item.product_price) * toNumber(item.quantity);
    totals.set(productId, current);
  });

  return Array.from(totals.values()).map(row => {
    delete row.orderIds;
    row.margin = row.estimated_profit != null && row.total_revenue > 0 ? 100 * row.estimated_profit / row.total_revenue : null;
    return row;
  }).sort((a, b) => b.total_sold - a.total_sold)
    .slice(0, limit === 'all' ? totals.size : Math.max(1, Number.parseInt(limit, 10) || 10));
};

const dailyTrendFallback = async (filters) => {
  const orders = await getReportOrdersFallback(filters);
  const grouped = new Map();

  orders.forEach((order) => {
    const key = businessClock.format(new Date(order.created_at)).slice(0, 10);
    const current = grouped.get(key) || { date: key, order_count: 0, revenue: 0, online_orders: 0, pos_orders: 0 };
    current.orderIds ??= new Set();
    current.orderIds.add(item.order_id);
    current.order_count = current.orderIds.size;
    current.revenue += toNumber(order.total_amount);
    if (order.source === 'online') current.online_orders += 1;
    if (order.source === 'pos') current.pos_orders += 1;
    grouped.set(key, current);
  });

  return Array.from(grouped.values()).sort((a, b) => a.date.localeCompare(b.date));
};

const profitReportFallback = async ({ range, start_date, end_date } = {}) => {
  const orders = await getReportOrdersFallback({ range, start_date, end_date });
  // REST order reads omit return-state orders and cannot prove settled refunds.
  // Preserve the available sales totals without publishing an exact profit.
  return {
    total_orders: orders.length,
    total_revenue: orders.reduce((sum, order) => sum + toNumber(order.total_amount), 0),
    total_discounts: orders.reduce((sum, order) => sum + toNumber(order.discount_amount), 0),
    total_cost: null,
    gross_profit: null,
    profit_margin: null,
    net_profit: null,
    profit_exact: false,
    incomplete: true,
    business_time_zone: BUSINESS_TIME_ZONE,
  };
};

// Get sales report by date range
export const getSalesReport = async (req, res) => {
  const { range = 'daily', start_date, end_date } = req.query;

  try {
    if (shouldUseDatabaseReadFallback()) {
      return res.json(await salesReportFallback({ range, start_date, end_date }));
    }

    const dateFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date });

    const result = await pool.query(`
      SELECT 
        COUNT(DISTINCT o.id) as total_orders,
        COALESCE(SUM(o.total_amount), 0) as total_revenue,
        COALESCE(AVG(o.total_amount), 0) as average_order_value,
        COALESCE(SUM(o.discount_amount), 0) as total_discounts,
        COUNT(DISTINCT CASE WHEN o.source = 'online' THEN o.id END) as online_orders,
        COUNT(DISTINCT CASE WHEN o.source = 'pos' THEN o.id END) as pos_orders,
        COALESCE(SUM(CASE WHEN o.source = 'online' THEN o.total_amount ELSE 0 END), 0) as online_revenue,
        COALESCE(SUM(CASE WHEN o.source = 'pos' THEN o.total_amount ELSE 0 END), 0) as pos_revenue
      FROM orders o
      WHERE ${recognizedSaleSql('o')}
      ${dateFilter.sql}
    `, dateFilter.params);

    const stats = result.rows[0];
    const localNow = '(NOW() AT TIME ZONE $1)';
    const custom = start_date && end_date;
    const start = custom ? '$2::date::timestamp' : dateFilter.params.length === 1
      ? `date_trunc('day', ${localNow})` : `${localNow} - $2::int * INTERVAL '1 day'`;
    const length = custom ? '($3::date - $2::date + 1)' : dateFilter.params.length === 1 ? '1' : '$2::int';
    const breakdown = await pool.query(`
      SELECT o.status::text AS status, lower(o.payment_method::text) AS method,
             COUNT(*)::int AS orders, SUM(o.total_amount) FILTER (WHERE ${recognizedSaleSql('o')}) AS revenue
      FROM orders o WHERE COALESCE(o.integrity_status, 'valid') = 'valid'
        AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id=o.id)
        ${dateFilter.sql}
      GROUP BY 1,2
    `, dateFilter.params);
    const prior = await pool.query(`
      SELECT COALESCE(SUM(o.total_amount),0) AS revenue FROM orders o
      WHERE ${recognizedSaleSql('o')}
        AND o.created_at >= ((${start} - ${length} * INTERVAL '1 day') AT TIME ZONE $1)
        AND o.created_at < ((${start}) AT TIME ZONE $1)
    `, dateFilter.params);
    const counts = { paid: 0, pending: 0, cancelled: 0, other: 0 };
    const payments = new Map();
    for (const { status, orders, method, revenue } of breakdown.rows) {
      if (['paid','delivered','completed'].includes(status)) counts.paid += orders;
      else if (['pending','payment_pending','processing','packed','ready_for_pickup','shipped','out_for_delivery'].includes(status)) counts.pending += orders;
      else if (status === 'cancelled') counts.cancelled += orders;
      else counts.other += orders;
      const key = method || 'unspecified';
      if (revenue != null) payments.set(key, roundCurrency((payments.get(key) || 0) + Number(revenue)));
    }

    res.json({
      range,
      start_date: start_date || null,
      end_date: end_date || null,
      total_orders: parseInt(stats.total_orders),
      total_revenue: parseFloat(stats.total_revenue),
      average_order_value: parseFloat(stats.average_order_value),
      total_discounts: parseFloat(stats.total_discounts),
      online_orders: parseInt(stats.online_orders),
      pos_orders: parseInt(stats.pos_orders),
      online_revenue: parseFloat(stats.online_revenue),
      previous_revenue: Number(prior.rows[0].revenue),
      status_counts: counts,
      payment_totals: Object.fromEntries(payments),
      pos_revenue: parseFloat(stats.pos_revenue)
    });
  } catch (error) {
    console.error('Sales report error:', error);
    if (isDatabaseConnectivityError(error)) {
      return res.json(await salesReportFallback({ range, start_date, end_date }));
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// Get sales by channel
export const getSalesByChannel = async (req, res) => {
  const { range = '30d', start_date, end_date } = req.query;

  try {
    if (shouldUseDatabaseReadFallback()) {
      const report = await salesReportFallback({ range: 'custom', start_date, end_date });
      return res.json([
        { channel: 'online', order_count: report.online_orders, total_revenue: report.online_revenue, avg_order_value: report.online_orders ? report.online_revenue / report.online_orders : 0 },
        { channel: 'pos', order_count: report.pos_orders, total_revenue: report.pos_revenue, avg_order_value: report.pos_orders ? report.pos_revenue / report.pos_orders : 0 },
      ].filter((row) => row.order_count > 0));
    }

    const dateFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date, alias: 'orders' });

    const result = await pool.query(`
      SELECT 
        source as channel,
        COUNT(*) as order_count,
        COALESCE(SUM(total_amount), 0) as total_revenue,
        COALESCE(AVG(total_amount), 0) as avg_order_value
      FROM orders
      WHERE ${recognizedSaleSql('orders')}
      ${dateFilter.sql}
      GROUP BY source
      ORDER BY total_revenue DESC
    `, dateFilter.params);

    res.json(result.rows.map(row => ({
      channel: row.channel,
      order_count: parseInt(row.order_count),
      total_revenue: parseFloat(row.total_revenue),
      avg_order_value: parseFloat(row.avg_order_value)
    })));
  } catch (error) {
    console.error('Sales by channel error:', error);
    if (isDatabaseConnectivityError(error)) {
      const report = await salesReportFallback({ range: 'custom', start_date, end_date });
      return res.json([
        { channel: 'online', order_count: report.online_orders, total_revenue: report.online_revenue, avg_order_value: report.online_orders ? report.online_revenue / report.online_orders : 0 },
        { channel: 'pos', order_count: report.pos_orders, total_revenue: report.pos_revenue, avg_order_value: report.pos_orders ? report.pos_revenue / report.pos_orders : 0 },
      ].filter((row) => row.order_count > 0));
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// Get stock levels report
export const getStockLevelsReport = async (req, res) => {
  try {
    if (shouldUseDatabaseReadFallback()) {
      return res.json(await stockLevelsFallback());
    }

    const result = await pool.query(`
      SELECT p.name, p.sku, p.part_number, p.stock_quantity, p.low_stock_threshold, p.buying_price,
             p.price, p.store_selling_price, c.name AS category_name
      FROM products p LEFT JOIN categories c ON c.id=p.category_id
      WHERE COALESCE(p.is_deleted,false)=false ORDER BY p.name
    `);
    res.json(summarizeStock(result.rows));
  } catch (error) {
    console.error('Stock levels report error:', error);
    if (isDatabaseConnectivityError(error)) {
      return res.json(await stockLevelsFallback());
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// Get top selling products
export const getTopProducts = async (req, res) => {
  const { limit = 10, range = '30d', start_date, end_date } = req.query;

  try {
    if (shouldUseDatabaseReadFallback()) {
      return res.json(await topProductsFallback({ limit, range, start_date, end_date }));
    }

    const dateFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date, startIndex: 2 });

    const all = limit === 'all';
    const result = await pool.query(`
      WITH lines AS (
        SELECT oi.* FROM order_items oi JOIN orders o ON oi.order_id = o.id
        WHERE ${recognizedSaleSql('o')} ${dateFilter.sql}
      ), totals AS (
        SELECT oi.product_id AS id,
          COALESCE(p.name, MAX(oi.product_name)) AS name,
          COALESCE(p.part_number, MAX(oi.sku_snapshot)) AS part_number,
          MAX(p.image) AS image, p.price, p.stock_quantity, c.name AS category_name,
          COALESCE(m.model_name,p.motorcycle_model) AS motorcycle_model,
          CASE WHEN GROUPING(oi.variant_name_snapshot)=0 THEN oi.variant_name_snapshot END AS variant,
          COUNT(DISTINCT oi.order_id) AS order_count, SUM(oi.quantity) AS total_sold,
          SUM(oi.product_price * oi.quantity) AS total_revenue,
          CASE WHEN COUNT(*) FILTER (WHERE oi.unit_cost_snapshot IS NULL OR oi.product_price IS NULL)=0
            THEN SUM((oi.product_price-oi.unit_cost_snapshot)*oi.quantity) END AS estimated_profit
        FROM lines oi LEFT JOIN products p ON oi.product_id = p.id
        LEFT JOIN categories c ON p.category_id=c.id
        LEFT JOIN motorcycle_models m ON m.id=p.motorcycle_model_id
        GROUP BY oi.product_id,p.id,c.name,m.model_name,GROUPING SETS ((),(oi.variant_name_snapshot))
        HAVING GROUPING(oi.variant_name_snapshot)=1 OR
          ($1::int IS NULL AND NULLIF(trim(oi.variant_name_snapshot),'') IS NOT NULL)
        UNION ALL
        SELECT p.id,p.name,p.part_number,p.image,p.price,p.stock_quantity,c.name,
          COALESCE(m.model_name,p.motorcycle_model),NULL,0,0,0,NULL
        FROM products p LEFT JOIN categories c ON p.category_id=c.id
        LEFT JOIN motorcycle_models m ON m.id=p.motorcycle_model_id
        WHERE $1::int IS NULL AND COALESCE(p.is_deleted,false)=false
          AND NOT EXISTS (SELECT 1 FROM lines WHERE product_id=p.id)
      )
      SELECT * FROM totals ORDER BY total_sold DESC, name, variant NULLS FIRST LIMIT $1
    `, [all ? null : limit, ...dateFilter.params]);

    const rows = result.rows.map(row => ({
      ...row,
      stock_quantity: toNumber(row.stock_quantity),
      price: toNumber(row.price),
      order_count: parseInt(row.order_count),
      total_sold: parseInt(row.total_sold),
      quantity_sold: parseInt(row.total_sold),
      total_revenue: parseFloat(row.total_revenue),
      estimated_profit: row.estimated_profit == null ? null : Number(row.estimated_profit),
      margin: row.estimated_profit != null && row.total_revenue > 0 ? 100 * row.estimated_profit / row.total_revenue : null,
    }));
    const variants = new Map();
    for (const row of rows) {
      if (!row.variant) continue;
      if (!variants.has(row.id)) variants.set(row.id, []);
      variants.get(row.id).push(row);
    }
    res.json(rows.filter(row => !row.variant).map(row => ({ ...row, variants: variants.get(row.id) || [] })));
  } catch (error) {
    console.error('Top products error:', error);
    if (isDatabaseConnectivityError(error)) {
      return res.json(await topProductsFallback({ limit, range, start_date, end_date }));
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// Get daily sales trend
export const getDailySalesTrend = async (req, res) => {
  const { days = 30, range, start_date, end_date } = req.query;
  const parsedDays = Math.min(365, Math.max(1, Number.parseInt(days, 10) || 30));
  const scoped = range || (start_date && end_date);
  const filters = scoped ? { range, start_date, end_date } : { days: parsedDays };
  const dateFilter = scoped
    ? buildDateFilter({ range, startDate: start_date, endDate: end_date, alias: 'orders' })
    : { sql: "AND (created_at AT TIME ZONE $1) >= (NOW() AT TIME ZONE $1) - ($2::int * INTERVAL '1 day')", params: [BUSINESS_TIME_ZONE, parsedDays] };

  try {
    if (shouldUseDatabaseReadFallback()) {
      return res.json(await dailyTrendFallback(filters));
    }

    const result = await pool.query(`
      SELECT 
        (created_at AT TIME ZONE $1)::date as date,
        COUNT(*) as order_count,
        COALESCE(SUM(total_amount), 0) as revenue,
        COUNT(CASE WHEN source = 'online' THEN 1 END) as online_orders,
        COUNT(CASE WHEN source = 'pos' THEN 1 END) as pos_orders
      FROM orders
      WHERE ${recognizedSaleSql('orders')}
        ${dateFilter.sql}
      GROUP BY (created_at AT TIME ZONE $1)::date
      ORDER BY date ASC
    `, dateFilter.params);

    res.json(result.rows.map(row => ({
      date: row.date,
      order_count: parseInt(row.order_count),
      revenue: parseFloat(row.revenue),
      online_orders: parseInt(row.online_orders),
      pos_orders: parseInt(row.pos_orders)
    })));
  } catch (error) {
    console.error('Daily sales trend error:', error);
    if (isDatabaseConnectivityError(error)) {
      return res.json(await dailyTrendFallback(filters));
    }
    res.status(500).json({ message: 'Server error' });
  }
};

// Get profit report (considering buying price)
// Return workflows replace delivered with a return/refund status. Keep those
// orders in their original sale period, excluding voids and unpaid attempts.
const returnedSaleSql = `o.status::text IN ('return_requested','return_approved','return_rejected','returned',
  'refund_processing','partially_refunded','refunded')
  AND (o.payment_status::text IN ('paid','partially_refunded','refunded')
       OR (o.status::text='refund_processing' AND o.payment_status::text='processing'))
  AND o.voided_at IS NULL AND COALESCE(o.integrity_status,'valid')='valid'
  AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id=o.id)`;

export const getProfitReport = async (req, res) => {
  const { range = '30d', start_date, end_date } = req.query;

  try {
    if (shouldUseDatabaseReadFallback()) {
      return res.json(await profitReportFallback({ range, start_date, end_date }));
    }

    const dateFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date });

    const result = await pool.query(`
      WITH valid_orders AS (
        SELECT o.id, o.total_amount, o.discount_amount,
               CASE WHEN o.payment_status::text='refunded' THEN o.total_amount ELSE COALESCE((
                 SELECT SUM(f.amount) FROM returns r JOIN refunds f ON f.return_id=r.id
                 WHERE r.order_id=o.id AND f.status::text IN ('succeeded','completed','paid')
               ),0) END AS refunds
        FROM orders o
        WHERE ((${recognizedSaleSql('o')}) OR (${returnedSaleSql}))
          ${dateFilter.sql}
      ), item_costs AS (
        SELECT oi.order_id,
               SUM((oi.quantity - COALESCE(oi.returned_quantity,0)) * oi.unit_cost_snapshot) AS order_cost,
               COUNT(*) FILTER (WHERE oi.unit_cost_snapshot IS NULL)::int AS missing_cost_lines
        FROM order_items oi
        WHERE oi.order_id IN (SELECT id FROM valid_orders)
        GROUP BY oi.order_id
      )
      SELECT COUNT(*) AS total_orders,
             COALESCE(SUM(vo.total_amount), 0) AS total_revenue,
             COALESCE(SUM(vo.refunds), 0) AS refunds,
             COALESCE(SUM(ic.order_cost), 0) AS known_total_cost,
             COALESCE(SUM(ic.missing_cost_lines), 0)::int AS missing_cost_lines,
             COALESCE(SUM(vo.discount_amount), 0) AS total_discounts
      FROM valid_orders vo
      LEFT JOIN item_costs ic ON ic.order_id = vo.id
    `, dateFilter.params);

    const stats = result.rows[0];
    const refunds = Number(stats.refunds);
    const revenue = roundCurrency(Number(stats.total_revenue) - refunds);
    const missingCostLines = parseInt(stats.missing_cost_lines);
    const profitExact = missingCostLines === 0;
    const cost = profitExact ? parseFloat(stats.known_total_cost) : null;
    const profit = profitExact ? roundCurrency(revenue - cost) : null;
    const margin = profitExact && revenue > 0 ? ((profit / revenue) * 100) : null;

    res.json({
      total_orders: parseInt(stats.total_orders),
      total_revenue: Number(stats.total_revenue),
      gross_revenue: roundCurrency(Number(stats.total_revenue) + Number(stats.total_discounts)),
      refunds,
      net_revenue: revenue,
      total_cost: cost,
      gross_profit: profit,
      profit_margin: margin === null ? null : parseFloat(margin.toFixed(2)),
      total_discounts: parseFloat(stats.total_discounts),
      net_profit: profit,
      profit_exact: profitExact,
      missing_cost_lines: missingCostLines,
      business_time_zone: BUSINESS_TIME_ZONE,
    });
  } catch (error) {
    console.error('Profit report error:', error);
    if (isDatabaseConnectivityError(error)) {
      return res.json(await profitReportFallback({ range, start_date, end_date }));
    }
    res.status(500).json({ message: 'Server error' });
  }
};

export const getPosSalesReport = async (req, res) => {
  const { range = '30d', start_date, end_date } = req.query;
  try {
    const dateFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date });
    const result = await pool.query(`
      SELECT o.id, o.receipt_number, o.status, o.payment_status, o.payment_method,
             o.total_amount, o.discount_amount, o.voided_at, o.void_reason, o.created_at,
             cashier.name AS cashier_name, COALESCE(customer.name, o.guest_name) AS customer_name,
             lines.items, lines.item_lines, lines.units, refunds.amount AS settled_refunds
      FROM orders o
      LEFT JOIN users cashier ON cashier.id = o.cashier_id
      LEFT JOIN users customer ON customer.id = o.user_id
      JOIN LATERAL (
        SELECT COUNT(*)::int AS item_lines, SUM(oi.quantity)::int AS units,
               STRING_AGG(CONCAT_WS(' ', oi.product_name, NULLIF(oi.variant_name_snapshot, ''), 'Ã—' || oi.quantity), ', ' ORDER BY oi.id) AS items
        FROM order_items oi WHERE oi.order_id = o.id HAVING COUNT(*) > 0
      ) lines ON true
      LEFT JOIN LATERAL (
        SELECT SUM(f.amount) AS amount FROM returns r JOIN refunds f ON f.return_id = r.id
        WHERE r.order_id = o.id AND f.status::text IN ('succeeded', 'completed', 'paid')
      ) refunds ON true
      WHERE o.source = 'pos'
        AND COALESCE(o.integrity_status, 'valid') = 'valid'
        ${dateFilter.sql}
      ORDER BY o.created_at DESC, o.id DESC
    `, dateFilter.params);
    const cents = (value) => Math.round(toNumber(value) * 100);
    let totalSales = 0, voids = 0, revenue = 0, refunds = 0;
    const payments = new Map();
    const sales = result.rows.map(({ settled_refunds, ...row }) => {
      const amount = cents(row.total_amount);
      const discount = cents(row.discount_amount);
      const voided = Boolean(row.voided_at) || row.status === 'cancelled';
      const settled = ['paid', 'partially_refunded', 'refunded'].includes(row.payment_status)
        || row.status === 'refund_processing';
      const refunded = voided ? 0 : row.payment_status === 'refunded' ? amount : cents(settled_refunds);
      const net = settled && !voided ? amount - refunded : 0;
      if (voided) voids++;
      else if (settled) {
        totalSales++;
        revenue += net;
        refunds += refunded;
        const method = row.payment_method || 'Unspecified';
        payments.set(method, (payments.get(method) || 0) + net);
      }
      return { ...row, total_amount: amount / 100, discount_amount: discount / 100,
        gross_amount: (amount + discount) / 100, refunded_amount: refunded / 100, net_amount: net / 100 };
    });
    return res.json({
      range,
      business_time_zone: BUSINESS_TIME_ZONE,
      transaction_count: sales.length,
      total_sales: totalSales,
      total_revenue: revenue / 100,
      voided_sales: voids,
      refunded_amount: refunds / 100,
      payment_totals: Object.fromEntries(Array.from(payments, ([method, net]) => [method, net / 100])),
      sales,
    });
  } catch (error) {
    console.error('POS sales report error:', error);
    return res.status(500).json({ message: 'POS sales report could not be loaded.' });
  }
};

export const getReturnRefundReport = async (req, res) => {
  const { range = '30d', start_date, end_date } = req.query;
  try {
    const dateFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date, alias: 'r' });
    const result = await pool.query(`
      SELECT r.id, r.order_id, r.status, r.return_type, r.reason, r.refund_amount,
             r.created_at, rf.status AS refund_status, rf.settled AS processed_refund,
             rf.method AS refund_method, rf.processed_at
      FROM returns r
      LEFT JOIN LATERAL (
        SELECT f.*, SUM(f.amount) FILTER (WHERE f.status::text IN ('completed','paid','succeeded')) OVER() AS settled
        FROM refunds f WHERE f.return_id=r.id
        ORDER BY (f.status::text IN ('completed','paid','succeeded')) DESC NULLS LAST, f.id DESC LIMIT 1
      ) rf ON true
      WHERE 1=1 ${dateFilter.sql}
      ORDER BY r.created_at DESC
    `, dateFilter.params);
    const rows = result.rows.map((row) => ({
      ...row,
      refund_amount: toNumber(row.refund_amount),
      processed_refund: toNumber(row.processed_refund),
    }));
    const orderFilter = buildDateFilter({ range, startDate: start_date, endDate: end_date });
    const cohort = await pool.query(`
      SELECT COUNT(*)::int AS eligible, COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM returns r WHERE r.order_id=o.id AND r.status::text IN ('received','refunded','refund_processing','manual_review')
      ))::int AS returned
      FROM orders o WHERE ((o.status='delivered' AND ${recognizedSaleSql('o')}) OR (${returnedSaleSql}))
      ${orderFilter.sql}
    `, orderFilter.params);
    const { eligible, returned } = cohort.rows[0];
    const products = await pool.query(`
      SELECT MAX(oi.product_name) AS name, SUM(ri.quantity)::int AS quantity
      FROM returns r JOIN return_items ri ON ri.return_id=r.id JOIN order_items oi ON oi.id=ri.order_item_id
      WHERE r.status::text IN ('received','refunded','refund_processing','manual_review') ${dateFilter.sql}
      GROUP BY oi.product_id, CASE WHEN oi.product_id IS NULL THEN oi.product_name END
      ORDER BY quantity DESC, name LIMIT 10
    `, dateFilter.params);
    const reasons = new Map();
    for (const row of rows) {
      const reason = row.reason?.trim() || 'Unspecified';
      reasons.set(reason, (reasons.get(reason) || 0) + 1);
    }
    return res.json({
      range,
      return_rate: eligible ? 100 * returned / eligible : null,
      top_products: products.rows,
      reasons: Object.fromEntries(reasons),
      total_returns: rows.length,
      pending_returns: rows.filter((row) => ['pending', 'requested'].includes(row.status)).length,
      approved_returns: rows.filter((row) => row.status === 'approved').length,
      rejected_returns: rows.filter((row) => row.status === 'rejected').length,
      processed_refunds: rows.filter((row) => ['completed', 'paid', 'succeeded'].includes(row.refund_status)).length,
      refunded_amount: rows
        .filter((row) => ['completed', 'paid', 'succeeded'].includes(row.refund_status))
        .reduce((sum, row) => sum + row.processed_refund, 0),
      returns: rows,
    });
  } catch (error) {
    console.error('Return/refund report error:', error);
    return res.status(500).json({ message: 'Return and refund report could not be loaded.' });
  }
};

export const getCustomerAnalytics = async (req, res) => {
  const { range, start_date, end_date } = req.query || {};
  const scoped = range || (start_date && end_date);
  const dateFilter = scoped
    ? buildDateFilter({ range, startDate: start_date, endDate: end_date })
    : { sql: '', params: [BUSINESS_TIME_ZONE] };
  try {
    const result = await pool.query(`
      WITH customer_sales AS (
        SELECT o.user_id,
               MIN(o.created_at) AS first_period_order_at,
               COUNT(*) FILTER (WHERE o.source='online')::int AS online,
               COUNT(*) FILTER (WHERE o.source='pos')::int AS pos,
               COUNT(*)::int AS order_count,
               COALESCE(SUM(o.total_amount), 0) AS recognized_revenue
        FROM orders o
        WHERE o.user_id IS NOT NULL
          AND ${recognizedSaleSql('o')}
          ${dateFilter.sql}
        GROUP BY o.user_id
      ), customer_history AS (
        SELECT cs.*, ${scoped ? `COALESCE((
          SELECT prior.created_at FROM orders prior
          WHERE prior.user_id = cs.user_id AND prior.created_at < cs.first_period_order_at
            AND ${recognizedSaleSql('prior')}
          ORDER BY prior.created_at LIMIT 1
        ), cs.first_period_order_at)` : 'cs.first_period_order_at'} AS first_order_at
        FROM customer_sales cs
      ), ranked AS (
        SELECT cs.*, u.name, u.email,
               COUNT(*) OVER()::int AS total_customers,
               COUNT(*) FILTER (
                 WHERE (cs.first_order_at AT TIME ZONE $1) >= date_trunc('month', NOW() AT TIME ZONE $1)
               ) OVER()::int AS new_this_month,
               COUNT(*) FILTER (WHERE cs.first_order_at=cs.first_period_order_at) OVER()::int AS new_customers,
               COUNT(*) FILTER (WHERE cs.order_count>1) OVER()::int AS repeat_customers,
               AVG(cs.order_count) OVER() AS average_order_count
        FROM customer_history cs
        JOIN users u ON u.id=cs.user_id
        WHERE COALESCE(u.is_deleted,false)=false
      )
      SELECT * FROM ranked
      ORDER BY order_count DESC, recognized_revenue DESC
      LIMIT 5
    `, dateFilter.params);
    const first = result.rows[0];
    return res.json({
      total: toNumber(first?.total_customers),
      new_this_month: toNumber(first?.new_this_month),
      new_customers: toNumber(first?.new_customers),
      repeat_rate: first ? 100 * first.repeat_customers / first.total_customers : null,
      average_order_count: toNumber(first?.average_order_count),
      business_time_zone: BUSINESS_TIME_ZONE,
      most_active: result.rows.map((row) => ({
        id: row.user_id,
        name: row.name || row.email || `Customer #${row.user_id}`,
        orders: toNumber(row.order_count),
        preferred_channel: row.online === row.pos ? (row.online ? 'Tie' : 'Unknown') : row.online > row.pos ? 'Online' : 'POS',
        total: toNumber(row.recognized_revenue),
        first_order_at: row.first_order_at,
      })),
      pos_unknown_customers_excluded: true,
    });
  } catch (error) {
    console.error('Customer analytics error:', error);
    return res.status(500).json({ message: 'Customer analytics could not be loaded.' });
  }
};
