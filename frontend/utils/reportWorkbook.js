import ExcelJS from 'exceljs/dist/exceljs.min.js';
import { downloadFile } from './reportExports.js';

const navy = 'FF111C3D';
const steel = 'FF565E6B';
const orange = 'FFF36A21';
const border = { style: 'thin', color: { argb: 'FFDDE1E8' } };
const formats = {
  money: '"₱"#,##0.00;[Red]("₱"#,##0.00)',
  number: '#,##0.##',
  date: 'yyyy-mm-dd',
  datetime: 'yyyy-mm-dd hh:mm:ss',
};
const pesos = new Intl.NumberFormat('en-PH', { style: 'currency', currency: 'PHP' });
const numbers = new Intl.NumberFormat('en-PH', { maximumFractionDigits: 2 });

function displayLength(value, type) {
  if (typeof value !== 'number') return String(value ?? '').length;
  return (type === 'money' ? pesos : numbers).format(value).length;
}

function excelDate(value, type) {
  return new Date(type === 'date' ? value + 'T00:00:00Z' : value.replace(' ', 'T') + 'Z');
}

function writeTable(sheet, { title, columns, rows }, rowNumber, { heading = false, freeze = false } = {}) {
  if (heading) {
    sheet.mergeCells(rowNumber, 1, rowNumber, columns.length);
    const cell = sheet.getCell(rowNumber, 1);
    cell.value = title;
    cell.font = { name: 'Arial', size: 12, bold: true, color: { argb: navy } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF6F7F9' } };
    cell.alignment = { vertical: 'middle', indent: 1 };
    sheet.getRow(rowNumber).height = 24;
    rowNumber++;
  }

  columns.forEach(({ label, key, width, type }, index) => {
    const field = sheet.getColumn(index + 1);
    const maxWidth = type === 'text' ? 52 : 36;
    const suggested = rows.reduce((size, record) => Math.max(size, displayLength(record[key], type) + 5), width);
    field.width = Math.max(field.width || 0, Math.min(maxWidth, Math.max(suggested, label.length + 5)));
  });

  const header = sheet.getRow(rowNumber);
  header.values = columns.map(({ label }) => label);
  header.height = 32;
  header.eachCell(cell => {
    cell.font = { name: 'Arial', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: navy } };
    cell.alignment = { vertical: 'middle', wrapText: true, indent: 1 };
    cell.border = { bottom: border };
  });

  if (freeze) {
    sheet.views = [{ state: 'frozen', ySplit: rowNumber, showGridLines: false }];
    sheet.autoFilter = { from: { row: rowNumber, column: 1 }, to: { row: rowNumber + rows.length, column: columns.length } };
  }

  if (!rows.length) {
    sheet.mergeCells(rowNumber + 1, 1, rowNumber + 1, columns.length);
    const cell = sheet.getCell(rowNumber + 1, 1);
    cell.value = 'No data available';
    cell.font = { name: 'Arial', size: 11, italic: true, color: { argb: steel } };
    cell.alignment = { vertical: 'middle', indent: 1 };
    sheet.getRow(rowNumber + 1).height = 24;
    return rowNumber + 3;
  }

  rows.forEach((record, index) => {
    const row = sheet.getRow(rowNumber + index + 1);
    let lines = 1;
    columns.forEach(({ key, type }, columnIndex) => {
      const cell = row.getCell(columnIndex + 1);
      const value = record[key];
      const date = typeof value === 'string' && value && (type === 'date' || type === 'datetime');
      const numeric = typeof value === 'number';
      cell.value = date ? excelDate(value, type) : value;
      if (date || numeric) cell.numFmt = formats[type];
      cell.font = { name: 'Arial', size: 11, color: { argb: 'FF242832' } };
      cell.alignment = { vertical: 'middle', horizontal: numeric ? 'right' : 'left', wrapText: !numeric && !date, indent: 1 };
      cell.border = { top: border, bottom: border, left: border, right: border };
      if (index % 2) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF6F7F9' } };
      if (typeof value === 'string' && !date) {
        const capacity = Math.floor((sheet.getColumn(columnIndex + 1).width - 4) * 0.8);
        const wrapped = value.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / capacity)), 0);
        lines = Math.max(lines, wrapped);
      }
    });
    row.height = Math.min(409, Math.max(22, lines * 16 + 8));
  });
  return rowNumber + rows.length + 2;
}

export function buildReportWorkbook({ title, sections, generatedAt, rangeLabel }, logo) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '10th West Moto';
  workbook.title = title;
  const summary = workbook.addWorksheet('Report Summary', { views: [{ showGridLines: false }] });
  const image = workbook.addImage({ buffer: logo, extension: 'png' });
  summary.addImage(image, { tl: { col: 0.1, row: 0.1 }, ext: { width: 80, height: 83 } });
  const labels = ['10th West Moto', title, rangeLabel, excelDate(generatedAt.slice(0, 19), 'datetime')];
  labels.forEach((value, index) => {
    const row = index + 1;
    summary.mergeCells(row, 2, row, 6);
    const cell = summary.getCell(row, 2);
    cell.value = value;
    cell.font = { name: 'Arial', size: index < 2 ? 16 : 11, bold: index < 2, color: { argb: navy } };
    cell.alignment = { vertical: 'middle' };
    summary.getRow(row).height = 24;
  });
  summary.getCell('B4').numFmt = '"Generated "yyyy-mm-dd hh:mm:ss';
  summary.mergeCells('A5:F5');
  summary.getCell('A5').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: orange } };
  summary.getRow(5).height = 3;

  const byTitle = new Map(sections.map(section => [section.title, section]));
  let nextRow = 6;
  for (const name of ['Sales Summary', 'Order status', 'Sales by payment method', 'Profit and Loss', 'POS Summary', 'POS payment totals', 'Customer Activity', 'Most Active Customers']) {
    nextRow = writeTable(summary, byTitle.get(name), nextRow, { heading: true });
  }

  for (const [name, tableNames] of [
    ['Sales Trend', ['Sales Trend']],
    ['Top Products', ['Top Products']],
    ['Inventory Stock', ['Current Inventory', 'Low and out of stock', 'Inventory Stock']],
    ['POS Transactions', ['POS transactions']],
    ['Returns and Refunds', ['Returns Summary', 'Return reasons', 'Top returned products', 'Returns and Refunds']],
  ]) {
    const sheet = workbook.addWorksheet(name);
    let row = 1;
    tableNames.forEach((tableName, index) => {
      row = writeTable(sheet, byTitle.get(tableName), row, { heading: tableNames.length > 1, freeze: index === tableNames.length - 1 });
    });
  }
  return workbook;
}

export async function downloadWorkbook(report) {
  const logo = await fetch('/brand/10th-west-logo.png');
  if (!logo.ok) throw new Error('Could not load the report logo.');
  const workbook = buildReportWorkbook(report, await logo.arrayBuffer());
  const blob = new Blob([await workbook.xlsx.writeBuffer()], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  downloadFile(report.filename + '.xlsx', blob);
}
