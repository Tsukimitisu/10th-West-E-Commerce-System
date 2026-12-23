import React, { useEffect, useRef, useState } from 'react';
import { getSalesReport, getSalesByChannel, getTopProducts, getDailySalesTrend, getStockLevelsReport, getProfitReport, getPosSalesReport, getReturnRefundReport, getCustomerAnalytics } from '../../services/api';
import { BarChart3, Download, Calendar, TrendingUp, Package, DollarSign, ShoppingBag, Boxes, Users } from 'lucide-react';
import { BarChart, Bar, LineChart, Line, PieChart, Pie, Cell, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend, Area, AreaChart } from 'recharts';
import ChartCard from '../../components/owner/ChartCard';
import PageHeader from '../../components/operations/PageHeader';
import LoadingSkeleton from '../../components/ui/LoadingSkeleton';
import EmptyState from '../../components/ui/EmptyState';
import BrandButton from '../../components/ui/BrandButton';
import { buildOwnerReportSections, ownerReportMetadata } from '../../utils/reportExports.js';

const pesos = new Intl.NumberFormat('en-PH', {style:'currency',currency:'PHP'});

const formatReportDate = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value ?? '') : date.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' });
};

const money = value => value == null ? 'Unavailable' : pesos.format(value);
const percent = value => value == null ? 'N/A' : Number(value).toFixed(2) + '%';
const methodLabel = key => ({ cash: 'Cash', gcash: 'GCash', cod: 'COD', ewallet: 'E-wallet' }[key] || key.replaceAll('_', ' '));

function ReportTable({ title, headings, rows }) {
  if (!rows.length) return null;
  return <ChartCard title={title}>
    <div tabIndex={0} className="max-h-96 overflow-auto">
      <table className="w-full text-left text-sm">
        <thead className="sticky top-0 bg-slate-50"><tr>{headings.map(h => <th key={h} className="whitespace-nowrap p-3">{h}</th>)}</tr></thead>
        <tbody>{rows.map((row, i) => <tr key={i} className="border-b border-slate-200">
          {row.map((value, j) => <td key={headings[j]} className="p-3">{value ?? 'Unavailable'}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
  </ChartCard>;
}

const productFields = { category_name: 'Category', motorcycle_model: 'Motorcycle model', variant: 'Variant' };
function ProductPerformance({ products }) {
  const [filters, setFilters] = useState({});
  const options = key => [...new Set(products.flatMap(p => key === 'variant'
    ? (p.variants || []).map(v => v.variant) : [p[key]]).filter(Boolean))].sort();
  const rows = products.filter(p => (!filters.category_name || p.category_name === filters.category_name)
      && (!filters.motorcycle_model || p.motorcycle_model === filters.motorcycle_model))
    .map(p => filters.variant ? p.variants?.find(v => v.variant === filters.variant) : p)
    .filter(p => p && (filters.movement === 'zero' ? !p.quantity_sold : filters.movement !== 'slow' || p.quantity_sold > 0));
  if (filters.movement === 'slow') rows.sort((a,b) => a.quantity_sold - b.quantity_sold);
  const sold = rows.filter(p => p.quantity_sold > 0);
  const change = key => event => setFilters({ ...filters, [key]: event.target.value });
  return <>
    <div className="flex flex-wrap gap-3">
      {Object.entries(productFields).map(([key, label]) => <label key={key} className="grid min-w-0 gap-1 text-sm">{label}
        <select className="min-h-11 min-w-0 rounded-md border px-2" onChange={change(key)}>
          <option value="">All</option>{options(key).map(value => <option key={value}>{value}</option>)}
        </select>
      </label>)}
      <label className="grid gap-1 text-sm">Sales movement
        <select className="min-h-11 rounded-md border px-2" onChange={change('movement')}>
          <option value="">All products</option><option value="slow">Slowest sellers first</option><option value="zero">Zero sales</option>
        </select>
      </label>
    </div>
    <p className="text-sm text-slate-600">Estimates use sale prices and recorded unit costs before order discounts. Slowest sellers rank by units sold, excluding zero sales.</p>
    <ReportTable title="Product performance" headings={['Product', 'Part number', 'Order Count', 'Quantity Sold', 'Sales', 'Estimated profit', 'Margin']}
      rows={rows.map(p => [p.name, p.part_number, p.order_count, p.quantity_sold, money(p.total_revenue), money(p.estimated_profit), percent(p.margin)])} />
    {!rows.length && <p>No matching products.</p>}
    {filters.movement !== 'zero' &&
    <ChartCard title={filters.movement === 'slow' ? 'Slowest selling products' : 'Top Selling Products'}>
      {sold.length > 0 ? (
        <ResponsiveContainer width="100%" height={350}>
          <BarChart data={sold.slice(0, 10)} layout="vertical">
            <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
            <XAxis type="number" tick={{ fontSize: 10 }} stroke="#9ca3af" />
            <YAxis dataKey="name" type="category" tick={{ fontSize: 10 }} stroke="#9ca3af" width={120} />
            <Tooltip formatter={(v) => [v, 'Units Sold']} />
            <Bar dataKey="quantity_sold" fill="#f36a21" radius={[0, 4, 4, 0]} />
          </BarChart>
        </ResponsiveContainer>
      ) : <EmptyState title="No product sales in this period" description="Try a longer date range to see product performance." />}
    </ChartCard>}
  </>;
}

const ReportsView = () => {
  const [tab, setTab] = useState('sales');
  const [dateFilter, setDateFilter] = useState({ range: '30d' });
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [salesReport, setSalesReport] = useState(null);
  const [channelData, setChannelData] = useState([]);
  const [topProducts, setTopProducts] = useState([]);
  const [salesTrend, setSalesTrend] = useState([]);
  const [stockReport, setStockReport] = useState(null);
  const [profitReport, setProfitReport] = useState(null);
  const [posReport, setPosReport] = useState(null);
  const [returnReport, setReturnReport] = useState(null);
  const [customerActivity, setCustomerActivity] = useState({ total: 0, mostActive: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [exportError, setExportError] = useState('');
  const [exporting, setExporting] = useState(false);
  const activeRequest = useRef(0);
  const stockLevels = Array.isArray(stockReport?.by_category) ? stockReport.by_category : [];
  const { range, startDate: appliedStart, endDate: appliedEnd } = dateFilter;

  const applyFilter = (filter) => {
    if (range === filter.range && appliedStart === filter.startDate && appliedEnd === filter.endDate) return;
    setLoading(true);
    setDateFilter(filter);
  };

  const fetchData = async () => {
    const request = ++activeRequest.current;
    setLoading(true);
    setError('');
    setWarning('');
    setExportError('');
    try {
      const results = await Promise.allSettled([
        getSalesReport(range, appliedStart, appliedEnd),
        getSalesByChannel(range, appliedStart, appliedEnd),
        getTopProducts('all', range, appliedStart, appliedEnd),
        getDailySalesTrend(30, dateFilter),
        getStockLevelsReport(),
        getProfitReport(range, appliedStart, appliedEnd),
        getPosSalesReport(range, appliedStart, appliedEnd),
        getReturnRefundReport(range, appliedStart, appliedEnd),
        getCustomerAnalytics(dateFilter),
      ]);
      if (request !== activeRequest.current) return;
      if (results.every((result) => result.status === 'rejected')) {
        setError('Reports could not be loaded. Please try again.');
        return;
      }
      if (results.some((result) => result.status === 'rejected')) {
        setWarning('Some report sections could not be loaded. Retry to refresh the full report.');
      }
      const [sales, channels, top, trend, stock, profit, pos, returnsAndRefunds, customers] = results.map((result, index) => (
        result.status === 'fulfilled' ? result.value : [null, [], [], [], [], null, null, null, {}][index]
      ));
      setSalesReport(sales); setChannelData(Array.isArray(channels) ? channels.map((row) => ({
        name: row.channel || 'unknown',
        value: Number(row.total_revenue || 0),
        order_count: Number(row.order_count || 0),
      })) : []);
      setTopProducts(Array.isArray(top) ? top : []); setSalesTrend(Array.isArray(trend) ? trend : []);
      if (profit?.incomplete) setWarning('Refund information is unavailable. Retry to load complete financial reports.');
      setStockReport(stock); setProfitReport(profit);
      setPosReport(pos); setReturnReport(returnsAndRefunds);

      setCustomerActivity({
        total: Number(customers?.total || 0),
        newCustomers: customers?.new_customers,
        repeatRate: customers?.repeat_rate,
        averageOrderCount: Number(customers?.average_order_count || 0),
        mostActive: Array.isArray(customers?.most_active) ? customers.most_active : [],
      });
    } catch (e) { console.error(e); setError('Reports could not be loaded. Please try again.'); }
    finally { if (request === activeRequest.current) setLoading(false); }
  };

  useEffect(() => { fetchData(); return () => { activeRequest.current++; }; }, [dateFilter]);

  const COLORS = ['#111c3d', '#f36a21', '#697180', '#d62232', '#b4bdcc'];

  const tabs = [
    { id: 'sales', label: 'Sales', icon: TrendingUp },
    { id: 'products', label: 'Products', icon: Package },
    { id: 'inventory', label: 'Inventory', icon: Boxes },
    { id: 'financial', label: 'Financial', icon: DollarSign },
    { id: 'pos', label: 'POS', icon: ShoppingBag },
    { id: 'returns', label: 'Returns', icon: Calendar },
    { id: 'customers', label: 'Customers', icon: Users },
  ];

  const previous = salesReport?.previous_revenue;
  const trend = previous > 0 ? (salesReport.total_revenue / previous - 1) * 100 : null;
  const counts = salesReport?.status_counts;
  const handleExport = async () => {
    setExportError('');
    setExporting(true);
    try {
      const report = ownerReportMetadata(dateFilter, posReport?.business_time_zone);
      const sections = buildOwnerReportSections({ salesReport, salesTrend, topProducts, stockLevels, stockOverview: stockReport?.overview, lowStock: stockReport?.low_stock, trend, profitReport, posReport, returnReport, customerActivity });
      const { downloadWorkbook } = await import('../../utils/reportWorkbook.js');
      await downloadWorkbook({ ...report, sections });
    } catch { setExportError('The Excel report could not be downloaded. Please try again.'); }
    finally { setExporting(false); }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Reports & analytics"
        description="Real sales, product, inventory, customer, and profitability reporting."
        actions={
          <BrandButton onClick={handleExport} disabled={loading || exporting || Boolean(error) || Boolean(warning)}>
            <Download size={16} aria-hidden="true" />
            {exporting ? 'Preparing Excel...' : 'Download Excel'}
          </BrandButton>
        }
      />
      {exportError && <p role="alert" className="text-sm text-red-700">{exportError}</p>}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-2 sm:px-4">
        <div tabIndex={0} className="flex max-w-full gap-1 overflow-x-auto" role="group" aria-label="Report type">
          {tabs.map(t => (
            <button key={t.id} aria-pressed={tab === t.id} onClick={() => setTab(t.id)} className={`flex min-h-10 shrink-0 items-center gap-2 rounded-md px-3 text-sm font-medium ${tab === t.id ? 'bg-orange-50 text-orange-700' : 'text-slate-600 hover:bg-slate-50 hover:text-slate-900'}`}>
              <t.icon size={15} aria-hidden="true" /> {t.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 p-1" role="group" aria-label="Date range">
            {Object.entries({ daily: 'Today', '7d': '7 days', '30d': '30 days', '90d': '90 days' }).map(([key, label]) => (
              <button key={key} aria-pressed={range === key} onClick={() => applyFilter({ range: key })} className={`min-h-9 rounded-md px-3 text-xs font-semibold ${range === key ? 'bg-white text-slate-950 ' : 'text-slate-600 hover:text-slate-900'}`}>{label}</button>
            ))}
        </div>
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          if (startDate && endDate && startDate <= endDate) applyFilter({ range: 'custom', startDate, endDate });
        }}>
          <label className="text-xs font-medium text-slate-700">Start date
            <input type="date" required value={startDate} max={endDate || undefined} onChange={event => setStartDate(event.target.value)} className="block min-h-9 rounded-md border border-slate-300 px-2" />
          </label>
          <label className="text-xs font-medium text-slate-700">End date
            <input type="date" required value={endDate} min={startDate || undefined} onChange={event => setEndDate(event.target.value)} className="block min-h-9 rounded-md border border-slate-300 px-2" />
          </label>
          <button type="submit" className="min-h-9 rounded-md border border-slate-300 px-3 text-xs font-semibold text-slate-700">Apply dates</button>
        </form>
        {range === 'custom' && <p className="w-full text-xs text-slate-700">Reporting period {appliedStart} to {appliedEnd}</p>}
      </div>

      {warning && !loading && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">{warning} Exports are paused until the full report is available. <button type="button" onClick={fetchData} className="font-semibold underline">Retry</button></p>}

      {loading ? (
        <div className="space-y-3" role="status" aria-label="Loading reports">{Array.from({ length: 3 }, (_, index) => <LoadingSkeleton key={index} className="h-24 w-full" />)}</div>
      ) : error ? (
        <EmptyState tone="error" title="Reports could not be loaded" description={error} action={<button type="button" onClick={fetchData} className="rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white">Retry</button>} />
      ) : (
        <>
          {/* Sales Tab */}
          {tab === 'sales' && (
            <div className="space-y-4">
              {/* Sales KPIs */}
              <div className="ops-inline-kpis">
                {[
                  { label: 'Total Sales', value: money(salesReport?.total_revenue) },
                  { label: 'Orders', value: salesReport?.total_orders },
                  { label: 'Avg Order', value: money(salesReport?.average_order_value) },
                  { label: 'Online Orders', value: salesReport?.online_orders },
                  { label: 'Online Revenue', value: money(salesReport?.online_revenue) },
                  { label: 'POS Orders', value: salesReport?.pos_orders },
                  { label: 'POS Revenue', value: money(salesReport?.pos_revenue) },
                  { label: 'Sales vs previous period', value: percent(trend) },
                ].map((kpi, i) => (
                  <div key={i} className="bg-white rounded-xl border border-slate-200 p-4">
                    <p className="text-xs text-gray-400 mb-1">{kpi.label}</p>
                    <p className="text-lg font-bold text-white">{kpi.value}</p>
                  </div>
                ))}
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                {counts && <ReportTable title="Order status" headings={['Status','Orders']} rows={[
                  ['Completed / paid', counts.paid], ['Pending / processing', counts.pending], ['Cancelled', counts.cancelled], ['Other', counts.other],
                ]} />}
                <ReportTable title="Sales by payment method" headings={['Method','Revenue']}
                  rows={Object.entries(salesReport?.payment_totals || {}).map(([key, value]) => [methodLabel(key), money(value)])} />
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
                <div className="lg:col-span-2">
                  <ChartCard title="Sales Trend">
                    {salesTrend.length ? <ResponsiveContainer width="100%" height={280}>
                      <AreaChart data={salesTrend}>
                        <defs><linearGradient id="salesGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#f36a21" stopOpacity={0.1} /><stop offset="95%" stopColor="#f36a21" stopOpacity={0} /></linearGradient></defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
                        <XAxis dataKey="date" tickFormatter={formatReportDate} tick={{ fontSize: 10 }} stroke="#9ca3af" />
                        <YAxis tick={{ fontSize: 10 }} stroke="#9ca3af" />
                        <Tooltip labelFormatter={formatReportDate} formatter={(v) => [money(v), '']} />
                        <Area type="monotone" dataKey="revenue" stroke="#f36a21" fill="url(#salesGrad)" strokeWidth={2} />
                      </AreaChart>
                    </ResponsiveContainer> : <div className="grid h-[220px] place-items-center text-sm text-slate-600">No sales trend for this period.</div>}
                  </ChartCard>
                </div>
                <ChartCard title="Sales by Channel">
                  {channelData.length > 0 ? (
                    <ResponsiveContainer width="100%" height={280}>
                      <PieChart>
                        <Pie data={channelData} dataKey="value" nameKey="name" cx="50%" cy="50%" innerRadius={50} outerRadius={80} paddingAngle={3}>
                          {channelData.map((_, i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}
                        </Pie>
                        <Tooltip formatter={money} /> <Legend />
                      </PieChart>
                    </ResponsiveContainer>
                  ) : (
                    <div className="grid h-[280px] place-items-center text-sm text-slate-500">No completed sales in this period.</div>
                  )}
                </ChartCard>
              </div>
            </div>
          )}

          {/* Products Tab */}
          {tab === 'products' && (
            <div className="space-y-4">
              <ProductPerformance key={range + appliedStart + appliedEnd} products={topProducts} />

            </div>
          )}

          {/* Inventory Tab */}
          {tab === 'inventory' && (
            <div className="space-y-4">
              <div className="flex flex-wrap gap-4 rounded-xl border bg-white p-4">
                <p>Total Inventory Cost Value <strong>{money(stockReport?.overview?.total_inventory_value)}</strong></p>
                <p>Potential Retail Value <strong>{money(stockReport?.overview?.potential_revenue)}</strong></p>
              </div>
              <ReportTable title="Low stock / Out of stock" headings={['Product','SKU','Category','Current stock','Reorder level','Status']}
                rows={(stockReport?.low_stock || []).map(p => [p.name,p.sku,p.category,p.stock,p.threshold,p.stock ? 'Low stock' : 'Out of stock'])} />
              <ChartCard title="Stock by category">
                {stockLevels.length > 0 ? (
                  <ResponsiveContainer width="100%" height={Math.max(300, stockLevels.length * 52 + 80)}>
                    <BarChart data={stockLevels} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
                      <XAxis type="number" allowDecimals={false} />
                      <YAxis type="category" dataKey="category" width={120} tick={{ fontSize: 11 }} interval={0} />
                      <Tooltip />
                      <Bar dataKey="total_stock" fill="#111c3d" radius={[4, 4, 0, 0]} name="Stock units" />
                      <Bar dataKey="low_stock_items" fill="#f59e0b" radius={[4, 4, 0, 0]} name="Low / out-of-stock products" />
                      <Legend />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <div className="p-8 text-center text-sm text-gray-400">No stock data available</div>
                )}
              </ChartCard>
            </div>
          )}

          {/* Financial Tab */}
          {tab === 'financial' && (
            <div className="space-y-4">
              <ReportTable title="Financial summary" headings={['Metric','Amount']} rows={[
                ['Gross Revenue', money(profitReport?.gross_revenue)],
                ['Discounts', money(profitReport?.total_discounts)],
                ['Settled refunds', money(profitReport?.refunds)],
                ['Net Revenue', money(profitReport?.net_revenue)],
                ['Cost of goods sold (COGS)', money(profitReport?.total_cost)],
                ['Gross Profit', money(profitReport?.gross_profit)],
                ['Gross margin', percent(profitReport?.profit_margin)],
              ]} />
              <p className="text-sm text-slate-600">Based on orders placed in this period, including subsequent refunds and returned units. Missing historical costs make profit unavailable.</p>
              <ChartCard title="Daily sales before refunds">
                <ResponsiveContainer width="100%" height={300}>
                  <BarChart data={salesTrend}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
                    <XAxis dataKey="date" tickFormatter={formatReportDate} tick={{ fontSize: 10 }} stroke="#9ca3af" />
                    <YAxis tick={{ fontSize: 10 }} stroke="#9ca3af" />
                    <Tooltip labelFormatter={formatReportDate} formatter={(v) => [money(v), '']} />
                    <Bar dataKey="revenue" fill="#f36a21" name="Revenue" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </ChartCard>
            </div>
          )}

          {tab === 'pos' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {[
                  ['Transactions', posReport?.transaction_count || 0],
                  ['Completed sales', posReport?.total_sales || 0],
                  ['Net POS revenue', pesos.format(posReport?.total_revenue || 0)],
                  ['Voided sales', posReport?.voided_sales || 0],
                  ['Settled refunds', pesos.format(posReport?.refunded_amount || 0)],
                  ...Object.entries(posReport?.payment_totals || {}).map(([method, amount]) => [`Net ${methodLabel(method)}`, pesos.format(amount)]),
                ].map(([label, value]) => <div key={label} className="rounded-xl border border-slate-200 bg-white p-4"><p className="text-xs text-gray-400">{label}</p><p className="mt-1 text-xl font-bold text-white">{value}</p></div>)}
              </div>
              <ChartCard title="POS transactions">
                <div tabIndex={0} className="overflow-x-auto">
                  <table className="w-full min-w-[820px] text-sm"><thead><tr className="border-b border-slate-200 text-left text-xs text-gray-400"><th className="p-3">Receipt</th><th className="p-3">Status</th><th className="p-3">Payment method</th><th className="p-3">Cashier</th><th className="p-3">Void reason</th><th className="p-3">Date</th><th className="p-3 text-right">Net amount</th></tr></thead><tbody>{(posReport?.sales || []).map((sale) => <tr key={sale.id} className="border-b border-slate-200/60"><td className="p-3 text-white">{sale.receipt_number}</td><td className="p-3 text-gray-300">{sale.voided_at ? 'voided' : sale.status}</td><td className="p-3 text-gray-300">{methodLabel(sale.payment_method || 'Unspecified')}</td><td className="p-3">{sale.cashier_name || '-'}</td><td className="p-3">{sale.void_reason || '-'}</td><td className="p-3 text-gray-300">{new Date(sale.created_at).toLocaleString('en-PH', {timeZone:posReport.business_time_zone || 'Asia/Manila'})}</td><td className="p-3 text-right font-semibold text-white">{pesos.format(sale.net_amount)}</td></tr>)}</tbody></table>
                  {!posReport?.sales?.length && <p className="p-8 text-center text-sm text-gray-400">No valid POS transactions in this period.</p>}
                </div>
              </ChartCard>
            </div>
          )}

          {tab === 'returns' && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {[
                  ['Return Rate', percent(returnReport?.return_rate)],
                  ['Returns', returnReport?.total_returns || 0],
                  ['Pending', returnReport?.pending_returns || 0],
                  ['Refunds processed', returnReport?.processed_refunds || 0],
                  ['Refunded amount', money(returnReport?.refunded_amount)],
                ].map(([label, value]) => <div key={label} className="rounded-xl border border-slate-200 bg-white p-4"><p className="text-xs text-gray-400">{label}</p><p className="mt-1 text-xl font-bold text-white">{value}</p></div>)}
              </div>
              <p className="text-sm text-slate-600">Return rate counts delivered orders placed in the period with a received return. Activity below uses the request date.</p>
              <div className="grid gap-4 lg:grid-cols-2">
                <ReportTable title="Return reasons" headings={['Reason','Requests']} rows={Object.entries(returnReport?.reasons || {})} />
                <ReportTable title="Top returned products" headings={['Product','Units']} rows={(returnReport?.top_products || []).map(p => [p.name,p.quantity])} />
              </div>
              <ChartCard title="Return and refund activity">
                <div tabIndex={0} className="overflow-x-auto">
                  <table className="w-full min-w-[620px] text-sm"><thead><tr className="border-b border-slate-200 text-left text-xs text-gray-400"><th className="p-3">Return</th><th className="p-3">Order</th><th className="p-3">Return status</th><th className="p-3">Refund status</th><th className="p-3 text-right">Amount</th></tr></thead><tbody>{(returnReport?.returns || []).map((item) => <tr key={item.id} className="border-b border-slate-200/60"><td className="p-3 text-white">#{item.id}</td><td className="p-3 text-gray-300">#{item.order_id}</td><td className="p-3 text-gray-300">{item.status}</td><td className="p-3 text-gray-300">{item.refund_status || 'Not processed'}</td><td className="p-3 text-right font-semibold text-white">{money(item.processed_refund || item.refund_amount)}</td></tr>)}</tbody></table>
                  {!returnReport?.returns?.length && <p className="p-8 text-center text-sm text-gray-400">No return or refund activity in this period.</p>}
                </div>
              </ChartCard>
            </div>
          )}

          {/* Customers Tab */}
          {tab === 'customers' && (
            <div className="space-y-4">
              {/* Customer KPIs */}
              <div className="ops-inline-kpis">
                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-8 h-8 rounded-full bg-red-500/10 flex items-center justify-center">
                      <Users size={16} className="text-red-500" />
                    </div>
                    <span className="text-xs text-gray-400">Active Customers</span>
                  </div>
                  <p className="text-2xl font-bold text-white">{customerActivity.total}</p>
                </div>
                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-8 h-8 rounded-full bg-green-50 flex items-center justify-center">
                      <TrendingUp size={16} className="text-green-500" />
                    </div>
                    <span className="text-xs text-gray-400">New Customers</span>
                  </div>
                  <p className="text-2xl font-bold text-white">{customerActivity.newCustomers ?? 'Unavailable'}</p>
                </div>
                <div className="bg-white rounded-xl border border-slate-200 p-5">
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-8 h-8 rounded-full bg-blue-50 flex items-center justify-center">
                      <ShoppingBag size={16} className="text-blue-500" />
                    </div>
                    <span className="text-xs text-gray-400">Avg Orders per Customer</span>
                  </div>
                  <p className="text-2xl font-bold text-white">{Number(customerActivity.averageOrderCount || 0).toFixed(1)}</p>
                </div>
              </div>

              <p>Repeat Customer Rate (2+ orders in period) <strong>{percent(customerActivity.repeatRate)}</strong></p>
              {/* Most Active Customers */}
              <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2">
                  <Users size={16} className="text-red-500" />
                  <h3 className="font-semibold text-sm text-white">Most Active Customers</h3>
                </div>
                {customerActivity.mostActive.length === 0 ? (
                  <div className="p-12 text-center">
                    <Users size={40} className="mx-auto text-gray-300 mb-3" />
                    <p className="text-sm text-gray-400">No customer data available</p>
                  </div>
                ) : (
                  <div tabIndex={0} className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-gray-50/80 border-b border-slate-200">
                          <th className="text-left px-4 py-3 text-xs font-medium text-gray-400">#</th>
                          <th className="text-left px-4 py-3 text-xs font-medium text-gray-400">Customer</th><th className="text-left px-4 py-3">Preferred Channel</th>
                          <th className="text-right px-4 py-3 text-xs font-medium text-gray-400">Orders</th>
                          <th className="text-right px-4 py-3 text-xs font-medium text-gray-400">Total Spent</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50">
                        {customerActivity.mostActive.map((customer, i) => (
                          <tr key={i} className="hover:bg-gray-50/50 transition-colors">
                            <td className="px-4 py-3 font-bold text-gray-400">{i + 1}</td>
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-2">
                                <div className="w-7 h-7 rounded-full bg-red-500/10 flex items-center justify-center flex-shrink-0">
                                  <span className="text-xs font-bold text-red-500">{(customer.name || '?')[0].toUpperCase()}</span>
                                </div>
                                <span className="font-medium text-white">{customer.name}</span>
                              </div>
                            </td>
                            <td className="px-4 py-3">{customer.preferred_channel}</td>
                            <td className="px-4 py-3 text-right">
                              <span className="px-2 py-0.5 bg-orange-50 text-orange-800 text-xs font-semibold rounded-full">{customer.orders}</span>
                            </td>
                            <td className="px-4 py-3 text-right font-semibold text-white">{money(customer.total)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default ReportsView;


