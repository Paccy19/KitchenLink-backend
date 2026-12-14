/**
 * Kitchen endpoints that send a file rather than JSON: table QR codes,
 * invoice/receipt documents and report exports (CSV, PDF). Permissions are
 * checked on the route (requireKitchenPermission) and again in the services.
 */
const asyncHandler = require('../utils/asyncHandler');
const tableService = require('../services/kitchen/tableService');
const invoiceService = require('../services/kitchen/invoiceService');
const reportService = require('../services/kitchen/reportService');

const k = (req) => req.kitchenAccess;

/**
 * GET /vendor/tables/:table_id/qr (?format=png|svg, ?seat=, ?download=1):
 * the table's (or one seat's) QR code, never cached.
 */
const tableQr = asyncHandler(async (req, res) => {
  const { type, body, table, seat } = await tableService.qr(
    k(req),
    req.params.table_id,
    req.query.format === 'png' ? 'png' : 'svg',
    req.query.seat
  );
  const suffix = seat ? `-seat-${String(seat.seat_number).padStart(2, '0')}` : '';
  const name = `table-${table.label.replace(/[^A-Za-z0-9]+/g, '-')}${suffix}-qr.${type === 'image/png' ? 'png' : 'svg'}`;
  res.set('Content-Type', type);
  res.set('Cache-Control', 'private, no-store');
  if (req.query.download === '1') res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(body);
});

/**
 * GET /vendor/invoices/:invoice_id/document (?kind=receipt, ?download=true):
 * a printable HTML invoice or receipt. Its CSP allows inline styles only,
 * nothing else, because the page is opened directly in the browser.
 */
const invoiceDocument = asyncHandler(async (req, res) => {
  const doc = await invoiceService.document(k(req), req.params.invoice_id, req.query.kind === 'receipt' ? 'receipt' : 'invoice');
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  if (req.query.download === 'true') res.attachment(doc.filename);
  res.type('html').send(doc.html);
});

/** GET /vendor/reports/export: the report as a CSV download. */
const reportCsv = asyncHandler(async (req, res) => {
  const { filename, body } = await reportService.exportCsv(k(req), req.query);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(body);
});

/** GET /vendor/reports/pdf: the report as a printable PDF, streamed. */
const reportPdf = asyncHandler(async (req, res) => {
  const { filename, doc } = await reportService.exportPdf(k(req), req.query);
  res.set('Content-Type', 'application/pdf');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  doc.pipe(res);
});

module.exports = { tableQr, invoiceDocument, reportCsv, reportPdf };
