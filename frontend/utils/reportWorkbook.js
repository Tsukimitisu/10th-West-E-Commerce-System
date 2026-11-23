import ExcelJS from 'exceljs/dist/exceljs.min.js';
import { downloadFile } from './reportExports.js';

export async function downloadWorkbook({filename, title, sections, generatedAt, rangeLabel}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = '10th West Moto';
  const cover = workbook.addWorksheet('Report');
  cover.getColumn(1).width = 16;
  cover.getColumn(2).width = 54;
  const logo = await fetch('/brand/10th-west-logo.png');
  if (!logo.ok) throw new Error('Could not load the report logo.');
  const image = workbook.addImage({buffer:await logo.arrayBuffer(), extension:'png'});
  cover.addImage(image,{tl:{col:0,row:0},ext:{width:80,height:83}});
  for (const [i, value] of ['10th West Moto',title,rangeLabel,'Generated ' + generatedAt].entries()) {
    const cell = cover.getCell(i+1,2);
    cell.value = value;
    cell.font = {name:'Arial',size:i < 2 ? 16 : 11,bold:i < 2,color:{argb:'FF111C3D'}};
    cover.getRow(i+1).height = 23;
  }

  for (const {title:sheetTitle,columns,rows} of sections) {
    if (!rows.length && sheetTitle !== 'POS transactions') continue;
    const sheet = workbook.addWorksheet(sheetTitle,{views:[{state:'frozen',ySplit:1}]});
    sheet.columns = columns.map(({label,key,width}) => ({header:label,key,width:Math.max(width,label.length+2)}));
    const header = sheet.getRow(1);
    header.height = 26;
    header.eachCell(cell => {
      cell.font = {bold:true,color:{argb:'FFFFFFFF'}};
      cell.fill = {type:'pattern',pattern:'solid',fgColor:{argb:'FF111C3D'}};
      cell.alignment = {vertical:'middle'};
    });
    for (const record of rows) {
      sheet.addRow(columns.map(({key,type}) => {
        const value = record[key];
        if (!value || (type !== 'date' && type !== 'datetime')) return value;
        // Excel stores timezone-free dates. Preserve the displayed business wall time.
        return new Date(type === 'date' ? value + 'T00:00:00Z' : value.replace(' ','T')+'Z');
      }));
    }
    columns.forEach(({type}, i) => {
      const field = sheet.getColumn(i+1);
      if (type === 'money') field.numFmt = '"₱"#,##0.00;[Red]("₱"#,##0.00)';
      if (type === 'datetime') field.numFmt = 'yyyy-mm-dd hh:mm:ss';
      if (type === 'date') field.numFmt = 'yyyy-mm-dd';
      field.alignment = {vertical:'top',wrapText:true};
    });
    sheet.autoFilter = {from:{row:1,column:1},to:{row:1,column:columns.length}};
  }

  const blob = new Blob([await workbook.xlsx.writeBuffer()],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'});
  downloadFile(filename + '.xlsx',blob);
}
