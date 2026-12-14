const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');

/**
 * Exports of a preview report (reportPreviewService.build): the same object
 * the person reviewed, so totals and rows always match the preview.
 *  - PDF: kitchen and title, period, when it was made, the summary, charts
 *    (as bars), breakdown tables, every record, notes, page numbers.
 *  - Excel: a Summary sheet, one sheet per breakdown, the records with
 *    number formats, totals and filters, and the chart data.
 */
const INK = '#1f1a17';
const MUTED = '#7a6f68';
const LINE = '#e7dfd8';
const SOFT = '#faf6f2';
const BRAND = '#2b1206';
const BAR = '#c07a45';
const MARGIN = 40;

/** Text the PDF's built-in fonts can draw (arrows and odd dashes replaced, the rest dropped). */
const clean = (value) =>
  String(value ?? '')
    .replace(/[→⇒]/g, 'to')
    .replace(/[−‒]/g, '-')
    .replace(/[^\x20-\x7E -ÿ–—‘’“”•…]/g, '');
/** A date (and time) in Kigali, e.g. "14 Oct 2026, 09:05"; '' when missing or invalid. */
const when = (d, withTime = true) => {
  if (!d) return '';
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en-GB', { timeZone: 'Africa/Kigali', day: '2-digit', month: 'short', year: 'numeric', ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}) });
};
/** A value shown as its column kind (rwf, count, number, percent, date, datetime); '—' when empty. */
function format(value, kind) {
  if (value === null || value === undefined || value === '') return '—';
  switch (kind) {
    case 'rwf': return `RWF ${Math.round(Number(value) || 0).toLocaleString('en-US')}`;
    case 'count': return Math.round(Number(value) || 0).toLocaleString('en-US');
    case 'number': return Number(value).toLocaleString('en-US', { maximumFractionDigits: 2 });
    case 'percent': return `${value}%`;
    case 'datetime': return when(value);
    case 'date': return when(value, false);
    default: return String(value);
  }
}
/** Download name, e.g. "report-kitchen-sales-2026-10-01-to-2026-10-14". */
const fileStem = (report) => `${(report.kitchen?.name || 'kitchen').replace(/[^A-Za-z0-9]+/g, '-')}-${report.category}-${report.period?.from || 'all'}-to-${report.period?.to || ''}`.replace(/-+$/, '').toLowerCase();

/* ------------------------------------------------------------ PDF */

/** The report as a PDF document (pdfkit); the caller pipes it to the response. */
function buildPdf(report) {
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, info: { Title: clean(`${report.kitchen?.name} – ${report.title}`), Author: 'KitchenLink' } });
  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - 20;
  const ensure = (space) => {
    if (doc.y + space > bottom()) doc.addPage();
  };
  const heading = (title) => {
    ensure(40);
    doc.moveDown(0.6);
    doc.fillColor(BRAND).font('Helvetica-Bold').fontSize(13).text(clean(title), MARGIN, doc.y, { width });
    doc.moveTo(MARGIN, doc.y + 3).lineTo(MARGIN + width, doc.y + 3).lineWidth(0.8).strokeColor(LINE).stroke();
    doc.y += 8;
  };

  // Header band
  doc.rect(0, 0, doc.page.width, 96).fill(BRAND);
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(19).text(clean(report.kitchen?.name || 'Kitchen'), MARGIN, 24, { width });
  doc.font('Helvetica').fontSize(12).fillColor('#ead9c9').text(clean(report.title), MARGIN, 50, { width });
  doc.fontSize(9).text(clean(`Period: ${report.period?.label}`), MARGIN, 70, { width: width / 2 });
  doc.text(clean(`Generated ${when(report.generated_at)}${report.generated_by ? ` by ${report.generated_by}` : ''}`), MARGIN + width / 2, 70, { width: width / 2, align: 'right' });
  doc.y = 112;

  // Summary tiles, four per row
  const perRow = 4;
  const gap = 8;
  const boxW = (width - gap * (perRow - 1)) / perRow;
  const tiles = report.summary || [];
  for (let i = 0; i < tiles.length; i += perRow) {
    ensure(62);
    const top = doc.y;
    tiles.slice(i, i + perRow).forEach((t, j) => {
      const x = MARGIN + j * (boxW + gap);
      doc.roundedRect(x, top, boxW, 54, 6).fill(SOFT);
      doc.fillColor(MUTED).font('Helvetica').fontSize(7.5).text(clean(t.label).toUpperCase(), x + 8, top + 8, { width: boxW - 16 });
      doc.fillColor(INK).font('Helvetica-Bold').fontSize(12.5).text(clean(format(t.value, t.format)), x + 8, top + 26, { width: boxW - 16 });
    });
    doc.y = top + 62;
  }

  // Charts as labelled horizontal bars
  for (const chart of report.charts || []) {
    const data = (chart.series || []).slice(0, 14);
    if (!data.length) continue;
    heading(chart.title);
    const total = data.reduce((s, d) => s + Math.max(0, d.value), 0);
    const max = Math.max(...data.map((d) => Math.abs(d.value)), 1);
    const labelW = 150;
    const valueW = 110;
    const barW = width - labelW - valueW - 10;
    for (const d of data) {
      ensure(16);
      const y = doc.y;
      doc.fillColor(INK).font('Helvetica').fontSize(8.5).text(clean(d.label), MARGIN, y + 2, { width: labelW - 6, ellipsis: true, lineBreak: false });
      const w = Math.max(1, (Math.abs(d.value) / max) * barW);
      doc.rect(MARGIN + labelW, y + 2, w, 9).fill(d.value < 0 ? '#b5483a' : BAR);
      const share = chart.type === 'pie' && total ? ` (${Math.round((d.value / total) * 100)}%)` : '';
      doc.fillColor(MUTED).fontSize(8.5).text(clean(`${format(d.value, chart.format)}${share}`), MARGIN + labelW + barW + 10, y + 2, { width: valueW, lineBreak: false });
      doc.y = y + 15;
    }
  }

  const table = (columns, rows, totals) => {
    // Column widths from the longest text in each (capped), scaled to the page.
    const sample = rows.slice(0, 300);
    doc.font('Helvetica').fontSize(8);
    const natural = columns.map((c) => Math.min(170, Math.max(doc.widthOfString(clean(c.label)) + 10, ...sample.map((r) => doc.widthOfString(clean(format(r[c.key], c.format))) + 10))));
    const scale = width / natural.reduce((s, w) => s + w, 0);
    const widths = natural.map((w) => w * scale);
    const right = (c) => ['rwf', 'count', 'number', 'percent'].includes(c.format);
    const drawRow = (cells, { bold = false, fill = null } = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8);
      const h = Math.max(...cells.map((t, i) => doc.heightOfString(t, { width: widths[i] - 8 }))) + 6;
      ensure(h + 2);
      const y = doc.y;
      if (fill) doc.rect(MARGIN, y, width, h).fill(fill);
      let x = MARGIN;
      cells.forEach((t, i) => {
        doc.fillColor(bold ? BRAND : INK).text(t, x + 4, y + 3, { width: widths[i] - 8, align: right(columns[i]) ? 'right' : 'left' });
        x += widths[i];
      });
      doc.y = y + h;
      doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + width, doc.y).lineWidth(0.4).strokeColor(LINE).stroke();
    };
    drawRow(columns.map((c) => clean(c.label)), { bold: true, fill: SOFT });
    if (!rows.length) {
      doc.fillColor(MUTED).font('Helvetica-Oblique').fontSize(8.5).text('Nothing in this period.', MARGIN + 4, doc.y + 4);
      doc.y += 6;
      return;
    }
    for (const r of rows) drawRow(columns.map((c) => clean(format(r[c.key], c.format))));
    if (totals && Object.keys(totals).length) drawRow(columns.map((c, i) => (i === 0 ? 'Total' : c.key in totals ? clean(format(totals[c.key], c.format)) : '')), { bold: true, fill: SOFT });
  };

  for (const section of report.sections || []) {
    if (!section.rows?.length) continue;
    heading(section.title);
    table(section.columns, section.rows);
  }

  heading(`${report.records.title} (${report.records.total})`);
  table(report.records.columns, report.records.rows, report.records.totals);

  if (report.notes?.length) {
    heading('Notes');
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED);
    for (const n of report.notes) {
      ensure(14);
      doc.text(clean(`• ${n}`), MARGIN, doc.y, { width });
    }
  }

  // Footer with page numbers (drawn inside the bottom margin).
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(7.5).fillColor(MUTED);
    doc.text(clean(`${report.kitchen?.name} · ${report.title} · ${report.period?.label}`), MARGIN, doc.page.height - 28, { width: width - 80, lineBreak: false });
    doc.text(`Page ${i + 1} of ${range.count}`, MARGIN + width - 80, doc.page.height - 28, { width: 80, align: 'right', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return doc;
}

/* ------------------------------------------------------------ Excel */

const NUMFMT = { rwf: '#,##0 "RWF"', count: '#,##0', number: '#,##0.##', percent: '0"%"', datetime: 'dd mmm yyyy hh:mm', date: 'dd mmm yyyy' };
const cellValue = (value, kind) => {
  if (value === null || value === undefined) return null;
  if (kind === 'datetime' || kind === 'date') {
    const d = new Date(value);
    // Excel has no time zones: write Rwanda wall-clock time.
    return Number.isNaN(d.getTime()) ? null : new Date(d.getTime() + 2 * 3600000);
  }
  if (['rwf', 'count', 'number', 'percent'].includes(kind)) return Number(value) || 0;
  return String(value);
};
const sheetName = (name, used) => {
  let base = String(name).replace(/[\\/?*[\]:]/g, ' ').slice(0, 28) || 'Sheet';
  let n = base;
  let i = 2;
  while (used.has(n.toLowerCase())) n = `${base.slice(0, 25)} ${i++}`;
  used.add(n.toLowerCase());
  return n;
};

/** One table on a worksheet: header row, rows, an optional totals row, filters and column formats. */
function addTable(ws, columns, rows, totals) {
  ws.columns = columns.map((c) => ({ header: c.label, key: c.key, width: Math.min(50, Math.max(12, c.label.length + 4)), style: NUMFMT[c.format] ? { numFmt: NUMFMT[c.format] } : {} }));
  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2B1206' } };
  for (const r of rows) ws.addRow(Object.fromEntries(columns.map((c) => [c.key, cellValue(r[c.key], c.format)])));
  if (totals && Object.keys(totals).length && rows.length) {
    const first = 2;
    const last = rows.length + 1;
    const totalRow = ws.addRow({});
    columns.forEach((c, i) => {
      const cell = totalRow.getCell(i + 1);
      if (i === 0) cell.value = 'Total';
      else if (c.key in totals) {
        const letter = ws.getColumn(i + 1).letter;
        cell.value = { formula: `SUM(${letter}${first}:${letter}${last})`, result: Number(totals[c.key]) || 0 };
        if (NUMFMT[c.format]) cell.numFmt = NUMFMT[c.format];
      }
    });
    totalRow.font = { bold: true };
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  // Widen columns to their content (bounded).
  columns.forEach((c, i) => {
    const longest = rows.slice(0, 500).reduce((m, r) => Math.max(m, String(format(r[c.key], c.format)).length), c.label.length);
    ws.getColumn(i + 1).width = Math.min(60, Math.max(10, longest + 2));
  });
}

/** The report as an Excel workbook; resolves to the file's bytes. */
async function buildExcel(report) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'KitchenLink';
  wb.created = new Date(report.generated_at);
  const used = new Set();

  const summary = wb.addWorksheet(sheetName('Summary', used));
  summary.getColumn(1).width = 36;
  summary.getColumn(2).width = 24;
  summary.addRow([report.kitchen?.name || '']).font = { bold: true, size: 15 };
  summary.addRow([report.title]).font = { bold: true, size: 12 };
  summary.addRow(['Period', report.period?.label]);
  summary.addRow(['Generated', `${when(report.generated_at)}${report.generated_by ? ` by ${report.generated_by}` : ''}`]);
  if (report.filters?.search) summary.addRow(['Records filtered by', report.filters.search]);
  summary.addRow([]);
  const head = summary.addRow(['Measure', 'Value']);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2B1206' } };
  for (const s of report.summary || []) {
    const row = summary.addRow([s.label, cellValue(s.value, s.format)]);
    if (NUMFMT[s.format]) row.getCell(2).numFmt = NUMFMT[s.format];
  }
  if (report.notes?.length) {
    summary.addRow([]);
    summary.addRow(['Notes']).font = { bold: true };
    for (const n of report.notes) summary.addRow([n]);
  }

  for (const section of report.sections || []) {
    addTable(wb.addWorksheet(sheetName(section.title, used)), section.columns, section.rows || []);
  }
  addTable(wb.addWorksheet(sheetName(report.records.title, used)), report.records.columns, report.records.rows, report.records.totals);

  const charts = (report.charts || []).filter((c) => c.series?.length);
  if (charts.length) {
    const ws = wb.addWorksheet(sheetName('Chart data', used));
    ws.getColumn(1).width = 34;
    ws.getColumn(2).width = 20;
    for (const chart of charts) {
      ws.addRow([chart.title]).font = { bold: true };
      for (const d of chart.series) {
        const row = ws.addRow([d.label, cellValue(d.value, chart.format)]);
        if (NUMFMT[chart.format]) row.getCell(2).numFmt = NUMFMT[chart.format];
      }
      ws.addRow([]);
    }
  }
  return wb.xlsx.writeBuffer();
}

module.exports = { buildPdf, buildExcel, fileStem };
