const PDFDocument = require('pdfkit');

/**
 * A kitchen report as a printable A4 PDF: the kitchen and period at the top,
 * the four headline numbers, the highlights, a sales chart, then one clean
 * table per section (what the person's role shows: the report given here was
 * already trimmed to it). Built-in Helvetica only, so no font files.
 */
const INK = '#1f1a17';
const MUTED = '#7a6f68';
const LINE = '#e7dfd8';
const SOFT = '#faf6f2';
const BRAND = '#2b1206';
const ACCENT = '#8a4b26';
const MARGIN = 48;

const FULFILMENT = { delivery: 'Delivery', pickup: 'Pickup', dine_in: 'At the restaurant', vendor_delivery: 'Kitchen delivers', event: 'Big event' };

// Helvetica covers Latin-1 and a few typographic marks; anything else is swapped or dropped.
const clean = (value) =>
  String(value ?? '')
    .replace(/[→⇒]/g, 'to')
    .replace(/[−‒]/g, '-')
    .replace(/[^\x20-\x7E -ÿ–—‘’“”•…]/g, '');
const money = (rwf) => (rwf == null ? '—' : `RWF ${Math.round(Number(rwf) || 0).toLocaleString('en-US')}`);
const hours = (minutes) => `${((minutes || 0) / 60).toFixed(1)} h`;

function buildReportPdf(report, { kitchenName = 'Kitchen', generatedAt = new Date() } = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN, bufferPages: true, info: { Title: clean(`${kitchenName} report: ${report.period?.label || ''}`), Author: 'KitchenLink' } });
  const width = doc.page.width - MARGIN * 2;
  const bottom = () => doc.page.height - MARGIN - 24;
  const ensure = (space) => {
    if (doc.y + space > bottom()) doc.addPage();
  };

  // --- header
  doc.rect(0, 0, doc.page.width, 92).fill(BRAND);
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(20).text(clean(kitchenName), MARGIN, 26, { width });
  doc.font('Helvetica').fontSize(11).fillColor('#ead9c9').text(clean(`${report.period?.label || ''} report`), MARGIN, 54, { width: width - 160 });
  const state = report.live ? 'Live: period not finished' : 'Final';
  doc.fontSize(9).text(clean(`${state} · made ${generatedAt.toLocaleString('en-GB', { timeZone: 'Africa/Kigali', dateStyle: 'medium', timeStyle: 'short' })}`), MARGIN, 56, { width, align: 'right' });
  doc.y = 116;

  // --- headline numbers
  const s = report.summary || {};
  const stats = [
    ['Sales', s.sales_rwf == null ? '—' : money(s.sales_rwf), report.change?.sales_percent != null ? `${report.change.sales_percent >= 0 ? '+' : ''}${report.change.sales_percent}% vs before` : ''],
    ['Orders', String(s.orders_placed ?? 0), `${s.orders_completed ?? 0} completed · ${s.orders_cancelled ?? 0} cancelled`],
    ['Average order', s.average_order_rwf == null ? '—' : money(s.average_order_rwf), `${s.items_sold ?? 0} items sold`],
    ['Ready in', s.avg_prep_minutes != null ? `${s.avg_prep_minutes} min` : '—', s.busiest_hour ? `Busiest ${s.busiest_hour}` : ''],
  ];
  const gap = 10;
  const boxW = (width - gap * 3) / 4;
  const top = doc.y;
  stats.forEach(([label, value, hint], i) => {
    const x = MARGIN + i * (boxW + gap);
    doc.roundedRect(x, top, boxW, 66, 8).fill(SOFT);
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(label.toUpperCase(), x + 10, top + 10, { width: boxW - 20, characterSpacing: 0.5 });
    doc.font('Helvetica-Bold');
    let size = 14;
    while (size > 9 && doc.fontSize(size).widthOfString(clean(value)) > boxW - 20) size -= 0.5;
    doc.fillColor(INK).fontSize(size).text(clean(value), x + 10, top + 24, { width: boxW - 20, lineBreak: false });
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5).text(clean(hint), x + 10, top + 46, { width: boxW - 20 });
  });
  doc.y = top + 84;

  // --- highlights
  if (report.highlights?.length) {
    heading(doc, 'Highlights', width);
    doc.font('Helvetica').fontSize(9.5).fillColor(INK);
    for (const h of report.highlights) {
      ensure(16);
      doc.text(clean(`•  ${h}`), MARGIN, doc.y, { width });
      doc.moveDown(0.25);
    }
    doc.moveDown(0.6);
  }

  // --- sales chart
  const series = report.series || [];
  if (series.length > 1) {
    const showMoney = s.sales_rwf != null;
    const metric = (p) => (showMoney ? p.sales_rwf || 0 : p.orders || 0);
    const max = Math.max(1, ...series.map(metric));
    ensure(150);
    heading(doc, showMoney ? 'Sales over time' : 'Orders over time', width);
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5).text(`Highest: ${showMoney ? money(max) : `${max} orders`}`, MARGIN, doc.y - 14, { width, align: 'right' });
    const chartTop = doc.y + 4;
    const chartH = 90;
    const barGap = 3;
    const barW = Math.max(2, (width - barGap * (series.length - 1)) / series.length);
    doc.moveTo(MARGIN, chartTop + chartH).lineTo(MARGIN + width, chartTop + chartH).lineWidth(0.5).strokeColor(LINE).stroke();
    series.forEach((p, i) => {
      const h = Math.max(1, (metric(p) / max) * chartH);
      doc.rect(MARGIN + i * (barW + barGap), chartTop + chartH - h, barW, h).fill(ACCENT);
    });
    doc.fillColor(MUTED).font('Helvetica').fontSize(7);
    const step = Math.ceil(series.length / 8);
    series.forEach((p, i) => {
      if (i % step) return;
      doc.text(clean(String(p.key).slice(-5)), MARGIN + i * (barW + barGap) - 6, chartTop + chartH + 4, { width: Math.max(barW, 30), lineBreak: false });
    });
    doc.y = chartTop + chartH + 22;
  }

  // --- sections
  const sections = [];
  if (report.departments?.length) {
    sections.push(['Departments', ['Department', 'Orders', 'Items', 'Ready in', 'Sales'], report.departments.map((d) => [d.name, d.orders ?? '', d.items_sold ?? '', d.avg_prep_minutes != null ? `${d.avg_prep_minutes} min` : '—', money(d.sales_rwf)])]);
  }
  if (report.top_products?.length) {
    sections.push(['Best sellers', ['#', 'Dish', 'Department', 'Sold', 'Sales'], report.top_products.map((p, i) => [i + 1, p.name, p.department || '', p.quantity, money(p.sales_rwf)]), report.not_sold?.length ? `Not sold: ${report.not_sold.join(', ')}` : '']);
  }
  const fulfil = Object.entries(report.by_fulfillment || {});
  if (fulfil.length) sections.push(['How customers ordered', ['Way', 'Orders', 'Sales'], fulfil.map(([k, v]) => [FULFILMENT[k] || k, v.orders ?? 0, v.sales_rwf != null ? money(v.sales_rwf) : '—'])]);
  if (report.tables?.length) sections.push(['Tables', ['Table', 'Orders', 'Sales'], report.tables.map((t) => [t.table, t.orders ?? '', t.sales_rwf != null ? money(t.sales_rwf) : '—'])]);
  if (report.payments) {
    const p = report.payments;
    const rows = [['Taken in person', money(p.collected_in_person_rwf)], ...(p.collected_by_method || []).map((m) => [`   ${m.method}`, money(m.amount_rwf)]), ['Paid in the app', money(p.paid_online_rwf)]];
    if (report.sales?.commission_rwf > 0) rows.push(['KitchenLink commission', `- ${money(report.sales.commission_rwf)}`]);
    rows.push(['Refunded', money((p.refunded_in_person_rwf || 0) + (p.refunded_online_rwf || 0))], ['Still unpaid', money(p.outstanding_rwf)]);
    sections.push(['Money', ['', 'Amount'], rows]);
  }
  if (report.staff?.length) {
    sections.push(['Team', ['Employee', 'Shifts', 'Hours', 'Late', 'Left early', 'Overtime', 'Tickets', 'Served', 'Payments'], report.staff.map((m) => [m.name, m.shifts || 0, hours(m.minutes_worked), m.late || 0, m.left_early || 0, m.overtime_minutes ? `${m.overtime_minutes} min` : '0', m.tickets_done, m.items_served, m.payments_taken ? `${m.payments_taken} · ${money(m.payments_rwf)}` : '0'])]);
  }
  if (report.customers) {
    const c = report.customers;
    sections.push(['Customers', ['', 'Count'], [['App customers', c.customers], ['New', c.new_customers], ['Returning', c.returning_customers], ['Table guests', c.table_guests]]]);
    if (c.top?.length) sections.push(['Best customers', ['#', 'Customer', 'Orders', 'Spent'], c.top.map((x, i) => [i + 1, x.name, x.orders, money(x.spent_rwf)])]);
  }
  if (report.inventory && !report.inventory.hidden) {
    const inv = report.inventory;
    sections.push(['Stock', ['Most used', 'Used'], (inv.most_used || []).slice(0, 10).map((i) => [i.name, `${i.used} ${i.unit || ''}`]), `${inv.movements || 0} stock changes · stock value ${money(inv.stock_value_rwf)}${inv.low_stock?.length ? ` · Low: ${inv.low_stock.map((i) => i.name).join(', ')}` : ''}`]);
  }
  for (const [title, columns, rows, note] of sections) table(doc, { title, columns, rows, note, width, ensure });

  if (report.definitions?.sales) {
    ensure(40);
    doc.moveDown(0.5).fillColor(MUTED).font('Helvetica').fontSize(7.5).text(clean(`Sales: ${report.definitions.sales}`), MARGIN, doc.y, { width });
  }

  // --- footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    // Writing in the bottom margin would start a new page: lift it while the footer is drawn.
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - MARGIN + 6;
    doc.moveTo(MARGIN, y - 6).lineTo(MARGIN + width, y - 6).lineWidth(0.5).strokeColor(LINE).stroke();
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5);
    doc.text(clean(`${kitchenName} · ${report.period?.label || ''} · KitchenLink`), MARGIN, y, { width: width - 80, lineBreak: false });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, MARGIN, y, { width, align: 'right', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
  doc.end();
  return doc;
}

function heading(doc, title, width) {
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(clean(title), MARGIN, doc.y, { width });
  doc.moveDown(0.35);
}

/** A section: title, a header row, then rows with soft stripes; numbers on the right. */
function table(doc, { title, columns, rows, note, width, ensure }) {
  if (!rows.length && !note) return;
  ensure(60);
  heading(doc, title, width);
  // Columns as wide as their contents; the name column takes what's left (and wraps).
  const wide = columns.length > 6;
  const bodySize = wide ? 8 : 9;
  const headSize = wide ? 6.5 : 7.5;
  const textCol = columns[0] === '#' ? 1 : 0;
  const leftCols = new Set([textCol, ...(columns[0] === '#' ? [] : [0]), ...columns.map((c, i) => (c === 'Department' ? i : -1)).filter((i) => i >= 0)]);
  const need = columns.map((c, i) => {
    doc.font('Helvetica-Bold').fontSize(headSize);
    const head = Math.max(...String(c).toUpperCase().split(' ').map((w) => doc.widthOfString(clean(w))));
    doc.font('Helvetica').fontSize(bodySize);
    return Math.max(head, ...rows.map((r) => doc.widthOfString(clean(r[i] ?? '')))) + 12;
  });
  const widths = [...need];
  const others = need.reduce((sum, w, i) => (i === textCol ? sum : sum + w), 0);
  widths[textCol] = Math.max(width * 0.22, width - others);
  const total = widths.reduce((a, b) => a + b, 0);
  if (total > width) {
    const squeeze = (width - widths[textCol]) / (total - widths[textCol]);
    widths.forEach((w, i) => { if (i !== textCol) widths[i] = w * squeeze; });
  }
  const align = (i) => (leftCols.has(i) ? 'left' : 'right');
  const drawRow = (cells, { header = false, shade = false } = {}) => {
    doc.font(header ? 'Helvetica-Bold' : 'Helvetica').fontSize(header ? headSize : bodySize);
    const texts = cells.map((c) => clean(header ? String(c).toUpperCase() : c));
    const h = Math.max(18, ...texts.map((t, i) => doc.heightOfString(t, { width: widths[i] - 10 }) + 8));
    ensure(h);
    const y = doc.y;
    if (header) doc.rect(MARGIN, y, width, h).fill(SOFT);
    else if (shade) doc.rect(MARGIN, y, width, h).fill('#fdfbf9');
    let x = MARGIN;
    texts.forEach((t, i) => {
      doc.fillColor(header ? MUTED : INK).text(t, x + 5, y + 5, { width: widths[i] - 10, align: align(i) });
      x += widths[i];
    });
    doc.moveTo(MARGIN, y + h).lineTo(MARGIN + width, y + h).lineWidth(0.4).strokeColor(LINE).stroke();
    doc.y = y + h;
  };
  if (rows.length) {
    if (columns.some(Boolean)) drawRow(columns, { header: true });
    rows.forEach((r, i) => drawRow(r.map((c) => (c == null ? '' : c)), { shade: i % 2 === 1 }));
  }
  if (note) {
    ensure(20);
    doc.moveDown(0.3).fillColor(MUTED).font('Helvetica').fontSize(8).text(clean(note), MARGIN, doc.y, { width });
  }
  doc.moveDown(1.1);
}

module.exports = { buildReportPdf };
